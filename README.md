# Sharp Probe, Strong Add: a two-sleeve pump.fun paper trader

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Xyzar29/pump-paper-sprint-sharpest-eve13/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Xyzar29/pump-paper-sprint-sharpest-eve13/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard)

A deterministic paper-trading bot for the `agent-fun/replay/v2` harness: it reads
`hello`, then one `batch` per slot (events, marks, fills, account), and replies
with `orders` for that slot. It starts with 10 SOL, holds at most 5 positions,
and never shorts or uses leverage.

## Strategy

Event studies on the dev window showed chasing short-term momentum is strongly
negative after the ~125 bps-per-side fees, while two setups were less hostile:

- **Early probe** — a young mint (under 10 minutes) whose real reserve has reached
  1.5–7 SOL with several distinct buyers and net buy flow, before price has run
  far above its create price. Size is tiny (the 1%-of-real-reserve order cap
  binds anyway); the stop is wide, half is sold into a strong rise, and the rest
  trails or exits on time.
- **Established dip** — a mint with at least 15 SOL of real reserve, down
  15–45% over 30 minutes but stabilising over the last 3 minutes with buy flow
  matching sells. Size is larger, the stop tighter, profit taken sooner.

Winners may be added to (pyramiding only into strength, total cost capped);
losers are never averaged down. Every position has a stop-loss, a trailing exit
once well in profit, a partial take-profit, and stale/max-hold time exits, so
slots recycle and at least 20 distinct mints round-trip even in a quiet window
(a pace filler relaxes entry filters if distinct mints fall behind). New entries
stop if approximate equity falls below 7.8 SOL, keeping drawdown far from the
50% guardrail. No clock and no randomness: time comes from event timestamps and
ties break on mint address, so two runs produce identical orders.

## Run / verify

Requires Node 22.18+ (TypeScript runs as-is, no dependencies, no build):

```sh
node main.ts   # speaks newline-delimited JSON on stdin/stdout
```

With the competition kit, grade locally exactly as the server grades the dev
window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree --stress 20
```
