'use strict';

/**
 * Quant Exit Manager (Phase 2 Upgrade — 2026-12-25)
 *
 * Eliminates the empirical "2-Hour Hold Cliff" discovered in the 4,347-trade forensic audit:
 *   - Trades held < 2h made +$254.74 USDT (79.5% of trades)
 *   - Trades held > 2h lost -$205.73 USDT (+ -$151.66 trapped in 34 permanent bags!)
 *
 * Three-phase pure exit evaluator (zero DB/network side effects):
 *   1. Hard ATR / % Stop-Loss (quantHardStopEnabled):
 *        Cuts losing positions when lossPct >= effectiveHardStopPct
 *        where effectiveHardStopPct = clamp(atrPct * atrMult, minStopPct, maxStopPct)
 *        (default: 2.5×ATR clamped to [2.5%, 4.5%], or fixed 3.5% if ATR unavailable).
 *        Prevents any 3m scalp from becoming a -30% to -94% permanent bag.
 *   2. Time-Decay Exit (quantTimeDecayEnabled):
 *        - Phase A (0 .. breakevenHours, default 2h): normal TP target (optional trailing TP).
 *        - Phase B (breakevenHours .. maxHoldHours, default 2h..8h):
 *            Request TP step-down to breakeven (+breakevenNetPct, default +0.22% net)
 *            so capital returns to cash on the first small bounce.
 *        - Phase C (>= maxHoldHours, default 8h):
 *            Force-close on bounce above basisKC/EMA20, or unconditionally at hardCapHours (default 12h).
 *   3. Trailing Take-Profit (quantTrailingTpEnabled):
 *        When a trade is in profit >= activationPct (default >= current TP × 0.85) and peaks,
 *        tracks high-water mark per tradeId and signals `trailing_tp_exit` on pullback >= trailPct.
 */

// FIX-2026-12-26: defaults re-fit on a replay of 4,390 real trades (Jul–Dec 2026, 3m klines).
//   - 25% of trades that later hit TP first dipped > 2.1%, 10% dipped > 5.1% → a 2.2–4.5% stop
//     cut winners: 3.5%/12h lost −54.6 vs −38.0 with no stop (per $6 position).
//   - a wide 10% catastrophic stop + 24h cap was the best bounded-risk policy (−34.9 → −5.5
//     combined with the BTC EMA50 gate). The 6h bounce exit was not supported → off by default.
//   - capitalPerTrade must leave the stopped position ≥ minNotional (5 USDT): 6 × 0.9 = 5.4.
const DEFAULTS = Object.freeze({
  hardStopEnabled: true,
  hardStopFallbackPct: 10,    // % loss if ATR unavailable
  hardStopAtrMult: 0,         // ATR scaling off (0 → fixed stop) — tight ATR stops tested worse
  hardStopMinPct: 10,
  hardStopMaxPct: 10,

  timeDecayEnabled: true,
  breakevenAfterHours: 2.0,   // empirical 2h hold cliff
  breakevenNetPct: 0.22,      // step-down TP target (+0.22% net above fees)
  maxHoldBounceHours: 0,      // 0 = disabled (not supported by the replay)
  maxHoldHardHours: 24.0,     // absolute time-stop cap — 8–24h tested best, 4h clearly worse
  // Safety guard: never auto-hard-stop legacy pre-upgrade zombie bags (> 72h old) unless
  // explicitly opted in — prevents shocking the wallet with sudden forced liquidation of old bags!
  skipLegacyBagsOlderThanHours: 72,

  trailingTpEnabled: false,   // opt-in per-bot/regime (keeps LIMIT_MAKER maker-fee edge by default)
  trailingActivationPct: 0.9,
  trailingCallbackPct: 0.30,
});

// In-memory high-water mark tracker for trailing TP: tradeId -> { peakPrice, updatedAt }
const _trailingPeaks = new Map();

function normalizeOptions(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const num = (k, def) => (Number.isFinite(Number(o[k])) ? Number(o[k]) : def);
  const bool = (k, def) => (typeof o[k] === 'boolean' ? o[k] : def);
  return {
    hardStopEnabled: bool('hardStopEnabled', DEFAULTS.hardStopEnabled),
    hardStopFallbackPct: num('hardStopFallbackPct', DEFAULTS.hardStopFallbackPct),
    hardStopAtrMult: num('hardStopAtrMult', DEFAULTS.hardStopAtrMult),
    hardStopMinPct: num('hardStopMinPct', DEFAULTS.hardStopMinPct),
    hardStopMaxPct: num('hardStopMaxPct', DEFAULTS.hardStopMaxPct),
    timeDecayEnabled: bool('timeDecayEnabled', DEFAULTS.timeDecayEnabled),
    breakevenAfterHours: num('breakevenAfterHours', DEFAULTS.breakevenAfterHours),
    breakevenNetPct: num('breakevenNetPct', DEFAULTS.breakevenNetPct),
    maxHoldBounceHours: num('maxHoldBounceHours', DEFAULTS.maxHoldBounceHours),
    maxHoldHardHours: num('maxHoldHardHours', DEFAULTS.maxHoldHardHours),
    skipLegacyBagsOlderThanHours: num('skipLegacyBagsOlderThanHours', DEFAULTS.skipLegacyBagsOlderThanHours),
    trailingTpEnabled: bool('trailingTpEnabled', DEFAULTS.trailingTpEnabled),
    trailingActivationPct: num('trailingActivationPct', DEFAULTS.trailingActivationPct),
    trailingCallbackPct: num('trailingCallbackPct', DEFAULTS.trailingCallbackPct),
  };
}

/**
 * Evaluate exit action for an open trade on candle close.
 *
 * @param {object} params
 * @param {object} params.trade - open trade doc (buyPrice, buyFilledAt, targetSellPrice, state, isDcaStack, stackBep)
 * @param {number} params.closePrice - latest closed candle close price
 * @param {number} [params.atrPct] - current ATR as % of close (e.g. 1.2 for 1.2%)
 * @param {number} [params.basisKC] - current KC basis / EMA20
 * @param {number} [params.feeRate=0.001] - per-leg fee rate
 * @param {number} [params.nowMs=Date.now()]
 * @param {object} [params.options]
 * @returns {{ action: 'hold'|'force_close'|'tighten_tp', reason: string|null, detail?: string, newTargetPrice?: number, metrics: object }}
 */
function evaluateExit({
  trade,
  closePrice,
  atrPct = null,
  basisKC = null,
  feeRate = 0.001,
  nowMs = Date.now(),
  options = {},
}) {
  const cfg = normalizeOptions(options);
  if (!trade || !Number.isFinite(closePrice) || closePrice <= 0) {
    return { action: 'hold', reason: null, metrics: {} };
  }
  const refPrice = (trade.isDcaStack && Number.isFinite(Number(trade.stackBep)) && Number(trade.stackBep) > 0)
    ? Number(trade.stackBep)
    : Number(trade.buyPrice);
  if (!Number.isFinite(refPrice) || refPrice <= 0) {
    return { action: 'hold', reason: null, metrics: {} };
  }

  const buyTs = trade.buyFilledAt ? new Date(trade.buyFilledAt).getTime() : null;
  const ageHours = (buyTs && Number.isFinite(buyTs) && nowMs >= buyTs)
    ? (nowMs - buyTs) / (60 * 60 * 1000)
    : 0;
  const pnlPct = ((closePrice - refPrice) / refPrice) * 100; // positive = profit, negative = loss
  const lossPct = -pnlPct; // positive when underwater

  const metrics = {
    refPrice,
    closePrice,
    ageHours: Number(ageHours.toFixed(2)),
    pnlPct: Number(pnlPct.toFixed(3)),
    atrPct: Number.isFinite(atrPct) ? Number(atrPct.toFixed(3)) : null,
  };

  // Legacy bag safety guard: don't unexpectedly market-dump months-old pre-upgrade bags
  if (cfg.skipLegacyBagsOlderThanHours > 0 && ageHours > cfg.skipLegacyBagsOlderThanHours) {
    return { action: 'hold', reason: 'legacy_bag_protected', metrics };
  }

  // 1. Hard ATR / % Stop-Loss (highest priority — stops deep drawdowns early)
  if (cfg.hardStopEnabled && lossPct > 0) {
    let effectiveStopPct = cfg.hardStopFallbackPct;
    if (cfg.hardStopAtrMult > 0 && Number.isFinite(atrPct) && atrPct > 0) {
      effectiveStopPct = Math.max(
        cfg.hardStopMinPct,
        Math.min(cfg.hardStopMaxPct, atrPct * cfg.hardStopAtrMult),
      );
    }
    metrics.effectiveStopPct = Number(effectiveStopPct.toFixed(3));
    if (lossPct >= effectiveStopPct) {
      return {
        action: 'force_close',
        reason: 'quant_hard_stop',
        detail: `Hard Stop: loss ${lossPct.toFixed(2)}% >= ${effectiveStopPct.toFixed(2)}% (age=${ageHours.toFixed(1)}h)`,
        metrics,
      };
    }
  }

  // 2. Trailing Take-Profit (when enabled & trade is sufficiently in profit)
  if (cfg.trailingTpEnabled && trade._id) {
    const tid = String(trade._id);
    if (pnlPct >= cfg.trailingActivationPct) {
      const prev = _trailingPeaks.get(tid);
      const peak = prev ? Math.max(prev.peakPrice, closePrice) : closePrice;
      _trailingPeaks.set(tid, { peakPrice: peak, updatedAt: nowMs });
      if (_trailingPeaks.size > 2000) {
        const firstKey = _trailingPeaks.keys().next().value;
        if (firstKey) _trailingPeaks.delete(firstKey);
      }
      const pullbackPct = ((peak - closePrice) / peak) * 100;
      metrics.peakPrice = peak;
      metrics.pullbackPct = Number(pullbackPct.toFixed(3));
      if (pullbackPct >= cfg.trailingCallbackPct) {
        _trailingPeaks.delete(tid);
        return {
          action: 'force_close',
          reason: 'quant_trailing_tp',
          detail: `Trailing TP: peak=${peak} pullback=${pullbackPct.toFixed(2)}% pnl=+${pnlPct.toFixed(2)}%`,
          metrics,
        };
      }
    }
  }

  // 3. Time-Decay Exit (addresses the 2-Hour Hold Cliff)
  if (cfg.timeDecayEnabled && buyTs) {
    // Phase C1: Absolute hard time cap (default 12h)
    if (cfg.maxHoldHardHours > 0 && ageHours >= cfg.maxHoldHardHours) {
      return {
        action: 'force_close',
        reason: 'quant_time_stop_hard',
        detail: `Time-Stop Hard Cap: age=${ageHours.toFixed(1)}h >= ${cfg.maxHoldHardHours}h (pnl=${pnlPct.toFixed(2)}%)`,
        metrics,
      };
    }

    // Phase C2: Bounce exit after maxHoldBounceHours (default 6h) once price rebounds >= basisKC
    if (cfg.maxHoldBounceHours > 0 && ageHours >= cfg.maxHoldBounceHours
        && Number.isFinite(basisKC) && basisKC > 0 && closePrice >= basisKC) {
      return {
        action: 'force_close',
        reason: 'quant_time_stop_bounce',
        detail: `Time-Stop Bounce: age=${ageHours.toFixed(1)}h >= ${cfg.maxHoldBounceHours}h & close=${closePrice} >= basisKC=${basisKC.toFixed(6)}`,
        metrics,
      };
    }

    // Phase B: After 2h, tighten high TP target down to Breakeven (+0.22% net)
    if (cfg.breakevenAfterHours > 0 && ageHours >= cfg.breakevenAfterHours) {
      const beTarget = refPrice * (1 + cfg.breakevenNetPct / 100 + 2 * feeRate);
      const currentTarget = Number(trade.targetSellPrice || trade.sellPrice || 0);
      // Only step down if current target is meaningfully higher (> 0.15% above BE target)
      // and current close is still below BE target (otherwise existing LIMIT SELL or market will fill)
      if (Number.isFinite(currentTarget) && currentTarget > beTarget * 1.0015 && closePrice < beTarget) {
        return {
          action: 'tighten_tp',
          reason: 'quant_time_decay_breakeven',
          detail: `Time-Decay BE step-down: age=${ageHours.toFixed(1)}h target ${currentTarget.toFixed(6)} -> ${beTarget.toFixed(6)}`,
          newTargetPrice: beTarget,
          metrics,
        };
      }
    }
  }

  return { action: 'hold', reason: null, metrics };
}

function clearTrailingState(tradeId) {
  if (tradeId != null) _trailingPeaks.delete(String(tradeId));
}

function _resetTrailingState() {
  _trailingPeaks.clear();
}

module.exports = {
  DEFAULTS,
  normalizeOptions,
  evaluateExit,
  clearTrailingState,
  _resetTrailingState,
};
