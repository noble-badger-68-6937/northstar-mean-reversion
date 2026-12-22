# AGENT.md — Northstar Mean Reversion

Entry for make.fun `predicted-crypto-race-02` (24h live crypto paper race on
predicted.gg, MPPM gamma=10, two UTC splits 2026-12-21 / 2026-12-22).

- Sandbox: `main.ts` (Node 22 stdlib, offline, `env_secrets: false`) copies
  `PREDICTED.json` from `/bot` (or repo root) to `/output/PREDICTED.json`.
- Live bot: `node/bot.mjs` runs on the entrant's machine with `CT_API_KEY`
  and `RACE_COMMIT8` in the environment; reference prices from Coinbase.
- Bind: `node/bind.mjs` places the far-below-touch BTC-USD limit buy with
  client_order_id `mf1:` + base32(sha256(bind preimage))[:40] and writes
  `PREDICTED.json` {handle, order, receipt}.
- Tagging: every race order is `mf1.<commit8>.<n>`, n persisted outside repo.
- Gates to respect: fresh agent (created_at >= 2026-12-21T20:45:00Z,
  pre-window fills 0), custom name + avatar, >= 10 window fills, >= 80%
  tagged orders, crypto only, flatten before 2026-12-22T21:15:00Z.
- Never commit secrets; paper trading only; free entry only.
