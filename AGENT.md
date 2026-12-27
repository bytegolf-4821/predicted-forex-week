# AGENT.md — Northstar FX Steady (predicted-forex-week-01)

Notes for an AI coding agent maintaining this entry.

- The sandbox entrypoint is `main.ts`: offline, no secrets, it only validates
  and copies `PREDICTED.json` to `/output/PREDICTED.json`. Never add network
  calls or key handling there.
- The live bot is `node/bot.mjs`; `node/bind.mjs` produced `PREDICTED.json`
  from one resting far-below-touch BTC-USD limit carrying the deterministic
  `mf1:` bind nonce. Do not re-run bind casually: it refuses to overwrite an
  existing `PREDICTED.json` unless `FORCE_BIND=1`.
- Race invariants: forex only (`asset_class: "fx"` on every race order), at
  least 10 window fills, at least 80% of accepted orders tagged
  `mf1.<commit8>.<n>`, MPPM(gamma = 10) above zero for a paid place, and no
  liquidation. Keep sizing small: 6% of equity per pair, 18% gross, 2%
  tranches. Raising size raises the variance penalty faster than the return.
- Market hours: no orders 4:55–5:15pm New York daily, at the weekend, from
  Dec 31 5:00pm to Jan 3 5:00pm New York, or after Jan 4 5:00pm New York.
  The bot enforces this itself; keep the guards if you edit the strategy.
- `RACE_COMMIT8` must match the submitted commit. If the repository changes
  after submission, resubmit first, then restart the bot with the new
  commit8 so order tags keep pointing at the entered code.
- Keys (`CT_API_KEY`) come from the local environment only. Never commit,
  print, or paste them.
