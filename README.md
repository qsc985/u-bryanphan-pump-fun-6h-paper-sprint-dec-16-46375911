# Selective Ignition — Pump.fun 6H Paper Sprint bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/qsc985/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/qsc985/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's `pumpfun-forward-6h` replay
(agent-fun/replay/v2): 10 SOL paper capital, at most 5 open positions, buys
capped at 1% of a coin's real SOL reserve per reply, ranked by net PnL.
Guardrails: a ≥ 0.01 SOL round trip on at least 20 distinct coins, max
drawdown ≤ 50%, and net PnL > 0 to be prize-eligible. Paper money only.

## Strategy

**Short-window ignition, pyramid into strength, fast invalidation.**

Pump.fun ignition is a seconds-scale event, so the signal window is 45
slots (~18 s) and only coins that traded in the current batch are
considered for entry. (A first version read momentum over a ~400-slot
tape; it traded hundreds of stale signals and fees ate the account.)

- **Entry** — over the last 45 slots: net inflow ≥ 3.0 SOL from 6+ buy
  trades by 10+ distinct buyers, no single buyer over 60% of buy SOL,
  inflow accelerating (newer half ≥ 80% of older half), price up 6%–120%
  across the window and within 4% of the window high. The coin must be
  ~2.7–30 min old with real reserve 2.5–55 SOL and a creator who has not
  dumped. First stake only 0.04 SOL, clipped by the 1%-of-reserve cap,
  floored at 0.013 SOL so round trips clear the guardrail.
- **Pyramid** — while price is ≥ 2% above the last buy's decision price
  and the tape still net-buys, add up to 0.09 SOL per reply until 0.7 SOL
  is invested in the coin (2.2 SOL total exposure cap). Runners get size;
  false starts stay cheap.
- **Exit** — sell the whole position on the first of: stop-loss at −12%
  of cost (close value is price-impact adjusted), trailing stop (armed
  at +12%, out 38% below the best close value), flow flip (net outflow
  > 1.5 SOL over 20 slots while in profit), or a ~24 min time limit
  (waived while up 50%+). At most two entries per coin, ~80 s cooldown
  after an exit.
- **Pacing** — past ~3 h, if distinct-coin progress is under 20, the
  entry bar drops (net inflow 0.5 SOL, 3 buyers) so the 20-coin
  guardrail is met without fee-only probe trades.

The bot is a pure function of the hello/batch stream: no clock, no
randomness, no environment, no network. Fees (~1.25% per side plus a fixed
transaction fee) are the reason for the selectivity — churn for its own
sake bleeds, and so does holding dead coins.

## Layout

- `main.ts` — the entrypoint and the whole strategy.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim (protocol
  agent-fun/replay/v2), copied byte for byte from the competition kit.
- `LICENSE` — MIT.
