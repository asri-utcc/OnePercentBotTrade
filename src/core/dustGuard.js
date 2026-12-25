'use strict';

/**
 * FIX-2026-12-26: Dust guard — positions whose market value is below Binance's NOTIONAL
 * minimum (5 USDT, applied to MARKET orders) cannot be sold at market. Before this guard,
 * SL-UKC / quant exits / watchdog kept firing MARKET SELLs on them (-1013 Filter failure:
 * NOTIONAL, ~100 failures/day) and the trades stayed in 'holding', which counts toward
 * bot.maxTrades — 7 of 11 enabled bots were blocked from trading by <$5 legacy bags.
 *
 * Such positions are parked in 'waiting_sell_recovery': the coins stay in the wallet,
 * waitingSellRecovery re-places the TP LIMIT SELL once price is back in range, and the
 * bot slot is released (WSR is not in the maxTrades state list).
 */

const binanceRest = require('../binance/binanceRest');
const symbolInfo = require('../binance/symbolInfo');
const Trade = require('../db/models/Trade');
const logger = require('../utils/logger');

const PARKABLE_STATES = Object.freeze(['holding']);

/**
 * @returns {Promise<{ below: boolean, notional: number|null, minNotional: number|null }>}
 *   Fail-open: any lookup error → below=false so the normal sell path still runs.
 */
async function checkBelowMinNotional(symbol, qty, price = null) {
  try {
    const q = Number(qty);
    if (!symbol || !(q > 0)) return { below: false, notional: null, minNotional: null };
    let info = symbolInfo.getCached(symbol);
    if (!info) info = await symbolInfo.loadSymbol(symbol);
    const minNotional = info && info.notional && info.notional.applyToMarket !== false
      ? parseFloat(info.notional.minNotional.toString()) : 0;
    if (!(minNotional > 0)) return { below: false, notional: null, minNotional: null };
    let px = Number(price);
    if (!(px > 0)) {
      const bt = await binanceRest.getBookTicker(symbol);
      px = parseFloat(bt && bt.bidPrice);
    }
    if (!(px > 0)) return { below: false, notional: null, minNotional };
    const notional = q * px;
    return { below: notional < minNotional, notional, minNotional };
  } catch (err) {
    logger.debug({ err: err.message, symbol }, 'dustGuard: min-notional check failed (fail-open)');
    return { below: false, notional: null, minNotional: null };
  }
}

/**
 * Atomically move a dust 'holding' trade to 'waiting_sell_recovery'.
 * @returns {Promise<boolean>} true when this call performed the transition
 */
// FIX-2026-12-26: WSR re-places the SELL at waitingTargetPrice — without it the trade is
//   skipped as 'no_target' forever. Use the trade's own TP (in-memory doc first, DB fallback).
async function resolveRecoveryTarget(trade) {
  const fromDoc = Number(trade.targetSellPrice);
  if (fromDoc > 0) return fromDoc;
  const row = await Trade.findById(trade._id, 'targetSellPrice').lean().catch(() => null);
  const fromDb = Number(row && row.targetSellPrice);
  return fromDb > 0 ? fromDb : null;
}

async function parkToWaitingSellRecovery(trade, note) {
  if (!trade || !trade._id) return false;
  const target = await resolveRecoveryTarget(trade);
  if (!target) {
    logger.warn({ tradeId: String(trade._id), symbol: trade.symbol },
      'dustGuard: no targetSellPrice — parked trade will need a manual waitingTargetPrice');
  }
  const res = await Trade.updateOne(
    { _id: trade._id, state: { $in: PARKABLE_STATES } },
    {
      $set: {
        state: 'waiting_sell_recovery',
        waitingTargetPrice: target,
        waitingSince: new Date(),
        error: `parked: ${note || 'below_min_notional'}`,
        holdingRetryCount: 0,
        holdingRetryParkedAt: new Date(),
        sellInFlight: false,
        sellInFlightAt: null,
      },
    },
  ).catch(() => ({ modifiedCount: 0 }));
  const moved = !!(res && res.modifiedCount === 1);
  if (moved) {
    logger.warn({ tradeId: String(trade._id), symbol: trade.symbol, note },
      'dustGuard: below-min-notional position parked → waiting_sell_recovery');
  }
  return moved;
}

module.exports = {
  PARKABLE_STATES,
  resolveRecoveryTarget,
  checkBelowMinNotional,
  parkToWaitingSellRecovery,
};
