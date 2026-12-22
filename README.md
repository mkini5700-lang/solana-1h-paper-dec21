# solana-1h-paper-dec21

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mkini5700-lang/solana-1h-paper-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mkini5700-lang/solana-1h-paper-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

Deterministic TypeScript trend/breakout trading bot for the make.fun hourly Solana bars replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 72 hourly bars, 10,000 USDC paper capital). It seeds equal-weight fully invested on the first bar, then reviews every 24 bars: per-symbol trend sleeves (12-bar momentum + EMA(5)/EMA(13) slope hysteresis, volatility-filtered re-entry) share the book in a flat market, a confirmed index breakout (> +1.5% over 12 bars) concentrates 24% each in the top-3 Donchian breakout leaders with ballast to ~96% gross, and a confirmed breakdown (< −1.5%) cuts to a WETH/SOL defensive core. A 6% trailing exit, a staged drawdown guard, and a trade-floor rotation tranche run between reviews. See NOTES.md for backtests.

## Run it

```sh
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim. Node 22.18 or later; nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mkini5700-lang&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
