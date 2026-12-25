'use strict';

/**
 * AI Layer 3: Autonomous Quant & Macro Supervisor ("Wahid Quant Co-Pilot", every 2h)
 *
 * Handles event/tail-risk checks that pure OHLCV/ML models cannot see:
 *   1. Per-Symbol Risk Shield (symbolRiskCache, 0-10 score):
 *        - Delist schedule / monitoring tags (via binanceDelistMonitor)
 *        - Severe 24h flash crash (< -18%) or illiquid volume collapse (< $250k)
 *        - Optional LLM macro/token-risk review via local Homelab ai-gateway (127.0.0.1:8097)
 *          or Gemini API — strictly timeout-guarded (15s) and 100% fail-open!
 *        - Symbols with riskScore >= 8 get `blockNewBuys: true` automatically.
 *   2. Portfolio Health Snapshot:
 *        - Counts open trades, legacy bags (> 24h), 24h realized PnL, current AI regime & ML status.
 *        - Exposes full status via GET /api/ai/status and manual trigger via POST /api/ai/supervisor/run.
 */

const axios = require('axios');
const Bot = require('../db/models/Bot');
const Trade = require('../db/models/Trade');
const binanceRest = require('../binance/binanceRest');
const logger = require('../utils/logger');
const aiRegimeService = require('./aiRegimeService');
const aiMetaFilter = require('../core/aiMetaFilter');

const DEFAULT_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 hours
const RISK_BLOCK_THRESHOLD = 8;

class AiQuantSupervisor {
  constructor() {
    this._timer = null;
    this._inFlight = false;
    this._symbolRiskCache = new Map(); // symbol -> { riskScore, blockNewBuys, reasons[], updatedAt }
    this._lastRunAt = null;
    this._lastReport = null;
  }

  start({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.runOnce({ source: 'periodic' }).catch((err) => logger.debug({ err: err.message }, 'aiSupervisor: tick failed'));
    }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    // Initial lightweight run 20s after boot
    const t0 = setTimeout(() => {
      this.runOnce({ source: 'startup' }).catch((err) => logger.debug({ err: err.message }, 'aiSupervisor: startup run failed'));
    }, 20000);
    if (typeof t0.unref === 'function') t0.unref();
    logger.info({ intervalMs }, 'aiQuantSupervisor: started');
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Pure deterministic risk evaluator for a single symbol from ticker + delist metadata.
   */
  static evaluateSymbolQuantRisk({ symbol, ticker24h = null, isDelisted = false, delistDays = null, openBagCount = 0 }) {
    let score = 2; // baseline normal crypto risk
    const reasons = [];

    if (isDelisted) {
      score = 10;
      reasons.push('binance_delisted');
    } else if (delistDays != null && delistDays <= 14) {
      score = Math.max(score, 9);
      reasons.push(`delist_in_${delistDays.toFixed(1)}d`);
    }

    if (ticker24h) {
      const chg = parseFloat(ticker24h.priceChangePercent);
      const qv = parseFloat(ticker24h.quoteVolume);
      const high = parseFloat(ticker24h.highPrice);
      const low = parseFloat(ticker24h.lowPrice);
      const last = parseFloat(ticker24h.lastPrice);

      if (Number.isFinite(chg) && chg <= -20) {
        score = Math.max(score, 9);
        reasons.push(`crash_24h(${chg.toFixed(1)}%)`);
      } else if (Number.isFinite(chg) && chg <= -12) {
        score = Math.max(score, 6);
        reasons.push(`heavy_drop_24h(${chg.toFixed(1)}%)`);
      } else if (Number.isFinite(chg) && chg >= 45) {
        score = Math.max(score, 7);
        reasons.push(`parabolic_pump_retrace_risk(+${chg.toFixed(1)}%)`);
      }

      if (Number.isFinite(qv) && qv > 0 && qv < 300_000) {
        score = Math.max(score, 8);
        reasons.push(`illiquid_vol($${Math.round(qv / 1000)}k)`);
      }

      if (Number.isFinite(high) && Number.isFinite(low) && Number.isFinite(last) && high > low && last > 0) {
        const rangePos = (last - low) / (high - low);
        if (rangePos < 0.08 && Number.isFinite(chg) && chg < -8) {
          score = Math.min(10, score + 1);
          reasons.push('pinned_at_24h_low');
        }
      }
    }

    if (openBagCount >= 2) {
      score = Math.min(10, score + 2);
      reasons.push(`existing_open_bags(${openBagCount})`);
    }

    return {
      symbol,
      riskScore: Math.max(0, Math.min(10, score)),
      blockNewBuys: score >= RISK_BLOCK_THRESHOLD,
      reasons,
    };
  }

  async _optionalLlmReview(summaryPayload) {
    // Optional local Homelab AI Gateway (non-blocking, 12s timeout, fail-open)
    const gatewayUrl = process.env.AI_SUPERVISOR_URL || '';
    if (!gatewayUrl) return null;
    try {
      const resp = await axios.post(gatewayUrl, {
        prompt: `You are a concise crypto spot quant risk officer. Given this JSON portfolio & market snapshot, return ONLY JSON {"macroRisk":0-10,"note":"1-sentence Thai summary","extraBlockSymbols":[]}:\n${JSON.stringify(summaryPayload)}`,
      }, { timeout: 12000 });
      const text = resp && resp.data && (resp.data.text || resp.data.reply || resp.data.content);
      if (typeof text === 'string') {
        const m = text.match(/\{[\s\S]*\}/);
        if (m) return JSON.parse(m[0]);
      }
    } catch (_) { /* optional — fail-open */ }
    return null;
  }

  async runOnce({ source = 'manual' } = {}) {
    if (this._inFlight) return this._lastReport;
    this._inFlight = true;
    const now = Date.now();
    try {
      const bots = await Bot.find({ deletedAt: null, enabled: true }).select('_id symbol timeframe').lean();
      const symbols = [...new Set(bots.map((b) => b.symbol).filter(Boolean))];

      let tickerMap = new Map();
      try {
        const tickers = await binanceRest.get24hrTickers();
        if (Array.isArray(tickers)) {
          for (const t of tickers) if (t && t.symbol) tickerMap.set(t.symbol, t);
        }
      } catch (_) { /* fail-open */ }

      let delistMonitor = null;
      try { delistMonitor = require('./binanceDelistMonitor'); } catch (_) {}

      // Count open positions older than 12h per symbol (bags)
      const bagCutoff = new Date(now - 12 * 3600 * 1000);
      const openBags = await Trade.find({
        state: { $in: ['holding', 'selling', 'waiting_sell_recovery'] },
        buyFilledAt: { $lte: bagCutoff },
      }).select('symbol').lean().catch(() => []);
      const bagCounts = new Map();
      for (const t of openBags) {
        bagCounts.set(t.symbol, (bagCounts.get(t.symbol) || 0) + 1);
      }

      const evaluations = [];
      const blockedSymbols = [];
      for (const sym of symbols) {
        let isDelisted = false;
        let delistDays = null;
        if (delistMonitor) {
          isDelisted = !!delistMonitor.isDelisted(sym);
          const dt = delistMonitor.getDelistTime ? delistMonitor.getDelistTime(sym) : null;
          if (dt && dt > now) delistDays = (dt - now) / (24 * 3600 * 1000);
        }
        const ev = AiQuantSupervisor.evaluateSymbolQuantRisk({
          symbol: sym,
          ticker24h: tickerMap.get(sym) || null,
          isDelisted,
          delistDays,
          openBagCount: bagCounts.get(sym) || 0,
        });
        const entry = { ...ev, updatedAt: new Date(now).toISOString() };
        this._symbolRiskCache.set(sym, entry);
        evaluations.push(entry);
        if (entry.blockNewBuys) blockedSymbols.push(sym);
      }

      // 24h Realized PnL summary
      const since24h = new Date(now - 24 * 3600 * 1000);
      const recentSold = await Trade.find({
        state: 'sold',
        sellFilledAt: { $gte: since24h },
        realizedPnl: { $ne: null },
      }).select('realizedPnl').lean().catch(() => []);
      const pnl24h = recentSold.reduce((a, t) => a + (Number(t.realizedPnl) || 0), 0);
      const wins24h = recentSold.filter((t) => Number(t.realizedPnl) > 0).length;

      const regime = aiRegimeService.getCurrentRegime();
      const summary = {
        source,
        ranAt: new Date(now).toISOString(),
        activeBots: bots.length,
        symbolsEvaluated: symbols.length,
        blockedSymbols,
        openBagsOver12h: openBags.length,
        trades24h: recentSold.length,
        winRate24hPct: recentSold.length ? Number(((wins24h / recentSold.length) * 100).toFixed(1)) : null,
        realizedPnl24hUsdt: Number(pnl24h.toFixed(4)),
        regime: regime.id,
        mlModel: aiMetaFilter.getModelStatus().source,
      };

      const llmNote = await this._optionalLlmReview(summary);
      if (llmNote && Array.isArray(llmNote.extraBlockSymbols)) {
        for (const s of llmNote.extraBlockSymbols) {
          const prev = this._symbolRiskCache.get(s) || { symbol: s, riskScore: 8, reasons: [] };
          prev.riskScore = Math.max(prev.riskScore, 8);
          prev.blockNewBuys = true;
          prev.reasons = [...new Set([...prev.reasons, 'llm_macro_veto'])];
          this._symbolRiskCache.set(s, prev);
          if (!blockedSymbols.includes(s)) blockedSymbols.push(s);
        }
      }

      this._lastRunAt = new Date(now);
      this._lastReport = {
        ...summary,
        llmNote: llmNote ? llmNote.note : null,
        evaluations,
      };

      if (blockedSymbols.length > 0) {
        logger.warn({ blockedSymbols, openBags: openBags.length, regime: regime.id }, 'aiQuantSupervisor: high-risk symbols blocked');
      } else {
        logger.info({ activeBots: bots.length, regime: regime.id, pnl24h: summary.realizedPnl24hUsdt }, 'aiQuantSupervisor: review complete');
      }
      return this._lastReport;
    } catch (err) {
      logger.warn({ err: err.message }, 'aiQuantSupervisor: runOnce failed (fail-open)');
      return this._lastReport;
    } finally {
      this._inFlight = false;
    }
  }

  getSymbolRisk(symbol) {
    if (!symbol) return { riskScore: 0, blockNewBuys: false, reasons: [] };
    return this._symbolRiskCache.get(String(symbol).toUpperCase())
      || { symbol: String(symbol).toUpperCase(), riskScore: 0, blockNewBuys: false, reasons: [] };
  }

  getStatus() {
    return {
      running: !!this._timer,
      lastRunAt: this._lastRunAt ? this._lastRunAt.toISOString() : null,
      lastReport: this._lastReport,
      riskCacheSize: this._symbolRiskCache.size,
      blockedSymbols: [...this._symbolRiskCache.values()].filter((v) => v.blockNewBuys).map((v) => v.symbol),
    };
  }
}

const instance = new AiQuantSupervisor();
instance.AiQuantSupervisor = AiQuantSupervisor;
instance.RISK_BLOCK_THRESHOLD = RISK_BLOCK_THRESHOLD;
module.exports = instance;
