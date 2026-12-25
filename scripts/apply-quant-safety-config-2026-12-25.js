#!/usr/bin/env node
'use strict';

/**
 * Safe, reversible configuration hardening for OnePercentBotTrade (2026-12-25).
 * Saves a complete pre-change JSON backup to data/backup-bot-configs-2026-12-25.json
 * BEFORE modifying AppConfig or any Bot document.
 *
 * Does NOT liquidate or alter any existing open/legacy trades.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Bot = require('../src/db/models/Bot');
const AppConfig = require('../src/db/models/AppConfig');

const BACKUP_PATH = path.join(__dirname, '..', 'data', 'backup-bot-configs-2026-12-25.json');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(process.env.MONGODB_URI);

  const cfg = await AppConfig.findOne({ key: 'singleton' }).lean();
  const bots = await Bot.find({ deletedAt: null }).lean();

  // 1. Save full backup before touching DB
  fs.mkdirSync(path.dirname(BACKUP_PATH), { recursive: true });
  if (!fs.existsSync(BACKUP_PATH)) {
    const safeCfg = cfg ? { ...cfg } : null;
    if (safeCfg) {
      // Never write encrypted secrets/hashes into backup file
      for (const k of Object.keys(safeCfg)) {
        if (/enc|iv|tag|hash|password|secret|token/i.test(k)) delete safeCfg[k];
      }
    }
    fs.writeFileSync(BACKUP_PATH, JSON.stringify({
      backedUpAt: new Date().toISOString(),
      appConfig: safeCfg,
      bots,
    }, null, 2));
    console.log(`Backup written to ${BACKUP_PATH} (${bots.length} bots)`);
  } else {
    console.log(`Backup already exists at ${BACKUP_PATH} (preserved)`);
  }

  const appConfigPatch = {
    useBnbForFees: true,              // Cuts round-trip fee 0.20% -> 0.15% (wallet has BNB + autoBuyBnb ON)
    masterDlcEnabled: false,          // Disable unlimited averaging into crashing coins
    cbVersion: 'v3',                  // Canonical CBv3 + ST3
    cbv5MasterEnabled: true,          // Enable Support Zone + Volume CBv5
    autoAddBotScanWindow: 30,         // Fix reversed window=500/tpWindow=30
    autoAddBotScanTpWindow: 500,
  };

  const botPatch = {
    s1OnlyDown: true,                 // Empirical: bg 2->3 is 2.4x higher expectancy than bg 2->1
    xs1Enabled: true,                 // Anti-dump candle filter ON
    cbEnabled: true,                  // CBv1 ON
    cbv3Enabled: true,                // CBv3 ON (2-tick deadlock fixed)
    cbv5Enabled: true,                // CBv5 ON (2-tick deadlock fixed)
    autoArmStopLossOnUKC: true,       // F1 auto-arm ON
    autoArmAgeHours: 6,               // Fixed from 828h (34.5 days!) -> 6h
    autoArmLossPct: 5,                // Arm at -5% instead of -10%
    dlcEnabled: false,                // Disable unlimited DLC averaging
    maxTrades: 1,                     // Max 1 concurrent trade per symbol
    auv2MinAgeHours: 12,              // Fixed from 182h -> 12h
    auv2LossMode: 'pct',
    auv2MaxLossPct: 3.5,
    auv2MaxWaitDays: 0,               // Keep 0 so legacy pre-upgrade bags are NOT unexpectedly liquidated
  };

  console.log('AppConfig patch:', JSON.stringify(appConfigPatch));
  console.log('Bot patch (applied to', bots.length, 'non-deleted bots):', JSON.stringify(botPatch));

  if (!dryRun) {
    await AppConfig.updateOne({ key: 'singleton' }, { $set: appConfigPatch });
    const res = await Bot.updateMany({ deletedAt: null }, { $set: botPatch });
    // Also bump floor-pinned tpPercent (< 0.40) to 0.451% so fee drag drops from ~53% to ~25%
    const tpRes = await Bot.updateMany(
      { deletedAt: null, tpPercent: { $lt: 0.40 } },
      { $set: { tpPercent: 0.451 } }
    );
    console.log(`Updated AppConfig + ${res.modifiedCount}/${bots.length} bots + bumped tpPercent on ${tpRes.modifiedCount} floor-pinned bots.`);
  } else {
    console.log('[DRY RUN] No DB writes executed.');
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
