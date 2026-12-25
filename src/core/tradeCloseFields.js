'use strict';

/**
 * FIX-2026-11-19 (refactor): shared field groups written when a trade transitions to 'sold'.
 *
 * Before: the same 7 reset fields were copy-pasted into 7 sell-finalize paths (trader.handleSellFilled ×2,
 *   _emergencyMarketSell, holding-retry MARKET, race recoveries ×2, botManager orphan inline mark-sold).
 *   Copies drift — this is the single source of truth.
 *
 * NOT used by forceClose.markTradeSold on purpose: that path keeps useStopLossOnUKC/autoArmedAt so
 *   telegramNotifier's sellFilled message can still show "F1-armed SL-UKC" (behaviour preserved).
 *
 * Always returns a fresh object (callers spread it into their own update).
 */
function slArmPartialResetFields() {
  return {
    // FIX-2026-07-31 (F1): reset SL-on-UKC auto-arm flag
    useStopLossOnUKC: false,
    autoArmedAt: null,
    // FIX-2026-08-03: clear F1 threshold snapshots เมื่อ trade ออกจาก selling
    autoArmLossPct: null,
    autoArmAgeHours: null,
    // FIX-2026-08-01: reset SELL partial-fill latch
    sellPartialDetectedAt: null,
    sellPartialLatchedAt: null,
    sellPartialLatchedReason: null,
  };
}

const SL_ARM_PARTIAL_RESET_KEYS = Object.freeze(Object.keys(slArmPartialResetFields()));

module.exports = { slArmPartialResetFields, SL_ARM_PARTIAL_RESET_KEYS };
