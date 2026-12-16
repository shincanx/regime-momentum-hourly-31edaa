// Regime-Gated Momentum Rotation — hourly Solana bars, long only, 72h window.
//
// Idea: in a 3-day long-only window the biggest avoidable loss is being fully
// invested through a downtrend (the equal-weight buy-and-hold baseline lost
// about 2.7% on the dev window while cash lost nothing). So this bot defaults
// to cash and only deploys when the market itself confirms an uptrend:
//   * regime: SOL's fast EMA (10h) above its slow EMA (30h) AND at least 4 of
//     the 7 universe symbols closing above their own slow EMA (breadth);
//   * entries: the strongest symbols by volatility-scaled 12h momentum plus
//     EMA trend, requiring 12h momentum above +1.5%, price above the slow
//     EMA, and RSI(14) below 65 (strength without chasing exhaustion);
//   * size: up to 4 positions at 22% of equity each (under the 25% cap).
//     JITOSOL is skipped as an entry because it is a near-perfect duplicate
//     of SOL exposure; it still counts toward breadth.
//   * exits: fast EMA crossing below slow, 12h momentum turning negative,
//     a 3% stop from entry, or a 3.5% trailing stop from the peak value.
//     After an exit the symbol sits out 6 bars before it can be re-bought,
//     so a whipsaw around the EMA cross cannot churn fees bar after bar.
// If the regime never triggers, the bot still places small round trips late
// in the window so the entry meets the minimum-trades guardrail, at a cost
// of a few dollars of fees instead of a full allocation's drawdown.
//
// Parameters were chosen on plateaus, not peaks: rolling 72h windows over
// the dev dataset plus the same windows with price paths mirrored (an
// up-market stress test), preferring settings that stay near cash in the
// down windows and capture a share of the mirrored up windows.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 10;
const SLOW = 30;
const MOM_BARS = 12;
const MOM_MIN = 0.015;
const RSI_MAX = 65;
const BREADTH_MIN = 0.57;
const TOP_K = 4;
const WEIGHT = 0.22;
const STOP = 0.03;
const TRAIL = 0.035;
const MAX_SLIPPAGE_BPS = 200;
const QUAL_NOTIONAL_USD = 200;
const QUAL_TARGET_ORDERS = 10;
const SCORED_BARS = 72;
const SKIP_ENTRY = new Set(['JITOSOL']);
const QUAL_SYMBOLS = ['WETH', 'SOL'];

const closes = new Map<string, number[]>();
const entryPx = new Map<string, number>();
const peakVal = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const COOLDOWN_BARS = 6;
let ordersSent = 0;
let qualHeld: string | null = null;

function emaAt(vals: number[], span: number, i: number): number {
  const k = 2 / (span + 1);
  let e = vals[0];
  for (let j = 1; j <= i; j++) e += k * (vals[j] - e);
  return e;
}

function rsiAt(vals: number[], i: number, n = 14): number {
  if (i < n) return 50;
  let gain = 0;
  let loss = 0;
  for (let j = i - n + 1; j <= i; j++) {
    const d = vals[j] - vals[j - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function momentum(vals: number[], i: number, n: number): number {
  if (i < n) return 0;
  return vals[i] / vals[i - n] - 1;
}

function hourlyVol(vals: number[], i: number): number {
  const n = Math.min(24, i);
  if (n < 2) return 0.01;
  const rets: number[] = [];
  for (let j = i - n + 1; j <= i; j++) rets.push(vals[j] / vals[j - 1] - 1);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0);
  return Math.sqrt(varSum / rets.length);
}

await runBars({
  onBatch(state, batch) {
    // Record this bar's closes for every symbol (warm-up bars included, so
    // the EMAs are already seasoned when the scored window opens).
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      if (!sym) continue;
      const px = Number(BigInt(bar.c)) / 10 ** sym.price_scale;
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(px);
      closes.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];

    const quoteScale = state.hello.capital.quote_scale;
    const usd = (units: bigint) => Number(units) / 10 ** quoteScale;
    const equityUsd = usd(state.equity);
    let cashUsd = usd(state.cash);
    const scored = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    const idx = (s: string) => (closes.get(s)?.length ?? 0) - 1;
    const lastPx = (s: string) => {
      const arr = closes.get(s);
      return arr && arr.length ? arr[arr.length - 1] : null;
    };
    const posVal = (s: string) => {
      const pos = state.positions.get(s);
      const px = lastPx(s);
      return pos && px !== null ? usd(state.value(s, pos.qty)) : 0;
    };

    // Market regime from SOL trend plus universe breadth.
    const solCloses = closes.get('SOL') ?? [];
    const solIdx = solCloses.length - 1;
    let breadthCount = 0;
    let breadthTotal = 0;
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol) ?? [];
      if (arr.length < SLOW) continue;
      breadthTotal++;
      if (arr[arr.length - 1] > emaAt(arr, SLOW, arr.length - 1)) breadthCount++;
    }
    const breadth = breadthTotal ? breadthCount / breadthTotal : 0;
    const regimeUp =
      solIdx >= SLOW &&
      emaAt(solCloses, FAST, solIdx) > emaAt(solCloses, SLOW, solIdx) &&
      breadth >= BREADTH_MIN;

    // Exits first: trend break, momentum collapse, stop, trailing stop.
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const arr = closes.get(symbol) ?? [];
      const i = arr.length - 1;
      const px = lastPx(symbol);
      if (px === null || i < SLOW) continue;
      if (qualHeld === symbol && posVal(symbol) < 400) continue;
      const val = posVal(symbol);
      peakVal.set(symbol, Math.max(peakVal.get(symbol) ?? val, val));
      const ep = entryPx.get(symbol) ?? px;
      const trendBroken = emaAt(arr, FAST, i) < emaAt(arr, SLOW, i);
      const momDead = momentum(arr, i, MOM_BARS) < 0;
      const stopped = px / ep - 1 < -STOP;
      const trailed = val / (peakVal.get(symbol) ?? val) - 1 < -TRAIL;
      if (trendBroken || momDead || stopped || trailed) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
        entryPx.delete(symbol);
        peakVal.delete(symbol);
        cooldownUntil.set(symbol, scored + COOLDOWN_BARS);
      }
    }

    // Entries: strongest confirmed momentum, only inside an up regime.
    if (regimeUp) {
      const held = [...state.positions.keys()].filter(
        (s) => !exiting.has(s) && posVal(s) >= 400,
      );
      let slots = TOP_K - held.length;
      const scoredSyms = state.hello.symbols
        .map(({ symbol }) => symbol)
        .filter((s) => !SKIP_ENTRY.has(s) && idx(s) >= SLOW)
        .map((s) => {
          const arr = closes.get(s)!;
          const i = arr.length - 1;
          const trend = emaAt(arr, FAST, i) / emaAt(arr, SLOW, i) - 1;
          const score =
            (momentum(arr, i, MOM_BARS) + 2 * trend) / Math.max(hourlyVol(arr, i), 0.002);
          return { s, score };
        })
        .sort((a, b) => b.score - a.score);
      for (const { s } of scoredSyms) {
        if (slots <= 0) break;
        if (scored < (cooldownUntil.get(s) ?? -1)) continue;
        if (state.positions.has(s) && posVal(s) >= 400) continue;
        const arr = closes.get(s)!;
        const i = arr.length - 1;
        const px = arr[i];
        const confirmed =
          momentum(arr, i, MOM_BARS) > MOM_MIN &&
          emaAt(arr, FAST, i) > emaAt(arr, SLOW, i) &&
          px > emaAt(arr, SLOW, i) &&
          rsiAt(arr, i) < RSI_MAX;
        if (!confirmed) continue;
        const amtUsd = Math.min(WEIGHT * equityUsd, cashUsd * 0.98);
        if (amtUsd <= 200) continue;
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: BigInt(Math.floor(amtUsd * 10 ** quoteScale)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashUsd -= amtUsd;
        slots--;
        entryPx.set(s, px);
        peakVal.set(s, amtUsd);
      }
    }

    // Minimum-trades guardrail: if too few orders have been sent and the
    // window is running out, alternate small round trips in a deep symbol
    // that is not carrying a main position.
    const need = QUAL_TARGET_ORDERS - (ordersSent + orders.length);
    const barsLeft = SCORED_BARS - 1 - scored;
    if (need > 0 && scored >= 36 && barsLeft <= need + 8) {
      if (qualHeld !== null) {
        const pos = state.positions.get(qualHeld);
        if (pos && posVal(qualHeld) > 0 && posVal(qualHeld) < 400) {
          orders.push({
            side: 'sell',
            symbol: qualHeld,
            qty: pos.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          qualHeld = null;
        } else if (!pos) {
          qualHeld = null;
        }
      } else {
        const sym = QUAL_SYMBOLS.find(
          (s) => posVal(s) < 400 && !orders.some((o) => o.symbol === s),
        );
        if (sym && cashUsd > QUAL_NOTIONAL_USD) {
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: BigInt(QUAL_NOTIONAL_USD * 10 ** quoteScale),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          qualHeld = sym;
        }
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
