#!/usr/bin/env node
'use strict';
/**
 * Deep audit 2026-12-26 — data/config migration (DRY RUN by default; pass --apply to write).
 *
 * 1. Legacy dust bags: trades in 'holding' older than 72h whose market value is below the
 *    symbol's NOTIONAL minimum cannot be sold at market (every attempt = -1013) and each one
 *    occupies its bot's only maxTrades slot. Move them to 'waiting_sell_recovery' — coins stay
 *    in the wallet, nothing is sold, waitingSellRecovery re-places the TP LIMIT SELL when the
 *    price is back in range.
 * 2. Enabled bots — sizing/exit settings aligned with the 4,390-trade replay:
 *      capitalPerTrade ≥ 6.0      (5.1 → a −2% move already makes the position unsellable)
 *      roundDownCapitalMin 5.7    (5 × 1.02 / 0.90 — still ≥ minNotional after a 10% stop)
 *      autoArmAgeHours 24, autoArmLossPct 10, auv2MinAgeHours 24  (12h/5% exits tested worse)
 *
 * Backup (bots + affected trades) → data/backup-deep-audit-2026-12-26.json before any write.
 * Revert: node scripts/apply-deep-audit-2026-12-26.js --revert
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Bot = require('../src/db/models/Bot');
const Trade = require('../src/db/models/Trade');

const BACKUP_PATH = path.join(__dirname, '..', 'data', 'backup-deep-audit-2026-12-26.json');
const LEGACY_AGE_HOURS = 72;
const BOT_PATCH_FIELDS = ['capitalPerTrade', 'roundDownCapitalMin', 'autoArmAgeHours', 'autoArmLossPct', 'auv2MinAgeHours'];

async function publicJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

async function revert() {
  const b = JSON.parse(fs.readFileSync(BACKUP_PATH, 'utf8'));
  for (const bot of b.bots) {
    const set = {};
    for (const k of BOT_PATCH_FIELDS) set[k] = bot[k];
    await Bot.updateOne({ _id: bot._id }, { $set: set });
  }
  for (const t of b.parkedTrades) {
    await Trade.updateOne({ _id: t._id, state: 'waiting_sell_recovery' }, { $set: { state: t.state, error: t.error } });
  }
  console.log(`Reverted ${b.bots.length} bots + ${b.parkedTrades.length} trades from ${BACKUP_PATH}`);
}

async function main() {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGODB_URI);
  if (process.argv.includes('--revert')) {
    await revert();
    await mongoose.disconnect();
    return;
  }

  const cutoff = new Date(Date.now() - LEGACY_AGE_HOURS * 3600 * 1000);
  const holding = await Trade.find({ state: 'holding', isDcaStack: { $ne: true }, buyFilledAt: { $lte: cutoff } }).lean();
  const symbols = [...new Set(holding.map((t) => t.symbol))];
  const prices = {};
  const minNotional = {};
  if (symbols.length) {
    const q = encodeURIComponent(JSON.stringify(symbols));
    for (const p of await publicJson(`https://api.binance.com/api/v3/ticker/bookTicker?symbols=${q}`)) prices[p.symbol] = Number(p.bidPrice);
    const info = await publicJson(`https://api.binance.com/api/v3/exchangeInfo?symbols=${q}`);
    for (const s of info.symbols) {
      const f = s.filters.find((x) => x.filterType === 'NOTIONAL' || x.filterType === 'MIN_NOTIONAL');
      minNotional[s.symbol] = f ? Number(f.minNotional) : 0;
    }
  }
  const toPark = [];
  for (const t of holding) {
    const qty = Number(t.buyFilledQty || t.buyQty || 0);
    const value = qty * (prices[t.symbol] || 0);
    const min = minNotional[t.symbol] || 0;
    const park = prices[t.symbol] > 0 && min > 0 && value < min;
    console.log(`${park ? 'PARK' : 'keep'}  ${t.symbol.padEnd(14)} ${String(t._id)}  value ${value.toFixed(2)} / min ${min}  cost ${Number(t.buyQuoteQty || 0).toFixed(2)}`);
    if (park) toPark.push(t);
  }

  const bots = await Bot.find({ deletedAt: null, enabled: true }).lean();
  const botPlans = bots.map((b) => ({
    _id: b._id,
    symbol: b.symbol,
    set: {
      capitalPerTrade: Math.max(Number(b.capitalPerTrade) || 0, 6.0),
      roundDownCapitalMin: 5.7,
      autoArmAgeHours: 24,
      autoArmLossPct: 10,
      auv2MinAgeHours: 24,
    },
  }));
  for (const p of botPlans) console.log(`bot ${p.symbol.padEnd(14)} → ${JSON.stringify(p.set)}`);

  if (!apply) {
    console.log(`[DRY RUN] would park ${toPark.length} trades and patch ${botPlans.length} bots. Re-run with --apply.`);
    await mongoose.disconnect();
    return;
  }

  if (fs.existsSync(BACKUP_PATH)) {
    console.log(`Backup ${BACKUP_PATH} already exists — refusing to overwrite (revert first or remove it).`);
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(BACKUP_PATH, JSON.stringify({
    backedUpAt: new Date().toISOString(),
    bots: bots.map((b) => Object.fromEntries([['_id', b._id], ['symbol', b.symbol], ...BOT_PATCH_FIELDS.map((k) => [k, b[k]])])),
    parkedTrades: toPark.map((t) => ({ _id: t._id, symbol: t.symbol, state: t.state, error: t.error })),
  }, null, 2));
  console.log(`Backup written: ${BACKUP_PATH}`);

  let parked = 0;
  for (const t of toPark) {
    const r = await Trade.updateOne(
      { _id: t._id, state: 'holding' },
      { $set: { state: 'waiting_sell_recovery', error: 'parked: below_min_notional (deep audit 2026-12-26)', holdingRetryCount: 0, holdingRetryParkedAt: new Date(), sellInFlight: false, sellInFlightAt: null } },
    );
    parked += r.modifiedCount;
  }
  let patched = 0;
  for (const p of botPlans) patched += (await Bot.updateOne({ _id: p._id }, { $set: p.set })).modifiedCount;
  // Bots whose only open trade was parked are no longer 'holding'
  for (const b of bots) {
    const open = await Trade.countDocuments({ botId: b._id, state: { $in: ['placed', 'filled', 'holding', 'selling', 'stopping'] } });
    if (open === 0 && b.status === 'holding') await Bot.updateOne({ _id: b._id }, { $set: { status: 'idle' } });
  }
  console.log(`Parked ${parked}/${toPark.length} trades, patched ${patched}/${botPlans.length} bots.`);
  await mongoose.disconnect();
}

main().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e); process.exit(1); });
