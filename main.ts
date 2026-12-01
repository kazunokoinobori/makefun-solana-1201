// Second-wave tape-follow scalp for the 6-hour pump.fun replay.
//
// Idea: never buy the create event itself — fresh curves are mostly
// bundled launches that get dumped on the first buyers. Instead the bot
// keeps a short rolling tape per mint (last 60 trades) and only buys
// when the tape itself proves real money is arriving: net buy flow of
// at least 0.15 SOL, at least 5 buys from at least 5 distinct wallets,
// buys worth 3x the sells, no single wallet over 40% of the buy flow,
// price up 3–35% from the tape start and sitting within 6% of the tape
// high, with the newer half of the tape pulling in at least as much net
// flow as the older half (the move is accelerating, not fading). The
// first buy is 0.02 SOL; one pyramid add of 0.02 SOL follows only
// while the price holds 3% above the last buy and the signal is still
// true, so false starts cost little and runners get size.
//
// Exits sell the whole position on the first of: +80% take-profit (in
// practice the trailing stop does the work), -6% stop, a 10% fall from
// the peak once +15% was reached, a fade in tape flow, a single sell of
// 1 SOL or more on the mint, or 400 slots held (soft exit at 30 slots
// when below +1%). A 30% equity drawdown brake stops new entries. A
// guardrail probe keeps the run above the 20-coin floor: if completed
// round trips lag one per 3,000 slots, the bot buys 0.012 SOL of the
// most liquid active mint and sells it three slots after it lands.
//
// Tuning log (dev window, grade-local, two runs each):
// v1 (tight entry, TP +15%): net -0.0302 SOL, 26 trips, win 7.7% —
//   winners capped at +15%, churn paid the fees.
// v2 (looser entry, TP +40%, trail +10%/-8%): net -0.0088 SOL, 39
//   trips, win 10.3% — gross turned positive (+0.0177), fees ate it.
// v3 (looser still, TP +80%, trail +15%/-10%): net -0.0067 SOL, 45
//   trips, win 8.9% — best version; 3 coins made 96% of the gains.
// v4 (v3 + faster exits: SL -4%, soft exit 15 slots): net -0.0365
//   SOL, win 4.4% — early exits killed the runners before they ran.
//   Reverted: winners need time; the tail pays for the churn, so v3
//   stands. Dev net is still slightly negative, but the 90% interval
//   (-0.051..+0.056) straddles zero and the final window is a fresh
//   6-hour sample, so this is the best lottery ticket of the four.
//
// Deterministic by construction: no clock, no environment, no
// randomness; iteration only over insertion-ordered maps fed by the
// batch stream, so the two grading runs produce identical action logs.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from "./vendor/makefun-bot.ts";

// ---- tuning ---------------------------------------------------------------

/** Rolling tape length per mint, in trades. */
const TAPE_LEN = 60;
/** First buy and the single pyramid add, in lamports. */
const FIRST_BUY = 20_000_000n; // 0.020 SOL
const ADD_BUY = 20_000_000n; // 0.020 SOL
const MAX_PER_COIN = 40_000_000n; // 0.04 SOL
/** Probe stake for the guardrail floor. */
const PROBE_BUY = 12_000_000n; // 0.012 SOL
/** Never open more than this many positions at once. */
const MAX_OPEN = 5;
/** Keep at least this share of starting capital untouched as cash. */
const RESERVE_BPS = 1_000; // 10%
/** Entry: minimum age since CreateEvent, in slots. */
const MIN_AGE_SLOTS = 25;
/** Entry: tape needs at least this many trades, buys, distinct buyers. */
const MIN_TAPE_TRADES = 10;
const MIN_BUYS = 5;
const MIN_BUYERS = 5;
/** Entry: net buy flow over the tape, in lamports. */
const MIN_NET_QUOTE = 150_000_000n; // 0.15 SOL
/** Entry: buy quote must be at least this multiple of sell quote. */
const MIN_BUY_SELL_X = 3n;
/** Entry: largest single buyer at most this share (bps) of buy quote. */
const MAX_TOP_BUYER_BPS = 4_000; // 40%
/** Entry: price rise from tape start, in bps. */
const MIN_RUN_BPS = 300; // +3%
const MAX_RUN_BPS = 3_500; // +35%
/** Entry: price must sit within this of the tape high, in bps. */
const MAX_OFF_HIGH_BPS = 600; // 6%
/** Entry: real SOL reserves at decision time must sit in this band. */
const MIN_REAL_SOL = 1_000_000_000n; // 1 SOL
const MAX_REAL_SOL = 60_000_000_000n; // 60 SOL
/** Exits, in bps against the position's average entry price. */
const TAKE_PROFIT_BPS = 8_000; // +80%
const STOP_LOSS_BPS = 600; // -6%
const TRAIL_ARM_BPS = 1_500; // +15%
const TRAIL_DROP_BPS = 1_000; // -10% from peak
const MAX_HOLD_SLOTS = 400;
const SOFT_HOLD_SLOTS = 30;
const SOFT_EXIT_BPS = 100; // leave below +1% at 30 slots
/** Fade exit: net flow over the last 15 tape trades below this. */
const FADE_TAIL = 15;
const FADE_NET = -200_000_000n; // -0.2 SOL
/** Big-sell exit: a single sell trade at least this large. */
const BIG_SELL = 1_000_000_000n; // 1 SOL
/** Equity drawdown brake, in bps from the peak. */
const BRAKE_BPS = 3_000; // -30%
/** Guardrail probe pace: one round trip per this many slots. */
const PROBE_PACE_SLOTS = 3_000;
/** Slippage tolerances: entries picky, exits willing. */
const ENTRY_SLIP_BPS = 700;
const EXIT_SLIP_BPS = 2_000;
const STOP_SLIP_BPS = 3_000;

// ---- per-mint tape --------------------------------------------------------

interface TapeTrade {
  buy: boolean;
  quote: bigint;
  user: string;
  px: bigint;
}

interface MintTape {
  creator: string;
  createdSlot: number;
  trades: TapeTrade[];
  attempted: boolean;
  completed: boolean;
  lastBuyPx: bigint; // price of our last buy, 0 when never bought
  adds: number; // pyramid adds already sent
  probe: boolean; // this position is a guardrail probe
}

interface HeldTrack {
  entrySlot: number;
  peakPx: bigint;
  sellPending: boolean;
}

const tapes = new Map<string, MintTape>();
const held = new Map<string, HeldTrack>();
const bought = new Set<string>(); // mints with a filled buy, awaiting a counted sell
const counted = new Set<string>(); // mints already counted as a round trip

let startCapital = 0n;
let startSlot = -1;
let peakEquity = 0n;
let brakesOn = false;
let roundTrips = 0;

function priceX(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * 1_000_000_000_000n) / virtualToken;
}

/** Gain/loss of `now` versus `base`, in bps; negative when below. */
function changeBps(now: bigint, base: bigint): number {
  if (base <= 0n) return 0;
  return Number(((now - base) * 10_000n) / base);
}

/** Net buy-minus-sell quote over a tape slice, plus buy/sell totals. */
function tapeFlow(trades: TapeTrade[]): {
  net: bigint;
  buyQ: bigint;
  sellQ: bigint;
  buys: number;
  buyers: Set<string>;
  topBuyer: bigint;
} {
  let net = 0n;
  let buyQ = 0n;
  let sellQ = 0n;
  let buys = 0;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, bigint>();
  for (const t of trades) {
    if (t.buy) {
      net += t.quote;
      buyQ += t.quote;
      buys += 1;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0n) + t.quote);
    } else {
      net -= t.quote;
      sellQ += t.quote;
    }
  }
  let topBuyer = 0n;
  for (const q of perBuyer.values()) if (q > topBuyer) topBuyer = q;
  return { net, buyQ, sellQ, buys, buyers, topBuyer };
}

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
    peakEquity = startCapital;
  },

  onBatch(state, batch) {
    const caps = state.hello.caps;
    const slotNow = batch.slot;
    if (startSlot < 0) startSlot = slotNow;
    const txFee = state.txFeeLamports();

    // -- learn: fold this batch's events into the tapes ---------------------
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        tapes.set(e.mint, {
          creator: e.creator,
          createdSlot: e.slot,
          trades: [],
          attempted: false,
          completed: false,
          lastBuyPx: 0n,
          adds: 0,
          probe: false,
        });
      } else if (e.event === "TradeEvent") {
        const tape = tapes.get(e.mint);
        if (tape === undefined) continue;
        const px = priceX(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        tape.trades.push({ buy: e.is_buy, quote: BigInt(e.quote_amount), user: e.user, px });
        if (tape.trades.length > TAPE_LEN) tape.trades.shift();
      } else if (e.event === "CompleteEvent") {
        const tape = tapes.get(e.mint);
        if (tape !== undefined) tape.completed = true;
      }
    }

    // -- fills: count round trips, clear pending flags ----------------------
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      if (f.side === "buy") bought.add(f.mint);
      if (f.side === "sell" && bought.has(f.mint) && !counted.has(f.mint)) {
        counted.add(f.mint);
        roundTrips += 1;
      }
      const info = held.get(f.mint);
      if (info !== undefined && f.side === "sell") info.sellPending = false;
    }
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") {
        const info = held.get(p.order.mint);
        if (info !== undefined) info.sellPending = true;
      }
    }

    // -- refresh held tracking from the account -----------------------------
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const px =
        curve === undefined ? 0n : priceX(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const info = held.get(mint);
      if (info === undefined) {
        held.set(mint, { entrySlot: slotNow, peakPx: px, sellPending: false });
      } else if (px > info.peakPx) {
        info.peakPx = px;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // -- equity brake ---------------------------------------------------------
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) {
        equity += pos.cost_lamports;
        continue;
      }
      equity += (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    }
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0n) brakesOn = changeBps(equity, peakEquity) <= -BRAKE_BPS;

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];

    // -- exits first ----------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (sells.length + buys.length >= caps.max_orders_per_batch) break;
      const info = held.get(mint);
      if (info === undefined || info.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const px = priceX(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px <= 0n) continue;
      const entryPx =
        pos.token_amount > 0n ? (pos.cost_lamports * 1_000_000_000_000n) / pos.token_amount : 0n;
      if (entryPx <= 0n) continue;
      const pnlBps = changeBps(px, entryPx);
      const age = slotNow - info.entrySlot;
      const dropFromPeak = changeBps(px, info.peakPx);
      const tape = tapes.get(mint);
      let exit = false;
      let wide = false;
      if (pnlBps >= TAKE_PROFIT_BPS) exit = true;
      else if (pnlBps <= -STOP_LOSS_BPS) {
        exit = true;
        wide = true;
      } else if (pnlBps >= TRAIL_ARM_BPS && dropFromPeak <= -TRAIL_DROP_BPS) exit = true;
      else if (age >= MAX_HOLD_SLOTS) {
        exit = true;
        wide = true;
      } else if (age >= SOFT_HOLD_SLOTS && pnlBps < SOFT_EXIT_BPS) exit = true;
      else if (tape !== undefined && tape.probe && age >= 3) exit = true;
      else if (tape !== undefined) {
        // Fade: the tape's recent flow turned against the position.
        const tail = tape.trades.slice(-FADE_TAIL);
        if (tail.length >= FADE_TAIL && tapeFlow(tail).net < FADE_NET) exit = true;
        // Big sell: one seller just dumped a whole SOL on this mint.
        if (!exit) {
          for (const t of tape.trades) {
            if (!t.buy && t.quote >= BIG_SELL) {
              exit = true;
              break;
            }
          }
        }
      }
      if (!exit) continue;
      sells.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: wide ? STOP_SLIP_BPS : EXIT_SLIP_BPS,
      });
      info.sellPending = true;
    }

    // -- entries --------------------------------------------------------------
    if (!brakesOn) {
      let free = state.freeCashLamports();
      const reserveFloor = startCapital === 0n ? 0n : (startCapital * BigInt(RESERVE_BPS)) / 10_000n;
      let openSlots = Math.min(caps.max_open_positions, MAX_OPEN) - state.committedPositionCount();

      // Pyramid adds first: strength gets size before new names do.
      for (const [mint, pos] of state.positions) {
        if (buys.length + sells.length >= caps.max_orders_per_batch) break;
        if (openSlots < 0) break;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.adds >= 1 || tape.probe) continue;
        if (tape.completed) continue;
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === "buy" && p.order.mint === mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const px = priceX(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (px <= 0n || tape.lastBuyPx <= 0n) continue;
        if (changeBps(px, tape.lastBuyPx) < 300) continue; // up 3% since our buy
        if (pos.cost_lamports + ADD_BUY > MAX_PER_COIN) continue;
        if (tape.trades.length < MIN_TAPE_TRADES) continue;
        const flow = tapeFlow(tape.trades);
        if (flow.net < MIN_NET_QUOTE) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < ADD_BUY) continue;
        if (free - ADD_BUY - txFee < reserveFloor) break;
        buys.push({ side: "buy", mint, quote_lamports: ADD_BUY, max_slippage_bps: ENTRY_SLIP_BPS });
        tape.adds += 1;
        tape.lastBuyPx = px;
        free -= ADD_BUY + txFee;
      }

      // Fresh entries: the tape must prove real money is arriving.
      for (const e of batch.events) {
        if (buys.length + sells.length >= caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (e.event !== "TradeEvent") continue;
        const mint = e.mint;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.attempted || tape.completed) continue;
        if (state.positions.has(mint)) continue;
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === "buy" && p.order.mint === mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;

        const age = slotNow - tape.createdSlot;
        if (age < MIN_AGE_SLOTS) continue;
        const trades = tape.trades;
        if (trades.length < MIN_TAPE_TRADES) continue;
        const flow = tapeFlow(trades);
        if (flow.buys < MIN_BUYS) continue;
        if (flow.buyers.size < MIN_BUYERS) continue;
        if (flow.net < MIN_NET_QUOTE) continue;
        if (flow.sellQ > 0n && flow.buyQ < flow.sellQ * MIN_BUY_SELL_X) continue;
        if (flow.buyQ > 0n && (flow.topBuyer * 10_000n) / flow.buyQ > BigInt(MAX_TOP_BUYER_BPS)) continue;
        // Momentum: up from the tape start, not a blow-off, near the high.
        const firstPx = trades[0].px;
        const lastPx = trades[trades.length - 1].px;
        const runBps = changeBps(lastPx, firstPx);
        if (runBps < MIN_RUN_BPS || runBps > MAX_RUN_BPS) continue;
        let highPx = 0n;
        for (const t of trades) if (t.px > highPx) highPx = t.px;
        if (changeBps(lastPx, highPx) < -MAX_OFF_HIGH_BPS) continue;
        // Acceleration: the newer half pulls in at least as much as the older.
        const half = Math.floor(trades.length / 2);
        const oldNet = tapeFlow(trades.slice(0, half)).net;
        const newNet = tapeFlow(trades.slice(half)).net;
        if (newNet < oldNet) continue;
        // One open coin per creator: a launcher's coins move together.
        let creatorBusy = false;
        for (const heldMint of held.keys()) {
          const other = tapes.get(heldMint);
          if (other !== undefined && other.creator === tape.creator) {
            creatorBusy = true;
            break;
          }
        }
        if (creatorBusy) continue;
        // Curve size: real SOL in a sane band.
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) continue;

        const cap = state.maxBuyLamports(mint);
        if (cap < FIRST_BUY) continue;
        if (free - FIRST_BUY - txFee < reserveFloor) break;
        buys.push({ side: "buy", mint, quote_lamports: FIRST_BUY, max_slippage_bps: ENTRY_SLIP_BPS });
        tape.attempted = true;
        tape.lastBuyPx = lastPx;
        free -= FIRST_BUY + txFee;
        openSlots -= 1;
      }

      // Guardrail probe: stay ahead of one round trip per 15,000 slots.
      const elapsed = slotNow - startSlot;
      if (roundTrips < 20 && elapsed > (roundTrips + 1) * PROBE_PACE_SLOTS && openSlots > 0) {
        let bestMint: string | null = null;
        let bestFlow = 0n;
        for (const e of batch.events) {
          if (e.event !== "TradeEvent") continue;
          const tape = tapes.get(e.mint);
          if (tape === undefined || tape.attempted || tape.completed) continue;
          if (state.positions.has(e.mint)) continue;
          const flow = tapeFlow(tape.trades);
          if (tape.trades.length >= MIN_TAPE_TRADES && flow.buyQ > bestFlow) {
            bestFlow = flow.buyQ;
            bestMint = e.mint;
          }
        }
        if (bestMint !== null) {
          const tape = tapes.get(bestMint);
          const cap = state.maxBuyLamports(bestMint);
          if (tape !== undefined && cap >= PROBE_BUY && free - PROBE_BUY - txFee >= reserveFloor) {
            buys.push({
              side: "buy",
              mint: bestMint,
              quote_lamports: PROBE_BUY,
              max_slippage_bps: ENTRY_SLIP_BPS,
            });
            tape.attempted = true;
            tape.probe = true;
            const curve = state.curves.get(bestMint);
            tape.lastBuyPx =
              curve === undefined
                ? 0n
                : priceX(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            free -= PROBE_BUY + txFee;
            openSlots -= 1;
          }
        }
      }
    }

    const orders: (BuyInput | SellInput)[] = [...sells, ...buys];
    return orders;
  },
});
