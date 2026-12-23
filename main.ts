// Deterministic hourly Solana paper-trading bot for
// u-anhtan7d123-hourly-solana-trading-3554cf3e (solana-bars-1h).
//
// Strategy: Z-Score Mean Reversion with Stabilization Filter & Trailing Peak Stop.
// Computes per-symbol rolling SMA(20), StdDev(20), and z-score over closes only
// (no clock, no randomness, no environment reads). Deepest oversold symbols
// are prioritized first when allocating available slots/cash.
//   Entry: z <= -1.9 (with stabilization) OR z <= -2.4, rel vol >= 0.2%.
//   Exit:  z >= 0.6 (let bounce run slightly past SMA(20)), trailing stop
//          (after +6% peak, -2.5% pullback), hard TP (+14%), or hard SL (-7%).
// Fourth pass: restored Draft 1's winning entry (+108.61 USDC, 61.1% win rate)
// after pass 3 showed z_exit=0.0 exited too early (35.3% win rate), and raised
// z_exit to 0.6 to test holding rebounds slightly longer to overcome fees.
import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const WINDOW = 20;
const Z_ENTRY = -1.9;
const Z_CAPITULATION = -2.4;
const Z_EXIT = 0.6;
const MIN_REL_STD = 0.002;
const HARD_TP_PCT = 0.14;
const HARD_SL_PCT = -0.07;
const TRAIL_ARM_PCT = 0.06;
const TRAIL_DROP_PCT = 0.025;
const SLIPPAGE_BPS = 100;

interface Series {
  closes: number[];
  peakValue: number;
}

const seriesMap = new Map<string, Series>();

function pushBar(bar: Bar): void {
  let s = seriesMap.get(bar.symbol);
  if (!s) {
    s = { closes: [], peakValue: 0 };
    seriesMap.set(bar.symbol, s);
  }
  s.closes.push(Number(bar.c));
}

function stats(s: Series): { close: number; prev: number; sma: number; relStd: number; z: number } | null {
  if (s.closes.length < WINDOW) return null;
  const close = s.closes[s.closes.length - 1];
  const prev = s.closes[s.closes.length - 2];
  let sum = 0;
  const start = s.closes.length - WINDOW;
  for (let i = start; i < s.closes.length; i++) sum += s.closes[i];
  const sma = sum / WINDOW;
  if (sma <= 0) return null;
  let sq = 0;
  for (let i = start; i < s.closes.length; i++) {
    const d = s.closes[i] - sma;
    sq += d * d;
  }
  const std = Math.sqrt(sq / WINDOW);
  const relStd = std / sma;
  if (relStd < MIN_REL_STD) return null;
  return { close, prev, sma, relStd, z: (close - sma) / std };
}

function shouldExit(state: BarsState, symbol: string, qty: bigint, cost: bigint): boolean {
  const s = seriesMap.get(symbol);
  if (!s) return false;
  const curVal = Number(state.value(symbol, qty));
  const entryCost = Number(cost);
  if (entryCost <= 0) return false;
  if (curVal > s.peakValue) s.peakValue = curVal;

  const ret = (curVal - entryCost) / entryCost;
  const peakRet = (s.peakValue - entryCost) / entryCost;
  const drawdownFromPeak = s.peakValue > 0 ? (s.peakValue - curVal) / s.peakValue : 0;

  if (ret <= HARD_SL_PCT) return true;
  if (ret >= HARD_TP_PCT) return true;
  if (peakRet >= TRAIL_ARM_PCT && drawdownFromPeak >= TRAIL_DROP_PCT) return true;

  const st = stats(s);
  if (st && st.z >= Z_EXIT) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    const updated = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar);
      updated.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const candidates: { symbol: string; z: number }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!updated.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const s = seriesMap.get(symbol);
      if (held) {
        if (shouldExit(state, symbol, held.qty, held.cost)) {
          sells.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          if (s) s.peakValue = 0;
        }
        continue;
      }
      if (!s) continue;
      const st = stats(s);
      if (!st) continue;
      const stabilized = st.close >= st.prev * 0.995;
      if (st.z <= Z_CAPITULATION || (st.z <= Z_ENTRY && stabilized)) {
        candidates.push({ symbol, z: st.z });
      }
    }

    candidates.sort((a, b) => a.z - b.z || a.symbol.localeCompare(b.symbol));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const maxSlots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const slotBudget = state.equity / BigInt(maxSlots);
    const maxWeightBudget = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const minNotional = BigInt(fees.min_notional_quote_units);

    let openRoom = maxSlots - state.positions.size;
    let cash = state.cash;

    for (const { symbol } of candidates) {
      if (openRoom <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let budget = slotBudget < maxWeightBudget ? slotBudget : maxWeightBudget;
      const room = state.weightRoom(symbol);
      if (room < budget) budget = room;
      if (cash < budget) budget = cash;
      if (budget <= 0n || budget < minNotional) continue;

      const s = seriesMap.get(symbol);
      if (s) s.peakValue = Number(budget);
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: budget,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= budget;
      openRoom--;
    }

    return orders;
  },
});
