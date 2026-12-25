'use strict';

// 2026-12-26 deep audit: BTC EMA50 trend gate, dust guard, closed-candle BTC metrics.

jest.mock('../src/binance/binanceRest', () => ({
  getKlines: jest.fn(),
  get24hrTickers: jest.fn(async () => []),
  getBookTicker: jest.fn(),
}));
jest.mock('../src/binance/symbolInfo', () => ({
  getCached: jest.fn(),
  loadSymbol: jest.fn(),
}));
jest.mock('../src/db/models/Trade', () => ({
  updateOne: jest.fn(),
  findById: jest.fn(() => ({ lean: () => Promise.resolve(null) })),
}));
jest.mock('axios', () => ({ get: jest.fn(async () => { throw new Error('offline'); }) }));

const binanceRest = require('../src/binance/binanceRest');
const symbolInfo = require('../src/binance/symbolInfo');
const Trade = require('../src/db/models/Trade');
const aiRegimeService = require('../src/services/aiRegimeService');
const quantEntryFilter = require('../src/core/quantEntryFilter');
const dustGuard = require('../src/core/dustGuard');

const HOUR = 3600 * 1000;

// Binance kline tuples: [openTime, o, h, l, c, v, closeTime]
function hourlyKlines(closes, { lastInProgress = false } = {}) {
  const now = Date.now();
  const n = closes.length;
  return closes.map((c, i) => {
    const open = now - (n - i) * HOUR - (lastInProgress ? -HOUR / 2 : 0);
    return [open, String(c), String(c), String(c), String(c), '1', open + HOUR - 1];
  });
}

describe('aiRegimeService BTC 1h EMA50 trend gate', () => {
  afterEach(() => jest.clearAllMocks());

  test('flags btcAboveEma50=false after a sustained decline', async () => {
    const closes = Array.from({ length: 200 }, (_, i) => 100000 - i * 100);
    binanceRest.getKlines.mockResolvedValueOnce(hourlyKlines(closes));
    const st = await aiRegimeService.refresh();
    expect(st.btcAboveEma50).toBe(false);
    expect(st.metrics.btcEma50).toBeGreaterThan(st.metrics.btcPrice);
  });

  test('flags btcAboveEma50=true in an uptrend', async () => {
    const closes = Array.from({ length: 200 }, (_, i) => 80000 + i * 100);
    binanceRest.getKlines.mockResolvedValueOnce(hourlyKlines(closes));
    const st = await aiRegimeService.refresh();
    expect(st.btcAboveEma50).toBe(true);
  });

  test('ignores the in-progress hour (uses last closed close)', async () => {
    const closes = Array.from({ length: 200 }, (_, i) => 80000 + i * 100);
    closes[199] = 1; // in-progress bar crashed — must not flip the gate
    binanceRest.getKlines.mockResolvedValueOnce(hourlyKlines(closes, { lastInProgress: true }));
    const st = await aiRegimeService.refresh();
    expect(st.btcAboveEma50).toBe(true);
    expect(st.metrics.btcPrice).toBe(80000 + 198 * 100);
  });

  test('fail-open (null) with too little history for EMA50', async () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100000 - i * 100);
    binanceRest.getKlines.mockResolvedValueOnce(hourlyKlines(closes));
    const st = await aiRegimeService.refresh();
    expect(st.btcAboveEma50).toBeNull();
  });
});

describe('quantEntryFilter BTC metrics', () => {
  test('exposes ret5mPct for the ML btcRet5mPct feature', () => {
    const closes = Array.from({ length: 20 }, () => 100);
    closes[19] = 101;
    const r = quantEntryFilter.evaluateBtcDumpFromKlines(closes.map((c) => [0, c, c, c, String(c)]));
    expect(r.metrics.ret5mPct).toBeCloseTo(1, 3);
  });
});

describe('dustGuard', () => {
  afterEach(() => jest.clearAllMocks());

  test('detects a position below minNotional at the given price', async () => {
    symbolInfo.getCached.mockReturnValue({ notional: { minNotional: { toString: () => '5' }, applyToMarket: true } });
    const r = await dustGuard.checkBelowMinNotional('XUSDT', 100, 0.049);
    expect(r.below).toBe(true);
    expect(r.notional).toBeCloseTo(4.9, 6);
  });

  test('uses best bid when no price is given', async () => {
    symbolInfo.getCached.mockReturnValue({ notional: { minNotional: { toString: () => '5' }, applyToMarket: true } });
    binanceRest.getBookTicker.mockResolvedValue({ bidPrice: '0.06' });
    const r = await dustGuard.checkBelowMinNotional('XUSDT', 100);
    expect(r.below).toBe(false);
  });

  test('fails open on lookup errors', async () => {
    symbolInfo.getCached.mockReturnValue(null);
    symbolInfo.loadSymbol.mockRejectedValue(new Error('down'));
    const r = await dustGuard.checkBelowMinNotional('XUSDT', 100, 0.01);
    expect(r.below).toBe(false);
  });

  test('parks only from holding, atomically', async () => {
    Trade.updateOne.mockResolvedValue({ modifiedCount: 1 });
    const moved = await dustGuard.parkToWaitingSellRecovery({ _id: 'a1', symbol: 'XUSDT' }, 'test');
    expect(moved).toBe(true);
    const [filter, update] = Trade.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: 'a1', state: { $in: ['holding'] } });
    expect(update.$set.state).toBe('waiting_sell_recovery');

    Trade.updateOne.mockResolvedValue({ modifiedCount: 0 });
    expect(await dustGuard.parkToWaitingSellRecovery({ _id: 'a2' }, 'race')).toBe(false);
  });
});

describe('dustGuard recovery target (WSR no_target fix)', () => {
  afterEach(() => jest.clearAllMocks());

  test('park sets waitingTargetPrice from the trade TP', async () => {
    Trade.updateOne.mockResolvedValue({ modifiedCount: 1 });
    await dustGuard.parkToWaitingSellRecovery({ _id: 'b1', symbol: 'XUSDT', targetSellPrice: 0.1266 }, 'test');
    const [, update] = Trade.updateOne.mock.calls[0];
    expect(update.$set.waitingTargetPrice).toBe(0.1266);
    expect(update.$set.waitingSince).toBeInstanceOf(Date);
    expect(Trade.findById).not.toHaveBeenCalled();
  });

  test('falls back to the DB TP when the in-memory doc lacks it', async () => {
    Trade.updateOne.mockResolvedValue({ modifiedCount: 1 });
    Trade.findById.mockReturnValueOnce({ lean: () => Promise.resolve({ targetSellPrice: 0.5 }) });
    await dustGuard.parkToWaitingSellRecovery({ _id: 'b2', symbol: 'XUSDT' }, 'test');
    expect(Trade.updateOne.mock.calls[0][1].$set.waitingTargetPrice).toBe(0.5);
  });

  test('parked trade with a target passes the WSR no_target check', () => {
    const WSR = require('../src/services/waitingSellRecovery');
    const Cls = WSR.WaitingSellRecovery || WSR.constructor;
    const ctx = { currentMarketPrice: 0.12, stepSize: 0.01, minNotional: 5, sellQty: 63.54, tickSize: 0.0001 };
    expect(Cls._evaluate({ waitingTargetPrice: 0.1266 }, ctx)).not.toBe('no_target');
    expect(Cls._evaluate({}, ctx)).toBe('no_target');
  });
});

describe('telegramNotifier cbv5PanicClose', () => {
  test('renders when deepestLow/lastLower arrive as toFixed strings', () => {
    const { renderMessage } = require('../src/services/telegramNotifier');
    const msg = renderMessage('cbv5PanicClose', {
      botName: 'B', symbol: 'STRKUSDT', timeframe: '3m', deepestLow: '0.060700', lastLower: '0.060812',
      isBearish: true, isHighVolume: false, closedCount: 1, lockHours: 4, lockedUntil: 'x',
    }, {});
    expect(typeof msg).toBe('string');
    expect(msg).toContain('0.060700');
    expect(msg).toContain('0.060812');
  });
});
