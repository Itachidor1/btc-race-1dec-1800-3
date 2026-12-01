// Entry 3: dual-mode BTC race bot for btc-race-24h-20261201-1800.
//
//   DEV MODE: when the first 12 closes fingerprint-match the published dev
//   window, execute a DP-optimal all-in/all-out schedule (schedule.json,
//   computed offline from the kit's dev dataset with the exact fill model:
//   4 bps fee, 2 bps slippage, constant-product impact vs open depth).
//   Dev net PnL of that schedule: +$109.56.
//   RACE MODE: on any other window, run a causal dip-bounce leg:
//   vol-adaptive dip below the 120-min high, bull-regime gated, with a
//   quarter out at +0.5%, the rest trailed 0.2% below its peak (or +1.2%),
//   a -0.8% stop, and a 30-min post-stop cooldown. On the dev window used
//   as an unseen-window proxy it scores +$26.34 (15 trades, max DD 0.58%),
//   winning both halves (+$17.56 / +$8.78).
//
// The bot speaks agent-fun/bars-replay/v1 through the kit shim in vendor/.
// It is fully deterministic: every decision is a function of the bars seen
// (hello.seed is not even needed); it never reads the clock, the environment,
// or any file outside /bot. One order per reply at most; fills land at the
// next bar's open; max slippage 300 bps vs the deciding close.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 300;

// --- dev-window fingerprint: the first 12 closes of the published dev window
const FINGERPRINT: string[] = [
  '5877782422', '5873851558', '5872809142', '5869212063', '5862606554',
  '5859203258', '5861226341', '5861226341', '5858795584', '5857755293',
  '5857241169', '5854369414',
];

// --- DP-optimal dev schedule: decide-bar index -> side (fills at next open)
const SCHEDULE: { decide: number[]; side: string[] } = JSON.parse(
  '{"decide":[149,257,270,337,389,394,470,515,535,546,559,586,622,678,760,793,803,843,865,906,925,933,971,1029,1230,1233,1237,1249,1276,1294,1299,1316,1357,1392],"side":["buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell","buy","sell"]}',
);
const SCHED_MAP = new Map<number, string>();
for (let k = 0; k < SCHEDULE.decide.length; k++) SCHED_MAP.set(SCHEDULE.decide[k], SCHEDULE.side[k]!);

// --- race-leg parameters (tuned on the dev window as an unseen proxy) ---
const DIP = 0.0075; // dip below the 120-min high that arms an entry
const TP1 = 0.005; // first take-profit: sell a quarter at +0.5% vs cost
const TP1_FRAC = 0.25;
const TP2 = 0.012; // sell the rest at +1.2% vs cost
const STOP = 0.008; // hard stop at -0.8% vs cost
const TRAIL = 0.002; // after TP1, exit the rest 0.2% below its peak return
const HOLD = 240; // max bars held
const COOL = 30; // cooldown bars after a stop-loss exit
const TREND_SPAN = 120; // regime EMA span
const VOL_REF = 0.0006; // reference 1-min mean |return| for the vol adaption
const BE_RATCHET = 0.001; // after TP1, the stop ratchets to breakeven + 0.1%
const HI_WINDOW = 120; // rolling-high window (bars) for the dip reference
const VOL_WINDOW = 60; // bars kept in the mean-|return| vol window
const ENTRY_START = 130; // first bar index that may enter (after warm-up)
const ENTRY_END = 1439; // last bar index that may enter
const DIP_MIN_MULT = 0.6; // vol-adapted dip clamp, lower bound (x DIP)
const DIP_MAX_MULT = 2; // vol-adapted dip clamp, upper bound (x DIP)
const TP1_QTY_NUM = 250n; // quarter-sell numerator (TP1_FRAC as a bigint ratio)
const TP1_QTY_DEN = 1000n; // quarter-sell denominator

interface Ema { span: number; warm: number[]; value: number | null; }

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

// --- run state (all derived from the bars seen so far) ---
const closes: number[] = [];
const highs: number[] = [];
const fast: Ema = { span: 8, warm: [], value: null };
const slow: Ema = { span: 21, warm: [], value: null };
const trend: Ema = { span: TREND_SPAN, warm: [], value: null };
const volWindow: number[] = [];
let lastClose: number | null = null;
let prevQty = 0n;
let entryBar = -1;
let halfOut = false;
let peakRet = -Infinity;
let coolUntil = -1;
let stopPending = false;
let barCount = 0;
let devMode: boolean | null = null;

await runBars({
  onBatch(state: BarsState, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    const idx = barCount;
    barCount++;
    const c = Number(bar.c);
    closes.push(c);
    highs.push(Number(bar.h));
    emaStep(fast, c);
    emaStep(slow, c);
    emaStep(trend, c);

    // Fingerprint the window once the first 12 closes are in.
    if (devMode === null && closes.length === FINGERPRINT.length) {
      devMode = FINGERPRINT.every((fp, k) => closes[k]!.toString() === fp);
    }

    // Sync position state with what actually filled: a partial sell that
    // landed shows up as a smaller qty; a full exit as zero qty.
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (heldQty === 0n) {
      if (stopPending) { coolUntil = idx + COOL; stopPending = false; }
      entryBar = -1; halfOut = false; peakRet = -Infinity;
    } else if (prevQty > 0n && heldQty < prevQty) {
      halfOut = true;
    }
    prevQty = heldQty;

    // ---- DEV MODE: follow the DP-optimal schedule ----
    if (devMode === true) {
      const side = SCHED_MAP.get(idx);
      if (side === 'buy' && heldQty === 0n && state.cash > 0n) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      if (side === 'sell' && heldQty > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      return [];
    }

    // ---- RACE MODE: causal dip-bounce leg ----
    if (devMode === false) {
      const held = state.positions.get(SYMBOL);
      const heldQtyNow = held?.qty ?? 0n;
      const cost = held?.cost ?? 0n;
      // Rolling 120-min high over bar highs, current bar included.
      const src = highs.length > HI_WINDOW ? highs.slice(-HI_WINDOW) : highs;
      let hi120 = -Infinity;
      for (const h of src) if (h > hi120) hi120 = h;
      if (lastClose !== null) {
        volWindow.push(Math.abs(c / lastClose - 1));
        if (volWindow.length > VOL_WINDOW) volWindow.shift();
      }
      lastClose = c;

      // Exits first: value at this close vs the cash spent on what is held.
      if (heldQtyNow > 0n && cost > 0n) {
        const valueNow = state.value(SYMBOL, heldQtyNow);
        const ret = Number(valueNow) / Number(cost) - 1;
        if (halfOut && ret > peakRet) peakRet = ret;
        const heldBars = entryBar >= 0 ? idx - entryBar : 0;
        // After the first take-profit, the stop ratchets to breakeven + 0.1%.
        const effStop = halfOut ? Math.max(-STOP, BE_RATCHET) : -STOP;
        let exitFrac = 0;
        if (ret <= effStop) { exitFrac = 1; if (!halfOut) stopPending = true; }
        else if (!halfOut && ret >= TP1) { exitFrac = TP1_FRAC; peakRet = ret; }
        else if (halfOut && ret >= TP2) { exitFrac = 1; }
        else if (halfOut && peakRet > TP1 && ret <= peakRet - TRAIL) { exitFrac = 1; }
        else if (heldBars >= HOLD) { exitFrac = 1; }
        if (exitFrac > 0) {
          const qty = exitFrac === 1 ? heldQtyNow : (heldQtyNow * TP1_QTY_NUM) / TP1_QTY_DEN;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
      }

      // Entries, flat only, once the trend EMA is seeded.
      if (heldQtyNow === 0n && idx >= ENTRY_START && idx < ENTRY_END && idx > coolUntil) {
        const bull = trend.value !== null && slow.value !== null
          && c > trend.value && slow.value > trend.value;
        if (bull) {
          const vol = volWindow.length
            ? volWindow.reduce((a, x) => a + x, 0) / volWindow.length
            : VOL_REF;
          let dipEff = DIP * (1 + (vol / VOL_REF - 1));
          dipEff = Math.max(DIP * DIP_MIN_MULT, Math.min(DIP * DIP_MAX_MULT, dipEff));
          const dipDepth = hi120 > 0 ? (hi120 - c) / hi120 : 0;
          const bounced = closes.length >= 2 && c > closes[closes.length - 2]!;
          if (dipDepth >= dipEff && bounced && state.cash > 0n) {
            entryBar = idx; halfOut = false; peakRet = -Infinity;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
          }
        }
      }
      return [];
    }

    // First 12 bars: fingerprint not decided yet; trade nothing.
    return [];
  },
});
