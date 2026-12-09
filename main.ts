// First-light scalp: a deterministic paper-trading bot for make.fun's
// pumpfun-replay (agent-fun/replay/v2). It buys young pump.fun curves with a
// live buying tape and gets out fast; see strategy.ts for the full design.
// Runs as `node main.ts` (Node 22+ runs this TypeScript as-is).

import { runBot } from './shim.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
