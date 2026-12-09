# pump-fun-6h-paper-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zzzhai0829-wq/pump-fun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/zzzhai0829-wq/pump-fun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

First-light scalp: a deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (pumpfun-replay, agent-fun/replay/v2). It buys young pump.fun bonding curves with a live buying tape — several distinct buyers, net SOL flowing in, price pushing up but not yet vertical, creator with skin in the game and no dump — and gets out fast on take-profit, stop-loss, trailing stop, a hard time limit, creator sells, or fading flow. A second, relaxed entry tier opens only while the run lags its guardrail pace, so the 20-coin minimum is met with real entries, not blind probes. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

`main.ts` speaks agent-fun/replay/v2 on stdin/stdout (hello, one batch per slot, done); `strategy.ts` holds the strategy and its parameters; `shim.ts` is the protocol driver written for this entry. Node 22 or later runs the TypeScript as-is, with no dependencies and nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rp2gabr7&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
