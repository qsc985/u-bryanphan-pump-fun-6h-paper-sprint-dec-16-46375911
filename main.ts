// Pump.fun 6H paper sprint entry (agent-fun/replay/v2).
//
// Strategy: "short-window ignition, pyramid into strength, fast invalidation".
//
// The replay hands the bot 10 SOL of paper money, at most 5 open positions, and
// caps each reply's buys on one coin at 1% of that coin's real SOL reserve, so
// position size is earned by the curve growing, not chosen up front. Fees run
// about 1.25% a side plus a fixed transaction fee: churn bleeds, and so does
// holding dead coins. The guardrails demand a >= 0.01 SOL round trip on at
// least 20 distinct coins, max drawdown <= 50%, and net PnL > 0 to get paid.
//
// A first version of this bot read momentum over a ~400-slot tape and traded
// far too often on stale signals (hundreds of round trips, fees ate the
// account). Pump.fun ignition is a seconds-scale event, so the signal window
// here is 45 slots (~18 s) and only coins that traded in the current batch
// are even considered for entry:
//
// Entry (first buy on a coin) requires, over the last 45 slots:
//   - net inflow (buy SOL - sell SOL) of at least 3.0 SOL, from at least 6
//     buy trades by at least 10 distinct buyers, no single buyer over 60% of
//     buy SOL (not one wallet painting the tape);
//   - acceleration: net inflow in the newer half of the window is at least
//     80% of the older half's (the move is not already fading);
//   - price up 6%..120% across the window and within 4% of the window high
//     (ignition, not exhaustion, and not a bounce off a dump);
//   - the coin is 400..4500 slots old (~2.7..30 min: past the bundled-launch
//     dump phase, still young), real reserve 2.5..55 SOL, and the creator
//     has not sold more than 0.2 SOL in total.
// Candidates are ranked by net inflow plus buyer breadth; the first stake is
// only 0.04 SOL, clipped by the 1%-of-reserve cap and floored at 0.013 SOL
// so the round trip clears the 0.01 SOL guardrail. False starts stay cheap.
// (Local grading on the dev window drove the bar this high: looser settings
// traded 55-364 coins and lost 3.2-3.6 SOL to fees and stale momentum,
// while the kit's own pilot momentum baseline lost 9.5 SOL there.)
//
// Pyramid: while a held coin's price is at least 2% above the last buy's
// decision price and the 45-slot tape still net-buys, add up to 0.09 SOL per
// reply (reserve cap permitting) until 0.7 SOL is invested in the coin.
// Runners get real size; anything that stalls simply stops being added to.
// Total invested across positions is capped at 2.2 SOL as a drawdown guard.
//
// Exit (sell the whole position) on the first of:
//   - stop-loss: close value (price-impact adjusted, fees deducted) at or
//     below 88% of cost;
//   - trailing stop: once close value has reached +12% on cost, sell if it
//     falls 38% below its best close value (wide, so runners can breathe);
//   - flow flip: net outflow over the last 20 slots exceeds 1.5 SOL while
//     the position is still in profit — leave before the crowd does;
//   - time limit ~24 minutes, unless the position is up at least 50% (a
//     genuine runner is left to the trailing stop instead).
// A coin may be entered at most twice, with a ~80 s cooldown after an exit.
//
// Pacing: past ~3 hours, if completed round trips plus open positions are
// still under 20, the entry bar drops (net inflow 0.5 SOL, 3 buyers) so the
// 20-coin guardrail is met without probe trades that only pay fees.
//
// Deterministic: no clock, no randomness, no environment, no network; every
// decision is a pure function of the hello/batch stream and the orders this
// bot has already sent. Diagnostics, if any, go to stderr only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const CURVE_FEE = 0.0125; // ~1.25% a side

// --- sizing ---------------------------------------------------------------
const FIRST_STAKE = 40_000_000n; // 0.04 SOL opening stake
const ADD_STAKE = 90_000_000n; // 0.09 SOL per pyramid add
const MAX_INVESTED_PER_COIN = 700_000_000n; // 0.7 SOL total into one coin
const MAX_EXPOSURE = 2_200_000_000n; // 2.2 SOL invested across all positions
const MIN_BUY = 13_000_000n; // 0.013 SOL floor (guardrail round trip: 0.01)
const MIN_ADD = 25_000_000n; // smaller adds do not earn back their tx fee

// --- entry signal -----------------------------------------------------------
const WINDOW_SLOTS = 45; // ~18 s ignition window
const MIN_NET_SOL = 3.0; // net inflow over the window
const MIN_BUYS = 6;
const MIN_BUYERS = 10;
const MAX_WHALE_SHARE = 0.6;
const ACCEL = 0.8; // newer-half net >= 0.8 x older-half net
const MIN_WINDOW_UP = 1.06; // price vs window start
const MAX_WINDOW_UP = 2.2;
const NEAR_HIGH = 0.96; // price within 4% of window high
const MIN_AGE_SLOTS = 400; // ~2.7 min: past the bundled-launch dump phase
const MAX_AGE_SLOTS = 4_500; // ~30 min
const MIN_REAL_SOL = 2.5;
const MAX_REAL_SOL = 55;
const MAX_CREATOR_SOLD_SOL = 0.2;

// --- pyramid + exit rules ---------------------------------------------------
const ADD_STEP = 1.02; // add only 2% above the last buy's decision price
const STOP_LOSS = 0.88; // close value <= 88% of cost
const TRAIL_ARM = 1.12; // trailing stop arms at +12%
const TRAIL_DROP = 0.62; // sell 38% below the best close value once armed
const FLIP_WINDOW_SLOTS = 20;
const FLIP_NET_SOL = -1.5; // net outflow beyond this, in profit: out
const MAX_HOLD_SLOTS = 3_600; // ~24 min unless up 50%+
const HOLD_IF_UP = 1.5;
const MAX_ENTRIES_PER_COIN = 2;
const EXIT_COOLDOWN_SLOTS = 200; // ~80 s before re-entering the same coin

// --- pacing -----------------------------------------------------------------
const PACE_SLOTS = 27_000; // ~3 h in
const PACE_TARGET = 20;
const PACE_MIN_NET_SOL = 0.5;
const PACE_MIN_BUYERS = 3;

interface Trade {
  slot: number;
  user: string;
  buySol: number;
  sellSol: number;
  price: number; // virtual SOL per token after this trade
}

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  creatorSoldSol: number;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  invested: bigint; // SOL sent in buys for this position (fees included)
  lastBuyPrice: number;
  bestRatio: number; // best close value / cost ratio seen
  exitPending: boolean;
  buyPending: boolean;
  buyPendingAmount: bigint;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      creatorSoldSol: 0,
      trades: [],
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Net SOL flow (buys - sells) over the last `window` slots of a tape. */
function netFlow(t: Tape, slot: number, window: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (slot - tr.slot > window) break;
    net += tr.buySol - tr.sellSol;
  }
  return net;
}

interface Signal {
  ok: boolean;
  net: number;
  buyers: number;
}

/** The 45-slot ignition signal for one coin, evaluated at `slot`. */
function entrySignal(t: Tape, slot: number, minNet: number, minBuyers: number): Signal {
  const no: Signal = { ok: false, net: 0, buyers: 0 };
  const from = slot - WINDOW_SLOTS;
  const mid = slot - WINDOW_SLOTS / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = 0;
  let high = 0;
  let last = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price; // last price before the window opens
      continue;
    }
    if (startPrice === 0) startPrice = tr.price;
    const signed = tr.buySol - tr.sellSol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    buySol += tr.buySol;
    sellSol += tr.sellSol;
    if (tr.buySol > 0) {
      buys += 1;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.buySol);
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  const net = buySol - sellSol;
  if (buys < MIN_BUYS || byBuyer.size < minBuyers) return no;
  if (net < minNet) return no;
  if (netNew <= 0 || netNew < ACCEL * netOld) return no;
  if (startPrice <= 0 || last <= 0) return no;
  const up = last / startPrice;
  if (up < MIN_WINDOW_UP || up > MAX_WINDOW_UP) return no;
  if (last < high * NEAR_HIGH) return no;
  let whale = 0;
  for (const v of byBuyer.values()) if (v > whale) whale = v;
  if (buySol > 0 && whale / buySol > MAX_WHALE_SHARE) return no;
  return { ok: true, net, buyers: byBuyer.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tradedNow = new Set<string>();

    // Fold this batch's events into the per-coin tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSoldSol += sol;
        t.trades.push({
          slot: e.slot,
          user: e.user,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        tradedNow.add(e.mint);
      }
    }
    // Keep only the tape the signal windows can still read.
    for (const mint of tradedNow) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && slot - t.trades[cut]!.slot > WINDOW_SLOTS + 5) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    // Fold fills: a filled sell completes a round trip; a rejected/failed
    // exit is retried on a later batch; a buy that never filled frees the
    // coin and un-counts the entry.
    for (const f of batch.fills) {
      const h = held.get(f.mint);
      if (f.side === 'sell') {
        if (f.status === 'filled') {
          if (!f.client_id.startsWith('_')) roundTripped.add(f.mint);
          held.delete(f.mint);
          tapeOf(f.mint).lastExitSlot = slot;
        } else if (h !== undefined) {
          h.exitPending = false;
        }
      } else if (h !== undefined) {
        h.buyPending = false;
        if (f.status !== 'filled') {
          h.invested -= h.buyPendingAmount;
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            tapeOf(f.mint).entries -= 1;
          }
        }
        h.buyPendingAmount = 0n;
      }
    }

    // ---- exits on held positions ------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          entrySlot: slot,
          invested: pos.cost_lamports,
          lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          bestRatio: 1,
          exitPending: false,
          buyPending: false,
          buyPendingAmount: 0n,
        };
        held.set(mint, h);
      }
      if (h.exitPending || h.buyPending) continue;

      // Close value: selling the whole position moves the curve, so value it
      // at tokens * vq / (vt + tokens), net of curve fee and the tx fee.
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const closeLamports =
        ((tokens * vq) / (vt + tokens)) * (1 - CURVE_FEE) - Number(state.txFeeLamports());
      const ratio = pos.cost_lamports > 0n ? closeLamports / Number(pos.cost_lamports) : 1;
      if (ratio > h.bestRatio) h.bestRatio = ratio;
      const age = slot - h.entrySlot;

      const stopLoss = ratio <= STOP_LOSS;
      const trailing = h.bestRatio >= TRAIL_ARM && ratio <= h.bestRatio * TRAIL_DROP;
      const flipped = ratio > 1.0 && netFlow(tapeOf(mint), slot, FLIP_WINDOW_SLOTS) < FLIP_NET_SOL;
      const timedOut = age >= MAX_HOLD_SLOTS && ratio < HOLD_IF_UP;

      if (stopLoss || trailing || flipped || timedOut) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exitPending = true;
      }
    }

    // ---- pyramid adds and new entries --------------------------------------
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let exposure = 0n;
    for (const h of held.values()) exposure += h.invested;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    // Adds first: a proven runner outranks a fresh signal for the same SOL.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || curve === undefined || curve.complete) continue;
      if (h.exitPending || h.buyPending) continue;
      if (h.invested >= MAX_INVESTED_PER_COIN - MIN_ADD) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < h.lastBuyPrice * ADD_STEP) continue;
      if (netFlow(tapeOf(mint), slot, WINDOW_SLOTS) <= 0) continue;
      let want = ADD_STAKE;
      const roomInCoin = MAX_INVESTED_PER_COIN - h.invested;
      if (want > roomInCoin) want = roomInCoin;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < want ? cap : want;
      if (amount < MIN_ADD) continue;
      if (exposure + amount > MAX_EXPOSURE) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1_500 });
      h.invested += amount;
      h.lastBuyPrice = price;
      h.buyPending = true;
      h.buyPendingAmount = amount;
      exposure += amount;
      free -= amount + tx;
      void pos;
    }

    if (slotsFree > 0 && orders.length < maxOrders) {
      const behindPace = elapsed >= PACE_SLOTS && roundTripped.size + state.positions.size < PACE_TARGET;
      const minNet = behindPace ? PACE_MIN_NET_SOL : MIN_NET_SOL;
      const minBuyers = behindPace ? PACE_MIN_BUYERS : MIN_BUYERS;

      interface Candidate {
        mint: string;
        score: number;
        amount: bigint;
        price: number;
      }
      const candidates: Candidate[] = [];

      // Only coins that traded in this batch can have a fresh signal.
      for (const mint of tradedNow) {
        if (held.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.createdSlot === null) continue;
        const ageSlots = slot - t.createdSlot;
        if (ageSlots < MIN_AGE_SLOTS || ageSlots > MAX_AGE_SLOTS) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (slot - t.lastExitSlot < EXIT_COOLDOWN_SLOTS) continue;
        if (t.creatorSoldSol > MAX_CREATOR_SOLD_SOL) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const signal = entrySignal(t, slot, minNet, minBuyers);
        if (!signal.ok) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < FIRST_STAKE ? cap : FIRST_STAKE;
        if (amount < MIN_BUY) continue;
        const score = signal.net + Math.min(signal.buyers, 20) * 0.05;
        candidates.push({
          mint,
          score,
          amount,
          price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        });
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (exposure + c.amount > MAX_EXPOSURE) continue;
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: 1_500 });
        held.set(c.mint, {
          entrySlot: slot,
          invested: c.amount,
          lastBuyPrice: c.price,
          bestRatio: 1,
          exitPending: false,
          buyPending: true,
          buyPendingAmount: c.amount,
        });
        tapeOf(c.mint).entries += 1;
        exposure += c.amount;
        free -= c.amount + tx;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});
