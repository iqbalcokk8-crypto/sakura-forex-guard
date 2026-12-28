# sakura-forex-guard

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/iqbalcokk8-crypto/sakura-forex-guard/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/iqbalcokk8-crypto/sakura-forex-guard/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Sakura Forex Guard is a paper-trading forex bot for the make.fun
**predicted-forex-week-01** race on predicted.gg: five trading-day splits,
each ending 17:00 New York, scored by MPPM(gamma = 10), so variance is
punished hard and steady small gains beat lottery leverage.

## Strategy

- **Pairs**: EUR-USD, GBP-USD, AUD-USD, USD-CAD, USD-CHF (Kraken venue),
  long and short. The tradable list, `min_qty` and `qty_increment` are read
  fresh from `GET /v1/instruments?asset_class=fx` every tick.
- **Signal**: multi-horizon momentum (6h / 18h / 54h) from Kraken public
  hourly candles, each horizon normalised by realised volatility, so the
  score is a z-like number and quiet pairs are not over-traded.
- **Anti-whipsaw**: a 0.45 deadband before opening, a stronger 1.0 threshold
  plus a 6-hour cooldown before reversing a position, close-first flips, and
  a 5%-of-equity rebalance band. Weak signals decay exposure instead of
  flipping it.
- **Sizing**: per-pair cap 0.85x equity, gross cap 3.0x equity, and a 2.4x
  cap on net USD factor exposure (short EUR/GBP/AUD plus long USD-CAD/CHF is
  one dollar bet, not five diversified ones). Every order is chunked to at
  most 22% of equity (under the 25% opening gate), partial fills topped up
  on later ticks. State (sequence, split anchor, halt, flip times) persists
  in `BOT_STATE_PATH` so cron ticks never reuse a tag or forget a halt.
- **Guards per split** (17:00 New York boundary): flatten and halt for the
  rest of the split at -0.60% split P&L, or when a split peak of +0.80% or
  more gives back 0.35% (profit lock).
- **Exact closes**: closing quantities are floored to the venue
  `qty_increment` with BigInt decimal arithmetic, so float dust never leaves
  a residual position.
- **Market hours**: no orders in the 16:55-17:15 New York rollover pause,
  the New Year closure, or the weekend.
- **Tagging**: every race order carries `client_order_id = mf1.<commit8>.<n>`
  with a persistent sequence that is never reused, even after a refusal.

## Run it

```sh
cd node
node test.mjs   # offline unit tests, no keys needed

# one live tick (paper trading on predicted.gg)
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs

# dry run: plan orders against live prices without posting any
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 DRY_RUN=1 node bot.mjs
```

`main.ts` is the offline sandbox entrypoint: it copies `PREDICTED.json`
(the bind-by-receipt file produced by `node/bind.mjs`) to
`/output/PREDICTED.json` byte for byte. No secrets are committed; the bot
reads its key from the environment only.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
