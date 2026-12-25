'use strict';

/**
 * FIX-2026-08-26: License gate — runtime enforcement of admin-issued license
 *
 * Without a valid license (or if admin revokes it), the bot refuses to start.
 * Periodic re-validation catches mid-session revocations.
 *
 * Flow:
 *   1. Bot startup → call validate() → if fails, throw → process exits
 *   2. Periodic check (every REVALIDATE_MS) → if revoked, pause botManager + emit event
 *   3. validate() uses the same admin /api/instances/validate endpoint
 *
 * Machine binding: the admin's Machine record (created by heartbeat) is required
 *   for validation to succeed. So a fresh clone on a new machine cannot run
 *   without admin first registering the machine + license.
 *
 * This is the runtime anti-piracy layer. Combined with admin's license
 * issuance flow, junior colleagues cloning the public GitHub repo cannot run
 * the bot without an admin-issued license bound to their machineId.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const config = require('./config');
const { getMachineId } = require('./machineId');
const eventBus = require('../services/eventBus'); // FIX-2026-08-26 Phase 2f
const rootLogger = require('../utils/logger');

const logger = rootLogger.child ? rootLogger.child({ module: 'admin-monitor/license-gate' }) : rootLogger;

const REVALIDATE_MS = parseInt(process.env.ADMIN_LICENSE_REVALIDATE_MS || '3600000', 10); // 1h

// FIX-2026-10-01: License-validate HTTP retry — admin at thaiddns.com:6016 sometimes
//   blips on bot boot (one observed incident: 10s timeout on first attempt →
//   botManager skipped → all bots dormant 1.5h until manual restart). Add 3-attempt
//   retry with backoff so transient network blips don't block botManager.start().
//   Worst-case added latency: 10s timeout × 3 attempts + 3s + 6s backoff = ~39s
//   (one-time, on startup). Periodic revalidation (1h tick) benefits too.
//   Override via env LICENSE_VALIDATE_MAX_RETRIES=1 to disable retries.
//   Test override: LICENSE_VALIDATE_RETRY_DELAYS_MS=0,0 → no backoff between attempts.
const VALIDATE_MAX_RETRIES = Math.max(1, parseInt(process.env.LICENSE_VALIDATE_MAX_RETRIES || '3', 10));
const VALIDATE_RETRY_DELAYS_MS = (process.env.LICENSE_VALIDATE_RETRY_DELAYS_MS || '3000,6000')
  .split(',')
  .map((s) => Math.max(0, parseInt(s, 10) || 0));

let _botManager = null;
let _interval = null;
let _bootRetryTimer = null;
let _onRestoredCallback = null;
let _lastValidLicense = null;
let _lastValidatedAt = null;

function _postJson(targetUrl, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const data = Buffer.from(JSON.stringify(body));
    const opts = {
      method: 'POST',
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': data.length,
        ...headers,
      },
      timeout: 10000,
    };
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        try {
          const json = text ? JSON.parse(text) : {};
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else {
            const err = new Error(json.message || json.error || `HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            err.body = json;
            reject(err);
          }
        } catch (e) {
          reject(new Error(`Invalid JSON: ${text.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('License validate timeout')));
    req.write(data);
    req.end();
  });
}

/**
 * FIX-2026-10-01: Retry wrapper around _postJson for license validate.
 *   - 3 attempts max by default (override via env LICENSE_VALIDATE_MAX_RETRIES)
 *   - Delays: 0 before attempt 1, 3s before attempt 2, 6s before attempt 3
 *   - Worst-case latency: 10s timeout × 3 + 3s + 6s backoff = ~39s
 *   - Returns on first success; throws the LAST error after final attempt
 */
async function _postJsonWithRetry(targetUrl, body, headers = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= VALIDATE_MAX_RETRIES; attempt += 1) {
    const delayIdx = attempt - 2; // delay array index for attempt N (attempt 2 → index 0)
    const delayMs = (attempt > 1 && VALIDATE_RETRY_DELAYS_MS[delayIdx] != null)
      ? VALIDATE_RETRY_DELAYS_MS[delayIdx] : 0;
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    try {
      return await _postJson(targetUrl, body, headers);
    } catch (err) {
      lastErr = err;
      const isLast = attempt === VALIDATE_MAX_RETRIES;
      logger.warn({
        attempt,
        maxAttempts: VALIDATE_MAX_RETRIES,
        delayMs,
        isLast,
        err: err.message,
        status: err.status,
      }, 'license-gate: validate HTTP failed' + (isLast ? ' (final)' : ' — retrying'));
    }
  }
  throw lastErr;
}

/**
 * One-shot validation. Throws on failure.
 * Returns license + machine info on success.
 */
async function validate({ throwOnFail = true } = {}) {
  if (!config.enabled || !config.licenseKey) {
    const err = new Error('admin-monitor disabled or ADMIN_LICENSE_KEY missing');
    err.code = 'NO_LICENSE';
    if (throwOnFail) throw err;
    return null;
  }

  const machineId = getMachineId();
  try {
    // FIX-2026-10-01: use retry wrapper to ride out one-off admin blips
    const res = await _postJsonWithRetry(
      `${config.url}/api/instances/validate`,
      { machineId },
      { 'X-License-Key': config.licenseKey }
    );
    _lastValidLicense = res.license;
    _lastValidatedAt = Date.now();
    // FIX-2026-08-26 Phase 2f: notify phone-home monitor on success
    try { eventBus.emit('admin:contact_success', { source: 'license_validate' }); } catch (e) { /* ignore */ }
    logger.info({
      owner: res.license?.owner,
      tier: res.license?.tier,
      expiresAt: res.license?.expiresAt,
      machineStatus: res.machine?.status,
    }, 'license-gate: validated');
    return res;
  } catch (err) {
    logger.warn({ err: err.message, status: err.status, body: err.body }, 'license-gate: validation failed');
    if (throwOnFail) {
      const e = new Error(`License validation failed: ${err.message} (status=${err.status || 'n/a'})`);
      e.code = 'LICENSE_INVALID';
      e.status = err.status;
      e.body = err.body;
      throw e;
    }
    return null;
  }
}

/**
 * Periodic re-validation. On revocation: pause botManager + emit event.
 */
class LicenseGate {
  start({ botManager } = {}) {
    _botManager = botManager;
    if (!config.enabled) {
      logger.info('license-gate: disabled (no ADMIN_ENABLED)');
      return;
    }
    if (!config.licenseKey) {
      logger.warn('license-gate: enabled but ADMIN_LICENSE_KEY missing');
      return;
    }
    if (_interval) return;
    _interval = setInterval(() => this._tick().catch(() => {}), REVALIDATE_MS);
    logger.info({ intervalMs: REVALIDATE_MS }, 'license-gate: periodic re-validation started');
  }

  onRestored(fn) {
    _onRestoredCallback = typeof fn === 'function' ? fn : null;
  }

  /**
   * FIX-2026-12-25: Fast boot-retry loop when initial validateLicense() fails due to
   *   transient network/Tailscale unreachable at server boot. Retries every 60s until
   *   validated, then invokes onRestored() to bootstrap botManager automatically.
   */
  scheduleBootRetry(onRestoredFn, retryMs = 60000) {
    if (typeof onRestoredFn === 'function') _onRestoredCallback = onRestoredFn;
    if (_bootRetryTimer) return;
    logger.warn({ retryMs }, 'license-gate: scheduling boot retry until admin reachable');
    _bootRetryTimer = setInterval(async () => {
      try {
        const res = await validate({ throwOnFail: false });
        if (res && _lastValidLicense) {
          clearInterval(_bootRetryTimer);
          _bootRetryTimer = null;
          logger.info('license-gate: boot retry validated — bootstrapping botManager');
          if (_onRestoredCallback) {
            await _onRestoredCallback();
          } else if (_botManager && !_botManager.running) {
            await _botManager.start();
          }
        }
      } catch (err) {
        logger.warn({ err: err.message }, 'license-gate: boot retry error');
      }
    }, retryMs);
  }

  stop() {
    if (_bootRetryTimer) {
      clearInterval(_bootRetryTimer);
      _bootRetryTimer = null;
    }
    if (_interval) {
      clearInterval(_interval);
      _interval = null;
      logger.info('license-gate: stopped');
    }
  }

  async _tick() {
    const wasValid = !!_lastValidLicense;
    try {
      const res = await validate({ throwOnFail: false });
      if (!res) {
        // Network/admin error during periodic re-check — do not falsely treat as restored
        return;
      }
      // FIX-2026-08-27 Phase 3a C1: re-run anti-tamper check on license re-validate.
      //   Catches: admin newly sets License.codeHash → bot reads it next revalidate →
      //   compares current src/ manifest against it. Mismatch → antiTamper:detected.
      //   No force=true: antiTamper's 5-min cache keeps this cheap (one hash per 5min
      //   even though revalidate fires hourly).
      try {
        const antiTamper = require('../services/antiTamper');
        const license = _lastValidLicense || {};
        await antiTamper.checkIntegrity({ licenseCodeHash: license.codeHash });
      } catch (e) {
        logger.warn({ err: e.message }, 'license-gate: anti-tamper re-check failed (non-fatal)');
      }
      // If we were invalid and now valid (admin re-issued or boot retry recovered), resume/start
      if (!wasValid) {
        if (_bootRetryTimer) {
          clearInterval(_bootRetryTimer);
          _bootRetryTimer = null;
        }
        if (_onRestoredCallback && (!_botManager || !_botManager.running)) {
          logger.warn('license-gate: license restored (never started) — running bootstrap');
          await _onRestoredCallback();
        } else if (_botManager?._paused && _botManager?.resume) {
          logger.warn('license-gate: license restored — resuming bot');
          await _botManager.resume();
        } else if (_botManager && !_botManager.running && _botManager.start) {
          logger.warn('license-gate: license restored (stopped) — starting bot');
          await _botManager.start();
        }
      }
    } catch (err) {
      // Treat any error as "no longer valid"
      if (wasValid) {
        logger.error({ err: err.message }, 'license-gate: license became invalid — pausing bot');
        _botManager?.pause?.('license_invalidated');
        _botManager?.setConfig?.('licenseRevoked', true);
        _lastValidLicense = null;
      }
    }
  }

  get isValid() { return !!_lastValidLicense; }
  get lastLicense() { return _lastValidLicense; }
  get lastValidatedAt() { return _lastValidatedAt; }
}

module.exports = new LicenseGate();
module.exports.validate = validate;
module.exports.REVALIDATE_MS = REVALIDATE_MS;
