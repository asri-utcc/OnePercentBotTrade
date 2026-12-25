'use strict';

const express = require('express');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const cookieParser = require('cookie-parser'); // 2026-08-09: Telegram Login — read tg_login_token cookie
const fs = require('fs');
const path = require('path');

const config = require('../config');
const logger = require('./utils/logger');
const { ErrorRateLimiter } = require('./utils/errorRateLimiter');

// Rate-limit noisy ECONNREFUSED errors (e.g. during MongoDB outage) so
// we don't fill the log with one line per failed request.
const errorRateLimiter = new ErrorRateLimiter({ windowMs: 60_000, maxPerWindow: 5 });

const authRoutes = require('./api/routes/auth.routes');
const licenseRoutes = require('./api/routes/license.routes'); // FIX-2026-08-26 Phase 3a: /api/license/* for Settings page UI
const botRoutes = require('./api/routes/bot.routes');
const tradeRoutes = require('./api/routes/trade.routes');
const signalRoutes = require('./api/routes/signal.routes');
const chartRoutes = require('./api/routes/chart.routes');
const backtestRoutes = require('./api/routes/backtest.routes');
const accountRoutes = require('./api/routes/account.routes');
const fxRoutes = require('./api/routes/fx.routes');
const healthRoutes = require('./api/routes/health.routes');
const scanRoutes = require('./api/routes/scan.routes');
const bnbAutoBuyRoutes = require('./api/routes/bnbAutoBuy.routes'); // FIX-2026-08-05: auto-buy BNB
const autoAddBotRoutes = require('./api/routes/autoAddBot.routes'); // FIX-2026-08-07: auto add new bot
const adminRoutes = require('./api/routes/admin.routes'); // FIX-2026-08-08: master config + admin endpoints
// 2026-08-19: Wallet — holdings + USDT reserve
const walletRoutes = require('./api/routes/wallet.routes');
// FIX-2026-07-24: Telegram + History (ใหม่)
const telegramRoutes = require('./api/routes/telegram.routes');
const historyRoutes = require('./api/routes/history.routes');
// FIX-2026-07-29: PnL Calendar + PnL Chart (ใหม่)
const pnlRoutes = require('./api/routes/pnl.routes');
// 2026-08-06: Daily Profit Target gauge (radial gauge below navbar)
const dailyTargetRoutes = require('./api/routes/dailyTarget.routes');
// 2026-08-23: Live Binance API weight gauge (navbar pill)
const rateLimitRoutes = require('./api/routes/rateLimit.routes');
// FIX-2026-08-26 Phase 2c-v2: Consent routes on the bot's main port —
//   public (no requireAuth) so first-run users can decide before logging in.
const consentRoutes = require('./api/routes/consent.routes');
// Phase 4-2026-08-29: Chat routes — community room + DM to admin
const chatRoutes = require('./api/routes/chat.routes');
// FIX-2026-09-21: BTC Trend Pattern — global background monitor snapshot
const btcTrendRoutes = require('./api/routes/btcTrend.routes');
// FIX-2026-09-22: OneClick Update — admin pushes a release manifest to this bot
//   immediately after publish (admin uses X-License-Key auth; humans get the
//   session-gated /api/app/* endpoints for their own actions).
const { requireAuthOrLicenseKey } = require('./api/middleware/auth');
const adminMonitorConfig = require('./admin-monitor/config');

function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  function getForwardedPrefix(req) {
    const raw = String(req.headers['x-forwarded-prefix'] || '').trim().replace(/\/+$/, '');
    return /^\/[a-zA-Z0-9_-]+$/.test(raw) ? raw : '';
  }

  // ─── Security headers (lightweight — ไม่ใช้ helmet เพื่อลด dependencies) ─
  app.use((req, res, next) => {
    const prefix = getForwardedPrefix(req);
    // ป้องกัน MIME sniffing
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // ป้องกัน clickjacking (อนุญาต SAMEORIGIN เมื่อรันใต้ reverse proxy subpath ของ Dashboard)
    res.setHeader('X-Frame-Options', prefix ? 'SAMEORIGIN' : 'DENY');
    // ปิด XSS filter ของ browser (แนะนำโดย OWASP — เพราะ buggy)
    res.setHeader('X-XSS-Protection', '0');
    // บอก browser ว่าเราไม่ควรถูก embed ที่อื่น (กัน referer leak)
    res.setHeader('Referrer-Policy', 'no-referrer');
    // ถ้าใช้ HTTPS (ผ่าน reverse proxy) — บอก browser ให้ upgrade
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    // API responses ไม่ควร cache
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    }
    // Static JS/CSS — บังคับให้ browser revalidate ทุกครั้ง (กัน cache ของโค้ดใหม่
    // ที่ user แก้แล้ว แต่ browser ยังโหลดไฟล์เก่า) — Express.static จะตั้ง ETag อยู่แล้ว
    // ส่ง 304 ถ้าไฟล์ไม่เปลี่ยน เลยไม่เปลือง bandwidth
    if (/\.(js|css|html)$/.test(req.path) || req.path === '/') {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
    next();
  });

  app.use(express.json({ limit: '1mb' })); // FIX-2026-09-08: rolled back from 5mb — shareCard send-telegram now uses multer (multipart) so it bypasses express.json entirely. Keep default 1mb to minimize attack surface for other endpoints.
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // 2026-08-09: Cookie parser (ต้องมาก่อน session — ใช้ใน /api/auth/login-telegram/* เพื่ออ่าน tg_login_token)
  app.use(cookieParser());

  // Session
  app.use(session({
    // FIX-2026-09-09: per-instance cookie name — see config.sessionCookieName.
    //   Defaults to 'connect.sid' for single-instance back-compat. Multi-instance
    //   deployments set SESSION_COOKIE_NAME per .env.<name>.
    name: config.sessionCookieName,
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 วัน
      sameSite: 'lax',
      // FIX-2026-11-19: 'auto' — Secure flag when the request is HTTPS (direct or via Caddy
      //   X-Forwarded-Proto; trust proxy=1 above), plain cookie for LAN http:// access
      secure: 'auto',
    },
    store: MongoStore.create({
      mongoUrl: config.mongoUri,
      collectionName: 'sessions',
      ttl: 7 * 24 * 60 * 60,
    }),
  }));

  // 2026-08-09: Password & Sessions Manager — update lastSeenAt ทุก authenticated request
  //   - ใช้สำหรับแสดง "last active 5 min ago" ในหน้า Sessions Manager
  //   - skip /api/auth/login + /api/auth/status (ยังไม่ authenticate)
  //   - throttle: เขียน session ทุก 60s ต่อ session (กัน Mongo write storm)
  app.use((req, res, next) => {
    if (!req.session || !req.session.authenticated) return next();
    if (req.path.startsWith('/api/auth/login') || req.path.startsWith('/api/auth/status')) return next();
    const now = Date.now();
    const last = req.session.lastSeenAt ? new Date(req.session.lastSeenAt).getTime() : 0;
    if (now - last >= 60 * 1000) {
      req.session.lastSeenAt = new Date().toISOString();
    }
    next();
  });

  // Request log
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - start;
      logger.debug({ method: req.method, url: req.url, status: res.statusCode, ms }, 'http');
    });
    next();
  });

  // API
  app.use('/api/auth', authRoutes);
  app.use('/api/license', licenseRoutes); // FIX-2026-08-26 Phase 3a: license info + refresh for Settings UI
  app.use('/api/bots', botRoutes);
  app.use('/api/trades', tradeRoutes);
  app.use('/api/signals', signalRoutes);
  app.use('/api/chart', chartRoutes);
  app.use('/api/backtest', backtestRoutes);
  app.use('/api/account', accountRoutes);
  app.use('/api/fx', fxRoutes);
  app.use('/api/health', healthRoutes);
  app.use('/api/scan', scanRoutes);
  app.use('/api/bnb-auto-buy', bnbAutoBuyRoutes); // FIX-2026-08-05
  app.use('/api/auto-add-bot', autoAddBotRoutes); // FIX-2026-08-07
  app.use('/api/admin', adminRoutes); // FIX-2026-08-08: master config + force-run autoDeleteBot
  app.use('/api/wallet', walletRoutes); // 2026-08-19: wallet holdings + USDT reserve
  // FIX-2026-07-24: register telegram + history
  app.use('/api/telegram', telegramRoutes);
  // FIX-2026-07-29: register pnl (calendar + series)
  app.use('/api/pnl', pnlRoutes);
  app.use('/api/history', historyRoutes);
  app.use('/api/daily-target', dailyTargetRoutes); // 2026-08-06: Daily Profit Target gauge
  app.use('/api/system', rateLimitRoutes); // 2026-08-23: live Binance API weight gauge
  app.use('/api/coins', require('./api/routes/coin.routes')); // FIX-2026-08-01: coin info aggregator
  app.use('/api/auto-timing', require('./api/routes/autoTiming.routes')); // FIX-2026-08-30 Phase 4
// FIX-2026-08-21: Trade Analysis aggregator (includes soft-deleted bots)
app.use('/api/analysis', require('./api/routes/analysis.routes'));
// FIX-2026-08-26: Admin Snapshot — read-only aggregated bot state for OnePercentBot-Admin
app.use('/api/admin/snapshot', require('./api/routes/adminSnapshot.routes'));

// FIX-2026-08-26 Phase 2c-v2: Consent routes (public; first-run users can decide pre-login)
app.use('/api/consent', consentRoutes);
// 2026-09-02: Share Daily PnL Card — POST /api/share-card/send-telegram
app.use('/api/share-card', require('./api/routes/shareCard.routes'));

// Phase 4-2026-08-29: Chat routes (requireAuth) — community + DM to admin
app.use('/api/chat', chatRoutes);
// FIX-2026-09-21: BTC Trend Pattern — current mode snapshot for Settings mini-widget
app.use('/api/btc-trend', btcTrendRoutes);
// FIX 2026-09-04: chat v2 attachment routes removed per user request.

// FIX-2026-08-26: App version endpoint — public, used by navbar to show user what version is running
app.get('/api/app/version', (_req, res) => {
  res.json({ version: require('../package.json').version });
});

// FIX-2026-09-09: OneClick Update — status + apply endpoints (session-auth required)
const updateChecker = require('./services/updateChecker');
const updateOrchestrator = require('./services/updateOrchestrator');
const { denyIfBusy } = require('./middleware/updateAuth');

function _updateAuthGate(req, res, next) {
  // Same inline pattern as src/app.js line 224 (existing convention).
  if (!req.session || req.session.authenticated !== true) {
    return res.status(401).json({ error: 'login required' });
  }
  next();
}

app.get('/api/app/update-status', _updateAuthGate, (_req, res) => {
  // Compiles what the navbar pill + modal need: current vs latest + manifest
  // payload cached by updateChecker. Cheap JSON read (data/update-checker-state.json).
  const cur = require('../package.json').version;
  const state = updateChecker.getLastNotification();
  const cached = state.lastNotifiedManifest || null;
  // FIX-2026-09-30: bumped to 2.7.4 (verify update-status fix end-to-end)
  // FIX-2026-09-30: bumped to 2.7.7 (live test of full update cycle — bots at 2.7.6)
  // FIX-2026-10-01: bumped to 2.7.9 (release republish — no code changes vs 2.7.8)
  // FIX-2026-09-30: availability must be based on what we've been NOTIFIED about
  // (lastNotifiedVersion — set by either poll OR push), not lastSeenLatest which
  // gets overwritten every poll. If the bot polls a different channel than what
  // admin just pushed to, lastSeenLatest lags behind lastNotifiedVersion and
  // the old condition `lastSeen === cached === lastNotified` becomes false,
  // hiding a real available update.
  const candidateVersion = state.lastNotifiedVersion || (state.lastSeenLatest && state.lastSeenLatest.version) || null;
  const dismissed = !!(state.lastDismissedVersion && state.lastDismissedVersion === candidateVersion);
  const isAvail = !!(candidateVersion && cached && cached.version === candidateVersion
    && require('./services/updateChecker')._compareSemver(candidateVersion, cur) > 0
    && !dismissed);
  const adminUrl = (process.env.ADMIN_URL || 'http://localhost:6016');
  res.json({
    available: isAvail,
    critical: isAvail && cached.critical === true,
    current: cur,
    latest: candidateVersion,
    lastNotifiedVersion: state.lastNotifiedVersion || null,
    lastCheckedAt: state.lastCheckedAt || null,
    dismissed,
    // Full manifest payload (cached at notify-time) so the modal can POST
    // /api/app/apply-update without re-fetching from admin.
    downloadUrl: cached ? `${adminUrl}/api/release/download/${cached.version}` : null,
    tarballSha256: cached ? cached.tarballSha256 : null,
    tarballBytes: cached ? cached.tarballBytes : null,
    changelog: cached ? cached.changelog : '',
    manifestHash: cached ? cached.manifestHash : null,
    migrations: cached && Array.isArray(cached.migrations) ? cached.migrations : [],
    releaseDate: cached ? cached.publishedAt : null,
  });
});

app.post('/api/app/update-dismiss', _updateAuthGate, (req, res) => {
  const v = (req.body && req.body.version) || null;
  if (!v) return res.status(400).json({ error: 'version required' });
  updateChecker.dismissVersion(v);
  res.json({ ok: true });
});

// Phase 3 & 4 (2026-12-25): AI 3-Layer Quant Status & On-Demand Supervisor Endpoints
app.get('/api/ai/status', _updateAuthGate, (req, res) => {
  try {
    const aiMetaFilter = require('./core/aiMetaFilter');
    const aiRegimeService = require('./services/aiRegimeService');
    const aiQuantSupervisor = require('./services/aiQuantSupervisor');
    const quantEntryFilter = require('./core/quantEntryFilter');
    res.json({
      ok: true,
      enabled: process.env.QUANT_AI_ENABLED !== 'false',
      mlMode: process.env.AI_ML_MODE || 'active',
      layer1_ml: aiMetaFilter.getModelStatus(),
      layer2_regime: aiRegimeService.getCurrentRegime(),
      layer3_supervisor: aiQuantSupervisor.getStatus(),
      btcShield: quantEntryFilter.getBtcShieldStatus(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai/supervisor/run', _updateAuthGate, async (req, res) => {
  try {
    const aiRegimeService = require('./services/aiRegimeService');
    const aiQuantSupervisor = require('./services/aiQuantSupervisor');
    const regime = await aiRegimeService.refresh();
    const report = await aiQuantSupervisor.runOnce({ source: 'manual_api' });
    res.json({ ok: true, regime, report });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/app/apply-update', _updateAuthGate, denyIfBusy, async (req, res) => {
  // Body: { version, tarballUrl, sha256, migrations, manifestHash?, tarballBytes? }
  // Returns once phase 7 (pm2 reload) begins; the process will be terminated by
  // pm2 shortly after, so we return immediately on success.
  const body = req.body || {};
  if (!body.version || !body.tarballUrl || !body.sha256) {
    return res.status(400).json({ error: 'version, tarballUrl, sha256 required' });
  }
  try {
    // Don't await full completion — pm2 reload kills this process. Kick off async
    // and return quickly. We persist the jobId so the client can poll status later.
    const job = updateOrchestrator.applyUpdate(body).catch((err) => {
      logger.error({ err: err.message }, 'applyUpdate: failed');
    });
    // Wait until phase 4 (swap) completes so we know the new code is staged
    // (we can let it continue to phase 7 in the background — pm2 reload will
    // terminate the process, but the new pm2 worker will start up with new src).
    // Simpler: just respond after a short delay so client sees progress.
    setTimeout(() => {
      res.json({
        ok: true,
        note: 'update running in background; bot will reload via pm2',
      });
    }, 1500);
    // don't await job — leak promise intentionally (orchestrator handles its own state)
  } catch (err) {
    logger.error({ err: err.message }, 'apply-update: failed to start');
    res.status(500).json({ error: err.message || 'update failed' });
  }
});

// FIX-2026-09-22: OneClick Update — admin pushes a release manifest to this
//   bot immediately after publishing. Reachable only by the admin that owns
//   this bot's license (X-License-Key) or a logged-in human (session cookie).
//   Idempotent — repeated pushes for the same version are no-ops, and a
//   version ≤ current or already-dismissed is ignored without emitting.
app.post('/api/release/push-update', requireAuthOrLicenseKey, (req, res) => {
  const body = req.body || {};
  const version = String(body.version || '').trim();
  const tarballSha256 = String(body.tarballSha256 || '').trim();
  const manifestHash = String(body.manifestHash || '').trim();
  if (!version || !tarballSha256 || !manifestHash) {
    return res.status(400).json({ error: 'version, tarballSha256, manifestHash required' });
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9a-zA-Z]+)*$/.test(version)) {
    return res.status(400).json({ error: `invalid version '${version}'` });
  }
  const current = require('../package.json').version;
  const cmp = updateChecker._compareSemver(version, current);
  if (cmp <= 0) {
    logger.info({ version, current }, 'push-update: ignored older/equal version');
    return res.json({ ok: true, ignored: 'older-version', currentVersion: current, latestVersion: version });
  }
  // Honour existing dismissal — user said no, don't pester.
  const state = updateChecker.getLastNotification();
  if (state.lastDismissedVersion === version) {
    logger.info({ version }, 'push-update: ignored previously-dismissed version');
    return res.json({ ok: true, ignored: 'dismissed', currentVersion: current, latestVersion: version });
  }
  // Min-version gate (mirror of poll path)
  const minV = body.minBotVersion || '0.0.0';
  if (updateChecker._compareSemver(current, minV) < 0) {
    logger.info({ version, current, minV }, 'push-update: ignored — current below minBotVersion');
    return res.json({ ok: true, ignored: 'min-version-not-met', currentVersion: current, latestVersion: version, required: minV });
  }
  // Apply. The helper does: write state, emit updateAvailable on event bus,
  // dispatch TG notification, log. The event bus emission triggers the WS
  // forwarder to push `updateAvailable` to every open browser tab.
  const payload = updateChecker.forceApplyManifest({
    manifest: {
      version,
      channel: body.channel || 'stable',
      tarballSha256,
      manifestHash,
      tarballBytes: Number(body.tarballBytes) || 0,
      changelog: String(body.changelog || ''),
      critical: body.critical === true || body.critical === 'true',
      migrations: Array.isArray(body.migrations) ? body.migrations : (typeof body.migrations === 'string' && body.migrations ? body.migrations.split(',').map((s) => s.trim()).filter(Boolean) : []),
      publishedAt: body.publishedAt || new Date().toISOString(),
      minBotVersion: minV,
    },
    adminUrl: process.env.ADMIN_URL || 'http://localhost:6016',
    source: 'push',
  });
  logger.info({ version, current, source: 'push' }, 'push-update: manifest applied');
  return res.json({ ok: true, currentVersion: payload.currentVersion, latestVersion: payload.latestVersion });
});

  // Health
  app.get('/health', (req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  // FIX-2026-08-26 Phase 2c-v2: Top-level /consent (full-page) MUST be registered BEFORE
  //   the auth-gating static catch-all below — otherwise the user would be redirected
  //   to /login.html instead of seeing the consent form. Public on purpose: consent
  //   must be reachable pre-login so the first-run overlay on /login.html works.
  app.get('/consent', consentRoutes.page);

  // ─── Static files (HTML auth-gated) ──────────────────────────────
  // 2026-08-10: ล็อค HTML/JS ทุกหน้ายกเว้น login + favicon + CSS + /js/api.js
  //   - ป้องกัน AI/AI-coding-tool scrape HTML/JS labels + feature names + modal flow
  //   - session lookup จาก MongoDB เกิดขึ้นอยู่แล้ว (express-session global) → overhead ≈ 0
  //   - ไฟล์ HTML ที่ต้อง auth → Cache-Control: no-store (กัน back-button cache leak หลัง logout)
  //   - Public (whitelist): /login.html, /favicon.svg, /css/*, /js/api.js, /js/botConfigIO.js
  //   - ทุก path อื่น → ต้อง session.authenticated === true ถึงจะเห็นเนื้อหา
  const PUBLIC_EXACT = new Set(['/login.html', '/favicon.svg', '/consent', '/manifest.json', '/sw.js']); // FIX-2026-08-26 Phase 2c-v2: /consent reachable pre-login (top-level handler also registers it, belt-and-braces)
  const PUBLIC_PREFIXES = ['/css/', '/js/api.js', '/js/botConfigIO.js', '/js/pwa.js', '/icons/'];

  function isPublicStaticPath(p) {
    if (PUBLIC_EXACT.has(p)) return true;
    return PUBLIC_PREFIXES.some((prefix) => p.startsWith(prefix));
  }

  const serveStatic = express.static(config.paths.public, {
    index: 'index.html',
    setHeaders: (res, filePath) => {
      // HTML ที่ต้อง auth → ห้าม cache (กัน back-button cache leak หลัง logout)
      // Public HTML (login.html) → browser cache ได้ตามปกติ (Etag + 304)
      if (filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.endsWith('.html') && !filePath.endsWith('login.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
      }
    },
  });

  function buildPrefixShimScript(prefix) {
    const P = JSON.stringify(prefix);
    return `<script>(function(){var P=${P};window.__BASE_PATH__=P;function fix(u){if(typeof u==="string"&&u.charAt(0)==="/"&&u.charAt(1)!=="/"&&u.indexOf(P+"/")!==0&&u!==P)return P+u;return u;}var _f=window.fetch;if(_f){window.fetch=function(input,init){if(typeof input==="string")input=fix(input);else if(input&&typeof input.url==="string"){try{var parsed=new URL(input.url,location.origin);if(parsed.origin===location.origin&&parsed.pathname.indexOf(P+"/")!==0&&parsed.pathname!==P){input=new Request(P+parsed.pathname+parsed.search+parsed.hash,input);}}catch(e){}}return _f.call(this,input,init);};}var _WS=window.WebSocket;if(_WS){window.WebSocket=function(url,protocols){try{var u=new URL(url,location.href);if(u.host===location.host&&u.pathname.indexOf(P+"/")!==0){u.pathname=P+u.pathname;url=u.toString();}}catch(e){}return protocols!==undefined?new _WS(url,protocols):new _WS(url);};window.WebSocket.prototype=_WS.prototype;window.WebSocket.CONNECTING=_WS.CONNECTING;window.WebSocket.OPEN=_WS.OPEN;window.WebSocket.CLOSING=_WS.CLOSING;window.WebSocket.CLOSED=_WS.CLOSED;}document.addEventListener("click",function(ev){var a=ev.target&&ev.target.closest?ev.target.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href");if(h&&h.charAt(0)==="/"&&h.charAt(1)!=="/"&&h.indexOf(P+"/")!==0&&h!==P){a.setAttribute("href",P+h);}},true);})();</script>`;
  }

  function sendPrefixedStatic(req, res, next, prefix) {
    const publicRoot = path.resolve(config.paths.public);
    let relPath = req.path === '/' ? '/index.html' : req.path;
    const resolved = path.resolve(publicRoot, '.' + relPath);
    if (!resolved.startsWith(publicRoot + path.sep) && resolved !== publicRoot) {
      return res.status(403).end();
    }
    const ext = path.extname(resolved).toLowerCase();
    if (ext !== '.html' && ext !== '.js') {
      return serveStatic(req, res, next);
    }
    let targetFile = resolved;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      if (ext === '.html' || req.path === '/') {
        targetFile = path.join(publicRoot, 'index.html');
      } else {
        return serveStatic(req, res, next);
      }
    }
    let body = fs.readFileSync(targetFile, 'utf8');
    if (targetFile.endsWith('.html')) {
      body = body
        .replace(/(href|src)="\/(?!\/)/g, `$1="${prefix}/`)
        .replace(/location\.href\s*=\s*'\/(?!\/)/g, `location.href = '${prefix}/`)
        .replace(/location\.href\s*=\s*"\/(?!\/)/g, `location.href = "${prefix}/`);
      const shim = buildPrefixShimScript(prefix);
      if (/<head[^>]*>/i.test(body)) {
        body = body.replace(/<head[^>]*>/i, (m) => `${m}\n  ${shim}`);
      } else {
        body = shim + body;
      }
      if (!targetFile.endsWith('login.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
      }
      res.type('text/html; charset=utf-8').send(body);
      return;
    }
    // .js file under subpath prefix
    body = body
      .replace(/location\.href\s*=\s*'\/(?!\/)/g, `location.href = '${prefix}/`)
      .replace(/location\.href\s*=\s*"\/(?!\/)/g, `location.href = "${prefix}/`)
      .replace(/location\.href\s*=\s*`\/(?!\/)/g, `location.href = \`${prefix}/`)
      .replace(/(href|src)="\/(?!\/)/g, `$1="${prefix}/`)
      .replace(/(href|src)='\/(?!\/)/g, `$1='${prefix}/`)
      .replace(/navigator\.serviceWorker\.register\(\s*['"]\/sw\.js['"]\s*\)/g, 'Promise.resolve(null)');
    res.type('application/javascript; charset=utf-8').send(body);
  }

  app.get(/^\/(?!api\/|health).*/, (req, res, next) => {
    const prefix = getForwardedPrefix(req);

    // 1. Public static → serve ทันที ไม่ต้อง auth (login.html, favicon, CSS, core JS)
    if (isPublicStaticPath(req.path)) {
      if (prefix) return sendPrefixedStatic(req, res, next, prefix);
      return serveStatic(req, res, next);
    }

    // 2. Auth required
    if (!req.session || req.session.authenticated !== true) {
      // Programmatic / non-browser → JSON 401
      if (!req.accepts('html')) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      // Browser → redirect to login (เก็บ original URL ไว้ redirect กลับหลัง login)
      const orig = req.originalUrl || req.path;
      const redirectTarget = prefix ? `${prefix}${orig.startsWith('/') ? orig : '/' + orig}` : orig;
      const redirectTo = encodeURIComponent(redirectTarget);
      logger.debug({ path: req.path, prefix, ip: req.ip }, 'static: redirect to login (unauthenticated)');
      return res.redirect(`${prefix}/login.html?next=${redirectTo}`);
    }

    // 3. Authenticated → serve static. ถ้าไฟล์ไม่มี → fallback to index.html (SPA)
    if (prefix) return sendPrefixedStatic(req, res, next, prefix);
    return serveStatic(req, res, (err) => {
      if (err && err.statusCode === 404) {
        return res.sendFile(path.join(config.paths.public, 'index.html'));
      }
      return next(err);
    });
  });

  // Error handler
  app.use((err, req, res, next) => {
    // Rate-limit noisy ECONNREFUSED so we don't spam logs during DB outages.
    // Still surface 503 to the client so dashboard can show a clear error.
    if (err && err.message && err.message.includes('ECONNREFUSED')) {
      const shouldLog = errorRateLimiter.shouldLog('ECONNREFUSED');
      if (shouldLog) {
        logger.error(
          { err: err.message, suppressed: errorRateLimiter.count('ECONNREFUSED') > 1, stack: err.stack },
          'request error (mongo unreachable)'
        );
      }
      return res.status(503).json({ error: 'Database temporarily unavailable, retrying…' });
    }
    logger.error({ err: err.message, stack: err.stack }, 'request error');
    res.status(500).json({ error: err.message || 'Internal Server Error' });
  });

  return app;
}

module.exports = { createApp };