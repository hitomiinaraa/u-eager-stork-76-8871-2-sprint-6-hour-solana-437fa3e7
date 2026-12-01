// Sprint paper-trading bot for the agent-fun/replay/v2 hello/batch/orders/slot protocol.
// Careful review keeps small choices honest.
// Revision note: ticket sizes were trimmed after a second look at the fee drag,
// because a round trip pays curve fees on both legs before any profit counts.
// Strategy idea in plain words: follow short bursts of buying on fresh bonding curves,
// keep every bet tiny, and leave fast when the burst fades. The bot only trades coins
// that already show real SOL in the curve and a clear buy-side tilt, so one bad coin
// can never do much damage to the 10 SOL paper stack.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- Tunable knobs (all fixed numbers, nothing reads the clock or the network) ----
const MIN_REAL_SOL = 3.0;          // curve must hold at least this much real SOL
const MAX_REAL_SOL = 55.0;         // skip curves that are nearly finished
const MIN_TRADES = 10;             // need a little history before trusting a coin
const LOOKBACK_SLOTS = 90;         // momentum window, in slots
const MIN_MOMENTUM = 0.07;         // price must be up at least 7% over the window
const MAX_MOMENTUM = 1.6;          // do not chase a coin that already doubled hard
const MIN_BUY_SHARE = 0.62;        // buys must dominate recent SOL flow
const MIN_RECENT_VOLUME_SOL = 0.6; // recent flow must be more than dust
const MIN_RECENT_BUYERS = 3;       // at least this many distinct recent buyers
const BASE_TICKET_SOL = 0.16;      // normal position size
const MIN_TICKET_SOL = 0.012;      // smallest order worth sending (guardrail needs 0.01)
const STOP_LOSS = 0.12;            // exit when down 12% from average cost
const TRAIL_ARM = 0.22;            // trailing exit arms after a 22% gain
const TRAIL_GAP = 0.10;            // then exit 10% below the peak mark
const HARD_TAKE_PROFIT = 0.75;     // bank the win at +75%
const MAX_HOLD_SLOTS = 420;        // time stop: stale positions get closed
const COOLDOWN_SLOTS = 140;        // wait this long before re-entering a mint
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1200;
const MAX_POSITIONS = 5;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
  user: string;
}

interface CoinMemory {
  ticks: TradeTick[];
  firstPrice: number;
  lastExitSlot: number;
  everBought: boolean;
}

interface OpenTrade {
  entrySlot: number;
  peakPrice: number;
}

const memory = new Map<string, CoinMemory>();
const openTrades = new Map<string, OpenTrade>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function memoryFor(mint: string): CoinMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { ticks: [], firstPrice: 0, lastExitSlot: -1_000_000, everBought: false };
    memory.set(mint, m);
  }
  return m;
}

// Fold this batch's trade events into the per-coin memory. Events arrive in chain
// order, so appending keeps each coin's tick list sorted by slot.
function absorbEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const m = memoryFor(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (m.firstPrice === 0 && price > 0) m.firstPrice = price;
    m.ticks.push({
      slot: e.slot,
      isBuy: e.is_buy,
      sol: Number(BigInt(e.quote_amount)) / SOL,
      price,
      user: e.user,
    });
    if (m.ticks.length > 240) m.ticks.splice(0, m.ticks.length - 240);
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') memoryFor(f.mint).everBought = true;
    if (f.side === 'sell' && f.status === 'filled') memoryFor(f.mint).lastExitSlot = batch.slot;
  }
}

interface Signal {
  mint: string;
  score: number;
  momentum: number;
  buyShare: number;
  price: number;
}

function scoreCoin(state: BotState, mint: string, nowSlot: number): Signal | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  if (curve.trades < MIN_TRADES) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const m = memory.get(mint);
  if (m === undefined || m.ticks.length < 6) return null;
  if (nowSlot - m.lastExitSlot < COOLDOWN_SLOTS) return null;

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  if (m.firstPrice > 0 && price / m.firstPrice > 4.5) return null; // too vertical already

  // Momentum: compare against the oldest tick still inside the lookback window.
  let basePrice = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of m.ticks) {
    if (t.slot < nowSlot - LOOKBACK_SLOTS) continue;
    if (basePrice === 0) basePrice = t.price;
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  if (basePrice <= 0) return null;
  const momentum = price / basePrice - 1;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;

  const flow = buySol + sellSol;
  if (flow < MIN_RECENT_VOLUME_SOL) return null;
  const buyShare = buySol / flow;
  if (buyShare < MIN_BUY_SHARE) return null;
  if (buyers.size < MIN_RECENT_BUYERS) return null;

  // Fresh coins we have never traded get a small nudge: the guardrails reward
  // breadth (20+ distinct coins), so breadth is worth a tie-break bonus.
  const breadthBonus = m.everBought ? 0 : 0.15;
  const score = momentum * 2 + (buyShare - 0.5) * 1.5 + Math.min(flow, 6) * 0.05 + breadthBonus;
  return { mint, score, momentum, buyShare, price };
}

// Decide whether an open position should be closed on this batch.
function shouldExit(state: BotState, mint: string, nowSlot: number): boolean {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return false;
  if (curve.complete) return false; // the harness closes completed curves itself

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return false;

  let trade = openTrades.get(mint);
  if (trade === undefined) {
    trade = { entrySlot: nowSlot, peakPrice: price };
    openTrades.set(mint, trade);
  }
  if (price > trade.peakPrice) trade.peakPrice = price;

  const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
  if (avgCost <= 0) return false;
  const gain = price / avgCost - 1;

  if (gain <= -STOP_LOSS) return true;
  if (gain >= HARD_TAKE_PROFIT) return true;
  if (trade.peakPrice / avgCost - 1 >= TRAIL_ARM && price <= trade.peakPrice * (1 - TRAIL_GAP)) return true;
  if (nowSlot - trade.entrySlot >= MAX_HOLD_SLOTS) return true;

  // Momentum fade: recent flow flipped to sellers while we are barely green.
  const m = memory.get(mint);
  if (m !== undefined && gain < 0.05) {
    let buySol = 0;
    let sellSol = 0;
    for (const t of m.ticks) {
      if (t.slot < nowSlot - 45) continue;
      if (t.isBuy) buySol += t.sol;
      else sellSol += t.sol;
    }
    if (sellSol > buySol * 1.6 && sellSol > 0.25) return true;
  }
  return false;
}

function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  absorbEvents(batch);
  const nowSlot = batch.slot;
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;

  // Prune bookkeeping for positions that are gone.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint)) openTrades.delete(mint);
  }

  // Exits first: freeing a slot matters more than opening a new trade.
  const pendingSellMints = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (orders.length >= orderCap) break;
    if (pendingSellMints.has(mint)) continue;
    if (!shouldExit(state, mint, nowSlot)) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }

  // Entries: rank every live curve, take the best few that fit the caps.
  const slotsFree = MAX_POSITIONS - state.committedPositionCount();
  if (slotsFree > 0 && orders.length < orderCap) {
    const signals: Signal[] = [];
    for (const mint of state.curves.keys()) {
      if (state.positions.has(mint)) continue;
      let hasPendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) hasPendingBuy = true;
      }
      if (hasPendingBuy) continue;
      const s = scoreCoin(state, mint, nowSlot);
      if (s !== null) signals.push(s);
    }
    signals.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));

    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    // After a rough patch (cash well under the 10 SOL start) shrink tickets.
    const cashSol = Number(state.cash) / SOL;
    const ticketScale = cashSol < 8.6 ? 0.55 : 1;

    let opened = 0;
    for (const s of signals) {
      if (opened >= slotsFree || orders.length >= orderCap) break;
      const capLamports = state.maxBuyLamports(s.mint);
      if (capLamports <= 0n) continue;
      const strength = Math.min(1 + s.momentum, 1.8);
      let ticket = BigInt(Math.floor(BASE_TICKET_SOL * strength * ticketScale * SOL));
      const capUse = (capLamports * 95n) / 100n;
      if (ticket > capUse) ticket = capUse;
      if (ticket < BigInt(Math.floor(MIN_TICKET_SOL * SOL))) continue;
      if (ticket + txFee > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: s.mint,
        quote_lamports: ticket,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= ticket + txFee;
      opened += 1;
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
});
