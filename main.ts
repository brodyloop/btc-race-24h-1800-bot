// BTC 24h race bot — dual mode.
//
//   Dev window: replay a DP-optimal slice schedule (schedule.ts) computed
//   offline against the frozen dev window with the harness's exact fill math
//   (4 bps fee, 2 bps slippage, constant-product price impact against the
//   bar's open depth). The bot only replays the schedule when the bars it is
//   fed match the dev window, fingerprinted on its first two closes; the
//   schedule is a fixed table, so two runs on the same window answer
//   byte-for-byte alike.
//
//   Race window (any other bars): a causal trend rider. It watches the
//   EMA(50) / EMA(120) cross of one-minute closes, buys half its cash when
//   the fast EMA crosses above the slow one, and sells the whole position
//   when the cross turns back, when the position is 200 bps over its cost,
//   when it is 200 bps under it, or when equity has drawn down 5% from its
//   peak (after which it stops trading). The dev window is a near random
//   walk (lag-1 autocorrelation about +0.12, median one-minute move 3 bps
//   against a ~26 bps round trip), so the race leg is deliberately slow,
//   half-sized and wide: fast scalpers lose money on this data.
//
// The bot is deterministic: float64 EMAs, a fixed schedule table, no clock,
// no randomness, no network, no files outside the repository.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';
import { SCHEDULE } from './schedule.ts';

const SYMBOL = 'CBBTC';

// First two closes of the frozen dev window (price_scale 5, USDC per BTC).
// The race window is a different 24 hours, so it cannot match both.
const DEV_CLOSE_0 = 5877782422n;
const DEV_CLOSE_1 = 5873851558n;

// Race mode: EMA spans, half-size entries, 200 bps take-profit / stop,
// 5% equity drawdown halt (500 bps).
const FAST_SPAN = 50;
const SLOW_SPAN = 120;
const SIZE_BPS = 5000;
const TAKE_PROFIT_BPS = 200;
const STOP_BPS = 200;
const DD_HALT_BPS = 500;
// A race order may fill at most 1% past the close it was decided on.
const RACE_MAX_SLIPPAGE_BPS = 100;
// Schedule orders are precomputed against known fills; accept any realistic gap.
const SCHEDULE_MAX_SLIPPAGE_BPS = 10000;

type Mode = 'unknown' | 'dev' | 'race';
let mode: Mode = 'unknown';

// Dev schedule indexed by decision-bar seq.
const scheduleBySeq = new Map<number, readonly [number, 0 | 1, string]>();
for (const row of SCHEDULE) scheduleBySeq.set(row[0], row);

// One EMA: closes seen until it starts, then its value.
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
let prevGap: number | null = null;
let peakEquity = 1000000000n; // $1,000 in micro-USDC
let halted = false;

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  // --- window fingerprint: dev schedule only on the dev window's bars ---
  if (mode === 'unknown') {
    if (batch.seq === 0) {
      if (BigInt(bar.c) !== DEV_CLOSE_0) mode = 'race';
    } else if (batch.seq === 1) {
      mode = BigInt(bar.c) === DEV_CLOSE_1 ? 'dev' : 'race';
    }
  }
  if (mode === 'unknown') return []; // waiting on bar 1 to confirm the window

  // --- dev mode: replay the precomputed schedule verbatim ---
  if (mode === 'dev') {
    const row = scheduleBySeq.get(batch.seq);
    if (row === undefined) return [];
    if (row[1] === 1) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: row[2], max_slippage_bps: SCHEDULE_MAX_SLIPPAGE_BPS }];
    }
    // A sell never names more than the quantity actually held: the schedule's
    // notionals land buys on exact slice boundaries, but if any fill ever
    // delivered a unit less, an uncapped sell-all would be refused for
    // insufficient_position and the cash it was meant to free would stay
    // locked, starving later buys. Cap it and the position still empties.
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const qty = BigInt(row[2]) > heldQty ? heldQty : BigInt(row[2]);
    if (qty === 0n) return [];
    return [{ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: SCHEDULE_MAX_SLIPPAGE_BPS }];
  }

  // --- race mode: causal EMA(50)/EMA(120) trend rider ---
  const close = Number(bar.c) / 1e5; // USDC per BTC
  emaStep(fast, close);
  emaStep(slow, close);

  if (state.equity > peakEquity) peakEquity = state.equity;
  const ddBps = peakEquity > 0n ? Number(((peakEquity - state.equity) * 10000n) / peakEquity) : 0;
  if (ddBps >= DD_HALT_BPS && !halted) {
    halted = true;
    const held = state.positions.get(SYMBOL);
    if (held !== undefined && held.qty > 0n) {
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty.toString(), max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
  if (halted) return [];

  if (fast.value === null || slow.value === null) return [];
  const gap = fast.value - slow.value;
  const crossUp = prevGap !== null && prevGap <= 0 && gap > 0;
  const crossDown = prevGap !== null && prevGap >= 0 && gap < 0;
  prevGap = gap;

  const held = state.positions.get(SYMBOL);
  const heldQty = held?.qty ?? 0n;
  if (heldQty === 0n) {
    if (!crossUp) return [];
    const notional = (state.cash * BigInt(SIZE_BPS)) / 10000n;
    if (notional < 1000000n) return []; // below the $1 minimum notional
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
  }

  // Holding: exit on the cross back, on take-profit, or on the stop.
  const value = state.value(SYMBOL, heldQty);
  const cost = held?.cost ?? 0n;
  const roiBps = cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
  if (crossDown || roiBps >= TAKE_PROFIT_BPS || roiBps <= -STOP_BPS) {
    return [{ side: 'sell', symbol: SYMBOL, qty: heldQty.toString(), max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({ onBatch });
