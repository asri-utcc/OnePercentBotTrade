'use strict';

/**
 * Force-close helpers — manual recovery for orphan / stuck positions.
 *
 * A bot can reach an "orphan" state where the DB says we still own a position
 * (state: placed/filled/holding/selling/retrying) but the actual base asset is
 * already gone from the Binance account (sold by a duplicate signal, by another
 * route, or never arrived). The trader's holding-retry loop just sees
 * `freeQty=0` and retries forever every 60s.
 *
 * Three branches on entry:
 *   1. freeQty > 0       → cancel any live SELL, MARKET SELL freeQty (real PnL from Binance)
 *   2. freeQty == 0 ∧ lockedQty > 0 → try cancelAllOpenOrders then re-check; fall through to 3
 *   3. freeQty == 0 ∧ lockedQty == 0 → synthetic close (asset already gone)
 *
 * Reuse (DO NOT duplicate):
 *   - binanceRest.cancelOrder({symbol, orderId}) — handles -2011 (already gone)
 *   - binanceRest.newOrder({type: 'MARKET', side: 'SELL'}) — exchange MARKET
 *   - binanceRest.getAccount() — source of truth for free/locked balance
 *   - fees.calcPnl(...) — uses a single feeRate; we pass taker rate for the MARKET leg
 *   - Trade.updateOne + Bot.updateOne atomic pattern (mirrors trader.js:1084)
 *
 * API surface:
 *   forceCloseTrade({ trade, allowMarketSell })  → { ok, mode, executedQty, avgSellPrice, pnl, error? }
 *   forceCloseBot({ botId, allowMarketSell })    → { ok, closedTrades:[], errors:[], disabled }
 *   cleanupOrphanTrades({ symbol, botId })       → summary of synthetic-closes (no Binance MARKET)
 *   resolveBaseAsset(symbol)                     → { base, freeQty, lockedQty }
 */

const config = require('../../config');
const binanceRest = require('../binance/binanceRest');
const fees = require('../binance/fees');
const symbolInfo = require('../binance/symbolInfo');
const dustGuard = require('./dustGuard');
const logger = require('../utils/logger');
const eventBus = require('../services/eventBus');
const Bot = require('../db/models/Bot');
const Trade = require('../db/models/Trade');
const botManager = require('./botManager');
// FIX-2026-08-09: DPS loss-path coverage — every force-close MARKET branch must
//   invoke dpsAfterClose so Rule 3 (loss-streak) actually fires. Synthetic close
//   branch has no real PnL → skip DPS entirely.
const dpsAfterClose = require('./dpsAfterClose');

// FIX-2026-08-12 (audit Q14): Shared atomic force-close state set.
//   - FORCE_OPEN_STATES (8 states, includes 'placed') — used by manual force-close
//     which can cancel a pending BUY (no SELL needed).
//   - ATOMIC_FORCE_CLOSE_STATES (7 states, excludes 'placed') — used by automated
//     force-close paths (MARKET SELL requires the BUY to have filled first).
//   - Both sets are extracted to src/core/tradeStates.js to avoid divergence
//     between markTradeSold (forceClose.js) and _forceCloseTradeNow (trader.js).
const { FORCE_OPEN_STATES, ATOMIC_FORCE_CLOSE_STATES } = require('./tradeStates');

// FIX-2026-08-02: DCA stack BEP computation (local copy — avoid circular require on trader.js)
//   - ใช้ใน forceClose เพื่อ derive buyPrice/buyQty จาก stack fields
function computeStackBEP(trade) {
  if (Array.isArray(trade.buyLayers) && trade.buyLayers.length > 0) {
    let totalQty = 0;
    let totalSpent = 0;
    for (const layer of trade.buyLayers) {
      if (!layer || layer.status !== 'FILLED') continue;
      const p = Number(layer.price);
      const q = Number(layer.qty);
      if (!Number.isFinite(p) || !Number.isFinite(q) || q <= 0 || p <= 0) continue;
      totalQty += q;
      totalSpent += p * q;
    }
    if (totalQty > 0) {
      return { totalQty, totalSpent, bep: totalSpent / totalQty };
    }
  }
  // Fallback to scalar fields (mirror from _handleDcaBuyFilled)
  const buyPrice = Number(trade.buyPrice);
  const buyQty = Number(trade.buyQty);
  if (Number.isFinite(buyPrice) && Number.isFinite(buyQty) && buyPrice > 0 && buyQty > 0) {
    return { totalQty: buyQty, totalSpent: buyPrice * buyQty, bep: buyPrice };
  }
  return { totalQty: 0, totalSpent: 0, bep: null };
}

/**
 * Look up free + locked balances for the base asset derived from a USDT symbol.
 * Uses binanceRest.getAccount() directly (not the cached fees.getAccount) because
 * force-close decisions need the freshest snapshot — the cached version has a
 * 5-minute TTL that is not acceptable when we are deciding to MARKET SELL.
 */
async function resolveBaseAsset(symbol) {
  const base = symbol.replace(/USDT$|USDC$|BUSD$/, '');
  const acc = await binanceRest.getAccount();
  const bal = (acc.balances || []).find((b) => b.asset === base);
  const freeQty = bal ? parseFloat(bal.free) : 0;
  const lockedQty = bal ? parseFloat(bal.locked) : 0;
  return { base, freeQty, lockedQty };
}

/**
 * Cancel a SELL order if any. Treats -2011 (order already gone / filled) as success
 * since the goal is to clear the live SELL before MARKET SELL — same pattern as
 * trader.js cancelAndRecheck (~line 785).
 *
 * Returns { cancelled: bool, status: string|null, error: object|null }
 */
async function cancelSellOrderIfAny(trade) {
  if (!trade.sellOrderId) return { cancelled: false, status: null, error: null };
  try {
    const resp = await binanceRest.cancelOrder({
      symbol: trade.symbol,
      orderId: trade.sellOrderId,
    });
    return { cancelled: true, status: resp.status || 'CANCELED', error: null };
  } catch (err) {
    const ferr = binanceRest.formatBinanceError(err);
    if (ferr && ferr.code === -2011) {
      // -2011 = "Unknown order" — already gone (filled / cancelled / expired). Not a failure.
      return { cancelled: true, status: 'ALREADY_GONE', error: null };
    }
    return { cancelled: false, status: null, error: ferr || { msg: err.message } };
  }
}

/**
 * Place a MARKET SELL with a fresh newClientOrderId. We do NOT depend on the
 * Trader instance here because in force-close we may be cleaning up a position
 * whose trader is disabled / crashing / never existed.
 *
 * Returns { ok, resp, error } — caller decides what to do on !ok.
 */
async function placeMarketSell(symbol, qty, clientOrderTag) {
  const newClientOrderId = `fc-${clientOrderTag || 'sell'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (newClientOrderId.length > 36) {
    // Binance hard limit = 36 chars — truncate the random tail if needed
    return { ok: false, error: { code: -1, msg: 'newClientOrderId too long' } };
  }
  const resp = await binanceRest.newOrder({
    symbol,
    side: 'SELL',
    type: 'MARKET',
    quantity: qty.toString(),
    newClientOrderId,
    recvWindow: config.binance.recvWindow,
  }).catch((err) => ({ error: binanceRest.formatBinanceError(err) }));
  if (resp.error) return { ok: false, error: resp.error, resp: null };
  return { ok: true, error: null, resp };
}

/**
 * Atomic UPDATE guarded by the open state. If the trade has already moved on
 * (e.g. the WS recovered and handleSellFilled ran) the `modifiedCount` is 0
 * and we treat it as a no-op success so we don't double-decrement bot totals.
 */
async function markTradeSold({ trade, sold, errorNote, reason, sellReason, sellReasonDetail, sellReasonSource, isDcaStack }) {
  // FIX-2026-08-12 (audit Q14): idempotency check — if trade already 'sold', return ok
  //   - Prevents double-write when watchdog + manual force-close race
  //   - normalized state comparison (handles 'sold' and 'SOLD' legacy)
  if (trade && (trade.state === 'sold' || trade.state === 'SOLD' || trade.state === 'partial_sold_done')) {
    logger.info({
      tradeId: trade._id && trade._id.toString(),
      state: trade.state,
      reason: 'already_sold',
    }, 'forceClose: markTradeSold called on already-sold trade — no-op');
    return true;
  }
  const setFields = {
    state: 'sold',
    sellOrderId: sold.sellOrderId ?? null,
    sellClientOrderId: sold.sellClientOrderId ?? null,
    sellPrice: sold.sellPrice ?? null,
    sellQty: sold.sellQty ?? null,
    sellQuoteQty: sold.sellQuoteQty ?? null,
    sellStatus: sold.sellStatus ?? 'FORCED',
    sellFilledAt: sold.sellFilledAt ?? new Date(),
    sellPlacedAt: sold.sellPlacedAt ?? new Date(),
    realizedPnl: sold.realizedPnl ?? null,
    pnlPercent: sold.pnlPercent ?? null,
    error: errorNote || '',
    // FIX-2026-08-01: structured sellReason — caller passes sellReason enum + free-text detail
    sellReason: sellReason || null,
    sellReasonDetail: sellReasonDetail || errorNote || null,
    sellReasonAt: new Date(),
    sellReasonSource: sellReasonSource || 'forceClose.markTradeSold',
  };
  // FIX-2026-08-02: DCA stack — stamp stackClosedAt
  if (isDcaStack) {
    setFields.stackClosedAt = new Date();
  }
  const upd = await Trade.updateOne(
    {
      _id: trade._id,
      state: { $in: FORCE_OPEN_STATES },
    },
    { $set: setFields }
  );
  const ok = upd.modifiedCount === 1;
  if (!ok) {
    logger.warn({
      tradeId: trade._id.toString(),
      stateInDb: 'no longer in OPEN_STATES',
    }, 'forceClose: trade moved on (modifiedCount=0) — skipping Bot $inc to avoid double-count');
  }
  return ok;
}

/**
 * Centralised force-close for one trade. Returns a structured result so the
 * API route can report `mode` ("market" / "synthetic") back to the client.
 *
 * FIX-2026-08-09: เ�ิ่ม opts.source เพื่อแยก sellReason 4 sources:
 *   - 'api' (default) — UI button → manual_api_market
 *   - 'watchdog' — positionWatchdog force-close → manual_api_watchdog
 *   - 'cleanup_script' — scripts/cleanup-orphan.js / recover-orphan-trades.js → manual_api_cleanup_script
 *
 * @param {object} opts
 * @param {object} opts.trade   - Mongoose trade document (must have _id, symbol, botId, buyPrice, buyQty)
 * @param {object} [opts.bot]   - Optional; if omitted we look up by trade.botId (needed for symbol in cancel)
 * @param {boolean} [opts.allowMarketSell=true] - When false, never places a MARKET SELL (cleanup mode)
 * @param {string} [opts.source='api'] - caller source for sellReason derivation
 * @returns {Promise<{ok: boolean, mode: string, executedQty: number, avgSellPrice: number|null, pnl: number, error?: string}>}
 */
async function forceCloseTrade({ trade, bot = null, allowMarketSell = true, source = 'api' }) {
  const logCtx = { tradeId: trade && trade._id && trade._id.toString(), symbol: trade && trade.symbol };
  // FIX-2026-11-19 (HEMI/SAGA oversell): callers (positionWatchdog SL-UKC/CBv2/v3/v5) passed a
  //   projected trade without buyQty → qty cap fell back to the WHOLE free balance → one MARKET SELL
  //   dumped every other trade's coins on the symbol (HEMI: buyQty 444 → sold 6461.1, PnL -89.59).
  //   Always work from the full document.
  if (trade && trade._id && !(parseFloat(trade.buyQty) > 0 || parseFloat(trade.buyFilledQty) > 0
      || Array.isArray(trade.buyLayers))) {
    const full = await Trade.findById(trade._id).lean().catch(() => null);
    if (full) trade = full;
  }
  // FIX-2026-08-02: DCA stack branch — derive qty/buyPrice from stack fields
  const isDcaStack = trade.isDcaStack === true;
  let stackBep = null;
  let stackTotalQty = 0;
  if (isDcaStack) {
    const stack = computeStackBEP(trade);
    stackBep = stack.bep;
    stackTotalQty = stack.totalQty;
    if (!stackBep || stackTotalQty <= 0) {
      return { ok: false, mode: 'none', executedQty: 0, avgSellPrice: null, pnl: 0, error: 'DCA stack missing BEP/qty' };
    }
    logger.info({
      ...logCtx,
      stackId: trade.stackId?.toString(),
      stackBep, stackTotalQty,
      dcaLayerCount: trade.dcaLayerCount,
    }, 'forceClose: DCA stack detected — using stackBep + stackTotalQty');
  }
  try {
    if (!trade || !trade._id) {
      return { ok: false, mode: 'none', executedQty: 0, avgSellPrice: null, pnl: 0, error: 'trade missing' };
    }
    if (!bot) {
      bot = await Bot.findById(trade.botId).catch(() => null);
    }
    if (!bot) {
      return { ok: false, mode: 'none', executedQty: 0, avgSellPrice: null, pnl: 0, error: 'bot missing' };
    }

    // Idempotency guard: if trade already 'sold' (e.g. user double-clicked while
    // the previous call was in flight), just return success with zeros so caller
    // doesn't show a misleading error.
    if (trade.state === 'sold') {
      return { ok: true, mode: 'already-sold', executedQty: 0, avgSellPrice: null, pnl: 0 };
    }

    // FIX-2026-12-26: dust guard — below minNotional a MARKET SELL can only fail (-1013).
    //   Park 'holding' dust in waiting_sell_recovery (releases the bot slot); leave a live
    //   TP SELL of a 'selling' trade untouched. Manual API closes (source 'api') still try.
    if (allowMarketSell && !isDcaStack && source !== 'api') {
      const dustQty = parseFloat(trade.buyFilledQty || trade.buyQty || 0);
      const dust = await dustGuard.checkBelowMinNotional(trade.symbol, dustQty);
      if (dust.below) {
        const parked = trade.state === 'holding'
          ? await dustGuard.parkToWaitingSellRecovery(trade,
            `below_min_notional on ${source} (value ${dust.notional.toFixed(2)} < ${dust.minNotional})`)
          : false;
        return {
          ok: false,
          mode: parked ? 'parked-dust' : 'below-min-notional',
          executedQty: 0,
          avgSellPrice: null,
          pnl: 0,
          error: `position value ${dust.notional.toFixed(2)} < minNotional ${dust.minNotional}${parked ? ' — parked in waiting_sell_recovery' : ''}`,
        };
      }
    }

    // FIX-2026-09-24: rate-limit CB safety — don't cancel LIMIT_MAKER SELL if we can't
    //   immediately MARKET SELL afterward. If CB is open, we risk orphaning the
    //   position (cancel succeeded on Binance but MARKET SELL blocked) which leaves
    //   stranded free balance → bot's holding-retry then MARKET SELLs at slippage loss.
    //   Leave the SELL alive on Binance and let the bot's normal holding-retry handle
    //   the position when CB closes (next cycle). Return early so caller knows.
    try {
      const rlStatus = binanceRest.getRateLimitStatus();
      if (rlStatus && rlStatus.circuitBreaker && rlStatus.circuitBreaker.state === 'open') {
        logger.warn({
          ...logCtx,
          cbState: rlStatus.circuitBreaker.state,
          used: rlStatus.usedEstimated,
          capacity: rlStatus.capacity,
        }, 'forceClose: CB open — skipping cancel + force-close to avoid orphan; bot will retry');
        return {
          ok: false,
          mode: 'cb-open',
          executedQty: 0,
          avgSellPrice: null,
          pnl: 0,
          error: 'binance rate-limit CB open — force-close deferred to avoid orphan (SELL kept alive on Binance)',
        };
      }
    } catch (cbErr) {
      logger.warn({ ...logCtx, err: cbErr.message }, 'forceClose: CB state check failed (proceeding)');
    }

    // FIX-2026-12-25 (P0 audit): atomic claim state='stopping' BEFORE cancel + MARKET SELL
    //   - Prevents concurrent forceCloseTrade calls (e.g. watchdog + manual/trader) from both
    //     passing trade.state!=='sold', cancelling SELL, and firing duplicate MARKET SELLs.
    //   - Uses Trade.updateOne (consistent with FORCE_OPEN_STATES excluding 'stopping').
    const prevState = trade.state;
    const CLAIM_STATES = FORCE_OPEN_STATES.filter((s) => s !== 'stopping');
    const claimUpd = await Trade.updateOne(
      { _id: trade._id, state: { $in: CLAIM_STATES } },
      { $set: { state: 'stopping' } }
    );
    if (!claimUpd || claimUpd.modifiedCount === 0) {
      logger.info({ ...logCtx, prevState }, 'forceClose: atomic claim lost (already stopping or sold) — no-op');
      return { ok: true, mode: 'already-stopping-or-sold', executedQty: 0, avgSellPrice: null, pnl: 0 };
    }
    const restorePrevState = async () => {
      if (prevState && prevState !== 'stopping') {
        await Trade.updateOne({ _id: trade._id, state: 'stopping' }, { $set: { state: prevState } }).catch(() => {});
      }
    };

    // Cancel any live SELL before attempting MARKET to avoid double-selling.
    const cancel = await cancelSellOrderIfAny(trade);
    if (cancel.error) {
      logger.warn({ ...logCtx, err: cancel.error }, 'forceClose: cancelSellOrderIfAny failed (will still attempt balance branch)');
    }

    // Branch 2: lockedQty > 0 → try cancelAllOpenOrders and re-check.
    let resolved = await resolveBaseAsset(trade.symbol);
    if (resolved.freeQty === 0 && resolved.lockedQty > 0) {
      try {
        await binanceRest.cancelAllOpenOrders({ symbol: trade.symbol });
        // wait a beat for the cancellations to settle on Binance
        await new Promise((r) => setTimeout(r, 400));
        resolved = await resolveBaseAsset(trade.symbol);
      } catch (err) {
        const ferr = binanceRest.formatBinanceError(err);
        logger.warn({ ...logCtx, err: ferr }, 'forceClose: cancelAllOpenOrders failed (proceeding)');
      }
    }

    // Branch 1: freeQty > 0 — MARKET SELL.
    if (resolved.freeQty > 0) {
      if (!allowMarketSell) {
        // Cleanup mode — treat as synthetic close since caller said no MARKET.
        // FIX-2026-08-09: forward source so synthetic close gets correct reason (cleanup_script vs api)
        return await forceCloseTrade_synthetic({
          trade, logCtx, reason: 'cleanup-mode (allowMarketSell=false, freeQty present)', source,
        });
      }
      const tradeSymbol = trade.symbol || bot.symbol;

      // FIX-2026-08-06: round qty to LOT_SIZE stepSize BEFORE placing MARKET SELL.
      //   - Bug: freeQty มาจาก Binance account API อาจมี fractional component (เช่น 947.095 HOME
      //     จาก 945 trade + 2.095 orphan) — Binance จะ reject -1013 LOT_SIZE ถ้าไม่ใช่ multiple of stepSize
      //   - pattern เดียวกับ scripts/fix-stuck-fee-deduct-positions.js (FIX-2026-08-05) แต่ apply ที่ runtime
      //   - cap = min(freeQty, buyQty × 0.998) — กัน over-sell orphan ของบอทอื่น (multi-bot same symbol)
      //   - round down to stepSize + enforce minQty (skip if rounding → 0)
      // FIX-2026-11-19: never fall back to the whole free balance — it belongs to every trade on the symbol
      const ownQty = isDcaStack ? stackTotalQty : (parseFloat(trade.buyFilledQty) || parseFloat(trade.buyQty) || 0);
      if (!(ownQty > 0)) {
        await restorePrevState();
        logger.error({ ...logCtx, freeQty: resolved.freeQty }, 'forceClose: trade has no buy qty — refusing MARKET SELL (would sell other trades\' coins)');
        return { ok: false, mode: 'none', executedQty: 0, avgSellPrice: null, pnl: 0, error: 'trade has no buyQty — refusing to sell whole balance' };
      }
      const buyQtyCap = ownQty * 0.998;
      const candidateRaw = Math.min(resolved.freeQty, buyQtyCap);
      let marketSellQty = candidateRaw;
      try {
        const sym = await symbolInfo.loadSymbol(tradeSymbol);
        if (sym && sym.lotSize && sym.lotSize.stepSize) {
          const stepSize = parseFloat(sym.lotSize.stepSize.toString());
          const minQty = parseFloat(sym.lotSize.minQty.toString());
          // floor to stepSize (works for both stepSize=1 and fractional stepSize like 0.001)
          marketSellQty = Math.floor(candidateRaw / stepSize) * stepSize;
          // precision: ตัดทศนิยย่อยเกินจริงตาม stepSize
          if (stepSize >= 1) {
            marketSellQty = Math.floor(marketSellQty);
          } else {
            const decimals = (stepSize.toString().split('.')[1] || '').replace(/0+$/, '').length;
            marketSellQty = parseFloat(marketSellQty.toFixed(decimals));
          }
          if (marketSellQty < minQty) {
            logger.warn({
              ...logCtx,
              freeQty: resolved.freeQty,
              buyQtyCap,
              candidateRaw,
              marketSellQty,
              minQty,
            }, 'forceClose: rounded qty below minQty — falling through to synthetic close');
            return await forceCloseTrade_synthetic({
              trade, logCtx, reason: `rounded qty ${marketSellQty} < minQty ${minQty} (freeQty=${resolved.freeQty})`, source,
            });
          }
          if (Math.abs(marketSellQty - candidateRaw) > 1e-12) {
            logger.info({
              ...logCtx,
              freeQty: resolved.freeQty,
              candidateRaw,
              marketSellQty,
              stepSize, minQty,
            }, 'forceClose: qty rounded down to LOT_SIZE stepSize');
          }
        } else {
          logger.warn({ ...logCtx, tradeSymbol }, 'forceClose: symbolInfo.lotSize missing — sending qty raw (may reject)');
        }
      } catch (symErr) {
        logger.warn({ ...logCtx, err: symErr.message }, 'forceClose: loadSymbol failed — sending qty raw (may reject)');
      }

      const placed = await placeMarketSell(tradeSymbol, marketSellQty, 'fc');
      if (!placed.ok) {
        await restorePrevState();
        return { ok: false, mode: 'market-failed', executedQty: 0, avgSellPrice: null, pnl: 0, error: JSON.stringify(placed.error) };
      }
      const resp = placed.resp;
      const executed = parseFloat(resp.executedQty) || 0;
      const avgSell = parseFloat(resp.price)
        || parseFloat(resp.avgPrice)
        || (parseFloat(resp.cummulativeQuoteQty) / parseFloat(resp.executedQty))
        || 0;
      const buyPrice = isDcaStack ? stackBep : (parseFloat(trade.buyPrice) || 0);
      // MARKET is a taker leg — use taker rate. (The buy was a maker, but we don't
      // store buy fee separate per leg in this minimal helper; for v1 we accept the
      // same fee on both legs and document the approximation.)
      const feeRate = config.binance.useBnbForFees ? config.fees.bnbTaker : config.fees.normalTaker;
      const pnl = fees.calcPnl({
        buyPrice,
        sellPrice: avgSell,
        qty: executed,
        feeRate,
      });

      // FIX-2026-08-02: DCA stack — use dca_stack_force_close reason + stamp stackClosedAt
      // FIX-2026-08-09: source-aware sellReason — แยก 4 sources (api/watchdog/cleanup_script)
      let finalSellReason;
      let finalSellReasonSource;
      if (isDcaStack) {
        finalSellReason = 'dca_stack_force_close';
        finalSellReasonSource = 'forceClose.forceCloseTrade_dca';
      } else if (source === 'watchdog') {
        finalSellReason = 'manual_api_watchdog';
        finalSellReasonSource = 'forceClose.forceCloseTrade_watchdog';
      } else if (source === 'cleanup_script') {
        finalSellReason = 'manual_api_cleanup_script';
        finalSellReasonSource = 'forceClose.forceCloseTrade_cleanup';
      } else {
        finalSellReason = 'manual_api_market';
        finalSellReasonSource = 'forceClose.forceCloseTrade';
      }
      const finalSellReasonDetail = isDcaStack
        ? `manual close via API (DCA stack) — MARKET @ ${avgSell} qty=${executed} stackBep=${stackBep} layers=${trade.dcaLayerCount || 0}`
        : source === 'cleanup_script'
          ? `cleanup script (synthetic) — ${reason || 'asset missing'}`
          : source === 'watchdog'
            ? `positionWatchdog force-close — MARKET @ ${avgSell} qty=${executed}`
            : `manual close via API — MARKET @ ${avgSell} qty=${executed}`;

      const marked = await markTradeSold({
        trade,
        sold: {
          sellOrderId: resp.orderId,
          sellClientOrderId: resp.clientOrderId || null,
          sellPrice: avgSell,
          sellQty: executed,
          sellQuoteQty: parseFloat(resp.cummulativeQuoteQty) || 0,
          sellStatus: resp.status || 'FILLED',
          sellFilledAt: new Date(resp.updateTime || Date.now()),
          sellPlacedAt: new Date(),
          realizedPnl: pnl.net,
          pnlPercent: pnl.pnlPercent,
        },
        errorNote: isDcaStack ? 'force_close: DCA stack MARKET SELL via API' : 'force_close: MARKET SELL via API',
        reason: 'market',
        sellReason: finalSellReason,
        sellReasonDetail: finalSellReasonDetail,
        sellReasonSource: finalSellReasonSource,
        isDcaStack,
      });

      if (marked) {
        await Bot.updateOne(
          { _id: trade.botId },
          {
            $inc: {
              totalPnl: pnl.net,
              totalTrades: 1,
              winTrades: (pnl.net > 0 ? 1 : 0),
            },
            $set: { status: 'idle' },
          }
        );
        // FIX-2026-08-09: DPS loss-path coverage — real MARKET fill (Binance order filled).
        //   - cbv3_panic / cbv2_panic / sl_ukc_f1_armed / manual_api_market / dca_stack_force_close
        //     all funnel through here and previously bypassed DPS entirely
        //   - source tag for logs: 'forceClose:market' lets ops see which close path fired
        //   - DPS evaluates isWin=pnl.net>0 → Rule 3 (loss-streak) shrinks size on loss
        try {
          await dpsAfterClose.evaluateDpsAfterClose({
            bot,
            pnl: pnl.net,
            pnlPct: pnl.pnlPercent,
            source: `forceClose:market:${finalSellReason}`,
          });
        } catch (dpsErr) {
          // dpsAfterClose already wraps in try/catch — this is defense-in-depth
          logger.warn({ ...logCtx, err: dpsErr.message }, 'forceClose: dpsAfterClose failed (non-fatal)');
        }
      }
      eventBus.emit('trade:update', {
        tradeId: trade._id,
        botId: trade.botId,
        state: 'sold',
        reason: finalSellReason,
        reasonDetail: finalSellReasonDetail,
        stackId: isDcaStack ? trade.stackId : undefined,
        dcaLayerCount: isDcaStack ? (trade.dcaLayerCount || 0) : undefined,
        stackBep: isDcaStack ? stackBep : undefined,
        stackTotalQty: isDcaStack ? stackTotalQty : undefined,
        realizedPnl: pnl.net,
        pnlPercent: pnl.pnlPercent,
      });
      eventBus.emit('bot:status', { botId: trade.botId, status: 'idle' });
      logger.info({
        ...logCtx,
        isDcaStack,
        mode: 'market', executedQty: executed, avgSellPrice: avgSell, pnl: pnl.net,
        requestedQty: marketSellQty, freeQty: resolved.freeQty,
      }, 'forceCloseTrade: MARKET SELL completed');
      return { ok: true, mode: 'market', executedQty: executed, avgSellPrice: avgSell, pnl: pnl.net };
    }

    // Branch 3: freeQty == 0 ∧ lockedQty == 0 → synthetic close.
    return await forceCloseTrade_synthetic({
      trade, logCtx, reason: 'asset missing on exchange',
    });
  } catch (err) {
    logger.error({ ...logCtx, err: err.message, stack: err.stack }, 'forceCloseTrade: unhandled');
    return { ok: false, mode: 'error', executedQty: 0, avgSellPrice: null, pnl: 0, error: err.message };
  }
}

/**
 * Synthetic close — no Binance order placed. Used when:
 *   - branch 3 (freeQty == 0 ∧ lockedQty == 0), OR
 *   - cleanup mode (allowMarketSell=false even if freeQty > 0)
 *
 * Records a 0 PnL closing and emits events. The trader is responsible for
 * eventually clearing its currentTrade pointer via WS / reconcile; the next
 * botManager.reconcilePendingTrades() will see the trade as 'sold' and skip.
 */
async function forceCloseTrade_synthetic({ trade, logCtx, reason, source = 'api' }) {
  const now = new Date();
  // FIX-2026-08-02: DCA stack — use dca_stack_force_close + stamp stackClosedAt
  // FIX-2026-08-09: source-aware sellReason — cleanup_script → manual_api_cleanup_script, others → manual_api_synthetic
  const isDcaStack = trade.isDcaStack === true;
  let finalSellReason;
  let finalSellReasonSource;
  if (isDcaStack) {
    finalSellReason = 'dca_stack_force_close';
    finalSellReasonSource = 'forceClose.forceCloseTrade_synthetic_dca';
  } else if (source === 'cleanup_script') {
    finalSellReason = 'manual_api_cleanup_script';
    finalSellReasonSource = 'forceClose.forceCloseTrade_cleanup_synthetic';
  } else {
    finalSellReason = 'manual_api_synthetic';
    finalSellReasonSource = 'forceClose.forceCloseTrade_synthetic';
  }
  const finalSellReasonDetail = isDcaStack
    ? `manual close via API (DCA stack, synthetic) — ${reason || 'asset missing'} layers=${trade.dcaLayerCount || 0}`
    : source === 'cleanup_script'
      ? `cleanup script (synthetic) — ${reason || 'asset missing'}`
      : (reason || 'asset missing on exchange');
  const marked = await markTradeSold({
    trade,
    sold: {
      sellOrderId: null,
      sellClientOrderId: null,
      sellPrice: 0,
      sellQty: 0,
      sellQuoteQty: 0,
      sellStatus: 'FORCED_SYNTHETIC',
      sellFilledAt: now,
      sellPlacedAt: now,
      realizedPnl: 0,
      pnlPercent: 0,
    },
    errorNote: isDcaStack ? `force_close: DCA stack synthetic close — ${reason}` : `force_close: synthetic close — ${reason}`,
    reason: 'synthetic',
    // FIX-2026-08-01: structured sellReason — manual close via API (synthetic — asset missing)
    sellReason: finalSellReason,
    sellReasonDetail: finalSellReasonDetail,
    sellReasonSource: finalSellReasonSource,
    isDcaStack,
  });
  if (marked) {
    await Bot.updateOne(
      { _id: trade.botId },
      {
        $inc: { totalTrades: 1 }, // count the close but no PnL change (WIN only if positive — we have 0)
        $set: { status: 'idle' },
      }
    );
    // FIX-2026-08-09: DPS — SKIP for synthetic close.
    //   - synthetic close = no real Binance fill (asset missing / cleanup mode / etc.)
    //   - pnl.net = 0 → tagging as loss would artificially shrink DPS size on what is
    //     effectively an admin cleanup or stuck-position recovery, not a real loss
    //   - DPS history is only meaningful for actual market fills
  }
  eventBus.emit('trade:update', {
    tradeId: trade._id,
    botId: trade.botId,
    state: 'sold',
    // FIX-2026-08-24 (P2 audit): forward finalSellReason — เดิม hardcode 'manual_api_synthetic'
    //   ทำให้ cleanup_script / dca_stack branches หาย downstream filter (telegramNotifier
    //   กรองด้วย reason='manual_api_cleanup_script' → หาไม่เจอเพราะ emit 'manual_api_synthetic')
    reason: finalSellReason,
    reasonDetail: finalSellReasonDetail,
    // FIX-2026-08-24 (P2 audit): forward source for analytics parity
    source,
    isDcaStack,
  });
  eventBus.emit('bot:status', { botId: trade.botId, status: 'idle' });
  logger.warn({ ...logCtx, reason }, 'forceCloseTrade: synthetic close recorded');
  return { ok: true, mode: 'synthetic', executedQty: 0, avgSellPrice: 0, pnl: 0 };
}

/**
 * Force-close ALL open trades for a bot and disable it. Sequential (one at a
 * time) to stay well under Binance weight limits.
 *
 * FIX-2026-08-09: forward `source` param to per-trade forceCloseTrade so sellReason
 *   correctly attributes UI vs watchdog vs script.
 *
 * @param {object} opts
 * @param {string} opts.botId
 * @param {boolean} [opts.allowMarketSell=true]
 * @param {boolean} [opts.disableBot=true]   - if false, just close positions (don't disable)
 * @param {string}  [opts.source='api']     - caller source forwarded to forceCloseTrade
 */
async function forceCloseBot({ botId, allowMarketSell = true, disableBot = true, source = 'api' }) {
  const results = { ok: true, closedTrades: [], errors: [], disabled: false };
  const bot = await Bot.findById(botId).catch(() => null);
  if (!bot) {
    return { ok: false, closedTrades: [], errors: [{ error: 'bot missing' }], disabled: false };
  }
  const opens = await Trade.find({
    botId,
    state: { $in: FORCE_OPEN_STATES },
  });
  logger.warn({
    botId: botId.toString(), symbol: bot.symbol, count: opens.length, allowMarketSell, disableBot, source,
  }, 'forceCloseBot: starting');
  for (const t of opens) {
    try {
      const r = await forceCloseTrade({ trade: t, bot, allowMarketSell, source });
      const entry = { tradeId: t._id.toString(), symbol: t.symbol, mode: r.mode, executedQty: r.executedQty, avgSellPrice: r.avgSellPrice, pnl: r.pnl };
      if (!r.ok) {
        results.errors.push({ ...entry, error: r.error || 'unknown' });
      }
      results.closedTrades.push(entry);
    } catch (err) {
      results.errors.push({ tradeId: t._id.toString(), error: err.message });
    }
  }
  if (disableBot && bot.enabled) {
    try {
      await botManager.disableBot(botId);
      results.disabled = true;
    } catch (err) {
      results.errors.push({ stage: 'disable', error: err.message });
    }
  }
  logger.warn({
    botId: botId.toString(),
    closed: results.closedTrades.length,
    errors: results.errors.length,
    disabled: results.disabled,
  }, 'forceCloseBot: done');
  return results;
}

/**
 * Cleanup utility — synthetic close ALL open trades for the given bot(s) or
 * symbol(s) WITHOUT placing any MARKET SELL. Intended to be called from a
 * one-shot script when we know the assets are already gone (e.g. a duplicate
 * signal blow-up that already was emergency-sold earlier).
 *
 * @param {object} [opts]
 * @param {string} [opts.symbol]  - if set, restrict to trades of this symbol
 * @param {string} [opts.botId]   - if set, restrict to this bot
 * @returns {Promise<{ cleaned: object[], errors: object[] }>}
 */
async function cleanupOrphanTrades({ symbol = null, botId = null } = {}) {
  const query = { state: { $in: FORCE_OPEN_STATES } };
  if (botId) query.botId = botId;
  const opens = await Trade.find(query).populate('botId');
  const filtered = symbol ? opens.filter((t) => t.botId && t.botId.symbol === symbol) : opens;
  const cleaned = [];
  const errors = [];
  logger.warn({ total: opens.length, afterFilter: filtered.length, symbol, botId }, 'cleanupOrphanTrades: starting');
  for (const t of filtered) {
    try {
      const r = await forceCloseTrade({
        trade: t,
        bot: t.botId,
        allowMarketSell: false, // synthetic-only — never place orders
      });
      cleaned.push({ tradeId: t._id.toString(), symbol: t.symbol, mode: r.mode, error: r.error || null });
    } catch (err) {
      errors.push({ tradeId: t._id.toString(), error: err.message });
    }
  }
  logger.warn({ cleaned: cleaned.length, errors: errors.length }, 'cleanupOrphanTrades: done');
  return { cleaned, errors };
}

module.exports = {
  forceCloseTrade,
  forceCloseBot,
  cleanupOrphanTrades,
  resolveBaseAsset,
  FORCE_OPEN_STATES,
};
