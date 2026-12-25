#!/usr/bin/env node
'use strict';
/**
 * 2026-12-26 — backfill waitingTargetPrice on waiting_sell_recovery trades that have none
 * (DRY RUN by default; pass --apply to write).
 *
 * The deep-audit migration (apply-deep-audit-2026-12-26.js) and dustGuard parked bags into
 * 'waiting_sell_recovery' without waitingTargetPrice, so waitingSellRecovery skipped them as
 * 'no_target' on every tick and would never re-place their TP SELL. Target = the trade's own
 * targetSellPrice (same rule as scripts/recover-orphan-positions-v3.js).
 *
 * Nothing is sold or placed here — WSR only places the LIMIT_MAKER SELL once the target is
 * within Binance's ×1.20 PRICE_FILTER range of the market.
 *
 * Revert: node scripts/backfill-wsr-target-2026-12-26.js --revert
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const BACKUP_PATH = path.join(__dirname, '..', 'data', 'backup-wsr-target-2026-12-26.json');
const APPLY = process.argv.includes('--apply');
const REVERT = process.argv.includes('--revert');

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);
  const trades = mongoose.connection.db.collection('trades');

  if (REVERT) {
    const backup = JSON.parse(fs.readFileSync(BACKUP_PATH, 'utf8'));
    for (const id of backup.tradeIds) {
      await trades.updateOne({ _id: new mongoose.Types.ObjectId(id) },
        { $unset: { waitingTargetPrice: '', waitingSince: '' } });
    }
    console.log(`reverted ${backup.tradeIds.length} trades`);
    return;
  }

  const rows = await trades.find({
    state: 'waiting_sell_recovery',
    $or: [{ waitingTargetPrice: { $exists: false } }, { waitingTargetPrice: null }, { waitingTargetPrice: { $lte: 0 } }],
  }).project({ symbol: 1, buyPrice: 1, targetSellPrice: 1, holdingRetryParkedAt: 1 }).toArray();

  const plan = rows.map((t) => ({
    id: String(t._id),
    symbol: t.symbol,
    buyPrice: t.buyPrice,
    target: Number(t.targetSellPrice) > 0 ? Number(t.targetSellPrice) : null,
    since: t.holdingRetryParkedAt || new Date(),
  }));
  for (const p of plan) console.log(`${p.symbol.padEnd(14)} ${p.id} buy ${p.buyPrice} → target ${p.target ?? 'MISSING (skipped)'}`);
  const todo = plan.filter((p) => p.target);
  console.log(`${todo.length}/${plan.length} trades to backfill${APPLY ? '' : ' (dry run — pass --apply)'}`);
  if (!APPLY || todo.length === 0) return;

  fs.writeFileSync(BACKUP_PATH, JSON.stringify({ createdAt: new Date(), tradeIds: todo.map((p) => p.id), plan: todo }, null, 2));
  let n = 0;
  for (const p of todo) {
    const r = await trades.updateOne(
      { _id: new mongoose.Types.ObjectId(p.id), state: 'waiting_sell_recovery' },
      { $set: { waitingTargetPrice: p.target, waitingSince: new Date(p.since) } },
    );
    n += r.modifiedCount;
  }
  console.log(`updated ${n}; backup → ${path.relative(process.cwd(), BACKUP_PATH)}`);
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => mongoose.disconnect().then(() => process.exit()));
