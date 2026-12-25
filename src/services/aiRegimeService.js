'use strict';

/**
 * AI Layer 2: 4-State Market Regime Classifier (every 15 min)
 *
 * Synthesizes BTC 1h trend/volatility + Top-50 Altcoin Market Breadth + optional
 * Binance Futures Funding Rate into 4 actionable trading regimes:
 *   1. SIDEWAYS_MEAN_REVERT — Ideal for S1 Keltner dip-buy (normal exposure & thresholds)
 *   2. BULL_MOMENTUM        — Broad uptrend (boost TP / trailing TP, higher exposure)
 *   3. BEAR_BLEED           — Altcoins bleeding (tighten ML threshold, reduce size & max hold)
 *   4. CRASH_PANIC          — DEFCON 1 systemic selloff (block ALL new BUYs immediately)
 *
 * Strictly fail-open on network/API errors so an outage never bricks the bot.
 */

const axios = require('axios');
const binanceRest = require('../binance/binanceRest');
const logger = require('../utils/logger');
const { ema } = require('../core/indicators');

const REGIMES = Object.freeze({
  SIDEWAYS_MEAN_REVERT: {
    id: 'SIDEWAYS_MEAN_REVERT',
    label: 'Sideways Mean-Reversion (Ideal S1)',
    blockNewBuys: false,
    sizeMult: 1.0,
    mlMinTpProb: 0.58,
    mlMaxDumpProb: 0.24,
    maxHoldHours: 12,
    exposureCapRatio: 0.60,
    trailingTpEnabled: false,
  },
  BULL_MOMENTUM: {
    id: 'BULL_MOMENTUM',
    label: 'Bull Momentum',
    blockNewBuys: false,
    sizeMult: 1.15,
    mlMinTpProb: 0.55,
    mlMaxDumpProb: 0.25,
    maxHoldHours: 12,
    exposureCapRatio: 0.70,
    trailingTpEnabled: true,
  },
  BEAR_BLEED: {
    id: 'BEAR_BLEED',
    label: 'Bear Bleed (Defensive)',
    blockNewBuys: false,
    sizeMult: 0.75,
    mlMinTpProb: 0.72,
    mlMaxDumpProb: 0.16,
    maxHoldHours: 4,
    exposureCapRatio: 0.30,
    trailingTpEnabled: false,
  },
  CRASH_PANIC: {
    id: 'CRASH_PANIC',
    label: 'Crash / Panic (DEFCON 1 — Buy Halt)',
    blockNewBuys: true,
    sizeMult: 0,
    mlMinTpProb: 0.90,
    mlMaxDumpProb: 0.08,
    maxHoldHours: 2,
    exposureCapRatio: 0.0,
    trailingTpEnabled: false,
  },
});

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Pure 4-state regime classifier from market features.
 */
function classifyRegime({ btcRet1hPct = 0, btcRet4hPct = 0, btcRet24hPct = 0, btcAboveEma20 = true, btcRealizedVolPct = 0.5, altBreadthPosPct = 50, fundingRate = null }) {
  // DEFCON 1 — Crash / Panic
  if (btcRet1hPct <= -1.8 || btcRet4hPct <= -3.5 || btcRet24hPct <= -6.5 || (altBreadthPosPct <= 12 && btcRet4hPct <= -1.5)) {
    return {
      ...REGIMES.CRASH_PANIC,
      reason: `crash(btc1h=${btcRet1hPct.toFixed(2)}%,btc4h=${btcRet4hPct.toFixed(2)}%,breadth=${altBreadthPosPct.toFixed(0)}%)`,
    };
  }
  // Bear Bleed — broad altcoin weakness or BTC trending down below EMA20
  if ((!btcAboveEma20 && altBreadthPosPct < 35) || btcRet24hPct <= -3.0 || altBreadthPosPct < 25) {
    return {
      ...REGIMES.BEAR_BLEED,
      reason: `bear_bleed(btc24h=${btcRet24hPct.toFixed(2)}%,breadth=${altBreadthPosPct.toFixed(0)}%,ema20=${btcAboveEma20})`,
    };
  }
  // Bull Momentum — BTC strong above EMA20 + broad positive alt breadth
  if (btcAboveEma20 && btcRet24hPct >= 1.5 && altBreadthPosPct >= 62 && (fundingRate == null || fundingRate < 0.001)) {
    return {
      ...REGIMES.BULL_MOMENTUM,
      reason: `bull_momentum(btc24h=+${btcRet24hPct.toFixed(2)}%,breadth=${altBreadthPosPct.toFixed(0)}%)`,
    };
  }
  // Default: Sideways Mean-Reversion (sweet spot for S1)
  return {
    ...REGIMES.SIDEWAYS_MEAN_REVERT,
    reason: `sideways(btc24h=${btcRet24hPct.toFixed(2)}%,breadth=${altBreadthPosPct.toFixed(0)}%,vol=${btcRealizedVolPct.toFixed(2)}%)`,
  };
}

class AiRegimeService {
  constructor() {
    this._timer = null;
    this._inFlight = false;
    this._state = {
      ...REGIMES.SIDEWAYS_MEAN_REVERT,
      reason: 'cold_start_default',
      metrics: null,
      updatedAt: null,
    };
  }

  start({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.refresh().catch((err) => logger.debug({ err: err.message }, 'aiRegime: periodic refresh failed'));
    }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    // Kick off non-blocking initial refresh after 8s so startup isn't slowed
    const t0 = setTimeout(() => {
      this.refresh().catch((err) => logger.debug({ err: err.message }, 'aiRegime: initial refresh failed'));
    }, 8000);
    if (typeof t0.unref === 'function') t0.unref();
    logger.info({ intervalMs }, 'aiRegimeService: started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async refresh() {
    if (this._inFlight) return this._state;
    this._inFlight = true;
    try {
      // 1) BTCUSDT 1h klines (30 bars)
      // FIX-2026-12-26: 200 bars so EMA50 converges; drop the in-progress hour (last tuple
      //   has closeTime > now) — the gate must match the backtest, which used closed hours only.
      const rawBtc = await binanceRest.getKlines({ symbol: 'BTCUSDT', interval: '1h', limit: 200 });
      if (!Array.isArray(rawBtc) || rawBtc.length < 25) return this._state;
      const nowMs = Date.now();
      const closes = rawBtc
        .filter((k) => !(Number(k[6]) > nowMs))
        .map((k) => parseFloat(k[4]))
        .filter(Number.isFinite);
      if (closes.length < 25) return this._state;
      const last = closes[closes.length - 1];
      const prev1h = closes[closes.length - 2];
      const prev4h = closes[closes.length - 5];
      const prev24h = closes[Math.max(0, closes.length - 25)];
      const btcRet1hPct = prev1h > 0 ? ((last - prev1h) / prev1h) * 100 : 0;
      const btcRet4hPct = prev4h > 0 ? ((last - prev4h) / prev4h) * 100 : 0;
      const btcRet24hPct = prev24h > 0 ? ((last - prev24h) / prev24h) * 100 : 0;

      const ema20 = ema(closes, 20);
      const lastEma20 = ema20[ema20.length - 1];
      const btcAboveEma20 = Number.isFinite(lastEma20) ? last >= lastEma20 : true;
      // FIX-2026-12-26: BTC 1h EMA50 trend gate — 4,390-trade replay (Jul–Dec 2026) showed S1
      //   entries taken while BTC closed below its 1h EMA50 lost money in 5 of 6 months
      //   (−38 → +17.9 USDT per $6 position with the gate). null = not enough bars → fail-open.
      const ema50 = closes.length >= 100 ? ema(closes, 50) : null;
      const lastEma50 = ema50 ? ema50[ema50.length - 1] : null;
      const btcAboveEma50 = Number.isFinite(lastEma50) ? last >= lastEma50 : null;

      // Hourly log-return std dev (realized vol %)
      const rets = [];
      for (let i = Math.max(1, closes.length - 24); i < closes.length; i += 1) {
        if (closes[i - 1] > 0) rets.push(((closes[i] - closes[i - 1]) / closes[i - 1]) * 100);
      }
      const meanR = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
      const vol = rets.length ? Math.sqrt(rets.reduce((a, r) => a + (r - meanR) ** 2, 0) / rets.length) : 0.5;

      // 2) Top-50 USDT Altcoin Breadth via 24h ticker (single lightweight call)
      let altBreadthPosPct = 50;
      try {
        const tickers = await binanceRest.get24hrTickers();
        if (Array.isArray(tickers) && tickers.length > 0) {
          const usdtAlts = tickers
            .filter((t) => t && typeof t.symbol === 'string' && t.symbol.endsWith('USDT')
              && !/^(USDC|FDUSD|TUSD|USDP|BUSD|EUR|DAI|BTC)USDT$/.test(t.symbol))
            .map((t) => ({ qv: parseFloat(t.quoteVolume) || 0, chg: parseFloat(t.priceChangePercent) || 0 }))
            .sort((a, b) => b.qv - a.qv)
            .slice(0, 50);
          if (usdtAlts.length >= 10) {
            const pos = usdtAlts.filter((a) => a.chg > 0).length;
            altBreadthPosPct = (pos / usdtAlts.length) * 100;
          }
        }
      } catch (_) { /* keep neutral 50% */ }

      // 3) Optional BTC Perpetual Funding Rate (public Binance Futures endpoint, 4s timeout, fail-open)
      let fundingRate = null;
      try {
        const fr = await axios.get('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT', { timeout: 4000 });
        if (fr && fr.data && Number.isFinite(parseFloat(fr.data.lastFundingRate))) {
          fundingRate = parseFloat(fr.data.lastFundingRate);
        }
      } catch (_) { /* optional */ }

      const metrics = {
        btcPrice: last,
        btcRet1hPct: Number(btcRet1hPct.toFixed(3)),
        btcRet4hPct: Number(btcRet4hPct.toFixed(3)),
        btcRet24hPct: Number(btcRet24hPct.toFixed(3)),
        btcAboveEma20,
        btcAboveEma50,
        btcEma50: Number.isFinite(lastEma50) ? Number(lastEma50.toFixed(2)) : null,
        btcRealizedVolPct: Number(vol.toFixed(3)),
        altBreadthPosPct: Number(altBreadthPosPct.toFixed(1)),
        fundingRate,
      };

      const classified = classifyRegime(metrics);
      const prevId = this._state.id;
      this._state = {
        ...classified,
        btcAboveEma50,
        metrics,
        updatedAt: new Date().toISOString(),
      };
      if (prevId !== classified.id) {
        logger.warn({ from: prevId, to: classified.id, reason: classified.reason }, 'aiRegime: market regime changed');
      }
      return this._state;
    } catch (err) {
      logger.debug({ err: err.message }, 'aiRegime: refresh error (keeping last state)');
      return this._state;
    } finally {
      this._inFlight = false;
    }
  }

  getCurrentRegime() {
    return this._state;
  }
}

const instance = new AiRegimeService();
instance.AiRegimeService = AiRegimeService;
instance.REGIMES = REGIMES;
instance.classifyRegime = classifyRegime;
module.exports = instance;
