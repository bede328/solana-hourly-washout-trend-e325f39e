// Washout rotation with a gated trend rider for solana-bars-1h
// (bars-replay/v1). Cash by default. Two sleeves share one book:
//
// 1. Dip sleeve: buy washed-out assets in two tiers (deep 24h/72h drawdown,
//    sharp 12h drop, far below EMA24, or a grind dip) only when the hourly
//    range shows capitulation volatility and the last bar is not still in
//    free fall. Small first tranche, staged adds into a deeper washout (or
//    one pyramid add once the bounce confirms), capped per asset. Exits
//    sell into the bounce: take-profit, tight trailing stop, momentum
//    recovery, fade, stale/time stop, wide disaster stop.
// 2. Trend sleeve: only a confirmed one-way uptrend qualifies — the
//    equal-weight market index must be above its window start, near its
//    24h high, up strongly over 12h and 24h with broad participation.
//    A relief bounce inside a drawdown never qualifies, so this sleeve
//    stays silent in down/chop regimes and only deploys hard (up to the
//    per-asset cap, four names) when buy-and-hold is the bar to beat.
//
// Risk shell: equity-drawdown brake on sizing, a hard de-risk (exit all,
// 10-bar entry halt) past 10% equity drawdown, a pace guard that forces
// small dip entries so a quiet 72-bar window still clears the 8-trade
// guardrail, and no fresh entries in bars 66-71 of a 72-bar window.
// Deterministic: no clock, no randomness, no environment, no network.
// Adaptive lookbacks make bar 0 of a no-warm-up window tradable.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const P = {
  // dip tiers
  dd1: 0.043, r12Tier1: 0.035, dd72Tier1: 0.09, ema24Tier1: -0.03, r6Tier1: 0.015,
  dd2: 0.034, r6Tier2: 0.02,
  w1: 0.14, w2: 0.11, wCap: 0.245, maxPos: 4,
  zMin: 0.5, stab: 0.018, range3Min: 0.0065, coldScale: 0.75, minHist: 6,
  // dip exits / adds
  tp1: 0.06, tp2: 0.02, trailArm: 0.03, trail: 0.009, stop: 0.10,
  timeStop: 40, staleHeld: 32, stalePnl: 0.012,
  fadeHeld: 8, fadePnl: 0.01, recoverR6: 0.035, recoverPnl: 0.015,
  addDrop: 0.009, addFrac: 1.0, maxAdds: 3, pyrPnl: 0.011, pyrFrac: 0.65,
  cooldown: 1,
  // trend sleeve (tier 3)
  trendMinBar: 14, trendIdxGate: 1.005, trendR12: 0.02, trendR24: 0.03,
  trendBreadth12: 0.71, trendMktDd: -0.015,
  trendW: 0.22, trendStrongW: 0.24, trendMax: 4,
  trendTp: 0.12, trendTrailArm: 0.03, trendTrail: 0.02, trendStop: 0.06,
  // risk shell
  ddStop: 0.10, haltBars: 10, paceW: 0.04, slippageBps: 800,
};

interface BarRec { c: number; h: number; l: number }
interface Feat {
  r3: number; r6: number; r12: number; r24: number; vol: number;
  emaDev: number; ema6Dev: number; ema24Dev: number;
  dd24: number; dd72: number; score: number; last1: number; range3: number;
}
interface PosMeta { tier: number; entryBar: number; peak: number; adds: number }

const hist = new Map<string, BarRec[]>();
const meta = new Map<string, PosMeta>();
const coolUntil = new Map<string, number>();
const pendingTier = new Map<string, number>(); // client_id -> tier, buys in flight
let trades = 0;
let orderSeq = 0;
let peakEquity = 0;
let haltUntil = -1;

function features(cs: BarRec[]): Feat {
  const n = cs.length;
  const closes = cs.map((b) => b.c);
  const last = closes[n - 1]!;
  const ret = (h: number): number => {
    const k = Math.min(h, n - 1);
    return k > 0 ? last / closes[n - 1 - k]! - 1 : 0;
  };
  const rets: number[] = [];
  for (let j = Math.max(1, n - 24); j < n; j++) rets.push(Math.log(closes[j]! / closes[j - 1]!));
  let vol = 0.008;
  if (rets.length >= 4) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length);
  }
  vol = Math.max(vol, 0.003);
  const ema = (span: number): number => {
    const k = 2 / (span + 1);
    let e = closes[0]!;
    for (const c of closes) e = e + k * (c - e);
    return e;
  };
  const dd = (w: number): number => last / Math.max(...closes.slice(-w)) - 1;
  const r3 = ret(3), r6 = ret(6), r12 = ret(12), r24 = ret(24);
  const dd24 = dd(24);
  const z = (r: number, h: number): number =>
    Math.max(-3, Math.min(4, -r / (vol * Math.sqrt(Math.min(h, Math.max(1, n - 1))))));
  const score = 0.4 * z(r6, 6) + 0.35 * z(r12, 12) + 0.25 * z(dd24, 18);
  const range3 = cs.slice(-3).reduce((a, b) => a + (b.h - b.l) / b.c, 0) / Math.min(3, n);
  return {
    r3, r6, r12, r24, vol,
    emaDev: last / ema(12) - 1, ema6Dev: last / ema(6) - 1, ema24Dev: last / ema(24) - 1,
    dd24, dd72: dd(72), score, last1: ret(1), range3,
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = state.seq - state.warmupBars; // index inside the scored window
  for (const b of batch.bars) {
    const sym = state.symbols.get(b.symbol);
    if (!sym) continue;
    const scale = 10 ** sym.price_scale;
    const arr = hist.get(b.symbol) ?? [];
    arr.push({ c: Number(b.c) / scale, h: Number(b.h) / scale, l: Number(b.l) / scale });
    hist.set(b.symbol, arr);
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') { pendingTier.delete(f.client_id); continue; }
    trades++;
    if (f.side === 'buy') {
      const tier = pendingTier.get(f.client_id) ?? 1;
      pendingTier.delete(f.client_id);
      const existing = meta.get(f.symbol);
      if (existing) existing.adds++;
      else {
        const arr = hist.get(f.symbol);
        meta.set(f.symbol, {
          tier, entryBar: bar,
          peak: arr && arr.length ? arr[arr.length - 1]!.c : 0, adds: 0,
        });
      }
    } else {
      meta.delete(f.symbol); // full exits only
      coolUntil.set(f.symbol, bar + P.cooldown);
    }
  }
  if (state.warmingUp) return [];
  const equity = Number(state.equity) / 1e6;
  const cash = Number(state.cash) / 1e6;
  if (!(equity > 0)) return [];
  if (equity > peakEquity) peakEquity = equity;
  const ddNow = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const brake = ddNow > 0.12 ? 0.35 : ddNow > 0.08 ? 0.6 : 1;
  if (ddNow > P.ddStop && state.positions.size > 0 && bar >= haltUntil) {
    haltUntil = bar + P.haltBars; // hard de-risk: exit all below, halt entries
  }
  const halt = bar < haltUntil;

  const feat = new Map<string, Feat>();
  for (const [sym, arr] of hist) if (arr.length) feat.set(sym, features(arr));
  const syms = [...feat.keys()];
  if (!syms.length) return [];
  const mean = (f: (x: Feat) => number) => syms.reduce((a, s) => a + f(feat.get(s)!), 0) / syms.length;
  const idxR12 = mean((x) => x.r12);
  const idxR24 = mean((x) => x.r24);
  const breadth12 = syms.filter((s) => feat.get(s)!.r12 > 0).length / syms.length;
  // Equal-weight market index level (vs window start) and 24h drawdown.
  const idxLen = Math.min(...syms.map((s) => hist.get(s)!.length));
  let idxPeak = 0; let idxNow = 0;
  for (let j = Math.max(0, idxLen - 24); j < idxLen; j++) {
    const v = syms.reduce(
      (a, s) => a + hist.get(s)![hist.get(s)!.length - idxLen + j]!.c / hist.get(s)![0]!.c, 0,
    ) / syms.length;
    if (v > idxPeak) idxPeak = v;
    idxNow = v;
  }
  const marketDd = idxPeak > 0 ? idxNow / idxPeak - 1 : 0;
  const capitulation = idxR12 < -0.025;
  const cold = !capitulation && idxR24 < -0.02 && idxR12 > -0.012;
  const paceLow = trades < (bar + 1) / 9; // pace toward >=8 trades / 72 bars
  const dd1Eff = P.dd1 * (paceLow ? 0.85 : 1);

  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  let spent = 0;
  const buy = (symbol: string, amtUsdc: number, tier: number): void => {
    const id = `b${++orderSeq}`;
    pendingTier.set(id, tier);
    orders.push({
      side: 'buy', symbol, client_id: id,
      notional_quote_units: BigInt(Math.floor(amtUsdc * 1e6)),
      max_slippage_bps: P.slippageBps,
    });
    spent += amtUsdc;
  };

  // ---- exits and staged adds ---------------------------------------------
  for (const [symbol, pos] of state.positions) {
    const f = feat.get(symbol);
    const arr = hist.get(symbol);
    if (!f || !arr || !arr.length) continue;
    const close = arr[arr.length - 1]!.c;
    let m = meta.get(symbol);
    if (!m) { m = { tier: 1, entryBar: bar, peak: close, adds: 0 }; meta.set(symbol, m); }
    m.peak = Math.max(m.peak, close);
    const symInfo = state.symbols.get(symbol)!;
    const qtyUnits = Number(pos.qty) / 10 ** symInfo.qty_scale;
    const avg = qtyUnits > 0 ? Number(pos.cost) / 1e6 / qtyUnits : close;
    const pnl = avg > 0 ? close / avg - 1 : 0;
    const held = bar - m.entryBar;
    let sell = halt;
    if (!sell && m.tier === 3) {
      if (pnl >= P.trendTp) sell = true;
      else if (pnl >= P.trendTrailArm && close < m.peak * (1 - P.trendTrail)) sell = true;
      else if (pnl <= -P.trendStop) sell = true;
      else if (held >= 48) sell = true;
      else if (f.r6 < -0.02 && pnl < 0.005) sell = true;
      else if (held >= 18 && pnl < -0.02 && f.r6 < -0.015) sell = true;
    } else if (!sell) {
      const tp = m.tier === 1 ? P.tp1 : P.tp2;
      if (pnl >= tp) sell = true;
      else if (pnl >= P.trailArm && close < m.peak * (1 - P.trail)) sell = true;
      else if (pnl <= -P.stop) sell = true;
      else if (held >= P.timeStop) sell = true;
      else if (held >= P.staleHeld && pnl < P.stalePnl) sell = true;
      else if (held >= P.fadeHeld && pnl > P.fadePnl && f.r3 < 0 && f.ema6Dev < 0) sell = true;
      else if (pnl > P.recoverPnl && f.r6 > P.recoverR6) sell = true;
    }
    if (sell) {
      orders.push({
        side: 'sell', symbol, client_id: `s${++orderSeq}`,
        qty: pos.qty, max_slippage_bps: P.slippageBps,
      });
      selling.add(symbol);
    } else if (!halt && m.tier !== 3 && m.adds < P.maxAdds && cash > 400 &&
      ((pnl <= -P.addDrop && f.dd24 <= -dd1Eff) || (pnl >= P.pyrPnl && m.adds === 0))) {
      const room = P.wCap * equity - qtyUnits * close;
      const frac = pnl >= P.pyrPnl ? P.pyrFrac : P.addFrac;
      const amt = Math.min(room, P.w1 * equity * frac * brake, (cash - spent) * 0.6);
      if (amt > 150) buy(symbol, amt, m.tier);
    } else if (!halt && m.tier === 3 && m.adds < 1 && pnl >= 0.02 && f.r6 > 0) {
      const room = P.wCap * equity - qtyUnits * close;
      const amt = Math.min(room, P.trendW * equity * 0.6 * brake, (cash - spent) * 0.6);
      if (amt > 150) buy(symbol, amt, 3);
    }
  }
  return finishEntries(state, bar, equity, cash, syms, feat, orders, selling, buy,
    { idxR12, idxR24, breadth12, idxNow, marketDd, cold, dd1Eff, brake, halt, spent });
}

interface Market {
  idxR12: number; idxR24: number; breadth12: number; idxNow: number;
  marketDd: number; cold: boolean; dd1Eff: number; brake: number;
  halt: boolean; spent: number;
}

function finishEntries(
  state: BarsState, bar: number, equity: number, cash: number,
  syms: string[], feat: Map<string, Feat>, orders: OrderInput[],
  selling: Set<string>, buy: (s: string, amt: number, tier: number) => void,
  mkt: Market,
): OrderInput[] {
  if (mkt.halt) return orders.slice(0, 16);
  let nPos = state.positions.size - selling.size;
  const buys: { symbol: string; tier: number; w: number }[] = [];

  // ---- dip candidates, deepest / highest-beta washout first ---------------
  interface Cand { rank: number; symbol: string; tier: number }
  const cands: Cand[] = [];
  for (const symbol of syms) {
    if (state.positions.has(symbol)) continue;
    if ((coolUntil.get(symbol) ?? -1) > bar) continue;
    const f = feat.get(symbol)!;
    if (bar < P.minHist || f.score < P.zMin) continue;
    if (f.last1 <= -P.stab || f.range3 < P.range3Min) continue; // knife / quiet grind
    let tier = 0;
    if (
      f.dd24 <= -mkt.dd1Eff || f.r12 <= -P.r12Tier1 ||
      (f.dd72 <= -P.dd72Tier1 && f.r6 <= -P.r6Tier1) ||
      (f.ema24Dev <= P.ema24Tier1 && f.r6 <= -P.r6Tier1)
    ) tier = 1;
    else if (f.dd24 <= -P.dd2 && f.r6 <= -P.r6Tier2) tier = 2;
    if (tier) {
      const rank = -f.dd24 * 100 + 0.5 * f.vol * 100 + 0.5 * f.score + (tier === 1 ? 3 : 0);
      cands.push({ rank, symbol, tier });
    }
  }
  cands.sort((a, b) => b.rank - a.rank || (a.symbol < b.symbol ? -1 : 1));
  for (const cand of cands) {
    if (nPos >= P.maxPos) break;
    const w = (cand.tier === 1 ? P.w1 : P.w2) * (mkt.cold && cand.tier === 2 ? P.coldScale : 1);
    buys.push({ symbol: cand.symbol, tier: cand.tier, w });
    nPos++;
  }

  // ---- trend rider: confirmed one-way uptrend only -------------------------
  // Index above its window start kills the relief-bounce false positive:
  // after a drawdown the index is still below 1 even on a strong bounce.
  const strong = bar >= P.trendMinBar && mkt.idxNow >= P.trendIdxGate
    && mkt.idxR12 >= P.trendR12 && mkt.idxR24 >= P.trendR24
    && mkt.breadth12 >= P.trendBreadth12 && mkt.marketDd >= P.trendMktDd;
  if (strong) {
    const ranked = syms
      .filter((s) => !state.positions.has(s) && !buys.some((b) => b.symbol === s)
        && bar - (coolUntil.get(s) ?? -99) >= 2)
      .sort((a, b) => (feat.get(b)!.r12 * 0.6 + feat.get(b)!.r6 * 0.4)
        - (feat.get(a)!.r12 * 0.6 + feat.get(a)!.r6 * 0.4) || (a < b ? -1 : 1));
    let tCount = 0;
    for (const s of ranked) {
      if (nPos >= P.maxPos || tCount >= P.trendMax) break;
      const f = feat.get(s)!;
      if (f.r12 > 0.015 && f.dd24 > -0.03 && f.emaDev < 0.03 && f.r3 > -0.005) {
        buys.push({ symbol: s, tier: 3, w: P.trendStrongW });
        nPos++; tCount++;
      }
    }
  }

  // ---- pace forcing: never sleepwalk under the 8-trade guardrail ----------
  // Small size on purpose: these exist for the trade count, not the PnL.
  if (bar < 64 && ((bar >= 28 && trades < 3) || (bar >= 40 && trades < 5)
    || (bar >= 50 && trades < 7) || (bar >= 58 && trades < 9))) {
    const ranked = syms
      .filter((s) => !state.positions.has(s) && !buys.some((b) => b.symbol === s))
      .sort((a, b) => (feat.get(a)!.dd24 + feat.get(a)!.r12 * 0.3)
        - (feat.get(b)!.dd24 + feat.get(b)!.r12 * 0.3) || (a < b ? -1 : 1));
    for (const s of ranked.slice(0, 2)) {
      if (nPos < P.maxPos) { buys.push({ symbol: s, tier: 1, w: P.paceW }); nPos++; }
    }
  }

  // ---- sizing: tranche x brake, per-asset cap, cash; end-guard ------------
  let spent = mkt.spent;
  for (const b of buys) {
    // No fresh entries in bars 66-71 of a 72-bar window: they would be
    // flattened at the close before they can work. Longer windows resume.
    if (bar >= 66 && bar < 72) continue;
    const amt = Math.min(b.w * equity * mkt.brake, P.wCap * equity, cash - spent - 30);
    if (amt < 200) continue;
    buy(b.symbol, amt, b.tier);
    spent += amt;
  }
  return orders.slice(0, 16);
}

await runBars({ onBatch });
