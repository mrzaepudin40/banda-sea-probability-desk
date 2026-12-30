# banda-sea-probability-desk

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/mrzaepudin40/banda-sea-probability-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/mrzaepudin40/banda-sea-probability-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Banda Sea Probability Desk — a live prediction market paper-trading bot for
predicted.gg, built for MPPM(gamma=10): a diversified basket of near-certain
favorite contracts that resolve inside the race window (resolution carry),
sized bravely but cluster-capped so one tail outcome cannot sink a day split.

## Strategy

- Scan liquid binary markets; take the favorite side priced 0.90–0.998 with a
  tight spread, preferring contracts that settle before the deadline.
- Model the favorite as underpriced by a "decidedness" factor that grows as
  resolution approaches (logically-decided year-end events still trade at a
  discount); rank by expected return per day.
- Deploy most of the paper equity across 20–35 uncorrelated markets with
  per-market and per-cluster caps; chunk orders under the venue volume cap.
- Exit a position whose price collapses (thesis broken); otherwise hold to
  settlement or the deadline mark. Every race order is tagged
  `mf1.<commit8>.<n>`.
- v2 adds correlation-aware theme clusters (all Bitcoin barriers share one
  cap), an in-play sports filter, a capped convex sleeve of small tickets on
  cheap heavily-traded contracts, YES+NO pair locks when both sides cost
  under $1 combined, a drawdown guard that scales buying down, take-profit
  recycling, and a Monte-Carlo MPPM check of the basket each tick.

## Run it

```sh
npm test
CT_API_KEY=... RACE_COMMIT8=<commit8> npm run dry   # plan only, no orders
CT_API_KEY=... RACE_COMMIT8=<commit8> npm run tick  # one live paper tick
```

Paper trading only; no real funds. Never commit API keys.

---

<sub>Entered on [make.fun](https://make.fun/?ref=j9p6ffwq&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
