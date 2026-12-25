'use strict';

/**
 * AI Layer 1: Local ML Meta-Labeling Filter (Pure-JS LightGBM Tree Inference < 1ms)
 *
 * Implements Marcos López de Prado's Meta-Labeling architecture:
 *   - Primary model (S1 Keltner Channel) generates candidate dip-buy signals.
 *   - Secondary ML model (LightGBM trained via Walk-Forward CV on Agent Hub worker)
 *     predicts at S1 candle close:
 *       1) pTp2h      = P(trade hits TP within 2 hours — the empirical +$254.74 sweet spot)
 *       2) pDump3pct  = P(price drops >= -3% before hitting TP — avoids bags/hard stops)
 *   - Evaluates LightGBM JSON tree dumps directly in pure JS (< 0.5 ms, 0 native deps, < 2 MB RAM).
 *   - Hot-reloads `data/ai-meta-model.json` automatically if the file mtime changes after weekly retraining.
 */

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const { computeRsi } = require('./quantEntryFilter');
const { computeHurstExponent } = require('./volatilityScanner');

const DEFAULT_MODEL_PATH = path.join(__dirname, '..', '..', 'data', 'ai-meta-model.json');

const FEATURE_NAMES = Object.freeze([
  'bodyRatio',
  'lowerWickRatio',
  'upperWickRatio',
  'isRed',
  'distLowerKcAtr',
  'distBasisKcAtr',
  'kcWidthPct',
  'rsi14',
  'volZScore',
  'takerBuyRatio1',
  'takerBuyRatio3',
  'ret3BarsPct',
  'ret10BarsPct',
  'ret20BarsPct',
  'atrPct',
  'hurst',
  'btcRet5mPct',
  'btcRet15mPct',
  'btcRet1hPct',
  'relStrengthVsBtc',
  'hourSin',
  'hourCos',
]);

let _cachedModel = null;
let _cachedMtimeMs = 0;
let _cachedPath = null;
const _recentPredictions = [];
const MAX_RECENT_PREDICTIONS = 100;

function sigmoid(x) {
  if (!Number.isFinite(x)) return 0.5;
  if (x > 35) return 1;
  if (x < -35) return 0;
  return 1 / (1 + Math.exp(-x));
}

/**
 * Traverse one LightGBM JSON tree node (`tree_structure`).
 * Handles numerical threshold splits + missing-value routing (`default_left`).
 */
function evalLgbTree(node, featureVec) {
  let cur = node;
  let depth = 0;
  while (cur && depth < 64) {
    if (cur.leaf_value !== undefined) return cur.leaf_value;
    const fIdx = cur.split_feature;
    const val = featureVec[fIdx];
    const thr = cur.threshold;
    let goLeft;
    if (val == null || !Number.isFinite(val)) {
      goLeft = cur.default_left !== false;
    } else if (cur.decision_type === '==' || cur.decision_type === 'categorical') {
      goLeft = val === thr;
    } else {
      goLeft = val <= thr;
    }
    cur = goLeft ? cur.left_child : cur.right_child;
    depth += 1;
  }
  return 0;
}

/**
 * Score a LightGBM binary model dump (from `booster.dump_model()`).
 */
function predictLgbBinary(modelObj, featureVec) {
  if (!modelObj || !Array.isArray(modelObj.tree_info) || modelObj.tree_info.length === 0) {
    return null;
  }
  let rawScore = Number.isFinite(modelObj.init_score) ? modelObj.init_score : 0;
  for (let i = 0; i < modelObj.tree_info.length; i += 1) {
    const t = modelObj.tree_info[i];
    if (t && t.tree_structure) {
      rawScore += evalLgbTree(t.tree_structure, featureVec);
    }
  }
  return sigmoid(rawScore);
}

/**
 * Load & cache LightGBM JSON ensemble from disk (hot-reloads when mtime changes).
 */
function loadModel(modelPath = DEFAULT_MODEL_PATH) {
  try {
    if (!fs.existsSync(modelPath)) return null;
    const stat = fs.statSync(modelPath);
    if (_cachedModel && _cachedPath === modelPath && stat.mtimeMs === _cachedMtimeMs) {
      return _cachedModel;
    }
    const raw = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
    _cachedModel = raw;
    _cachedMtimeMs = stat.mtimeMs;
    _cachedPath = modelPath;
    logger.info({
      modelPath,
      trainedAt: raw.trainedAt,
      samples: raw.trainSamples,
      oosAucTp2h: raw.metrics && raw.metrics.tp2hAuc,
      oosAucDump: raw.metrics && raw.metrics.dumpAuc,
    }, 'aiMetaFilter: loaded LightGBM JSON model');
    return _cachedModel;
  } catch (err) {
    logger.warn({ err: err.message, modelPath }, 'aiMetaFilter: failed to load model (using heuristic fallback)');
    return null;
  }
}

/**
 * Extract the 22 standardized quantitative features from recent klines + KC + BTC context.
 * Pure function — safe for both live inference and historical training parity.
 */
function extractFeatures({ klines, basis = null, lower = null, atr = null, btcMetrics = null, nowMs = Date.now() }) {
  if (!Array.isArray(klines) || klines.length < 22) return null;
  const n = klines.length;
  const last = klines[n - 1];
  const open = Number(last.open);
  const high = Number(last.high);
  const low = Number(last.low);
  const close = Number(last.close);
  if (![open, high, low, close].every(Number.isFinite) || close <= 0) return null;

  const range = Math.max(high - low, 1e-12);
  const bodyRatio = Math.abs(close - open) / range;
  const lowerWickRatio = (Math.min(open, close) - low) / range;
  const upperWickRatio = (high - Math.max(open, close)) / range;
  const isRed = close < open ? 1 : 0;

  const closes = klines.map((k) => Number(k.close));
  const volumes = klines.map((k) => Number(k.volume) || 0);

  // ATR estimate if not provided
  let atrVal = Number.isFinite(atr) && atr > 0 ? atr : null;
  if (atrVal == null) {
    let trSum = 0;
    const len = Math.min(14, n - 1);
    for (let i = n - len; i < n; i += 1) {
      const h = Number(klines[i].high);
      const l = Number(klines[i].low);
      const pc = Number(klines[i - 1].close);
      trSum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    atrVal = len > 0 ? trSum / len : range;
  }
  const safeAtr = Math.max(atrVal, 1e-12);
  const atrPct = (safeAtr / close) * 100;

  const basisVal = Number.isFinite(basis) ? basis : closes.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, n);
  const lowerVal = Number.isFinite(lower) ? lower : (basisVal - 1.2 * safeAtr);
  const distLowerKcAtr = (close - lowerVal) / safeAtr;
  const distBasisKcAtr = (close - basisVal) / safeAtr;
  const kcWidthPct = ((2 * Math.abs(basisVal - lowerVal)) / close) * 100;

  const rsi14 = computeRsi(closes.slice(-40), 14);

  // Volume Z-Score over trailing 20 bars
  const volWin = volumes.slice(-21, -1);
  const volMean = volWin.length ? volWin.reduce((a, b) => a + b, 0) / volWin.length : 0;
  const volVar = volWin.length ? volWin.reduce((a, v) => a + (v - volMean) ** 2, 0) / volWin.length : 0;
  const volStd = Math.sqrt(volVar);
  const volZScore = volStd > 1e-12 ? Math.max(-5, Math.min(10, (volumes[n - 1] - volMean) / volStd)) : 0;

  // Taker Buy Ratio (last 1 bar and trailing 3 bars)
  const tbr = (k) => {
    const v = Number(k.volume);
    const tb = Number(k.takerBuyVolume ?? k.takerBuyBaseVolume);
    if (Number.isFinite(v) && v > 0 && Number.isFinite(tb) && tb >= 0) {
      return Math.min(1, Math.max(0, tb / v));
    }
    return 0.5; // neutral when unavailable
  };
  const takerBuyRatio1 = tbr(last);
  const last3 = klines.slice(-3);
  const takerBuyRatio3 = last3.reduce((a, k) => a + tbr(k), 0) / last3.length;

  const pctRet = (barsAgo) => {
    const idx = Math.max(0, n - 1 - barsAgo);
    const prev = closes[idx];
    return prev > 0 ? ((close - prev) / prev) * 100 : 0;
  };
  const ret3BarsPct = pctRet(3);
  const ret10BarsPct = pctRet(10);
  const ret20BarsPct = pctRet(20);

  const hurst = computeHurstExponent(closes.slice(-128)) ?? 0.5;

  const btcRet5mPct = Number.isFinite(btcMetrics && btcMetrics.ret5mPct) ? btcMetrics.ret5mPct : 0;
  const btcRet15mPct = Number.isFinite(btcMetrics && btcMetrics.ret15mPct) ? btcMetrics.ret15mPct : 0;
  const btcRet1hPct = Number.isFinite(btcMetrics && btcMetrics.ret1hPct) ? btcMetrics.ret1hPct : 0;
  const relStrengthVsBtc = ret10BarsPct - btcRet15mPct;

  const ts = last.closeTime || nowMs;
  const hourUtc = new Date(ts).getUTCHours() + new Date(ts).getUTCMinutes() / 60;
  const angle = (2 * Math.PI * hourUtc) / 24;
  const hourSin = Math.sin(angle);
  const hourCos = Math.cos(angle);

  const map = {
    bodyRatio,
    lowerWickRatio,
    upperWickRatio,
    isRed,
    distLowerKcAtr,
    distBasisKcAtr,
    kcWidthPct,
    rsi14: rsi14 ?? 50,
    volZScore,
    takerBuyRatio1,
    takerBuyRatio3,
    ret3BarsPct,
    ret10BarsPct,
    ret20BarsPct,
    atrPct,
    hurst,
    btcRet5mPct,
    btcRet15mPct,
    btcRet1hPct,
    relStrengthVsBtc,
    hourSin,
    hourCos,
  };
  const vector = FEATURE_NAMES.map((name) => map[name]);
  return { map, vector };
}

/**
 * Calibrated quantitative logistic baseline (used ONLY if LightGBM model file is missing).
 */
function fallbackScore(fMap) {
  let logitTp = 1.15; // base ~76% 2h win rate (matches empirical 79.5% <2h bucket)
  logitTp += 0.9 * (fMap.lowerWickRatio - 0.25);
  logitTp += 1.2 * (fMap.takerBuyRatio1 - 0.45);
  logitTp -= 0.7 * Math.max(0, fMap.bodyRatio - 0.65) * fMap.isRed;
  logitTp += 0.6 * (0.5 - fMap.hurst);
  logitTp += 0.35 * Math.max(-2, Math.min(2, fMap.btcRet15mPct));
  logitTp -= 0.15 * Math.max(0, -fMap.ret20BarsPct - 4);
  const pTp2h = sigmoid(logitTp);

  let logitDump = -2.2; // base ~10% dump rate
  logitDump += 0.9 * Math.max(0, fMap.bodyRatio - 0.65) * fMap.isRed;
  logitDump -= 1.0 * (fMap.takerBuyRatio1 - 0.45);
  logitDump -= 0.6 * Math.min(0, fMap.btcRet15mPct);
  logitDump += 0.8 * Math.max(0, fMap.hurst - 0.52);
  logitDump += 0.25 * Math.max(0, fMap.atrPct - 1.5);
  const pDump3pct = sigmoid(logitDump);

  return { pTp2h, pDump3pct, source: 'quant_logistic_fallback' };
}

/**
 * Score an S1 signal candidate and return a meta-labeling decision.
 *
 * @param {object} params
 * @param {Array} params.klines - closed candles ending at the S1 signal candle
 * @param {number} [params.basis]
 * @param {number} [params.lower]
 * @param {number} [params.atr]
 * @param {object} [params.btcMetrics]
 * @param {object} [params.opts] - { mode: 'active'|'shadow'|'off', minTpProb: 0.60, maxDumpProb: 0.22, boostTpProb: 0.82, modelPath }
 */
function scoreSignal({ klines, basis, lower, atr, btcMetrics, symbol = '', nowMs = Date.now(), opts = {} }) {
  const mode = opts.mode || 'active';
  if (mode === 'off') {
    return { allow: true, action: 'allow', sizeMult: 1.0, pTp2h: null, pDump3pct: null, source: 'off', mode };
  }

  const extracted = extractFeatures({ klines, basis, lower, atr, btcMetrics, nowMs });
  if (!extracted) {
    return { allow: true, action: 'allow', sizeMult: 1.0, pTp2h: null, pDump3pct: null, source: 'insufficient_features', mode };
  }

  const model = loadModel(opts.modelPath || DEFAULT_MODEL_PATH);
  let pTp2h;
  let pDump3pct;
  let source;

  if (model && model.tp2hModel && model.dumpModel) {
    // Map features in the exact order the model was trained on
    const vec = Array.isArray(model.featureNames)
      ? model.featureNames.map((n) => extracted.map[n])
      : extracted.vector;
    pTp2h = predictLgbBinary(model.tp2hModel, vec);
    pDump3pct = predictLgbBinary(model.dumpModel, vec);
    source = 'lightgbm_json';
  }
  if (!Number.isFinite(pTp2h) || !Number.isFinite(pDump3pct)) {
    const fb = fallbackScore(extracted.map);
    pTp2h = fb.pTp2h;
    pDump3pct = fb.pDump3pct;
    source = fb.source;
  }

  // Use model's calibrated OOS thresholds when available, adjusted by regime strictness delta
  const rec = (model && model.recommendedThresholds) || {};
  const regimeDelta = Number.isFinite(opts.regimeStrictnessDelta) ? opts.regimeStrictnessDelta : 0;
  const minTpProb = Number.isFinite(rec.minTpProb)
    ? Math.max(0.35, Math.min(0.85, rec.minTpProb + regimeDelta))
    : (Number.isFinite(opts.minTpProb) ? opts.minTpProb : 0.55);
  const maxDumpProb = Number.isFinite(rec.maxDumpProb)
    ? Math.max(0.04, Math.min(0.45, rec.maxDumpProb - regimeDelta * 0.5))
    : (Number.isFinite(opts.maxDumpProb) ? opts.maxDumpProb : 0.22);
  const boostTpProb = Number.isFinite(rec.boostTpProb)
    ? rec.boostTpProb
    : (Number.isFinite(opts.boostTpProb) ? opts.boostTpProb : 0.78);
  const boostDumpProb = Number.isFinite(rec.boostDumpProb) ? rec.boostDumpProb : 0.10;

  let action = 'normal';
  let sizeMult = 1.0;
  let reason = 'ml_pass';
  if (pTp2h < minTpProb || pDump3pct > maxDumpProb) {
    action = 'skip';
    sizeMult = 0;
    reason = pTp2h < minTpProb
      ? `ml_low_tp2h(${(pTp2h * 100).toFixed(1)}%<${(minTpProb * 100).toFixed(1)}%)`
      : `ml_high_dump(${(pDump3pct * 100).toFixed(1)}%>${(maxDumpProb * 100).toFixed(1)}%)`;
  } else if (pTp2h >= boostTpProb && pDump3pct <= boostDumpProb) {
    action = 'boost';
    sizeMult = 1.25;
    reason = `ml_high_confidence(tp2h=${(pTp2h * 100).toFixed(1)}%,dump=${(pDump3pct * 100).toFixed(1)}%)`;
  }

  // In shadow mode, log prediction & decision without blocking real trades
  const allow = mode === 'shadow' ? true : action !== 'skip';
  const effectiveSizeMult = mode === 'shadow' ? 1.0 : (allow ? sizeMult : 0);

  const result = {
    allow,
    action,
    sizeMult: effectiveSizeMult,
    rawSizeMult: sizeMult,
    pTp2h: Number(pTp2h.toFixed(4)),
    pDump3pct: Number(pDump3pct.toFixed(4)),
    reason,
    source,
    mode,
    symbol,
    ts: nowMs,
  };

  _recentPredictions.push(result);
  if (_recentPredictions.length > MAX_RECENT_PREDICTIONS) _recentPredictions.shift();
  return result;
}

function getModelStatus(modelPath = DEFAULT_MODEL_PATH) {
  const m = loadModel(modelPath);
  return {
    loaded: !!m,
    source: m ? 'lightgbm_json' : 'quant_logistic_fallback',
    trainedAt: m ? m.trainedAt : null,
    trainSamples: m ? m.trainSamples : 0,
    metrics: m ? m.metrics : null,
    recentPredictionsCount: _recentPredictions.length,
    recentPredictions: _recentPredictions.slice(-10),
  };
}

function _resetModelCache() {
  _cachedModel = null;
  _cachedMtimeMs = 0;
  _cachedPath = null;
  _recentPredictions.length = 0;
}

module.exports = {
  FEATURE_NAMES,
  DEFAULT_MODEL_PATH,
  extractFeatures,
  predictLgbBinary,
  scoreSignal,
  loadModel,
  getModelStatus,
  _resetModelCache,
};
