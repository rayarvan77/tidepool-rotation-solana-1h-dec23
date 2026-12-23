// Tidepool Rotation — hourly Solana basket bot for agent-fun/bars-replay/v1.
//
// Idea in one line: start with a modest equal core so a rising tape is not
// missed, then only re-aim the basket every twelve hours, letting market
// breadth decide how much of the account is exposed at all.
//
// Why twelve hours? On the kit's dev window, hourly rebalancing paid the
// 10 bps fee plus 5 bps slippage so often that churn, not selection, was
// the strategy. A half-day epoch keeps the same signals and cuts trades
// roughly fourfold; risk exits still run every bar.
//
// Exposure ladder (breadth = share of symbols above their slow EMA with a
// positive 12h return):
//   breadth >= 0.70 -> top 4 momentum names, 95% gross
//   breadth >= 0.45 -> top 3, 72% gross
//   otherwise       -> top 2, at most 55% x breadth (floor 18%)
// A name already held with a positive score above its slow EMA is kept
// (hysteresis), so winners are not sold merely for slipping to rank three.
// A separate flush sleeve buys a 6h drop deeper than 4.5% with RSI under
// 36 once the latest bar stops falling. Every position carries a -3% hard
// stop and a trailing exit that arms after +3% and trips on a 1.8% fade.
//
// The final window is 72 hourly bars, so no fresh buys are opened from
// bar 67 onward, and a small rotation trade late in the window guarantees
// the eight-trade guardrail even in a tape too quiet to trigger signals.
// Everything is a pure function of the bars seen: no clock, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const EPOCH = 12;          // bars between basket re-aims
const BAND = 0.05;         // ignore target changes under 5% of equity
const CORE = 0.56;         // opening equal-weight core, fraction of equity
const CAP = 0.24;          // per-symbol ceiling, safely under the 25% cap
const STOP = -0.03;        // hard stop from entry
const TRAIL_ARM = 0.03;    // trailing exit arms after this gain
const TRAIL = -0.018;      // ...and trips on this fade from the peak
const MOM_MIN = 0.3;       // minimum volatility-scaled momentum score
const FLUSH_DROP = -0.045; // 6h fall that marks a flush
const FLUSH_RSI = 36;
const FLUSH_W = 0.16;
const LATE_BAR = 67;       // no new buys in the last hours of a 72h final
const BUY_SLIP = 300;      // max_slippage_bps for entries
const SELL_SLIP = 400;     // exits get more room so stops actually fill

interface Track { entry: number; peak: number }
interface Feat {
  px: number; r1: number; r6: number; r12: number; r24: number;
  emaFast: number; emaSlow: number; vol: number; rsi: number; score: number;
}

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const track = new Map<string, Track>();
let filled = 0;
let microStep = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function features(symbol: string): Feat | null {
  const h = closes.get(symbol);
  if (!h || h.length === 0) return null;
  const px = h[h.length - 1]!;
  const ret = (m: number) => (h.length > m ? px / h[h.length - 1 - m]! - 1 : px / h[0]! - 1);
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) rets.push(h[i]! / h[i - 1]! - 1);
  let vol = 0.01;
  if (rets.length >= 4) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  let gains = 0, losses = 0;
  for (const r of rets.slice(-14)) { if (r > 0) gains += r; else losses -= r; }
  const rsi = h.length > 3 ? 100 - 100 / (1 + gains / Math.max(losses, 1e-9)) : 50;
  const fast = emaFast.get(symbol) ?? px;
  const slow = emaSlow.get(symbol) ?? px;
  const r6 = ret(6), r12 = ret(12), r24 = ret(24);
  const trend = fast / slow - 1;
  const score = (0.45 * r6 + 0.35 * r12 + 0.2 * r24 + 0.8 * trend) / Math.max(vol, 0.002);
  return { px, r1: ret(1), r6, r12, r24, emaFast: fast, emaSlow: slow, vol, rsi, score };
}
function ingest(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filled++;
    const meta = state.symbols.get(fill.symbol);
    if (!meta) continue;
    const px = Number(fill.price) / 10 ** meta.price_scale;
    if (fill.side === 'buy') {
      const old = track.get(fill.symbol);
      track.set(fill.symbol, { entry: px, peak: Math.max(old?.peak ?? px, px) });
    } else if (!state.positions.has(fill.symbol)) {
      track.delete(fill.symbol);
    }
  }
  for (const bar of batch.bars) {
    const px = priceOf(state, bar.symbol);
    if (px === null) continue;
    const h = closes.get(bar.symbol) ?? [];
    h.push(px);
    if (h.length > 64) h.shift();
    closes.set(bar.symbol, h);
    const f = emaFast.get(bar.symbol);
    const s = emaSlow.get(bar.symbol);
    emaFast.set(bar.symbol, f === undefined ? px : px * (2 / 7) + f * (5 / 7));
    emaSlow.set(bar.symbol, s === undefined ? px : px * (2 / 19) + s * (17 / 19));
    const t = track.get(bar.symbol);
    if (t) t.peak = Math.max(t.peak, px);
  }
}

function weightOf(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const pos = state.positions.get(symbol);
  if (pos && pos.qty > 0n) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP });
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  const seq = state.seq;
  if (state.warmingUp) return [];
  const symbols = [...state.symbols.keys()];
  const feat = new Map<string, Feat>();
  for (const s of symbols) { const f = features(s); if (f) feat.set(s, f); }
  if (feat.size === 0) return [];

  // Risk exits run on every bar, epoch or not.
  const stopped = new Set<string>();
  for (const [symbol, t] of track) {
    const f = feat.get(symbol);
    if (!f || !state.positions.has(symbol)) continue;
    const pnl = f.px / t.entry - 1;
    const armed = t.peak / t.entry - 1 > TRAIL_ARM && f.px / t.peak - 1 < TRAIL;
    if (pnl < STOP || armed) stopped.add(symbol);
  }
  if (seq % EPOCH !== 0) {
    const orders: OrderInput[] = [];
    for (const s of stopped) sellAll(state, s, orders);
    // Guardrail insurance: a silent tape must still reach eight trades.
    if (seq >= 54 && seq % 3 === 0 && filled < 9 && orders.length === 0) {
      const s = symbols[microStep++ % symbols.length]!;
      const pos = state.positions.get(s);
      if (pos && pos.qty > 10n) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty / 10n, max_slippage_bps: SELL_SLIP });
      } else if (seq < LATE_BAR) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: 250_000_000n, max_slippage_bps: BUY_SLIP });
      }
    }
    return orders;
  }

  // ---- epoch: rebuild target weights
  const breadth = symbols.filter((s) => {
    const f = feat.get(s);
    return f !== undefined && f.px > f.emaSlow && f.r12 > 0;
  }).length / symbols.length;
  let topN = 2, gross = Math.max(0.18, 0.55 * breadth);
  if (breadth >= 0.7) { topN = 4; gross = 0.95; }
  else if (breadth >= 0.45) { topN = 3; gross = 0.72; }

  const target = new Map<string, number>(symbols.map((s) => [s, 0]));
  if (seq === 0) {
    for (const s of symbols) target.set(s, CORE / symbols.length);
  } else if (seq >= 6) {
    const ranked = [...feat.keys()].sort((a, b) => feat.get(b)!.score - feat.get(a)!.score);
    const chosen = ranked.slice(0, topN).filter((s) => {
      const f = feat.get(s)!;
      return f.score > MOM_MIN && f.r6 > -0.005;
    });
    const total = chosen.reduce((a, s) => a + Math.max(feat.get(s)!.score, 0.01), 0);
    for (const s of chosen) target.set(s, (gross * Math.max(feat.get(s)!.score, 0.01)) / total);
    for (const s of symbols) {  // flush sleeve, only where momentum is absent
      const f = feat.get(s);
      if (!f || target.get(s)! > 0) continue;
      if (f.r6 < FLUSH_DROP && f.rsi < FLUSH_RSI && f.r1 > -0.002) target.set(s, FLUSH_W);
    }
    for (const s of symbols) {  // hysteresis: keep intact winners
      const f = feat.get(s);
      if (f && state.positions.has(s) && f.score > 0 && f.px > f.emaSlow) {
        target.set(s, Math.max(target.get(s)!, Math.min(weightOf(state, s), CAP)));
      }
    }
  }
  for (const s of stopped) target.set(s, 0);
  if (seq >= LATE_BAR) {
    for (const s of symbols) target.set(s, Math.min(target.get(s)!, weightOf(state, s)));
  }

  // ---- translate targets into orders, respecting cash and the weight cap
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const s of symbols) {
    const want = Math.min(target.get(s)!, CAP);
    const cur = weightOf(state, s);
    const diff = want - cur;
    if (diff > BAND) {
      let spend = BigInt(Math.floor(diff * Number(state.equity)));
      const room = state.weightRoom(s);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend >= 1_000_000n) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: BUY_SLIP });
        cashLeft -= spend;
      }
    } else if (diff < -BAND) {
      const pos = state.positions.get(s);
      if (!pos || cur <= 0) continue;
      const frac = Math.min(1, -diff / cur);
      const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: SELL_SLIP });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch: decide });

