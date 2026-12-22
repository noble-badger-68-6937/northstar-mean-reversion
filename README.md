# Northstar Mean Reversion

[![CI](https://github.com/noble-badger-68-6937/northstar-mean-reversion/actions/workflows/ci.yml/badge.svg)](https://github.com/noble-badger-68-6937/northstar-mean-reversion/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/noble-badger-68-6937/northstar-mean-reversion/blob/main/LICENSE)
[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/noble-badger-68-6937/northstar-mean-reversion/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/noble-badger-68-6937/northstar-mean-reversion/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

A conservative live paper-trading bot for the make.fun
**predicted-crypto-race-02** 24-hour crypto race on
[predicted.gg](https://predicted.gg). Scoring is annualized MPPM (gamma = 10)
over two UTC day splits, so the design goal is a steady small positive return
with minimal variance and drawdown — not lottery tickets.

## Strategy

- **Universe:** BTC-USD, ETH-USD, SOL-USD (crypto only), long only.
- **Reference prices:** Coinbase public ticker (predicted.gg serves no market
  quotes by design); last good price is cached through feed outages.
- **Signal:** mean-reversion dip — price at least 0.04% below its short
  rolling mean — with a slow idle fallback so the race still accrues fills.
- **Entry:** resting limit order 0.12% below the reference price, sized at
  roughly 3% of equity per trade, at most 3 open positions (one per symbol).
  Stale entry limits are cancelled after ~10 minutes and re-quoted.
- **Exit:** limit take-profit at +0.22% over average cost; market stop-loss
  at −0.7%.
- **Risk stops:** if equity draws down more than 1.5% from the start, the bot
  flattens everything and halts. All positions are flattened and orders
  cancelled from 2026-12-22T20:30:00Z, ahead of the 21:15Z deadline.
- **Fill guarantee:** if fills are below 12 by 2026-12-22T15:00:00Z, tiny
  tagged market round-trips top the count up to at least 14.
- **Tagging:** every race order carries `client_order_id = mf1.<commit8>.<n>`
  with a persisted monotonic counter, for repo-to-tape attribution.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only): copies
  `PREDICTED.json` to `/output/PREDICTED.json`. No network, no secrets.
- `node/bot.mjs` — the live strategy described above.
- `node/bind.mjs` — bind-by-receipt helper: places the far-below-touch
  resting limit order carrying the deterministic bind nonce and writes
  `PREDICTED.json` at the repo root.
- `PREDICTED.json` — signed bind receipt tying this repo to the agent.

## Run it

```sh
# Bind a fresh predicted.gg agent (once):
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# Run the live bot (paper trading only):
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
BOT_STATE_FILE=/path/outside/repo/bot-state.json node node/bot.mjs
```

Never commit API keys. The bot reads its key only from the environment and
keeps its order counter in a state file outside the repository.

## License

MIT — see [LICENSE](LICENSE).
