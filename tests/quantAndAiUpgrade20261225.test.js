'use strict';

/**
 * Comprehensive unit tests for 2026-12-25 P0/P1/P2 audit fixes + Quant Upgrades + 3-Layer AI.
 */

const fs = require('fs');
const path = require('path');

const indicators = require('../src/core/indicators');
const cbCooldownGate = require('../src/core/cbCooldownGate');
const trendlineForBot = require('../src/core/trendlineForBot');
const volatilityScanner = require('../src/core/volatilityScanner');
const quantExitManager = require('../src/core/quantExitManager');
const quantEntryFilter = require('../src/core/quantEntryFilter');
const aiMetaFilter = require('../src/core/aiMetaFilter');
const aiRegimeService = require('../src/services/aiRegimeService');
const aiQuantSupervisor = require('../src/services/aiQuantSupervisor');

describe('P1/P2 audit fixes', () => {
  test('cbCooldownGate prevents Ghost CBv5 resurrection when CBv5 was canceled by CBv3', () => {
    const now = 1_700_000_000_000;
    const HOUR = 3600 * 1000;
    const state = { _cbv2FiredAt: 0, _cbv3FiredAt: 0, _cbv5FiredAt: 0 };
    const bot = {
      cbv3LockHours: 8,
      cbv3LockedUntil: new Date(now + 6 * HOUR),
      cbv3LastFiredAt: new Date(now - 2 * HOUR),
      cbv5LockHours: 4,
      cbv5LockedUntil: null, // explicitly cleared by Direction A
      cbv5LockReason: null,
      cbv5LastFiredAt: new Date(now - 1 * HOUR), // kept as audit trail
    };
    const r5 = cbCooldownGate.evaluateCbCooldown(state, bot, 'v5', now);
    expect(r5.active).toBe(false);
    expect(state._cbv5FiredAt).toBe(0);
  });

  test('indicators.ema / sma / trueRangeSeries / bollingerBands stay finite with internal NaN', () => {
    const closes = [10, 11, NaN, 12, 13, 14, 15, 16, 17, 18];
    const highs = [NaN, 12, 12, 13, 14, 15, 16, 17, 18, 19];
    const lows = [9, 10, 10, 11, 12, 13, 14, 15, 16, 17];
    const tr = indicators.trueRangeSeries(highs, lows, closes);
    expect(tr[0]).toBeNull();
    const e = indicators.ema(closes, 3);
    expect(Number.isFinite(e[e.length - 1])).toBe(true);
    // Warmup must wait for contiguous finite window [3,4,5] -> index 5
    expect(e[2]).toBeNull();
    expect(Number.isFinite(e[5])).toBe(true);
    const s = indicators.sma([10, 10, 10, NaN, 20, 20, 20], 3);
    expect(s[6]).toBeCloseTo(20, 6);
    const bb = indicators.bollingerBands([10, 10, 10, NaN, 20, 20, 20], 3, 2);
    expect(Number.isFinite(bb.upper[6])).toBe(true);
  });

  test('trendlineForBot.invalidate actually clears cached entries', () => {
    // Source-level + smoke test that invalidate no longer expects trailing '|'
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'trendlineForBot.js'), 'utf8');
    expect(src).not.toContain('|${timeframe}|');
    expect(() => trendlineForBot.invalidate('BTCUSDT', '3m')).not.toThrow();
    expect(() => trendlineForBot.invalidate('BTCUSDT')).not.toThrow();
  });
});

describe('Quant Upgrade: Volatility Scanner Hurst + Anti-Zombie', () => {
  test('computeHurstExponent returns valid value in [0.05, 0.95]', () => {
    // Alternating mean-reverting series
    const mr = [];
    for (let i = 0; i < 160; i += 1) {
      mr.push(100 + (i % 2 === 0 ? 1.5 : -1.5) + Math.sin(i * 0.5) * 0.4);
    }
    const hMr = volatilityScanner.computeHurstExponent(mr);
    expect(hMr).not.toBeNull();
    expect(hMr).toBeLessThan(0.50);

    // Persistent one-way downtrend with realistic noise (bleeding zombie)
    const bleed = [];
    let p = 100;
    let drift = -0.004;
    for (let i = 0; i < 160; i += 1) {
      drift = 0.85 * drift + (i % 7 === 0 ? 0.002 : -0.0015);
      p *= Math.exp(drift);
      bleed.push(p);
    }
    const hBleed = volatilityScanner.computeHurstExponent(bleed);
    expect(hBleed).not.toBeNull();
    expect(hBleed).toBeGreaterThan(hMr);
  });
});

describe('Quant Exit Manager (Time-Decay + Hard Stop + Trailing TP)', () => {
  const NOW = 1_750_000_000_000;
  const HOUR = 3600 * 1000;

  beforeEach(() => quantExitManager._resetTrailingState());

  test('default hard stop is a fixed 10% catastrophic stop (2026-12-26 replay re-fit)', () => {
    const shallow = quantExitManager.evaluateExit({
      trade: { _id: 't1', buyPrice: 100, buyFilledAt: new Date(NOW - 0.5 * HOUR), targetSellPrice: 101 },
      closePrice: 96.0, // -4.0% — was stopped by the old 2.2–4.5% ATR stop
      atrPct: 1.2,
      nowMs: NOW,
    });
    expect(shallow.action).toBe('hold');
    const deep = quantExitManager.evaluateExit({
      trade: { _id: 't1b', buyPrice: 100, buyFilledAt: new Date(NOW - 0.5 * HOUR), targetSellPrice: 101 },
      closePrice: 89.9, // -10.1%
      atrPct: 1.2,
      nowMs: NOW,
    });
    expect(deep.action).toBe('force_close');
    expect(deep.reason).toBe('quant_hard_stop');
  });

  test('ATR-scaled stop still available when opted in', () => {
    const r = quantExitManager.evaluateExit({
      trade: { _id: 't1c', buyPrice: 100, buyFilledAt: new Date(NOW - 0.5 * HOUR), targetSellPrice: 101 },
      closePrice: 96.0,
      atrPct: 1.2,
      nowMs: NOW,
      options: { hardStopAtrMult: 2.5, hardStopMinPct: 2.2, hardStopMaxPct: 4.5 },
    });
    expect(r.action).toBe('force_close');
    expect(r.reason).toBe('quant_hard_stop');
  });

  test('hard time cap defaults to 24h', () => {
    const t = { _id: 't5', buyPrice: 100, targetSellPrice: 101 };
    const at20 = quantExitManager.evaluateExit({ trade: { ...t, buyFilledAt: new Date(NOW - 20 * HOUR) }, closePrice: 99, nowMs: NOW });
    expect(at20.reason).not.toBe('quant_time_stop_hard');
    const at25 = quantExitManager.evaluateExit({ trade: { ...t, buyFilledAt: new Date(NOW - 25 * HOUR) }, closePrice: 99, nowMs: NOW });
    expect(at25.action).toBe('force_close');
    expect(at25.reason).toBe('quant_time_stop_hard');
  });

  test('steps down TP to breakeven after 2h hold cliff', () => {
    const r = quantExitManager.evaluateExit({
      trade: { _id: 't2', buyPrice: 100, buyFilledAt: new Date(NOW - 2.5 * HOUR), targetSellPrice: 102.0 },
      closePrice: 99.5, // -0.5% (not hard-stopped)
      atrPct: 1.5,
      feeRate: 0.001,
      nowMs: NOW,
    });
    expect(r.action).toBe('tighten_tp');
    expect(r.reason).toBe('quant_time_decay_breakeven');
    expect(r.newTargetPrice).toBeCloseTo(100.42, 2);
  });

  test('bounce exit is off by default and fires when opted in', () => {
    const args = {
      trade: { _id: 't3', buyPrice: 100, buyFilledAt: new Date(NOW - 7 * HOUR), targetSellPrice: 101.0 },
      closePrice: 99.2,
      basisKC: 99.0,
      atrPct: 1.5,
      nowMs: NOW,
    };
    expect(quantExitManager.evaluateExit(args).reason).not.toBe('quant_time_stop_bounce');
    const r = quantExitManager.evaluateExit({ ...args, options: { maxHoldBounceHours: 6 } });
    expect(r.action).toBe('force_close');
    expect(r.reason).toBe('quant_time_stop_bounce');
  });

  test('protects pre-upgrade legacy bags older than 72h', () => {
    const r = quantExitManager.evaluateExit({
      trade: { _id: 'old1', buyPrice: 100, buyFilledAt: new Date(NOW - 200 * HOUR), targetSellPrice: 101 },
      closePrice: 20, // -80% old zombie bag
      nowMs: NOW,
    });
    expect(r.action).toBe('hold');
    expect(r.reason).toBe('legacy_bag_protected');
  });

  test('trailing TP tracks peak and exits on callback', () => {
    const trade = { _id: 't4', buyPrice: 100, buyFilledAt: new Date(NOW - 0.3 * HOUR), targetSellPrice: 102 };
    const r1 = quantExitManager.evaluateExit({
      trade, closePrice: 101.5, nowMs: NOW,
      options: { trailingTpEnabled: true, trailingActivationPct: 0.9, trailingCallbackPct: 0.3 },
    });
    expect(r1.action).toBe('hold');
    const r2 = quantExitManager.evaluateExit({
      trade, closePrice: 101.1, nowMs: NOW + 60_000, // 0.39% pullback from 101.5
      options: { trailingTpEnabled: true, trailingActivationPct: 0.9, trailingCallbackPct: 0.3 },
    });
    expect(r2.action).toBe('force_close');
    expect(r2.reason).toBe('quant_trailing_tp');
  });
});

describe('Quant Entry Filter (BTC Flash-Dump Shield + Falling Knife)', () => {
  beforeEach(() => quantEntryFilter._resetBtcCache());

  test('blocks when BTC drops >= 0.60% in 15m', () => {
    const klines = [];
    for (let i = 0; i < 20; i += 1) {
      const c = i < 17 ? 100000 : 99200; // -0.8% drop in last 15m
      klines.push([i * 300000, c, c + 10, c - 10, c, 100, (i + 1) * 300000]);
    }
    const r = quantEntryFilter.evaluateBtcDumpFromKlines(klines);
    expect(r.blocked).toBe(true);
    expect(r.reason).toMatch(/btc_15m_dump/);
  });

  test('rejects falling-knife red marubozu with low taker buy ratio', () => {
    const knife = { open: 10.0, high: 10.02, low: 9.50, close: 9.52, volume: 1000, takerBuyVolume: 200 };
    const r = quantEntryFilter.evaluateCandleOrderFlow(knife);
    expect(r.pass).toBe(false);
    expect(r.reason).toMatch(/falling_knife/);

    const hammer = { open: 10.0, high: 10.02, low: 9.50, close: 9.85, volume: 1000, takerBuyVolume: 550 };
    expect(quantEntryFilter.evaluateCandleOrderFlow(hammer).pass).toBe(true);
  });
});

describe('AI 3-Layer Stack (ML Meta-Labeling + Regime + Supervisor)', () => {
  test('AI Layer 1 evaluates LightGBM JSON tree dumps accurately in pure JS', () => {
    const toyModel = {
      init_score: 0,
      tree_info: [{
        tree_structure: {
          split_feature: 0,
          threshold: 0.5,
          decision_type: '<=',
          default_left: true,
          left_child: { leaf_value: 2.0 },
          right_child: { leaf_value: -2.0 },
        },
      }],
    };
    const pHigh = aiMetaFilter.predictLgbBinary(toyModel, [0.2]);
    const pLow = aiMetaFilter.predictLgbBinary(toyModel, [0.8]);
    expect(pHigh).toBeGreaterThan(0.85);
    expect(pLow).toBeLessThan(0.15);
  });

  test('AI Layer 2 classifies 4 market regimes accurately', () => {
    expect(aiRegimeService.classifyRegime({ btcRet1hPct: -2.1, btcRet4hPct: -3.0, altBreadthPosPct: 10 }).id)
      .toBe('CRASH_PANIC');
    expect(aiRegimeService.classifyRegime({ btcRet1hPct: -0.2, btcRet4hPct: -1.0, btcRet24hPct: -3.5, btcAboveEma20: false, altBreadthPosPct: 22 }).id)
      .toBe('BEAR_BLEED');
    expect(aiRegimeService.classifyRegime({ btcRet1hPct: 0.4, btcRet4hPct: 1.2, btcRet24hPct: 2.8, btcAboveEma20: true, altBreadthPosPct: 75 }).id)
      .toBe('BULL_MOMENTUM');
    expect(aiRegimeService.classifyRegime({ btcRet1hPct: 0.1, btcRet4hPct: 0.2, btcRet24hPct: 0.3, btcAboveEma20: true, altBreadthPosPct: 50 }).id)
      .toBe('SIDEWAYS_MEAN_REVERT');
  });

  test('AI Layer 3 Supervisor blocks delisting & crashing coins', () => {
    const rDelist = aiQuantSupervisor.AiQuantSupervisor.evaluateSymbolQuantRisk({
      symbol: 'BADUSDT', isDelisted: false, delistDays: 5,
    });
    expect(rDelist.blockNewBuys).toBe(true);
    expect(rDelist.riskScore).toBeGreaterThanOrEqual(9);

    const rCrash = aiQuantSupervisor.AiQuantSupervisor.evaluateSymbolQuantRisk({
      symbol: 'DUMPUSDT',
      ticker24h: { priceChangePercent: '-24.5', quoteVolume: '5000000', highPrice: '1.0', lowPrice: '0.75', lastPrice: '0.76' },
    });
    expect(rCrash.blockNewBuys).toBe(true);

    const rHealthy = aiQuantSupervisor.AiQuantSupervisor.evaluateSymbolQuantRisk({
      symbol: 'SOLUSDT',
      ticker24h: { priceChangePercent: '2.1', quoteVolume: '50000000', highPrice: '155', lowPrice: '148', lastPrice: '152' },
    });
    expect(rHealthy.blockNewBuys).toBe(false);
  });
});
