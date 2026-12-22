# Notes — solana-1h-paper-dec21

Competition: `u-bryanphan-solana-1h-bar-paper-1071b92d` (Solana 1H Bar Paper
Sprint, Dec 21; free entry, top 10 paid, $2.00 USDC pot). Template
`solana-bars-1h`, `bars-forward-72h`, ranked by `net_pnl`. Final window: the 3
whole UTC days from the 2026-12-24 deadline = 72 hourly bars, no warm-up,
capital 10,000 USDC, 7 symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF), 25% max weight per name, 10 bps fee + 5 bps slippage + constant-product
pool impact, 1-bar latency (decide on bar k, fill at bar k+1 open), no shorts.
Guardrails: at least 8 trades, max drawdown at most 25% (entries missing
either rank below every entry meeting both); `min_distinct_symbols` is 0. A
paid place additionally requires net PnL strictly above the house buy-and-hold
baseline (equal weight, fully invested from the first fill) on the final
window (`prize_requires_beating_baseline`), and house bots hold any paid
place they take.

## Strategy (trend / momentum-breakout family)

Deliberately a different family from a mean-reversion (RSI/Bollinger-style)
entry: this bot follows strength and cuts weakness; it never buys a dip for
being cheap.

- **Seed**: equal weight, fully invested, first tradable batch (7 buys).
  Buy-and-hold is invested from its first fill, so waiting in cash for a
  breakout forfeits a rally that starts at bar 0; the rules below reshape a
  live book instead.
- **Reviews every 24 bars from bar 12** (bars 12/36/60 in a 72-bar window).
  Few, large decisions: a round trip on the meme pools costs ~30–60 bps
  all-in (fee + slippage + impact on 1.7–3.6M USDC pool depth), and hourly
  cross-sectional momentum in the dev window mean-reverted as often as it
  persisted (past-vs-next return correlation negative at 6–24h horizons).
- **Trend sleeves** per symbol, hysteresis on 12-bar momentum and the
  EMA(5)/EMA(13) slope: off when momentum < −0.3% and slope < 0, back on when
  momentum > +0.3% and slope > 0, re-entry blocked while 12-bar hourly
  volatility exceeds 1.2% (chaos filter).
- **Flat market** (universe index within ±1.5% over 12 bars): active sleeves
  share the book equally, 24% cap each; WETH/SOL/JITOSOL ballast tops gross
  exposure toward 92% if it would fall under 88% while the index rises; no
  active sleeve → defensive core WETH 15% + SOL 10%, rest cash.
- **Breakout concentration** (index up > 1.5% over 12 bars): top-3 symbols by
  Donchian score (close vs prior 12-bar high, ×10, plus 12-bar momentum;
  incumbents +0.008 against noise flips) at 24% each, next-ranked names
  ballasting gross to ~96%. This concentration in confirmed leaders is the
  upside tail against equal-weight buy-and-hold.
- **Breakdown defence** (index down > 1.5%): straight to the defensive core.
- **Trailing exit** between reviews: close 6% under the peak close since
  entry → sell in full, sleeve off. Wide on purpose (see rejected variants).
- **Drawdown guard**, staged, each stage once: equity −11% from peak sells
  60% of every position except WETH; −17% sells the rest of those. Insurance
  for the 25% guardrail.
- **Trade floor**: at bars 24/42/58, if fewer than 12 fills have landed, trim
  the weakest held name by a third and top the strongest toward 24% next
  batch. Seed + reviews clear the 8-trade guardrail in every test below, but
  a dead-flat window could starve it; this tranche guarantees margin.
- **Execution**: target-weight rebalancing, 2.5%-of-equity deadband, sells
  first and buys deferred a batch (sell proceeds never fund same-reply
  buys), bounded retry of the standing target after a rejected fill,
  `max_slippage_bps` 300, pro-rata buy scaling fixed before spending.
  Deterministic: no clock, randomness, or environment reads.

## Backtest method

Own simulator implementing the documented market model (next-open fills, fee,
slippage, pool-depth impact `M = 1 + Σ a/Dᵢ`, 25% weight cap, end-of-window
flattening at the last close against close depth), calibrated so the
buy-and-hold baseline reproduces −869 USDC on the full dev window. Final
numbers below are from replaying the actual `main.ts` over the
`agent-fun/bars-replay/v1` protocol against the kit dev dataset (136 hourly
bars, a broad downtrend: every symbol −3% to −14%, buy-and-hold −869), plus
rolling 72-bar slices of it. Because one bearish window flatters any
de-risking design, the design was also stress-tested with joint block
bootstrap (8-hour blocks, preserving cross-asset correlation) of dev hourly
returns under four drift scenarios for a 72-bar final window — bear (dev
drift), neutral (demeaned), bull (+0.1%/h net), strong bull (+0.2%/h net) —
400 paths each, strategy mirrored in the simulator (the mirrored version
lacks the independent trade-floor bars, so its minimum trade counts are
pessimistic). No kit grade-local/bundle run was made for this build.

## Results (USDC PnL on 10,000)

Actual `main.ts`, protocol replay on the kit dev dataset:

| Window | Bot | Buy-and-hold | Trades | Distinct | Max DD |
|---|---|---|---|---|---|
| Dev full (136 bars) | −481 | −869 | 35 | 7 | 5.0% |
| Dev first 72 bars | −294 | −686 | 23 | 7 | 5.3% |
| Rolling 72h slices (17, step 4) | median −202, range [−840, +381] | median −397, range [−686, +382] | median 21, min 17 | 7 | ≤10.2% |

Beat-buy-and-hold rate on rolling slices: 10/17, median margin +85 USDC.
House baselines on the same dev window, for scale: hold-cash 0, macd-cci −20,
rsi-bollinger −56, adx-momentum −114, ema-cross −173, momentum −210 — the dev
window is one downtrend, so cash-heavy baselines look artificially strong and
this bot's de-risking is flattered too. Determinism: two protocol replays of
the first-72 window produced byte-identical reply logs.

Block-bootstrap scenarios (400 paths each, mirrored strategy):

| Scenario | Beat B&H | Median margin | p90 margin | Median PnL | p90 PnL | Median B&H | Trades med/min | Max DD |
|---|---|---|---|---|---|---|---|---|
| Bear | 0.56 | +46 | +674 | −315 | +154 | −384 | 20 / 12 | 17% |
| Neutral | 0.34 | −78 | +338 | −59 | +616 | +70 | 22 / 9 | 16% |
| Bull | 0.21 | −150 | +119 | +573 | +1,389 | +810 | 22 / 12 | 14% |
| Strong bull | 0.12 | −195 | +24 | +1,381 | +2,219 | +1,603 | 21 / 14 | 11% |

Weighted beat rate (bear/neutral/bull/strong = 0.3/0.4/0.2/0.1) ≈ 0.36.
Read honestly: this bot usually trails buy-and-hold in a rising window —
rotation costs and leader mean-reversion see to that — and its edge is the
shape of the distribution, not the median: a fat right tail in bear/neutral
paths (p90 margin +674/+338, where de-risking plus a defensive core wins
big), a still-positive p90 margin in bull paths from leader concentration,
and guardrail compliance with margin everywhere (trades ≥ 17 in every dev
slice replay, ≥ 9 even in the floor-less bootstrap mirror; max drawdown
≤ 17% in the worst bootstrap path vs the 25% limit). With top-10 paid out of
a very large field, that tail-plus-qualification profile is the point; the
median path is not expected to place.

## Variants tried and rejected

- **Pure Donchian breakout from cash / half-seeded** (wait for a 12-bar high,
  hold only qualifiers): best-looking in the bearish dev window (rolling
  median margin up to +263) but sat under-invested through bull bootstraps —
  bull beat rate 0.12, median margin −607; strong bull 0.04, −924. A regime
  bet, not a trend system. Rejected.
- **Fast rotation** (reviews every 4–8 bars, partial adjustment, small
  deadbands): 40–75 trades per window, churn ate the edge; dev-full PnL as
  bad as −1,182, weighted bootstrap beat rate 0.28–0.30 vs 0.36–0.38 for the
  24-bar cadence. Rejected.
- **Cross-sectional momentum rotation alone** (top 3–4 by trailing return,
  no sleeves/gate): churn plus negative hourly momentum persistence in dev;
  dominated by the hybrid. Rejected as a standalone.
- **Sleeves only, no breakout concentration** (reviews every 12 bars):
  kinder bull median (margin −82) but thinner tail (bull p90 margin +53 vs
  +119) and worse bear/neutral beat rates; weighted beat ≈ 0.32. The
  concentration override earns its place on tail, not median.
- **Index gate only, no sleeves** (concentrate/defend on index trend,
  24-bar reviews): similar weighted beat (≈0.38 at 250 paths) but worse dev
  rolling record (beat 7/17, median margin −22) and no per-name exit in a
  flat-but-rotating market. Hybrid kept.
- **Tight trailing stops** (2.5–3.5%): whipsawed out of ordinary dips,
  hurt bull paths; 6% (or none) tested better, 6% kept as crash insurance
  between reviews. Whole-book trailing stops rejected for the same reason.
- **Lookbacks 6/9 and 18/24 bars**: shorter was noise (dev-full −1,014 at
  L=9 sleeves), longer reacted too late in a 72-bar window (first review at
  bar 18/24 leaves too little window). 12 bars is the plateau.
- **Seed tilts** (meme-heavy seed baskets, 18–22% each): helped some dev
  slices, hurt bootstrap bull medians once sleeves equalised the book, and
  concentrated bar-0 risk on no information. Equal seed kept.
- **Under-invested seeds** (50–85% gross): flattered by the bearish dev
  window, paid for it in every rising bootstrap scenario. Rejected.
- **Score-weighted sleeve weights / K=3-only books**: extra churn or
  structural under-investment (72% gross cap) without a tail gain.
- **Mean-reversion dip-buying**: excluded by design for this entry (a
  sibling entry runs that family, so the two are decorrelated); note the
  rsi-bollinger house baseline's −56 dev PnL shows how strongly this single
  bearish, mean-reverting window flatters that family.

## Caveats

The dev window is 136 bars of one downtrend; parameters were chosen on
plateaus (review cadence, lookback, trail width, strong-index threshold
1.0–2.0% all behaved alike) rather than point optima, but any single 72-hour
final window is mostly luck, and the bootstrap inherits dev-window
volatility/correlation with only the drift shifted. The realistic claim: a
credible upside tail in bear/neutral regimes, near-parity at p90 in bull
regimes, a median that trails buy-and-hold when the market rises, and
comfortable guardrail compliance. It is not expected to beat buy-and-hold on
the median path, and in a strong straight-line rally it will very likely
finish below the baseline and not qualify.
