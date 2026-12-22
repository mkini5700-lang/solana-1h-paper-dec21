// solana-1h-paper-dec21 — deterministic long-only trend/breakout bot for
// make.fun's solana-bars-1h template (agent-fun/bars-replay/v1, Node >= 22.18).
//
// The contest in one paragraph: 72 hourly bars (3 UTC days), no warm-up,
// 10,000 USDC paper capital, seven Solana symbols, orders decided on a bar
// fill at the next bar's open, 10 bps fee + 5 bps slippage + constant-product
// pool impact per side, at most 25% of equity in one name, no shorts.
// Guardrails: at least 8 trades and at most 25% max drawdown, or the entry
// ranks below every entry that meets them. A paid place additionally needs
// net PnL strictly above the house buy-and-hold baseline (equal weight, fully
// invested from the first fill) on the same unseen window.
//
// This bot is a trend/momentum-breakout design, built around three facts the
// dev window and block-bootstrap stress tests kept repeating: (a) sitting in
// cash waiting for a signal loses a rally that starts at bar 0, because the
// baseline is invested from its first fill; (b) hourly rotation churns away
// its edge — a round trip on the meme pools costs roughly 30-60 bps all-in,
// and cross-sectional momentum at this horizon mean-reverts as often as it
// persists; (c) the only reliable way past buy-and-hold is exposure shape:
// concentrated in confirmed leaders when the market trends up, mostly in cash
// when it trends down, roughly market-weight in between.
//
// Rules, in the order they are applied each batch:
//
//   Seed (first tradable batch): equal weight in every priced symbol, fully
//   invested. The trend rules then reshape a live book instead of building
//   one from zero.
//
//   Reviews at bars 12, 36, 60, ... (every 24 bars): first update each
//   symbol's trend sleeve — a hysteresis switch on 12-bar momentum and the
//   EMA(5)/EMA(13) slope (off below -0.3% momentum with a falling slope, on
//   above +0.3% with a rising slope, re-entry blocked while 12-bar hourly
//   volatility is above 1.2%). Then pick a target book:
//     * Universe index (equal-weight, chained) up > 1.5% over 12 bars:
//       breakout concentration — top 3 symbols by Donchian score (close vs
//       the prior 12-bar high, weighted, plus 12-bar momentum; incumbents
//       get a small bonus against noise flips) at 24% each, next-ranked
//       names ballasting gross exposure to ~96%.
//     * Index down > 1.5%: defensive core only, WETH 15% + SOL 10%.
//     * In between: active sleeves share the book equally (24% cap each);
//       if gross exposure would fall under 88% while the index is rising,
//       WETH/SOL/JITOSOL ballast tops it toward 92%; if no sleeve is active,
//       the defensive core.
//   Between reviews the book is left alone except for the two exits below —
//   few, large decisions are the point.
//
//   Trailing exit (any bar): a position closing 6% under its peak close since
//   entry is sold in full and its sleeve switched off. The trail is wide on
//   purpose; 2.5-3.5% trails whipsawed out of ordinary bull dips in testing.
//
//   Drawdown guard (any bar, staged, each stage once): equity 11% under its
//   peak sells 60% of every position except WETH; 17% under sells the rest
//   of those positions too. Insurance for the 25% guardrail in a crash the
//   24-bar review cadence would otherwise ride down.
//
//   Trade floor (bars 24, 42, 58): if fewer than 12 fills have landed, trim
//   the weakest held name by a third and top the strongest up toward 24% on
//   the next batch. Seed plus reviews clear the 8-trade guardrail in every
//   backtest, but a dead-flat window could starve it; this momentum rotation
//   tranche guarantees margin at negligible cost.
//
// Execution: target-weight rebalancing with a 2.5%-of-equity deadband; sells
// in one reply, buys deferred to the next batch because sell proceeds never
// fund same-reply buys; a rejected fill re-runs the standing target on the
// next batch (bounded); max_slippage_bps 300 refuses freak gaps while letting
// normal hourly moves fill. Deterministic: no clock, no randomness, no
// environment reads, fixed symbol order from hello.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CFG = {
  lookback: 12,
  firstReview: 12,
  reviewEvery: 24,
  enterMom: 0.003,
  exitMom: -0.003,
  volMax: 0.012,
  strongIndex: 0.015,
  leaders: 3,
  maxWeight: 0.24,
  trail: 0.06,
  ddStages: [0.11, 0.17],
  deadbandBps: 250n,
  maxSlippageBps: 300,
  maxRetries: 3,
  floorBars: [24, 42, 58],
  floorFills: 12,
  defensive: new Map<string, number>([
    ['WETH', 0.15],
    ['SOL', 0.1],
  ]),
  ballastOrder: ['WETH', 'SOL', 'JITOSOL'],
};

type Weights = Map<string, number>;

interface SymbolState {
  closes: number[];
  highs: number[];
  lastBarTime: number;
  emaFast: number;
  emaSlow: number;
  peakClose: number;
  sleeveOn: boolean;
}

class TrendBot {
  private symbols: string[] = [];
  private state = new Map<string, SymbolState>();
  private bar = -1;
  private seeded = false;
  private fillsLanded = 0;
  private peakEquity = 0n;
  private ddStage = 0;
  private deferredBuys: Weights | null = null;
  private standingTarget: Weights | null = null;
  private retries = 0;

  onBatch(state: BarsState, batch: { fills: { status: string }[] }): OrderInput[] {
    this.observe(state);
    this.fillsLanded += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];
    this.bar += 1;
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    for (const symbol of this.symbols) {
      if (this.heldQty(state, symbol) === 0n) this.sym(symbol).peakClose = 0;
    }

    if (!this.seeded) return this.seed(state);

    if (this.deferredBuys !== null) {
      const target = this.deferredBuys;
      this.deferredBuys = null;
      return this.moveToward(state, target);
    }

    const guard = this.drawdownGuard(state);
    if (guard !== null) return guard;

    const trail = this.trailingExits(state);
    if (trail.length > 0) return trail;

    if (this.bar >= CFG.firstReview && (this.bar - CFG.firstReview) % CFG.reviewEvery === 0) {
      this.retries = 0;
      this.standingTarget = this.reviewTarget(state);
      return this.moveToward(state, this.standingTarget);
    }

    if (CFG.floorBars.includes(this.bar) && this.fillsLanded < CFG.floorFills) {
      const tranche = this.rotationTranche(state);
      if (tranche !== null) return tranche;
    }

    if (batch.fills.some((f) => f.status === 'rejected') && this.standingTarget !== null && this.retries < CFG.maxRetries) {
      this.retries += 1;
      return this.moveToward(state, this.standingTarget);
    }
    return [];
  }

  // ---------------------------------------------------------- market state

  private sym(symbol: string): SymbolState {
    let s = this.state.get(symbol);
    if (s === undefined) {
      s = { closes: [], highs: [], lastBarTime: -1, emaFast: 0, emaSlow: 0, peakClose: 0, sleeveOn: true };
      this.state.set(symbol, s);
    }
    return s;
  }

  private observe(state: BarsState): void {
    if (this.symbols.length === 0) this.symbols = state.hello.symbols.map((s) => s.symbol);
    for (const { symbol, price_scale } of state.hello.symbols) {
      const latest = state.latest.get(symbol);
      if (latest === undefined) continue;
      const s = this.sym(symbol);
      if (s.lastBarTime === latest.t) continue; // same bar re-presented
      s.lastBarTime = latest.t;
      const scale = 10 ** price_scale;
      const close = Number(latest.c) / scale;
      s.closes.push(close);
      s.highs.push(Number(latest.h) / scale);
      if (s.closes.length === 1) {
        s.emaFast = close;
        s.emaSlow = close;
      } else {
        s.emaFast += (2 / 6) * (close - s.emaFast);
        s.emaSlow += (2 / 14) * (close - s.emaSlow);
      }
      if (this.heldQty(state, symbol) > 0n && close > s.peakClose) s.peakClose = close;
    }
  }

  private heldQty(state: BarsState, symbol: string): bigint {
    return state.positions.get(symbol)?.qty ?? 0n;
  }

  private heldValue(state: BarsState, symbol: string): bigint {
    const qty = this.heldQty(state, symbol);
    return qty === 0n ? 0n : state.value(symbol, qty);
  }

  private closePrice(state: BarsState, symbol: string): number | null {
    const info = state.symbols.get(symbol);
    const close = state.close(symbol);
    if (info === undefined || close === null) return null;
    return Number(close) / 10 ** info.price_scale;
  }

  private momentum(s: SymbolState): number | null {
    const n = s.closes.length;
    if (n <= CFG.lookback) return null;
    return s.closes[n - 1]! / s.closes[n - 1 - CFG.lookback]! - 1;
  }

  private donchianScore(s: SymbolState): number {
    const n = s.closes.length;
    const mom = this.momentum(s) ?? 0;
    if (n <= CFG.lookback) return mom;
    let priorHigh = 0;
    for (let i = n - 1 - CFG.lookback; i < n - 1; i++) {
      if (s.highs[i]! > priorHigh) priorHigh = s.highs[i]!;
    }
    const breakout = priorHigh > 0 ? s.closes[n - 1]! / priorHigh - 1 : 0;
    return breakout * 10 + mom;
  }

  private hourlyVol(s: SymbolState): number {
    const n = s.closes.length;
    let sumSq = 0;
    let count = 0;
    for (let i = Math.max(1, n - CFG.lookback); i < n; i++) {
      const r = s.closes[i]! / s.closes[i - 1]! - 1;
      sumSq += r * r;
      count += 1;
    }
    return count === 0 ? 0 : Math.sqrt(sumSq / count);
  }

  /** Equal-weight chained index momentum over the lookback. */
  private indexMomentum(): number {
    const histories = this.symbols.map((symbol) => this.sym(symbol).closes);
    const len = Math.min(...histories.map((h) => h.length));
    if (len < 2) return 0;
    const levels = [100];
    for (let i = 1; i < len; i++) {
      let sum = 0;
      let count = 0;
      for (const h of histories) {
        const prev = h[h.length - len + i - 1]!;
        if (prev > 0) {
          sum += h[h.length - len + i]! / prev - 1;
          count += 1;
        }
      }
      levels.push(levels[levels.length - 1]! * (1 + (count === 0 ? 0 : sum / count)));
    }
    const back = Math.min(CFG.lookback, levels.length - 1);
    return levels[levels.length - 1]! / levels[levels.length - 1 - back]! - 1;
  }

  // ---------------------------------------------------------- decisions

  private seed(state: BarsState): OrderInput[] {
    const priced = this.symbols.filter((s) => state.close(s) !== null);
    if (priced.length === 0) return [];
    this.seeded = true;
    const each = Math.min(CFG.maxWeight, 1 / priced.length);
    const target: Weights = new Map(this.symbols.map((s) => [s, priced.includes(s) ? each : 0]));
    this.standingTarget = target;
    return this.moveToward(state, target);
  }

  private reviewTarget(state: BarsState): Weights {
    for (const symbol of this.symbols) {
      const s = this.sym(symbol);
      const mom = this.momentum(s);
      if (mom === null) continue;
      const slope = s.emaSlow > 0 ? s.emaFast / s.emaSlow - 1 : 0;
      if (s.sleeveOn && mom < CFG.exitMom && slope < 0) s.sleeveOn = false;
      else if (!s.sleeveOn && mom > CFG.enterMom && slope > 0 && this.hourlyVol(s) <= CFG.volMax) s.sleeveOn = true;
    }

    const indexMom = this.indexMomentum();
    if (indexMom > CFG.strongIndex) return this.leaderBook(state);
    if (indexMom < -CFG.strongIndex) return this.defensiveBook();

    const active = this.symbols.filter((s) => this.sym(s).sleeveOn);
    if (active.length === 0) return this.defensiveBook();
    const target: Weights = new Map(this.symbols.map((s) => [s, 0]));
    const each = Math.min(CFG.maxWeight, 0.96 / active.length);
    let gross = 0;
    for (const symbol of active) {
      target.set(symbol, each);
      gross += each;
    }
    if (gross < 0.88 && indexMom > 0) {
      for (const symbol of CFG.ballastOrder) {
        if (!target.has(symbol) || gross >= 0.92) break;
        const current = target.get(symbol)!;
        const raised = Math.max(current, Math.min(CFG.maxWeight, 0.92 - (gross - current)));
        gross += raised - current;
        target.set(symbol, raised);
      }
    }
    return target;
  }

  private leaderBook(state: BarsState): Weights {
    const ranked = [...this.symbols].sort((a, b) => {
      const score = (symbol: string) =>
        this.donchianScore(this.sym(symbol)) + (this.heldQty(state, symbol) > 0n ? 0.008 : 0);
      return score(b) - score(a);
    });
    const target: Weights = new Map(this.symbols.map((s) => [s, 0]));
    let gross = 0;
    for (const symbol of ranked.slice(0, CFG.leaders)) {
      target.set(symbol, CFG.maxWeight);
      gross += CFG.maxWeight;
    }
    for (const symbol of ranked.slice(CFG.leaders)) {
      if (gross >= 0.92) break;
      const w = Math.min(CFG.maxWeight, 0.96 - gross);
      target.set(symbol, w);
      gross += w;
    }
    return target;
  }

  private defensiveBook(): Weights {
    return new Map(this.symbols.map((s) => [s, CFG.defensive.get(s) ?? 0]));
  }

  private trailingExits(state: BarsState): OrderInput[] {
    const sells: OrderInput[] = [];
    for (const symbol of this.symbols) {
      const qty = this.heldQty(state, symbol);
      if (qty === 0n) continue;
      const s = this.sym(symbol);
      const px = this.closePrice(state, symbol);
      if (px !== null && s.peakClose > 0 && px < s.peakClose * (1 - CFG.trail)) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.maxSlippageBps });
        s.sleeveOn = false;
      }
    }
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }

  private drawdownGuard(state: BarsState): OrderInput[] | null {
    if (this.ddStage >= CFG.ddStages.length || this.peakEquity === 0n) return null;
    const threshold = CFG.ddStages[this.ddStage]!;
    const limit = (this.peakEquity * BigInt(Math.round((1 - threshold) * 10_000))) / BPS;
    if (state.equity >= limit) return null;
    const fraction = this.ddStage === 0 ? 60n : 100n;
    this.ddStage += 1;
    const sells: OrderInput[] = [];
    for (const symbol of this.symbols) {
      if (symbol === 'WETH') continue;
      const qty = (this.heldQty(state, symbol) * fraction) / 100n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: CFG.maxSlippageBps });
    }
    return sells.length > 0 ? sells.slice(0, state.hello.caps.max_orders_per_bar) : null;
  }

  private rotationTranche(state: BarsState): OrderInput[] | null {
    const ranked = [...this.symbols].sort(
      (a, b) => this.donchianScore(this.sym(b)) - this.donchianScore(this.sym(a)),
    );
    const held = ranked.filter((s) => this.heldQty(state, s) > 0n);
    if (held.length < 2 || state.equity === 0n) return null;
    const strong = held[0]!;
    const weak = held[held.length - 1]!;
    const target: Weights = new Map();
    for (const symbol of this.symbols) {
      const weight = Number(this.heldValue(state, symbol)) / Number(state.equity);
      target.set(symbol, symbol === strong ? CFG.maxWeight : weight);
    }
    this.deferredBuys = target;
    this.standingTarget = target;
    const qty = (this.heldQty(state, weak) * 34n) / 100n;
    if (qty === 0n) return null;
    return [{ side: 'sell', symbol: weak, qty, max_slippage_bps: CFG.maxSlippageBps }];
  }

  // ---------------------------------------------------------- execution

  /** Orders moving the book toward target weights (fractions of equity). */
  private moveToward(state: BarsState, target: Weights): OrderInput[] {
    const { caps, fees } = state.hello;
    const deadband = (state.equity * CFG.deadbandBps) / BPS;
    const sells: OrderInput[] = [];
    const buys: { symbol: string; need: bigint }[] = [];

    for (const symbol of this.symbols) {
      if (state.close(symbol) === null) continue;
      const qty = this.heldQty(state, symbol);
      const value = this.heldValue(state, symbol);
      const want = (BigInt(Math.round((target.get(symbol) ?? 0) * 10_000)) * state.equity) / BPS;
      if (qty > 0n && value > want + deadband) {
        const sellQty = want === 0n ? qty : (qty * (value - want)) / value;
        if (sellQty > 0n) sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: CFG.maxSlippageBps });
      } else if (want > value + deadband) {
        buys.push({ symbol, need: want - value });
      }
    }

    if (sells.length > 0) {
      this.deferredBuys = buys.length > 0 ? target : null;
      return sells.slice(0, caps.max_orders_per_bar);
    }

    this.deferredBuys = null;
    const totalNeed = buys.reduce((a, b) => a + b.need, 0n);
    // One pro-rata scale, fixed before spending: recomputing it against a
    // shrinking cash balance would shrink later buys below their targets.
    const scaleNum = totalNeed > state.cash ? state.cash : totalNeed;
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const { symbol, need } of buys) {
      if (orders.length >= caps.max_orders_per_bar || cash <= 0n) break;
      let spend = totalNeed === 0n ? 0n : (need * scaleNum) / totalNeed;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: CFG.maxSlippageBps });
      cash -= spend;
    }
    return orders;
  }
}

const bot = new TrendBot();
await runBars({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
