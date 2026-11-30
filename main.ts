// Patient Swing — BTC 24h race bot.
// Speaks agent-fun/bars-replay/v1 through the vendored shim (vendor/makefun-bars.ts).
//
// Strategy: sit in cash and wait for a deep dip. Enter only when the close has
// fallen at least 80 bps over the last 240 bars AND the current close ticks up
// off the previous one (reversal confirmation). Ride the position with a wide
// trailing stop (-120 bps off the peak since entry) and a hard stop (-150 bps
// vs the entry price). At most 3 dip entries, with a 120-batch cooldown after
// each exit. If no buy has ever filled after 1200 batches, a one-shot fallback
// buys 40% of cash while the close is at or above its 240-bar mean, purely so
// the entry participates; it is managed by the same exit rules.
//
// Fully deterministic: no clock, no randomness, no environment, no network.
// Diagnostics go to console.error only (stdout is the protocol wire).

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIPPAGE_BPS = 150;

const LOOKBACK = 240; // bars in the dip window / fallback mean
const DIP_BPS = -80; // entry needs a fall of at least 0.80% over the lookback
const STOP_BPS = -150; // hard stop vs entry price: -1.50%
const TRAIL_BPS = -120; // trailing stop vs peak since entry: -1.20%
const MAX_ENTRIES = 3; // dip entries per run
const COOLDOWN = 120; // batches to sit out after an exit
const FALLBACK_AT = 1200; // batches seen before the fallback may fire
const DIP_PERCENT = 80n; // % of cash per dip entry
const FALLBACK_PERCENT = 40n; // % of cash for the fallback entry

/** Change from `from` to `to`, in basis points. */
function bpsChange(from: number, to: number): number {
  return (to / from - 1) * 10_000;
}

/**
 * Average entry price (USDC per unit) implied by a position's cost basis.
 * cost is quote raw units (10^-quote_scale per USDC, fees included) and qty is
 * asset raw units (10^-qty_scale per unit), so cost/qty scaled by
 * 10^(qty_scale - quote_scale) is the USDC price paid per unit.
 */
function entryPrice(cost: bigint, qty: bigint, qtyScale: number, quoteScale: number): number {
  if (qty <= 0n) return 0;
  return (Number(cost) / Number(qty)) * 10 ** (qtyScale - quoteScale);
}

// --- strategy state (all derived from the bar stream; deterministic) ---
const closes: number[] = []; // one USDC close per CBBTC batch, in order
let windowSum = 0; // rolling sum of the last LOOKBACK closes (fallback mean)
let wasHolding = false; // position presence at the previous batch
let peak = 0; // highest close since the current position opened
let entriesUsed = 0; // dip entries that actually opened a position
let lastExitIdx = -1; // closes index of the batch where the last exit was seen
let everFilled = false; // any buy fill, ever
let fallbackUsed = false; // the one-shot fallback has been spent
let pendingId: string | null = null; // client_id of a buy awaiting its fill report
let pendingKind: 'dip' | 'fallback' | null = null; // what that pending buy is
let pendingAge = 0; // batches since the pending buy was sent
let orderSeq = 0; // deterministic client_id counter

function nextId(): string {
  orderSeq += 1;
  return `ps${orderSeq}`;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no CBBTC bar: nothing to learn or do

    const sym = state.symbols.get(SYMBOL) ?? state.hello.symbols[0];
    if (sym === undefined) return [];
    const close = Number(BigInt(bar.c)) / 10 ** sym.price_scale;
    closes.push(close);
    const idx = closes.length - 1;
    windowSum += close;
    if (closes.length > LOOKBACK) windowSum -= closes[idx - LOOKBACK] ?? 0;

    // --- reconcile the pending buy with this batch's fill reports ---
    if (pendingId !== null) {
      const fill = batch.fills.find((f) => f.client_id === pendingId);
      if (fill !== undefined) {
        if (fill.status === 'rejected') {
          // Nothing was bought: free the slot. A rejected fallback was never
          // really spent, so it may fire again while its conditions hold.
          if (pendingKind === 'fallback') fallbackUsed = false;
          pendingKind = null;
        }
        pendingId = null;
        pendingAge = 0;
      } else {
        pendingAge += 1;
        if (pendingAge >= 3) {
          // Fill reports arrive one batch after the order; three silent
          // batches means the report is never coming. Free the slot rather
          // than stall the bot for the rest of the race.
          if (pendingKind === 'fallback') fallbackUsed = false;
          pendingId = null;
          pendingKind = null;
          pendingAge = 0;
        }
      }
    }
    for (const f of batch.fills) {
      if (f.symbol === SYMBOL && f.side === 'buy' && f.status === 'filled') everFilled = true;
    }

    // --- position lifecycle transitions ---
    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const holding = qty > 0n;

    if (holding && !wasHolding) {
      // A position just opened: the pending buy (if any) is what opened it.
      peak = close;
      if (pendingKind === 'dip') entriesUsed += 1;
      if (pendingKind === 'fallback') fallbackUsed = true;
      pendingKind = null;
      everFilled = true;
    }
    if (!holding && wasHolding) {
      lastExitIdx = idx;
      peak = 0;
    }
    wasHolding = holding;

    if (state.warmingUp) return []; // warm-up bars only build history

    // --- exit: hard stop vs entry, or trailing stop vs the peak ---
    if (holding && pos !== undefined) {
      if (close > peak) peak = close;
      const entry = entryPrice(pos.cost, pos.qty, sym.qty_scale, state.hello.capital.quote_scale);
      if (entry > 0 && (bpsChange(entry, close) <= STOP_BPS || bpsChange(peak, close) <= TRAIL_BPS)) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIPPAGE_BPS, client_id: nextId() };
        return [sell];
      }
      return [];
    }

    // --- flat: entries only when no buy is already in flight ---
    if (pendingId !== null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Dip entry: deep fall over the lookback, confirmed by an uptick.
    if (entriesUsed < MAX_ENTRIES && closes.length > LOOKBACK) {
      const cooledDown = lastExitIdx < 0 || idx - lastExitIdx >= COOLDOWN;
      const past = closes[idx - LOOKBACK];
      const prev = closes[idx - 1];
      if (cooledDown && past !== undefined && prev !== undefined && past > 0
        && bpsChange(past, close) <= DIP_BPS && close > prev) {
        const notional = (state.cash * DIP_PERCENT) / 100n;
        if (notional > 0n && notional >= minNotional) {
          pendingId = nextId();
          pendingKind = 'dip';
          pendingAge = 0;
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS, client_id: pendingId };
          return [buy];
        }
      }
    }

    // Fallback: nothing has ever filled late in the race — participate once,
    // but only at or above the 240-bar mean (never catch a falling knife).
    if (!everFilled && !fallbackUsed && closes.length >= FALLBACK_AT) {
      const mean = windowSum / LOOKBACK;
      if (close >= mean) {
        const notional = (state.cash * FALLBACK_PERCENT) / 100n;
        if (notional > 0n && notional >= minNotional) {
          fallbackUsed = true;
          pendingId = nextId();
          pendingKind = 'fallback';
          pendingAge = 0;
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS, client_id: pendingId };
          return [buy];
        }
      }
    }

    return [];
  },
});
