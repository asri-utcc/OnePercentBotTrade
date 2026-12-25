'use strict';

const http = require('http');
const config = require('../config');
const logger = require('./utils/logger');
const db = require('./db/connection');
const { createApp } = require('./app');
const dashboardWs = require('./realtime/dashboardWs');
const botManager = require('./core/botManager');
const healthMonitor = require('./services/healthMonitor');
const positionWatchdog = require('./services/positionWatchdog');
const autoUnderwaterV2 = require('./services/autoUnderwaterV2'); // FIX-2026-09-06: AUv2 — F1 auto-arm v2 (shallow-loss exit gate)
const waitingSellRecovery = require('./services/waitingSellRecovery'); // FIX-2026-09-17: re-place SELL for recovery-injected trades
const autoBnbBuyer = require('./services/autoBnbBuyer'); // FIX-2026-08-05: auto-buy BNB service
const autoAddBot = require('./services/autoAddBot'); // FIX-2026-08-07: auto-add new bot service
const delistMonitor = require('./services/binanceDelistMonitor'); // FIX-2026-08-06: binance delist detection
const autoDeleteBot = require('./services/autoDeleteBot'); // FIX-2026-08-08: auto-delete bot (soft delete + 30d restore)
const { syncBotActionPasswordFromAppConfig } = require('./utils/botActionPasswordSync'); // FIX-2026-08-10: persist login password change to botActionPassword
const binanceRateLimitConfig = require('./services/binanceRateLimitConfig'); // FIX-2026-08-21: dynamic Binance rate-limit capacity
const binanceRest = require('./binance/binanceRest'); // FIX-2026-08-21: apply capacity to live token-bucket
const walletSnapshot = require('./services/walletSnapshot'); // FIX-2026-08-22: daily portfolio-value snapshot scheduler
const capitalFlowService = require('./services/capitalFlowService'); // 2026-10-08: deposit/withdraw tracker scheduler
const autoReserve = require('./services/autoReserve'); // FIX-2026-08-24: auto reserve/release USDT scheduler
const autoTiming = require('./services/autoTiming'); // FIX-2026-08-30 Phase 4: Auto-Timing (heatmap-driven entry gate)
const btcTrendMonitor = require('./services/btcTrendMonitor'); // FIX-2026-09-21: BTC Trend Pattern global monitor (BTCUSDT 1h)
const autoReserveBtcDriven = require('./services/autoReserveBtcDriven'); // FIX-2026-09-21: BTC-driven autoReserve preset
const aiRegimeService = require('./services/aiRegimeService'); // Phase 3 (2026-12-25): AI Layer 2 4-State Market Regime
const aiQuantSupervisor = require('./services/aiQuantSupervisor'); // Phase 4 (2026-12-25): AI Layer 3 Autonomous Quant Supervisor
const adminMonitor = require('./admin-monitor'); // FIX-2026-08-26: OnePercentBot-Admin heartbeat + command listener
const eventBus = require('./services/eventBus');
const consent = require('./consent'); // FIX-2026-08-26 Phase 2c: first-run consent gate (3 sections + admin DB + local file)
const consentHandlers = require('./consent/handlers'); // FIX-2026-08-26 Phase 2c-v2: shared decision core — used for declined→accepted auto-resume
const consentApi = require('./consent/api'); // FIX-2026-09-09: boot-time consent resync (push current decision to admin on every startup)
const { getMachineId } = require('./admin-monitor/machineId');

async function main() {
  logger.info({ env: config.env, port: config.port }, 'starting OnePercentBotTrade');

  // 1. Create app
  const app = createApp();
  const server = http.createServer(app);

  // 2. Attach dashboard WS (must happen before listen so upgrade handler is registered)
  dashboardWs.attach(server);

  // 3. Start listening immediately (so port 6015 is reachable even if MongoDB is down)
  //    HOST=127.0.0.1 (default, ปลอดภัย) หรือ HOST=0.0.0.0 (forward port ได้)
  server.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? '0.0.0.0 (all interfaces)' : config.host;
    logger.info(`🚀 listening on http://${displayHost}:${config.port}`);
    logger.info(`📊 Dashboard: http://localhost:${config.port}/`);
    if (config.host === '0.0.0.0') {
      logger.warn('⚠️  Bound to 0.0.0.0 — server reachable from any network interface. Ensure firewall + login guard is configured.');
    }
  });

  // Also bind Docker bridge (172.17.0.1) when HOST=127.0.0.1 so Caddy container can reverse-proxy /tradebot/*
  if (config.host === '127.0.0.1') {
    const dockerBridgeHost = process.env.DOCKER_BRIDGE_HOST || '172.17.0.1';
    const bridgeServer = http.createServer(app);
    dashboardWs.attach(bridgeServer);
    bridgeServer.on('error', (err) => {
      logger.warn({ host: dockerBridgeHost, port: config.port, err: err.message }, 'docker bridge listener skipped (non-fatal)');
    });
    bridgeServer.listen(config.port, dockerBridgeHost, () => {
      logger.info(`🐳 docker bridge listening on http://${dockerBridgeHost}:${config.port}`);
    });
  }

  // 4. Connect MongoDB in background (retry forever, doesn't block listen)
  db.connect().then(async () => {
    // FIX-2026-08-26 Phase 2c-v2: idempotent botManager.start() guard
    //   - True once botManager.start() has been called for the first time (initial start OR auto-resume)
    //   - Prevents double-start if user accepts before server.js reaches this block
    let _botManagerStarted = false;
    let _postLicenseBootstrapped = false;

    const licenseGate = require('./admin-monitor/licenseGate');

    async function bootstrapAfterLicense() {
      if (_postLicenseBootstrapped) return;
      _postLicenseBootstrapped = true;

      // FIX-2026-08-27 Phase 3a C1: Anti-tamper check — runs after license validate
    //   - if license.codeHash set: compare SHA-256 of src/ .js files against it
    //   - on mismatch: emit antiTamper:detected event (consumed by commandListener → notify_unauthorized)
    //   - NON-FATAL: logs warn but does NOT block botManager.start() (admin already got alert via eventBus)
    try {
      const antiTamper = require('./services/antiTamper');
      const licenseGate = require('./admin-monitor/licenseGate');
      const license = licenseGate.lastLicense || {};
      const check = await antiTamper.checkIntegrity({ licenseCodeHash: license.codeHash });
      if (check.skipped) {
        logger.info({ fileCount: check.fileCount }, 'anti-tamper: skipped (no license.codeHash set)');
      } else if (!check.ok) {
        logger.error({ fileCount: check.fileCount, manifestHash: check.manifestHash.slice(0, 16) }, 'anti-tamper: MISMATCH — admin will be notified');
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'anti-tamper: check failed (non-fatal)');
    }

    // FIX-2026-09-22: AppConfig boot-repair — clamp out-of-range numeric fields.
    //   Background: emergency scripts (e.g. pause-sweeper.js) may write raw values
    //   outside min/max. Without this repair, .save() routes (change-password /
    //   sync-bot-action-password / useBnbForFees) throw ValidationError on the
    //   stale field even though the caller didn't touch it.
    //   Non-fatal by design — boot always proceeds; repair is a one-shot clamp.
    //   Self-heal at the schema layer also fires on .save() (see AppConfig pre-save
    //   hook), so this is defense-in-depth + handles legacy data on first deploy.
    try {
      const AppConfig = require('./db/models/AppConfig');
      const { repairAppConfig } = require('./utils/appConfigRepair');
      const r = await repairAppConfig({ AppConfig, logger });
      if (r.persisted) {
        logger.warn({ count: r.repaired.length, repaired: r.repaired }, 'AppConfig boot-repair persisted');
      } else if (r.docFound && r.error) {
        // already warned inside repairAppConfig
      } else if (!r.docFound) {
        logger.info('AppConfig boot-repair: no singleton doc yet (fresh deploy)');
      } else {
        logger.debug('AppConfig boot-repair: nothing to repair');
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'AppConfig boot-repair failed (non-fatal)');
    }

    // FIX-2026-09-29: AppConfig bootstrap + migrations (round 3 follow-up).
    //   Order matters:
    //     1. repairAppConfig — clamps existing Number fields (no-op if no doc)
    //     2. bootstrapAppConfigDefaults — creates singleton doc if missing (schema defaults apply)
    //     3. migrateSplitStepFields — ensures top-level split-step fields
    //     4. migrateBtcDrivenPresets — ensures top-level presets Object
    //     5. migratePresetsSubFields — mirrors stepUsdt → stepReserve/stepRelease inside each preset
    //   All 5 are non-fatal; boot always proceeds. See plan:
    //   memory/onepercentbot-multi-instance-deployment-2026-09-09.md
    try {
      const AppConfig = require('./db/models/AppConfig');
      const {
        repairAppConfig,
        bootstrapAppConfigDefaults,
        migrateSplitStepFields,
        migrateBtcDrivenPresets,
        migratePresetsSubFields,
      } = require('./utils/appConfigRepair');

      const r = await repairAppConfig({ AppConfig, logger });
      if (r.persisted) {
        logger.warn(
          { count: r.repaired.length, repaired: r.repaired },
          'AppConfig boot-repair persisted'
        );
      } else if (!r.docFound) {
        logger.info('AppConfig boot-repair: no singleton doc yet (fresh deploy)');
      }

      const b = await bootstrapAppConfigDefaults({ AppConfig, logger });
      if (b.created) {
        logger.info('AppConfig.bootstrap: singleton created with schema defaults');
      }

      const m = await migrateSplitStepFields({ AppConfig, logger });
      if (m.migrated) {
        logger.info({ fields: m.fields, legacyValid: m.legacyValid }, 'AppConfig: split-step migration applied');
      }

      const p = await migrateBtcDrivenPresets({ AppConfig, logger });
      if (p.migrated) {
        logger.info('AppConfig: BTC-driven presets migration applied');
      }

      const s = await migratePresetsSubFields({ AppConfig, logger });
      if (s.migrated) {
        logger.info('AppConfig: BTC-driven preset sub-fields migration applied');
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'AppConfig: bootstrap/migration cycle failed (non-fatal)');
    }

    // FIX-2026-08-26 Phase 2c: Consent gate — runs AFTER license check, BEFORE botManager.start
    //   - on first run: opens /consent page, BLOCKS until user Accept/Decline
    //   - if accepted: returns decision='accepted' → caller proceeds
    //   - if declined: returns decision='declined' → caller SKIPS botManager.start, keeps web server alive
    //     (so user can change mind via settings page without restarting bot)
    //   - position-safety clause: declined state means NO new positions; existing positions stay open
    let consentDecision = 'accepted';
    try {
      const r = await consent.gateStartup();
      consentDecision = r.decision;
      logger.info({ decision: consentDecision }, 'consent: gate complete');
    } catch (err) {
      logger.error({ err: err.message }, 'consent: gate failed (treating as declined)');
      consentDecision = 'declined';
    }
    // FIX-2026-09-09: Boot-time consent resync.
    //   recordDecision() only pushes to admin when the decision CHANGES, so a new
    //   instance that boots with a pre-accepted state (e.g. friend reads the same
    //   consent file as owner — see CONSENT_FILE_PATH env to isolate per-instance)
    //   never tells admin. Push the current state on every startup so admin's
    //   Machines tab always reflects the latest consent decision for this machine.
    //   No-op on local file; idempotent on admin (upserts by machineId).
    if (consentDecision === 'accepted' || consentDecision === 'declined') {
      consentApi.pushDecision({
        machineId: getMachineId(),
        decision: consentDecision,
        consentVersion: require('./consent/config').version,
        source: 'boot_resync',
      }).catch((err) => {
        logger.warn({ err: err.message }, 'consent: boot_resync push threw (unexpected)');
      });
    }
    // FIX-2026-08-30 Phase 3b-7: Force re-consent (admin → bot).
    //   - Log when admin triggers force_reconsent (file deleted + bot paused).
    //   - When user accepts via overlay, resume botManager (or start if never ran).
    //   - Registered here (before the declined branch) so it works for both startup paths.
    consentHandlers.emitter.on('consent:reconsent_required', (payload) => {
      logger.info({
        source: payload.source,
        port: payload.port,
        fileDeleted: payload.fileDeleted,
        fileExisted: payload.fileExisted,
      }, 'consent: re-prompt required (admin force_reconsent)');
    });
    consentHandlers.emitter.on('decision', async (payload) => {
      if (payload.decision !== 'accepted') return;
      if (!consentHandlers.isAwaitingReconsent()) return;
      // FIX-2026-08-30 Phase 3b-7: user accepted after admin force_reconsent
      try {
        if (botManager._paused) {
          logger.info({ source: payload.source, port: payload.port }, 'consent: force_reconsent accepted — resuming botManager');
          await botManager.resume();
        } else if (!_botManagerStarted) {
          logger.info({ source: payload.source, port: payload.port }, 'consent: force_reconsent accepted (never started) — starting botManager');
          await botManager.start();
          _botManagerStarted = true;
          // Re-apply post-start hooks the early-return path skipped
          try { await syncBotActionPasswordFromAppConfig(); } catch (e) { logger.warn({ err: e.message }, 'consent: botActionPassword sync failed'); }
          try {
            const cap = await binanceRateLimitConfig.getBinanceRateLimit({ forceRefresh: true });
            binanceRest.setRateLimitCapacity(cap);
            logger.info({ capacity: cap }, 'consent: binanceRateLimit applied on force_reconsent resume');
          } catch (e) { logger.warn({ err: e.message }, 'consent: binanceRateLimit apply failed'); }
        } else {
          logger.warn({ source: payload.source }, 'consent: force_reconsent accepted but botManager neither paused nor unstarted — no-op');
        }
      } catch (err) {
        logger.error({ err: err.message }, 'consent: force_reconsent resume failed');
      }
    });
    if (consentDecision === 'declined') {
      logger.warn('consent: declined — botManager.start() SKIPPED; web server stays open for settings');
      // FIX-2026-08-26 Phase 2c-v2: Auto-resume — when user changes mind via /consent on 6015,
      //   start botManager without requiring a process restart.
      //   Idempotent via _botManagerStarted flag (also covers initial-start if user accepts before
      //   server.js reaches the botManager.start() line in a race).
      consentHandlers.emitter.on('decision', async (payload) => {
        if (_botManagerStarted) return;
        if (payload.decision !== 'accepted' || payload.previousDecision !== 'declined') return;
        try {
          logger.info(
            { port: payload.port, source: payload.source },
            'consent: declined → accepted — auto-starting botManager'
          );
          await botManager.start();
          _botManagerStarted = true;
          // Re-apply the post-start hooks that the early-return below skipped.
          try { await syncBotActionPasswordFromAppConfig(); }
          catch (err) { logger.warn({ err: err.message }, 'consent: botActionPassword sync failed (non-fatal)'); }
          try {
            const cap = await binanceRateLimitConfig.getBinanceRateLimit({ forceRefresh: true });
            binanceRest.setRateLimitCapacity(cap);
            logger.info({ capacity: cap }, 'consent: binanceRateLimit applied on auto-resume');
          } catch (err) { logger.warn({ err: err.message }, 'consent: binanceRateLimit apply failed'); }
        } catch (err) {
          logger.error({ err: err.message }, 'consent: auto-resume botManager failed');
        }
      });
      // Don't return — keep the process alive so the web server stays up.
      // The user can change their decision via /consent (settings page).
      // When they accept, the listener above auto-starts botManager.
      return;
    }

    // 5. Start bot manager (after DB ready)
    try {
      await botManager.start();
      _botManagerStarted = true;
    } catch (err) {
      logger.error({ err: err.message }, 'botManager start failed');
    }
    // FIX-2026-08-10: re-load botActionPassword from AppConfig
    //   - ถ้า user เคยเปลี่ยน login password ผ่าน /change-password
    //     ค่าใหม่จะถูก persist ที่ AppConfig.botActionPassword
    //   - ที่นี่ re-apply เข้า runtime config เพื่อให้ requireBotActionPassword
    //     ทำงานต่อเนื่องหลัง restart
    try {
      await syncBotActionPasswordFromAppConfig();
    } catch (err) {
      logger.warn({ err: err.message }, 'botActionPassword sync failed (non-fatal)');
    }
    // FIX-2026-08-21: apply persisted Binance rate-limit capacity to live limiter
    //   - read AppConfig.binanceRateLimitPerMin → push into binanceRest.RateLimiter
    //   - non-fatal: ถ้า fail จะใช้ default 6000 ที่ hardcode ใน module load
    try {
      const cap = await binanceRateLimitConfig.getBinanceRateLimit({ forceRefresh: true });
      binanceRest.setRateLimitCapacity(cap);
      logger.info({ capacity: cap }, 'binanceRateLimit: applied at startup');
    } catch (err) {
      logger.warn({ err: err.message }, 'binanceRateLimit: startup apply failed (using default 6000)');
    }
    } // end bootstrapAfterLicense

    // Register restore hook so licenseGate recovery starts botManager if initial boot missed it
    licenseGate.onRestored(bootstrapAfterLicense);

    // FIX-2026-08-26 / FIX-2026-12-25: License gate — validate FIRST; on transient network/boot
    //   unreachable error (status != 401/403), schedule 60s boot-retry instead of leaving
    //   botManager permanently dead.
    try {
      await adminMonitor.validateLicense();
    } catch (err) {
      const isHardReject = err && (err.status === 401 || err.status === 403);
      logger.error(
        { err: err.message, code: err.code, status: err.status, willRetry: !isHardReject },
        'adminMonitor.validateLicense failed — botManager deferred'
      );
      if (!isHardReject) {
        licenseGate.scheduleBootRetry(bootstrapAfterLicense, 60000);
      }
      return;
    }

    await bootstrapAfterLicense();
  }).catch((err) => {
    logger.error({ err: err.message }, 'mongoDB connect ultimately failed');
  });

  // 6. Start health monitor immediately (so /api/health responds right away)
  healthMonitor.start();

  // FIX-2026-08-22 (weight spike fix): stagger subsystem starts to avoid burst of periodic timers
  //   - แต่ละ subsystem (healthMonitor/positionWatchdog/autoBnbBuyer/autoAddBot/delistMonitor/
  //     autoDeleteBot/walletSnapshot) ลงทะเบียน periodic timer ที่จะยิง Binance API
  //   - ถ้า start พร้อมกัน T=0 → periodic fetch พร้อมกันในอีก 60s ข้างหน้า (burst pattern)
  //   - delay ระหว่าง start() กระจายเวลา periodic tick ออกจากกัน
  //   - 500ms × 7 = 3.5s extra startup; negligible vs benefit
  const SUBSYSTEM_STAGGER_MS = 500;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // FIX-2026-08-03: Position Watchdog — F1 + SL-UKC for disabled bots (auto-paused etc.)
  //   Runs independently of botManager/Trader so paused bots still get armed + force-closed
  positionWatchdog.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-09-06: AUv2 — Auto-Underwater v2 (F1 auto-arm variant)
  //   Singleton scheduler: ตรวจ position ที่อายุ ≥ auv2MinAgeHours + loss shallower than trigger → MARKET SELL
  //   Master toggle: AppConfig.auv2Enabled (default false). เริ่มเสมอเมื่อ server boot
  //   (engine ตรวจ master ภายใน tick — start/stop overhead negligible)
  autoUnderwaterV2.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // Phase 3 & 4 (2026-12-25): Start AI Layer 2 Regime Classifier + AI Layer 3 Quant Supervisor
  try { aiRegimeService.start(); } catch (err) { logger.warn({ err: err.message }, 'aiRegimeService start failed (non-fatal)'); }
  try { aiQuantSupervisor.start(); } catch (err) { logger.warn({ err: err.message }, 'aiQuantSupervisor start failed (non-fatal)'); }
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-09-17: waiting_sell_recovery — re-place SELL for recovery-injected
  //   trades that were restored with target TP above PRICE_FILTER (market × 1.20).
  //   Re-checks every 4h (configurable 1h..24h) and places LIMIT_MAKER SELL
  //   when the gap closes. Master toggle: AppConfig.waitingSellRecoveryEnabled
  //   (default TRUE — recovery positions should auto-recover).
  waitingSellRecovery.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-11-19: Reconcile Audit — read-only DB ↔ Binance consistency check every 6h (Telegram on mismatch)
  const reconcileAudit = require('./services/reconcileAudit');
  reconcileAudit.start();

  // FIX-2026-08-05: Auto-Buy BNB — periodic scan + MARKET BUY BNB/USDT when value < threshold
  //   user-configurable via /api/bnb-auto-buy/config (default OFF — must opt-in)
  autoBnbBuyer.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-08-07: Auto Add New Bot — periodic scan + create bots for new symbols
  //   user-configurable via /api/auto-add-bot/config (default OFF — must opt-in)
  autoAddBot.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-08-06: Delist Monitor — poll Binance marketing/symbol + /sapi/v1/spot/delist-schedule
  //   - emits delistMonitor:scheduled → telegram + botManager auto-pause/force-close
  //   - fail-open: fetch errors keep stale cache + warn only
  delistMonitor.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-08-08: Auto Delete Bot — periodic scan + soft-delete bots that are stopped > N days
  //   - user-configurable via /api/telegram/config (autoDeleteBotEnabled, autoDeleteBotDays, autoDeleteBotWarningDays)
  //   - default OFF — user must opt-in
  autoDeleteBot.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-08-22: Wallet Daily Snapshot — snapshot portfolio value at 00:01 BKK every day
  //   - On startup: ensures "today" snapshot exists (backfill if missing), then schedules next 00:01 BKK
  //   - Idempotent upsert by dateKey — no toggle needed, always runs (safe + small footprint)
  walletSnapshot.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // 2026-10-08: CapitalFlow — deposit/withdraw history tracker
  //   - On startup: ensures botFirstStartAt is set (used for default backfill range)
  //   - Daily sync at 00:05 BKK (4 minutes after walletSnapshot 00:01)
  //   - Default range: botFirstStartAt - 3 days → now (กันเติมเงินล่วงหน้าก่อนรันบอท)
  //   - Manual sync available via POST /api/wallet/capital-flow/sync
  capitalFlowService.start();
  await sleep(SUBSYSTEM_STAGGER_MS);

  // FIX-2026-08-24: Auto Reserve / Release USDT — periodic adjuster
  //   - Reads AppConfig.autoReserve* every 60s, fires on BKK-aligned HH:00 (where HH % checkHours === 0)
  //   - Default OFF — start() handles dormant mode (no interval if disabled)
  // FIX-2026-08-27 Phase 3a C2: gate by License.features.autoReserve (premium feature, opt-in).
  //   - Basic license defaults OFF; pro license can enable via admin License.features.autoReserve = true.
  //   - When gated, manual PUT /api/wallet/auto-reserve/config will still PERSIST but the
  //     scheduler won't run. Users see this state on /wallet.html (tier badge in next phase).
  const licenseService = require('./services/licenseService');
  // FIX-2026-09-21: BTC Trend Pattern — global monitor (BTCUSDT 1h).
  //   - Runs BEFORE autoReserve.start() so the BTC mode state is populated
  //     before autoReserve reads it (future integration).
  //   - Not license-gated — always runs (read-only public Binance data).
  btcTrendMonitor.start();
  if (licenseService.isFeatureEnabled('autoReserve')) {
    autoReserve.start();
  } else {
    logger.info('server: autoReserve skipped (License.features.autoReserve === false or no license)');
  }
  // FIX-2026-09-21: BTC-driven autoReserve — subscribes 'btc-trend:mode' event,
  //   applies preset to AppConfig.autoReserve* when BTC mode changes.
  //   No-op when disabled. Always starts (cheap — just DB read + optional subscribe).
  autoReserveBtcDriven.start();

  // FIX-2026-08-30 Phase 4: Auto-Timing (heatmap-driven entry gate) — premium feature
  //   - License-gated: requires License.features.autoTiming === true
  //   - Master toggle in AppConfig.autoTimingEnabled (settings UI)
  //   - When both gates open: 30-min scheduler + eventBus listeners for trade:update
  if (licenseService.isFeatureEnabled('autoTiming')) {
    autoTiming.start();
  } else {
    logger.info('server: autoTiming skipped (License.features.autoTiming === false or no license)');
  }

  // FIX-2026-08-26: OnePercentBot-Admin monitor — heartbeat (5min) + command poll (1min)
  //   - ADMIN_ENABLED=true required (default OFF)
  //   - Provides admin with machine health + accepts remote pause/resume/kill/force_close_all
  //   - No-op if ADMIN_ENABLED != 'true' or ADMIN_LICENSE_KEY missing
  // FIX-2026-08-26: bug fix — botManager.listBots() doesn't exist AND trader.running is
  //   unreliable across hot-reload. Read Bot model directly (same source adminSnapshot uses)
  //   so admin dashboard + admin UI agree on counts.
  try {
    const Bot = require('./db/models/Bot');
    const tradeStats = require('./core/tradeStats');
    adminMonitor.start({
      botManager,
      eventBus,
      getMetrics: async () => {
        let runningBots = 0;
        let activePositions = 0;
        try {
          // Same definition as /api/admin/snapshot (single source of truth)
          const bots = await Bot.find({ deletedAt: null, enabled: true }).select('_id').lean();
          runningBots = bots.length;
          // active positions from Trade collection (sum across bots)
          const perBot = await tradeStats.aggregateActivePositionsPerBot();
          for (const v of Object.values(perBot || {})) activePositions += Number(v) || 0;
        } catch (err) {
          logger.warn({ err: err.message }, 'getMetrics: query failed');
        }
        return {
          runningBots,
          activePositions,
          uptime: Math.floor(process.uptime()),
          botVersion: require('../package.json').version,
        };
      },
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'adminMonitor start failed (non-fatal)');
  }

  // FIX-2026-09-09: OneClick Update — start update checker AFTER adminMonitor
  //   (so we already have licenseKey + adminUrl loaded). Polls /api/release/latest
  //   every 24h (configurable via ADMIN_UPDATE_CHECK_MS), emits `updateAvailable`
  //   on eventBus + dispatches Telegram notification. Skipped if ADMIN_ENABLED
  //   is not 'true' (handled inside start()).
  try {
    const updateChecker = require('./services/updateChecker');
    updateChecker.start();
  } catch (err) {
    logger.warn({ err: err.message }, 'updateChecker start failed (non-fatal)');
  }

  // Phase 4-2026-08-29: chatLocalStore bootstrap — load chatDisplayName from AppConfig,
  //   seed machineId + customerTag so chatOutbox.enqueue() resolves the right name.
  try {
    const chatLocalStore = require('./services/chatLocalStore');
    const { getMachineId } = require('./admin-monitor/machineId');
    chatLocalStore.setMachineId(getMachineId());
    chatLocalStore.setCustomerTag(adminMonitor.config.customerTag || '');
    const AppConfig = require('./db/models/AppConfig');
    const cfg = await AppConfig.findOne({ key: 'singleton' }).lean();
    chatLocalStore.setDisplayName((cfg && cfg.chatDisplayName) || '');
    logger.info({
      displayName: chatLocalStore.getDisplayName(),
      resolved: chatLocalStore.resolveDisplayName(),
      machineId: getMachineId().slice(0, 12) + '...',
    }, 'chatLocalStore bootstrapped');
  } catch (err) {
    logger.warn({ err: err.message }, 'chatLocalStore bootstrap failed (non-fatal)');
  }

  // Graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    try { healthMonitor.stop(); } catch (e) { /* ignore */ }
    try { positionWatchdog.stop(); } catch (e) { /* ignore */ }
    try { autoBnbBuyer.stop(); } catch (e) { /* ignore */ }
    try { autoAddBot.stop(); } catch (e) { /* ignore */ }
    try { delistMonitor.stop(); } catch (e) { /* ignore */ }
    try { autoDeleteBot.stop(); } catch (e) { /* ignore */ }
    try { walletSnapshot.stop(); } catch (e) { /* ignore */ }
    try { capitalFlowService.stop(); } catch (e) { /* ignore */ }
    try { autoReserve.stop(); } catch (e) { /* ignore */ }
    try { btcTrendMonitor.stop(); } catch (e) { /* ignore */ }
    try { autoReserveBtcDriven.stop(); } catch (e) { /* ignore */ }
    try { autoTiming.stop(); } catch (e) { /* ignore */ }
    try { autoUnderwaterV2.stop(); } catch (e) { /* ignore */ }
    try { aiRegimeService.stop(); } catch (e) { /* ignore */ }
    try { aiQuantSupervisor.stop(); } catch (e) { /* ignore */ }
    try { waitingSellRecovery.stop(); } catch (e) { /* ignore */ }
    try { require('./services/reconcileAudit').stop(); } catch (e) { /* ignore */ }
    try { adminMonitor.stop(); } catch (e) { /* ignore */ }
    try { await botManager.flushActiveTimeOnShutdown(); } catch (e) { /* ignore */ }
    try { await botManager.stop(); } catch (e) { /* ignore */ }
    server.close(() => {
      db.disconnect().finally(() => {
        process.exit(exitCode);
      });
    });
    setTimeout(() => {
      logger.warn('force exit after 10s');
      process.exit(1);
    }, 10000);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // FIX-2026-11-19: uncaughtException = process state is undefined (half-applied DB/order updates in
  //   memory) → log, graceful shutdown (stops traders, flushes), exit(1) so PM2 restarts with backoff.
  //   Startup reconcile re-syncs open trades from Binance. (0 occurrences in logs since 2026-10-30.)
  process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message, stack: err.stack }, 'uncaughtException — shutting down for a clean restart');
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (err) => {
    logger.error({ err: err && err.message ? err.message : err }, 'unhandledRejection');
  });
}

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal error during startup');
  process.exit(1);
});