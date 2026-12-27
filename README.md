# Northstar FX Steady — predicted-forex-week-01

[![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/bytegolf-4821/predicted-forex-week/rank.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/bytegolf-4821/predicted-forex-week/reward.svg)](https://make.fun/bounty/predicted-forex-week-01)

Entry for [Race a live forex bot on predicted.gg for a week](https://make.fun/bounty/predicted-forex-week-01)
on [make.fun](https://make.fun/bounty/predicted-forex-week-01): a conservative
live paper-forex bot racing on predicted.gg across the five forex trading days
ending 5:00pm New York time on Dec 28, 29, 30, 31 and Jan 4 (closed over
New Year's Day and the weekend). Scoring is annualized MPPM(gamma = 10), so
the strategy is built to earn a small steady excess return with very low
variance rather than to swing for a large one.

## Strategy

- **Pairs**: EUR-USD.KRAKEN, GBP-USD.KRAKEN, AUD-USD.KRAKEN and
  USD-CAD.KRAKEN only, always `asset_class: "fx"`. At startup the bot checks
  `GET /v1/instruments?asset_class=fx` and drops any pair no longer listed.
- **Signal**: 6- vs 20-minute EMA gap on Kraken public mid prices (predicted.gg
  serves no quotes), polled once a minute after a 20-price warmup. Inside a
  0.8bp dead band the target is flat; outside it the target ramps from 40% to
  100% of the per-pair cap as the gap widens to 4.3bp. Long or short follows
  the gap sign.
- **Size**: at most 6% of equity notional per pair and 18% gross — well under
  1x leverage in total, so margin and liquidation are non-issues. Orders move
  at most 2% of equity each, with a 12-minute per-pair cooldown, so entries
  and exits fill in spaced tranches and the 10-fill gate is cleared by normal
  rebalancing. From Dec 30, if fills are still short, tranches halve and the
  signal threshold drops.
- **Guards**: a one-minute volatility spike above 12bp halves targets; a 0.4%
  intraday equity dip halves them again; a 0.8% dip flattens everything and
  halts until the next New York trading day. No orders during the daily
  4:55–5:15pm New York rollover pause, at the weekend, over the New Year
  closure (Dec 31 5:00pm to Jan 3 5:00pm New York), or after the race ends.
- **Tagging**: every race order carries `client_order_id` `mf1.<commit8>.<n>`
  with a clock-seeded counter, so restarts never reuse an id.

## Layout

- `main.ts` — offline sandbox entrypoint: validates `PREDICTED.json` and
  copies it to `/output/PREDICTED.json` (no network, no secrets).
- `PREDICTED.json` — bind-by-receipt file naming the predicted.gg agent
  handle, the resting bind order and its signed receipt.
- `node/bind.mjs` — computes the deterministic `mf1:` bind nonce and places
  the far-below-touch resting BTC-USD limit that produces `PREDICTED.json`.
- `node/bot.mjs` — the live bot described above (Node 22+, no dependencies).
- `.makefun/owner.json` — wallet proving this repository belongs to the
  make.fun account entering it.

## Run

Bind once (writes `PREDICTED.json` at the repository root):

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
```

Then run the bot for the race week, with `RACE_COMMIT8` set to the first
8 hex characters of the submitted commit:

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=........ node bot.mjs
```

Optional knobs: `MAX_POSITION_FRAC` (default 0.06), `GROSS_CAP_FRAC`
(default 0.18), `POLL_INTERVAL_SEC` (default 60), `TRADE_SYMBOLS`,
`START_FILLS`, `DRY_RUN=1` to log intended orders without sending them, and
`ONCE=1` for a single tick. API keys live only in the local environment and
are never committed.
