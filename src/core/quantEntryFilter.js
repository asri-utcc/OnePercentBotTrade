'use strict';

/**
 * Quant Entry Filter (Phase 2 Upgrade — 2026-12-25)
 *
 * Two high-impact entry shields that eliminate catching falling knives:
 *   1. BTC Flash-Dump Shield (checkBtcFlashDump):
 *        Fetches BTCUSDT 5m klines (cached 30s, strictly fail-open on error).
 *        Blocks altcoin BUYs whenever BTC is actively dumping:
 *          - 15m return <= -0.60%, OR
 *          - 1h return <= -1.20%, OR
 *          - 5m RSI(14) <= 25
 *        Altcoins carry 2.0-3.5x beta to BTC; buying S1 dips mid-BTC-dump is the #1 bag generator.
 *   2. Order-Flow & Candle Structure Confirmation (evaluateCandleOrderFlow):
 *        Uses Binance kline's free takerBuyBaseAssetVolume (index [9]/[5]) and candle lower-wick ratio
 *        to reject pure waterfall/falling-knife red candles with zero buyer absorption:
 *          - Rejects when candle is strongly bearish (body/range >= 0.65),
 *            lowerWick/range < 0.18, AND takerBuyRatio < 0.36 (when volume data present).
 */

const logger = require('../utils/logger');

const BTC_CACHE_TTL_MS = 30 * 1000;
const BTC_COOLDOWN_MS = 15 * 60 * 1000; // 15 min shield after flash dump detected

let _btcCache = {
  fetchedAt: 0,
  result: null,
  shieldUntil: 0,
};

function computeRsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss <= 1e-12) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Pure evaluator on BTCUSDT 5m candles (at least 16 closed candles).
 */
function evaluateBtcDumpFromKlines(rawKlines, opts = {}) {
  const drop15mThr = Number.isFinite(opts.drop15mPct) ? opts.drop15mPct : -0.60;
  const drop1hThr = Number.isFinite(opts.drop1hPct) ? opts.drop1hPct : -1.20;
  const rsiThr = Number.isFinite(opts.rsi5mMin) ? opts.rsi5mMin : 25;

  if (!Array.isArray(rawKlines) || rawKlines.length < 16) {
    return { blocked: false, reason: 'insufficient_btc_klines', metrics: {} };
  }
  const closes = rawKlines
    .map((k) => (Array.isArray(k) ? parseFloat(k[4]) : parseFloat(k && k.close)))
    .filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 16) {
    return { blocked: false, reason: 'insufficient_btc_closes', metrics: {} };
  }

  const last = closes[closes.length - 1];
  const prev5m = closes[closes.length - 2];
  const prev15m = closes[closes.length - 4]; // 3 × 5m = 15m
  const prev1h = closes[closes.length - 13]; // 12 × 5m = 60m
  const ret15mPct = prev15m > 0 ? ((last - prev15m) / prev15m) * 100 : 0;
  const ret1hPct = prev1h > 0 ? ((last - prev1h) / prev1h) * 100 : 0;
  const rsi14 = computeRsi(closes, 14);

  // FIX-2026-12-26: ret5mPct feeds aiMetaFilter's btcRet5mPct (was always 0 live vs real in training)
  const metrics = {
    btcPrice: last,
    ret5mPct: prev5m > 0 ? Number((((last - prev5m) / prev5m) * 100).toFixed(3)) : 0,
    ret15mPct: Number(ret15mPct.toFixed(3)),
    ret1hPct: Number(ret1hPct.toFixed(3)),
    rsi5m14: rsi14 != null ? Number(rsi14.toFixed(2)) : null,
  };

  if (ret15mPct <= drop15mThr) {
    return { blocked: true, reason: `btc_15m_dump(${metrics.ret15mPct}%)`, metrics };
  }
  if (ret1hPct <= drop1hThr) {
    return { blocked: true, reason: `btc_1h_dump(${metrics.ret1hPct}%)`, metrics };
  }
  if (rsi14 != null && rsi14 <= rsiThr) {
    return { blocked: true, reason: `btc_5m_rsi_oversold(${metrics.rsi5m14})`, metrics };
  }
  return { blocked: false, reason: 'btc_healthy', metrics };
}

/**
 * Cached live BTC Flash-Dump check (30s TTL, fail-open on Binance error).
 * Note: skips blocking if symbol itself is BTCUSDT only if desired, though blocking BTC during a crash is also safer.
 */
async function checkBtcFlashDump(binanceRest, opts = {}) {
  const now = opts.nowMs || Date.now();
  if (_btcCache.shieldUntil > now && _btcCache.result) {
    return {
      ..._btcCache.result,
      blocked: true,
      cached: true,
      shieldRemainingSec: Math.ceil((_btcCache.shieldUntil - now) / 1000),
    };
  }
  if (_btcCache.result && (now - _btcCache.fetchedAt) < BTC_CACHE_TTL_MS) {
    return { ..._btcCache.result, cached: true };
  }
  if (!binanceRest || typeof binanceRest.getKlines !== 'function') {
    return { blocked: false, reason: 'no_binance_rest', metrics: {} };
  }
  try {
    const raw = await binanceRest.getKlines({ symbol: 'BTCUSDT', interval: '5m', limit: 30 });
    // FIX-2026-12-26: closed candles only (the last tuple is the in-progress 5m bar)
    const closed = Array.isArray(raw) ? raw.filter((k) => !(Array.isArray(k) && Number(k[6]) > now)) : raw;
    const evaluated = evaluateBtcDumpFromKlines(closed, opts);
    _btcCache.fetchedAt = now;
    _btcCache.result = evaluated;
    if (evaluated.blocked) {
      _btcCache.shieldUntil = now + (opts.cooldownMs || BTC_COOLDOWN_MS);
    }
    return { ...evaluated, cached: false };
  } catch (err) {
    logger.debug({ err: err.message }, 'quantEntryFilter: BTC flash-dump check failed (fail-open)');
    return { blocked: false, reason: 'btc_fetch_error_open', metrics: {} };
  }
}

/**
 * Pure order-flow + candle structure check on the S1 signal candle.
 * Rejects pure waterfall falling knives (huge red marubozu with negligible buyer absorption).
 *
 * @param {object} candle - { open, high, low, close, volume?, takerBuyVolume? }
 * @param {object} [opts]
 * @returns {{ pass: boolean, reason: string, metrics: object }}
 */
function evaluateCandleOrderFlow(candle, opts = {}) {
  if (!candle) return { pass: true, reason: 'no_candle', metrics: {} };
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (![open, high, low, close].every(Number.isFinite)) {
    return { pass: true, reason: 'invalid_ohlc', metrics: {} };
  }
  const range = high - low;
  if (range <= 1e-12) {
    return { pass: true, reason: 'flat_candle', metrics: {} };
  }

  const isRed = close < open;
  const bodyRatio = Math.abs(close - open) / range;
  const lowerWickRatio = (Math.min(open, close) - low) / range;
  const vol = Number(candle.volume);
  const takerBuyVol = Number(candle.takerBuyVolume ?? candle.takerBuyBaseVolume);
  const hasTakerFlow = Number.isFinite(vol) && vol > 0 && Number.isFinite(takerBuyVol) && takerBuyVol >= 0;
  const takerBuyRatio = hasTakerFlow ? Math.min(1, Math.max(0, takerBuyVol / vol)) : null;

  const minLowerWick = Number.isFinite(opts.minLowerWick) ? opts.minLowerWick : 0.18;
  const maxMarubozuBody = Number.isFinite(opts.maxMarubozuBody) ? opts.maxMarubozuBody : 0.72;
  const minTakerBuyRatio = Number.isFinite(opts.minTakerBuyRatio) ? opts.minTakerBuyRatio : 0.36;

  const metrics = {
    isRed,
    bodyRatio: Number(bodyRatio.toFixed(3)),
    lowerWickRatio: Number(lowerWickRatio.toFixed(3)),
    takerBuyRatio: takerBuyRatio != null ? Number(takerBuyRatio.toFixed(3)) : null,
  };

  // Pure falling knife: strong red marubozu with no lower wick absorption
  if (isRed && bodyRatio >= maxMarubozuBody && lowerWickRatio < minLowerWick) {
    if (!hasTakerFlow || takerBuyRatio < minTakerBuyRatio) {
      return {
        pass: false,
        reason: `falling_knife(body=${metrics.bodyRatio},wick=${metrics.lowerWickRatio},tbr=${metrics.takerBuyRatio})`,
        metrics,
      };
    }
  }

  return { pass: true, reason: 'order_flow_ok', metrics };
}

function _resetBtcCache() {
  _btcCache = { fetchedAt: 0, result: null, shieldUntil: 0 };
}

function getBtcShieldStatus() {
  return {
    fetchedAt: _btcCache.fetchedAt,
    shieldUntil: _btcCache.shieldUntil,
    active: _btcCache.shieldUntil > Date.now(),
    lastResult: _btcCache.result,
  };
}

module.exports = {
  computeRsi,
  evaluateBtcDumpFromKlines,
  checkBtcFlashDump,
  evaluateCandleOrderFlow,
  getBtcShieldStatus,
  _resetBtcCache,
};
