// First-light scalp for the pump.fun bonding-curve replay.
//
// Idea: on pump.fun the edge lives in a coin's first seconds, not after it has
// already run. A fresh curve that is genuinely attracting buyers (several
// distinct wallets, net SOL flowing in, price pushing up but not yet vertical)
// tends to keep rising for a short while as more buyers pile in; a coin that
// is already old, or whose tape has gone quiet, mostly bleeds out. So this bot
// only ever buys young coins, in small size, and gets out fast: take profit,
// stop loss, trailing stop, a hard time limit, and an exit the moment the
// creator sells or the tape turns into net outflow.
//
// The 1%-of-real-reserve size cap is what sets the size: a buy can never be
// bigger than 1% of the curve's real SOL, so early buys are tiny by
// construction and the bot re-checks a coin while it is still young until the
// curve is liquid enough for a meaningful stake.
//
// Guardrail pacing keeps the run above the minimum bar (round trips of at
// least 0.01 SOL on at least 20 coins): while the bot's own fills or coins lag
// the pace set in block time, a second, relaxed entry tier opens at a small
// stake, so the minimum is met with real entries that still carry a signal,
// not blind probes.
//
// Deterministic by construction: no clock, no randomness, no environment; every
// decision is a pure function of the batches, and iteration is only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './shim.ts';

export interface Params {
  /** Youngest / oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Recent-flow window (slots) the entry signal reads. */
  flowWindow: number;
  /** Net buy SOL (buys minus sells) over the flow window. */
  minFlowSol: number;
  /** Buy trades in the flow window. */
  minBuys: number;
  /** Distinct buying wallets in the flow window. */
  minBuyers: number;
  /** Price now over price at the flow window's start, minus 1 (momentum confirmation). */
  minRise: number;
  /** Price now at least this share of the flow window's high. */
  nearHigh: number;
  /** Price now over the create price, minus 1, at most (skip coins that already ran). */
  maxRunup: number;
  /** Largest single wallet's share of the window's buy SOL, at most (a launch
   * dominated by one wallet is usually a bundle waiting to dump). 1 = off. */
  maxBuyerShare: number;
  /** The creator's own buys over the tape's life, at least this many SOL
   * (skin in the game). 0 = off. */
  minCreatorBuySol: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys and sells (bps); 10000 = fill whenever. */
  buySlipBps: number;
  sellSlipBps: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when net SOL over the fade window falls below minus this. */
  fadeWindow: number;
  fadeSol: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit at once when the creator sells while held. */
  exitOnCreatorSell: boolean;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most first buys per curve over the run. */
  maxEntries: number;
  /** Guardrail pacing targets (fills / coins) over the window in block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Relaxed-tier stake (SOL): small real entries used only while the run lags
   * its guardrail pace, so the minimum bar (round trips on 20 coins) is met
   * with trades that still carry a signal, not blind probes. */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 40,
  minRealSol: 0.5,
  maxRealSol: 120,
  flowWindow: 12,
  minFlowSol: 0.3,
  minBuys: 3,
  minBuyers: 5,
  minRise: 0.02,
  nearHigh: 0.9,
  maxRunup: 0.3,
  maxBuyerShare: 0.5,
  minCreatorBuySol: 0.5,
  stakeSol: 0.05,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  sellSlipBps: 10_000,
  takeProfit: 0.1,
  stopLoss: 0.06,
  trailArm: 0.1,
  trailDrop: 0.15,
  maxHold: 200,
  fadeWindow: 15,
  fadeSol: 0.5,
  staleSlots: 900,
  exitOnCreatorSell: true,
  cooldown: 300,
  maxEntries: 1,
  targetCoins: 30,
  targetFills: 0,
  paceSecs: 21_600,
  probeSol: 0.01,
};

const LAMPORTS = 1e9;
/** Curve fee on a sale (protocol 95 bps + creator 30 bps). */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  creatorSold: boolean;
  /** SOL the creator has bought over the tape's whole life (never trimmed). */
  creatorBuySol: number;
  trades: Tick[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  /** Slot of the last sell attempt (a rejected sell is retried only after a pause). */
  lastSellTry: number;
}
/** Most tokens of `tokens` whose sale the curve's real SOL can actually pay for.
 * A sale's quote is t*vq/(vt+t); it may not exceed the real reserve rq, so the
 * sellable tokens are rq*vt/(vq-rq) (with a small safety margin). Selling more
 * than that is refused outright (max_order_size), so an uncapped whole-position
 * sell on a drained curve just gets rejected batch after batch.
 * All reserve amounts here are in lamports (vq, vt, rq as the wire sends them). */
function sellableTokens(tokens: number, vq: number, vt: number, rqLamports: number): number {
  if (tokens <= 0 || vq <= 0 || vt <= 0 || rqLamports <= 0) return 0;
  const qMax = rqLamports * 0.98;
  if (vq <= qMax) return tokens;
  const maxT = (qMax * vt) / (vq - qMax);
  return Math.min(tokens, Math.floor(maxT));
}

/** SOL a sale of `tokens` actually returns after curve fees and the tx fee,
 * with the sale quote capped at what the real reserve can pay. */
function saleValue(tokens: number, vq: number, vt: number, rqLamports: number, txSol: number): number {
  if (tokens <= 0) return -txSol;
  const rawQ = (tokens * vq) / (vt + tokens);
  const q = Math.min(rawQ, rqLamports * 0.98);
  return (q / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Mints whose sell was refused as structurally unsellable (zero_amount or
   * max_order_size): never attempt another sell there; the harness closes the
   * position when the curve completes or the run flattens. */
  const dead = new Set<Pubkey>();
  /** Own order ids: buys b<n>, sells s<n>, so a rejected fill can be told apart. */
  let nextId = 1;
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flowWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, creatorSold: false, creatorBuySol: 0, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** One entry signal: the strict tier uses the params as given, the relaxed
   * tier (used only while the run lags its guardrail pace) loosens them. */
  interface SignalSpec {
    minBuys: number;
    minBuyers: number;
    minFlowSol: number;
    minRise: number;
    nearHigh: number;
    maxRunup: number;
    maxBuyerShare: number;
    minCreatorBuySol: number;
  }
  const strictSpec: SignalSpec = {
    minBuys: p.minBuys,
    minBuyers: p.minBuyers,
    minFlowSol: p.minFlowSol,
    minRise: p.minRise,
    nearHigh: p.nearHigh,
    maxRunup: p.maxRunup,
    maxBuyerShare: p.maxBuyerShare,
    minCreatorBuySol: p.minCreatorBuySol,
  };
  const relaxedSpec: SignalSpec = {
    minBuys: 3,
    minBuyers: 3,
    minFlowSol: 0.2,
    minRise: 0.02,
    nearHigh: 0.9,
    maxRunup: 0.5,
    maxBuyerShare: 0.7,
    minCreatorBuySol: 0,
  };

  /** The entry signal on a curve's tape at slot `now`, under spec `s`. */
  const entrySignal = (t: Tape, now: number, rqSol: number, s: SignalSpec): boolean => {
    if (rqSol < p.minRealSol || rqSol > p.maxRealSol) return false;
    if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) return false;
    if (t.creatorSold) return false;
    if (t.createPrice <= 0) return false;
    if (t.creatorBuySol < s.minCreatorBuySol) return false;
    const from = now - p.flowWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < s.minBuys || buyers.size < s.minBuyers) return false;
    if (buySol - sellSol < s.minFlowSol) return false;
    if (startPrice <= 0) return false;
    if (last / startPrice - 1 < s.minRise) return false;
    if (last < high * s.nearHigh) return false;
    if (last / t.createPrice - 1 > s.maxRunup) return false;
    if (s.maxBuyerShare < 1) {
      const byUser = new Map<string, number>();
      for (const tr of t.trades) {
        if (tr.slot <= from || !tr.buy) continue;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
      let top = 0;
      for (const v of byUser.values()) if (v > top) top = v;
      if (buySol > 0 && top > s.maxBuyerShare * buySol) return false;
    }
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        if (f.status === 'rejected' && f.client_id.startsWith('s') && (f.reason === 'zero_amount' || f.reason === 'max_order_size')) {
          dead.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          t.lastTradeSlot = e.slot;
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.creatorBuySol += sol;
            else t.creatorSold = true;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every held position is re-priced and sold on the first trigger.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExit = now;
            else tapeOf(mint).entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        if (dead.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqLamports = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
        const tokens = Number(pos.token_amount);
        const value = saleValue(tokens, vq, vt, rqLamports, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnCreatorSell && t.creatorSold) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        // A sell refused once is retried only after a pause, not every batch.
        if (now - h.lastSellTry < 10 && h.lastSellTry > 0) continue;
        if (orders.length >= cap) break;
        // Sell only what the real reserve can pay for; the rest stays held.
        // A sale worth less than two tx fees is dust: leave it, do not retry.
        const sellTokens = sellableTokens(tokens, vq, vt, rqLamports);
        if (sellTokens <= 0 || saleValue(sellTokens, vq, vt, rqLamports, tx) <= 2 * tx) continue;
        h.lastSellTry = now;
        orders.push({ side: 'sell', mint, token_amount: BigInt(sellTokens), max_slippage_bps: p.sellSlipBps, client_id: `s${nextId++}` });
        // If only part of the position could be sold, stay in the exit loop:
        // the remainder is re-priced next batch and sold when the curve refills.
        if (sellTokens < tokens) h.exiting = true;
      }

      // Entries, two tiers. Tier A: the strict signal at full stake. Tier B:
      // only while the run lags its guardrail pace, the relaxed signal at a
      // small stake, so the 20-coin minimum is met with real entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let behindPace = false;
      if (firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        behindPace = myCoins.size < Math.ceil(p.targetCoins * pace) || myFills < Math.ceil(p.targetFills * pace);
      }
      const tryEntries = (spec: SignalSpec, stake: number, minBuy: number): void => {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (slotsLeft <= 0) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || held.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!entrySignal(t, now, rqSol, spec)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, stake);
          if (amount > free - tx) amount = free - tx;
          if (amount < minBuy) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps, client_id: `b${nextId++}` });
          free -= amount + tx;
          held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false, lastSellTry: 0 });
          t.entries++;
          slotsLeft--;
        }
      };
      tryEntries(strictSpec, p.stakeSol, p.minBuySol);
      if (behindPace) tryEntries(relaxedSpec, p.probeSol, p.probeSol);
      return orders;
    },
  };
}
