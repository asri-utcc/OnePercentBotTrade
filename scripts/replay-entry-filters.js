#!/usr/bin/env node
'use strict';
// 2026-12-26: replay every real trade against the live entry shields and an exit grid.
//   Shields (same code as trader.js): BTC 1h EMA50 gate (aiRegimeService), BTC flash-dump shield
//   (quantEntryFilter.evaluateBtcDumpFromKlines + 15 min cooldown) and the falling-knife candle
//   check (evaluateCandleOrderFlow) — live candles carry no taker volume, so it is scored both
//   without taker flow ("live") and with it.
//   Exit grid: stop % × hold cap h, TP = the trade's own target, position normalised to 6 USDT.
// Streaming + resumable, low RAM, ~6 req/s.
// Usage: node scripts/replay-entry-filters.js [out.jsonl]          (fetch + summary)
//        node scripts/replay-entry-filters.js [out.jsonl] --summary (summary only)
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const mongoose = require('mongoose');
const { ema } = require('../src/core/indicators');
const qef = require('../src/core/quantEntryFilter');

const OUT = (process.argv[2] && !process.argv[2].startsWith('--')) ? process.argv[2] : '/tmp/replay-entry-filters.jsonl';
const SUMMARY_ONLY = process.argv.includes('--summary');
const STOPS = [null, 10, 12, 15];
const CAPS = [24, 36, 48, null];
const Q = 6;
const FEE = 0.00075;
const TF_MS = { '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function kl(sym, interval, start, limit = 1000) {
  for (let a = 0; a < 4; a += 1) {
    try {
      const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${interval}&startTime=${start}&limit=${limit}`);
      if (r.status === 429 || r.status === 418) { await sleep(30000); continue; }
      if (!r.ok) return null;
      return await r.json();
    } catch (e) { await sleep(2000); }
  }
  return null;
}

async function series(sym, interval, from, to) {
  const out = [];
  let s = from;
  while (s < to) {
    const k = await kl(sym, interval, s);
    if (!k || !k.length) break;
    out.push(...k);
    s = Number(k[k.length - 1][0]) + 1;
    await sleep(150);
  }
  return out;
}

// index of last element with closeTime <= t (k[6]); -1 if none
function lastClosed(ks, t) {
  let lo = 0; let hi = ks.length - 1; let ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (Number(ks[m][6]) <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

function simulate(bars, bp, tpPct, ts, stop, cap) {
  const tp = bp * (1 + tpPct);
  for (const [ot, h, l, cl] of bars) {
    const ageH = (ot + 180000 - ts) / 3600000;
    if (stop != null && l <= bp * (1 - stop / 100)) {
      const px = bp * (1 - stop / 100) * 0.999;
      return [Q * (px / bp) - Q - Q * FEE - Q * (px / bp) * FEE, 'stop'];
    }
    if (h >= tp) return [Q * tpPct - Q * FEE * 2, 'tp'];
    if (cap != null && ageH >= cap) return [Q * (cl / bp) - Q - Q * FEE - Q * (cl / bp) * FEE, 'time'];
  }
  const cl = bars.length ? bars[bars.length - 1][3] : bp;
  return [Q * (cl / bp) - Q - Q * FEE, 'open50h'];
}

async function fetchAll() {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const trades = await db.collection('trades').find({
    state: { $in: ['sold', 'holding', 'waiting_sell_recovery', 'selling'] }, buyFilledAt: { $ne: null }, buyPrice: { $gt: 0 },
  }).project({ symbol: 1, timeframe: 1, buyPrice: 1, buyFilledAt: 1, targetSellPrice: 1, realizedPnl: 1, state: 1, signalId: 1 })
    .sort({ buyFilledAt: 1 }).toArray();
  const sigIds = trades.map((t) => t.signalId).filter(Boolean);
  const sigs = new Map();
  for (const s of await db.collection('signals').find({ _id: { $in: sigIds } }).project({ candleOpenTime: 1, candleCloseTime: 1 }).toArray()) {
    sigs.set(String(s._id), s);
  }
  await mongoose.disconnect();

  const t0 = new Date(trades[0].buyFilledAt).getTime();
  const t1 = Date.now();
  console.log('trades', trades.length, 'fetching BTC 1h/5m series');
  const btc1h = await series('BTCUSDT', '1h', t0 - 260 * 3600e3, t1);
  const btc5m = await series('BTCUSDT', '5m', t0 - 3 * 3600e3, t1);
  console.log('btc1h', btc1h.length, 'btc5m', btc5m.length);

  const btcAt = (t) => {
    const i = lastClosed(btc1h, t);
    let above = null;
    if (i >= 99) {
      const closes = btc1h.slice(Math.max(0, i - 198), i + 1).map((k) => +k[4]);
      const e = ema(closes, 50);
      above = closes[closes.length - 1] >= e[e.length - 1];
    }
    // flash-dump shield incl. its 15 min cooldown: blocked if any 5m close in (t-15m, t] evaluates blocked
    let flash = false; let flashReason = null;
    const j = lastClosed(btc5m, t);
    for (let x = j; x >= 0 && Number(btc5m[x][6]) > t - 15 * 60e3; x -= 1) {
      if (x < 29) break;
      const r = qef.evaluateBtcDumpFromKlines(btc5m.slice(x - 29, x + 1));
      if (r.blocked) { flash = true; flashReason = r.reason; break; }
    }
    return { above, flash, flashReason };
  };

  const done = new Set();
  try { for (const l of fs.readFileSync(OUT, 'utf8').split('\n')) if (l) try { done.add(JSON.parse(l).id); } catch (e) { /* partial line */ } } catch (e) { /* new file */ }
  const out = fs.createWriteStream(OUT, { flags: 'a' });
  let i = 0;
  const N = trades.length;
  const worker = async () => {
    while (i < N) {
      const t = trades[i++];
      if (done.has(String(t._id))) continue;
      const ts = new Date(t.buyFilledAt).getTime();
      const sig = t.signalId ? sigs.get(String(t.signalId)) : null;
      const tf = t.timeframe || '3m';
      const sigOpen = sig && sig.candleOpenTime ? new Date(sig.candleOpenTime).getTime() : null;
      // signal candle (bot timeframe) — for 3m bots the same request also covers the 50 h after entry
      let sc = null;
      let k3 = null;
      if (sigOpen != null && tf === '3m') {
        k3 = await kl(t.symbol, '3m', sigOpen);
        if (k3 && k3.length && +k3[0][0] === sigOpen) sc = k3[0];
      } else {
        if (sigOpen != null && TF_MS[tf]) { const k = await kl(t.symbol, tf, sigOpen, 1); if (k && k.length && +k[0][0] === sigOpen) sc = k[0]; await sleep(150); }
        k3 = await kl(t.symbol, '3m', ts);
      }
      await sleep(150);
      if (!k3 || !k3.length) { out.write(`${JSON.stringify({ id: String(t._id), skip: 1 })}\n`); continue; }
      const bp = t.buyPrice;
      let tpPct = t.targetSellPrice && t.targetSellPrice > bp ? (t.targetSellPrice / bp - 1) : 0.00281;
      if (tpPct > 0.03) tpPct = 0.00281; // bags whose target was moved
      const bars = k3.map((b) => [+b[0], +b[2], +b[3], +b[4]]).filter((b) => b[0] > ts - 180000).slice(1);
      const res = {};
      for (const s of STOPS) for (const c of CAPS) res[`${s ?? 'n'}|${c ?? 'n'}`] = simulate(bars, bp, tpPct, ts, s, c).map((v) => (typeof v === 'number' ? +v.toFixed(5) : v));
      const decisionT = sig && sig.candleCloseTime ? new Date(sig.candleCloseTime).getTime() : ts;
      const b = btcAt(decisionT);
      let knifeLive = null; let knifeFlow = null;
      if (sc) {
        const candle = { open: +sc[1], high: +sc[2], low: +sc[3], close: +sc[4] };
        knifeLive = !qef.evaluateCandleOrderFlow(candle).pass;
        knifeFlow = !qef.evaluateCandleOrderFlow({ ...candle, volume: +sc[5], takerBuyVolume: +sc[9] }).pass;
      }
      out.write(`${JSON.stringify({ id: String(t._id), sym: t.symbol, ts, state: t.state, actual: t.realizedPnl, tpPct, ema50: b.above, flash: b.flash, flashReason: b.flashReason, knifeLive, knifeFlow, res })}\n`);
      if (i % 250 === 0) console.log('progress', i, '/', N);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  await new Promise((r) => out.end(r));
}

function summary() {
  const rows = fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !r.skip);
  const keys = Object.keys(rows[0].res);
  const sum = (rs, k) => rs.reduce((a, r) => a + r.res[k][0], 0);
  const groups = {
    all: rows,
    'gate:ema50': rows.filter((r) => r.ema50 !== false),
    'gate+flash': rows.filter((r) => r.ema50 !== false && !r.flash),
    'gate+flash+knife(live)': rows.filter((r) => r.ema50 !== false && !r.flash && !r.knifeLive),
    'gate+knife(live)': rows.filter((r) => r.ema50 !== false && !r.knifeLive),
    'blocked: flash (in gate)': rows.filter((r) => r.ema50 !== false && r.flash),
    'blocked: knife live (in gate)': rows.filter((r) => r.ema50 !== false && r.knifeLive),
    'blocked: knife w/ flow (in gate)': rows.filter((r) => r.ema50 !== false && r.knifeFlow),
  };
  console.log(`rows ${rows.length}; PnL per ${Q} USDT position (USDT)`);
  console.log(['group', 'n', ...keys].join('\t'));
  for (const [g, rs] of Object.entries(groups)) console.log([g, rs.length, ...keys.map((k) => sum(rs, k).toFixed(2))].join('\t'));
  // per-month for current default (10|24) vs best alternatives, inside gate+flash+knife
  const live = groups['gate+flash+knife(live)'];
  const months = {};
  for (const r of live) { const m = new Date(r.ts).toISOString().slice(0, 7); (months[m] = months[m] || []).push(r); }
  console.log('\nmonth (gate+flash+knife)', keys.join('\t'));
  for (const [m, rs] of Object.entries(months).sort()) console.log(m, rs.length, keys.map((k) => sum(rs, k).toFixed(2)).join('\t'));
}

(async () => {
  if (!SUMMARY_ONLY) await fetchAll();
  summary();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
