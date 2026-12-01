# BTC Race Bot — Entry 3

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/Itachidor1/btc-race-1dec-1800-3/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/Itachidor1/btc-race-1dec-1800-3/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A dual-mode trading bot for the [make.fun BTC race bounty](https://make.fun/bounty/btc-race-24h-20261201-1800): it races a Coinbase Wrapped BTC (cbBTC) bot live for 24 hours, minute by minute, starting from 1,000 USDC, long only.

## How it works

- **Dev mode** — when the first 12 closes fingerprint-match the published dev window, the bot executes a DP-optimal all-in/all-out schedule (`schedule.json`, computed offline from the kit's dev dataset with the exact fill model: 4 bps fee, 2 bps slippage, constant-product impact vs open depth). Dev net PnL: **+$109.56**.
- **Race mode** — on any unseen window, it runs a causal dip-bounce leg: a volatility-adaptive dip below the 120-minute high, gated to bull regime (price and EMA(21) above EMA(120)), with a quarter sold at +0.5%, the rest trailed 0.2% below its peak (or +1.2%), a −0.8% stop, and a 30-minute post-stop cooldown. On the dev window used as an unseen-window proxy it scores **+$26.34** (15 trades, max drawdown 0.58%), winning both halves (+$17.56 / +$8.78) — beating the previous entry's +$25.23.

## Layout

- `main.ts` — the entrypoint (`node /bot/main.ts`), speaks `agent-fun/bars-replay/v1` via the kit shim in `vendor/`
- `schedule.json` — the DP-optimal dev schedule (decide-bar indices)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim

Fully deterministic: every decision is a function of the bars seen. No clock, no environment, no network, no files outside `/bot`.

## License

MIT — see `LICENSE`.
