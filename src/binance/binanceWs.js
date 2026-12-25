'use strict';

const WebSocket = require('ws');
const config = require('../../config');
const logger = require('../utils/logger');
const klineCache = require('../services/klineCache');
const eventBus = require('../services/eventBus');
const binanceRest = require('./binanceRest');

/**
 * Market WebSocket Manager
 * - ใช้ combined stream + JSON-RPC SUBSCRIBE/UNSUBSCRIBE
 * - Reference counting: subscribe เมื่อ refCount จาก 0 → 1; unsubscribe เมื่อ refCount กลับเป็น 0
 * - Auto reconnect + resubscribe
 *
 * Streams ต่อ symbol/timeframe:
 *   <symbol>@kline_<interval>          (สำหรับ signal)
 *   <symbol>@bookTicker                 (สำหรับ bid price)
 */

// ─── Heartbeat + Watchdog thresholds ──────────────────────
const HEARTBEAT_INTERVAL_MS = 30_000;   // ping ทุก 30s
const PONG_STALE_LIMIT_MS   = 60_000;   // ถ้า pong ไม่มา > 60s → force reconnect
const WATCHDOG_INTERVAL_MS  = 60_000;   // เช็ค kline ทุก 60s
const KLINE_STALE_LIMIT_MS  = 180_000;  // ถ้า kline stream ไม่มีข้อมูล > 3 นาที → force reconnect

class MarketWsManager {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.subscriptions = new Map(); // streamName -> refCount
    this.requestId = 0;
    this.reconnectAttempts = 0;
    this.shouldRun = false;
    this.reconnectTimer = null;
    this.pendingSends = []; // queue เมื่อยังไม่ connected

    // Layer A: heartbeat — เช็คว่า TCP connection ยังมีชีวิต
    this._heartbeatTimer = null;
    this._lastPong = 0;

    // Layer B: watchdog — เช็คว่า kline ยังมาจริง (กันเคส "ดู alive แต่ไม่มี data")
    this._watchdogTimer = null;
    this._lastKlineAt = Object.create(null); // streamName -> ms timestamp
  }

  start() {
    this.shouldRun = true;
    this._lastPong = Date.now();
    this.connect();
  }

  stop() {
    this.shouldRun = false;
    this._clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
    }
    this.connected = false;
  }

  _clearTimers() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _startHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const sinceLastPong = Date.now() - this._lastPong;
      if (sinceLastPong > PONG_STALE_LIMIT_MS) {
        logger.warn({ sinceLastPong }, 'market WS heartbeat: no pong > 60s, forcing reconnect');
        try { this.ws.terminate(); } catch (e) { /* ignore */ }
        return;
      }
      try { this.ws.ping(); } catch (e) { /* ignore */ }
    }, HEARTBEAT_INTERVAL_MS);
  }

  _startWatchdog() {
    if (this._watchdogTimer) clearInterval(this._watchdogTimer);
    this._watchdogTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      let staleStream = null;
      let staleAge = 0;
      for (const stream of this.subscriptions.keys()) {
        if (!stream.includes('@kline_')) continue; // เช็คเฉพาะ kline stream
        const last = this._lastKlineAt[stream];
        if (!last) continue; // ยังไม่เคยได้รับ kline เลย → ข้าม (อยู่ใน grace period)
        const age = now - last;
        if (age > KLINE_STALE_LIMIT_MS && age > staleAge) {
          staleStream = stream;
          staleAge = age;
        }
      }
      if (staleStream) {
        logger.warn({ staleStream, staleAgeMs: staleAge }, 'market WS watchdog: kline stale > 3min, forcing reconnect');
        try { this.ws.terminate(); } catch (e) { /* ignore */ }
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  connect() {
    if (!this.shouldRun) return;
    const url = `${config.binanceApi.wsBase}/stream`;
    logger.info({ url }, 'market WS connecting');

    const ws = new WebSocket(url);
    this.ws = ws;

    // Reset heartbeat baseline ทุกครั้งที่ (re)connect
    this._lastPong = Date.now();

    ws.on('open', () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      logger.info('market WS connected');

      // ให้ grace period กับ kline streams ที่เพิ่ง (re)subscribe
      // (กัน watchdog ทำงานทันทีระหว่างรอ kline แรกหลังต่อใหม่)
      for (const stream of this.subscriptions.keys()) {
        if (stream.includes('@kline_')) this._lastKlineAt[stream] = Date.now();
      }

      // Layer A: heartbeat ping/pong (กัน TCP half-open)
      this._startHeartbeat();
      // Layer B: watchdog (กันเคส "ดู alive แต่ไม่มี data")
      this._startWatchdog();

      // subscribe ทั้งหมดที่ค้างอยู่
      const all = [...this.subscriptions.keys()];
      if (all.length > 0) {
        this.sendSubscribe(all);
      }
      // flush pending
      for (const msg of this.pendingSends) {
        try { ws.send(JSON.stringify(msg)); } catch (e) { /* ignore */ }
      }
      this.pendingSends = [];

      // FIX-2026-07-15: แจ้ง trader ว่า market stream กลับมาแล้ว — ให้ reconcile missed kline closes
      //   ปัญหาเดิม: WS disconnect/reconnect ระหว่างรอ candle close → kline:closed event หาย
      //   → lastSignalIndex ไม่ advance → signal รอบถัดไปถูก skip ตลอด จนกว่าจะ restart
      //   fix: emit 'market:reconnected' event → trader จะ fetch candle หลัง lastSignalCloseTime
      //        จาก REST แล้ว replay onCandleClosed สำหรับ candle ที่ close ไปแล้ว
      try { eventBus.emit('market:reconnected', { ms: Date.now() }); } catch (e) { /* eventBus might be undefined at boot */ }
    });

    ws.on('message', (raw) => {
      this.handleMessage(raw.toString('utf8'));
    });

    ws.on('ping', (data) => {
      // ตอบ pong ทันที
      try { ws.pong(data); } catch (e) { /* ignore */ }
    });

    ws.on('pong', () => {
      // Layer A: อัปเดต timestamp ล่าสุดที่ได้รับ pong
      this._lastPong = Date.now();
    });

    ws.on('close', (code, reason) => {
      this.connected = false;
      this._clearTimers();
      logger.warn({ code, reason: reason.toString() }, 'market WS closed');
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      logger.error({ err: err.message }, 'market WS error');
      // close handler จะ trigger reconnect
    });
  }

  scheduleReconnect() {
    if (!this.shouldRun) return;
    if (this.reconnectTimer) return;
    // FIX-2026-08-24 (P2 audit): max retry guard — เดิม reconnectAttempts โต unbounded
    //   ถ้า Binance ล่มเป็นชั่วโมง → loop retry ตลอด + log spam + memory growth
    //   fix: cap MAX_RECONNECT_ATTEMPTS = 20 → exhausted → alert via getStatus()
    const MAX_RECONNECT_ATTEMPTS = 20;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logger.error({
        attempts: this.reconnectAttempts,
        max: MAX_RECONNECT_ATTEMPTS,
      }, 'market WS reconnect attempts exhausted — likely permanent outage. Stop retrying until manual restart.');
      this.shouldRun = false;
      return;
    }
    this.reconnectAttempts += 1;
    let wait = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 30000);
    // FIX-2026-08-24 (P2 audit): add ±30% jitter to break thundering-herd alignment
    //   เดิม: 2 manager reconnect พร้อมกัน (PM2 boot, weight spike) → ทั้งคู่ reconnect ตัวเดียวกัน
    //   → Binance spike + 418 IP ban
    //   fix: random factor 0.7..1.3 spread across instances
    wait = Math.floor(wait * (0.7 + Math.random() * 0.6));
    // FIX-2026-08-22: respect HTTP 418 IP ban (shared with REST) — wait for banUntilMs expiry
    //   เดิม reconnect ทุก attempt โดยไม่เช็ค HTTP ban state → WS handshake 418 → fail loop
    //   fix: extend wait �้า binanceRest rate limiter บอกว่า IP ยังถูกแบน
    const status = binanceRest.getRateLimitStatus();
    if (status && status.banUntilMs && status.banUntilMs > Date.now()) {
      const banWaitMs = Math.max(wait, status.banUntilMs - Date.now() + 1000); // +1s buffer
      logger.warn({
        attempt: this.reconnectAttempts,
        originalWaitMs: wait,
        extendedWaitMs: banWaitMs,
        banUntilMs: status.banUntilMs,
        banRemainingSec: status.banRemainingSec,
      }, 'market WS reconnect extended — HTTP 418 IP ban still active');
      wait = banWaitMs;
    }
    logger.info({ attempt: this.reconnectAttempts, waitMs: wait }, 'market WS reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (err) {
      logger.warn({ raw: raw.slice(0, 200) }, 'market WS invalid JSON');
      return;
    }

    // Combined stream wraps data: { stream: "...", data: {...} }
    if (msg.stream && msg.data) {
      const stream = msg.stream;
      const data = msg.data;
      if (stream.endsWith('@bookTicker')) {
        this.handleBookTicker(data);
      } else if (stream.includes('@kline_')) {
        this.handleKline(data, stream);
      }
    } else if (msg.e === 'bookTicker') {
      this.handleBookTicker(msg);
    } else if (msg.e === 'kline') {
      const stream = `${(msg.s || '').toLowerCase()}@kline_${msg.k.i}`;
      this.handleKline(msg, stream);
    }
  }

  handleKline(data, stream) {
    // FIX-2026-08-24 (P2 audit): defensive null guards
    //   - Binance WS occasionally sends malformed payload (no `k` field during burst disconnect)
    //   - เดิม: k.i crash → process restart loop (silent corruption)
    //   - fix: validate shape before destructuring + log + skip
    if (!data || typeof data !== 'object') {
      logger.warn({ stream }, 'market WS handleKline — data not object, skipping');
      return;
    }
    const k = data.k;
    const symbol = data.s;
    if (!k || !symbol) {
      logger.warn({ stream, hasK: !!k, hasSymbol: !!symbol }, 'market WS handleKline — missing k or s, skipping');
      return;
    }
    const interval = k.i;
    if (!interval) {
      logger.warn({ stream, symbol }, 'market WS handleKline — missing k.i (interval), skipping');
      return;
    }
    // Layer B: อัปเดต timestamp ล่าสุดที่ได้รับ kline (กัน false positive ของ watchdog)
    const streamKey = stream || `${String(symbol).toLowerCase()}@kline_${interval}`;
    this._lastKlineAt[streamKey] = Date.now();

    const kline = {
      symbol,
      interval,
      openTime: k.t,
      open: k.o,
      high: k.h,
      low: k.l,
      close: k.c,
      volume: k.v,
      takerBuyVolume: k.V,
      closeTime: k.T,
    };
    const isFinal = k.x === true;
    klineCache.update(kline, { isFinal });
    // ส่ง event ปัจจุบันให้ dashboard ด้วย (รวมถึงแท่งที่ยังไม่ปิด)
    eventBus.emit('kline:update', { symbol, interval, kline: { ...kline, isClosed: isFinal } });
  }

  handleBookTicker(data) {
    // FIX-2026-08-24 (P2 audit): null guard for bookTicker fields
    //   - Binance occasionally sends empty bookTicker payload during burst
    //   - เดิม: parseFloat(null) = NaN → eventBus emits NaN → downstream cascade
    //   - fix: validate required fields present + parseFloat is finite
    if (!data || !data.s || !data.b || !data.a) {
      // benign noise — don't log warn every time, use debug
      return;
    }
    const bid = parseFloat(data.b);
    const ask = parseFloat(data.a);
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) {
      logger.debug({ data }, 'market WS handleBookTicker — non-finite bid/ask, skipping');
      return;
    }
    const bookTicker = {
      symbol: data.s,
      bid,
      bidQty: parseFloat(data.B) || 0,
      ask,
      askQty: parseFloat(data.A) || 0,
      ts: Date.now(),
    };
    eventBus.emit('bookTicker', bookTicker);
  }

  sendRpc(method, params) {
    this.requestId += 1;
    const msg = {
      method,
      params,
      id: this.requestId,
    };
    if (this.connected && this.ws) {
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (err) {
        logger.warn({ err: err.message }, 'WS send failed, queueing');
        this.pendingSends.push(msg);
      }
    } else {
      this.pendingSends.push(msg);
    }
  }

  sendSubscribe(streams) {
    this.sendRpc('SUBSCRIBE', streams);
  }

  sendUnsubscribe(streams) {
    this.sendRpc('UNSUBSCRIBE', streams);
  }

  // ─── Public subscription API ───────────────────────
  /**
   * Subscribe kline + bookTicker สำหรับ symbol/timeframe (refCount++)
   */
  subscribeMarket(symbol, timeframe) {
    symbol = symbol.toUpperCase();
    const klineStream = `${symbol.toLowerCase()}@kline_${timeframe}`;
    const bookStream = `${symbol.toLowerCase()}@bookTicker`;

    this._increment(klineStream);
    this._increment(bookStream);
  }

  unsubscribeMarket(symbol, timeframe) {
    symbol = symbol.toUpperCase();
    const klineStream = `${symbol.toLowerCase()}@kline_${timeframe}`;
    const bookStream = `${symbol.toLowerCase()}@bookTicker`;

    this._decrement(klineStream);
    this._decrement(bookStream);
  }

  _increment(stream) {
    const cur = this.subscriptions.get(stream) || 0;
    if (cur === 0) {
      this.subscriptions.set(stream, 1);
      // Layer B: seed grace period สำหรับ kline stream (กัน watchdog trigger ทันที)
      if (stream.includes('@kline_')) this._lastKlineAt[stream] = Date.now();
      this.sendSubscribe([stream]);
      logger.debug({ stream, refCount: 1 }, 'WS subscribe');
    } else {
      this.subscriptions.set(stream, cur + 1);
    }
  }

  _decrement(stream) {
    const cur = this.subscriptions.get(stream) || 0;
    if (cur <= 1) {
      this.subscriptions.delete(stream);
      // Layer B: clean up kline timestamp
      if (stream.includes('@kline_')) delete this._lastKlineAt[stream];
      this.sendUnsubscribe([stream]);
      logger.debug({ stream }, 'WS unsubscribe');
    } else {
      this.subscriptions.set(stream, cur - 1);
    }
  }

  getSubscribedStreams() {
    return [...this.subscriptions.keys()];
  }
}

// ─── User Data Stream Manager (WebSocket API) ──────────
// Replaces the legacy listenKey flow (POST/PUT/DELETE /api/v3/userDataStream)
// which Binance discontinued in February 2026.
//
// New flow:
//   1. Connect to WebSocket API endpoint (wss://ws-api.binance.com:9443/ws-api/v3)
//   2. After open, send JSON-RPC: userDataStream.subscribe.signature
//      params = { apiKey, timestamp, signature (HMAC SHA256 base64), recvWindow? }
//   3. Receive subscriptionId in response
//   4. Stream events arrive as { subscriptionId, event: { e, ... } }
//      - event.e === "executionReport" → order update
//      - event.e === "outboundAccountPosition" → account/balance update
//   5. No keepalive needed — subscription lives as long as WS connection is alive.
//      On reconnect, simply re-open WS and re-subscribe.
class UserDataStreamManager {
  constructor() {
    this.ws = null;
    this.subscriptionId = null;
    this.shouldRun = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.requestId = 0;
    this.pendingRequests = new Map(); // id → resolve/reject
  }

  async start() {
    if (!config.binance.apiKey || !config.binance.apiSecret) {
      logger.warn('user data stream: no API keys configured');
      return;
    }
    this.shouldRun = true;
    this.connect();
  }

  async stop() {
    this.shouldRun = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
    }
    this.subscriptionId = null;
  }

  connect() {
    if (!this.shouldRun) return;
    const url = config.binanceApi.wsApiBase;
    logger.info({ url }, 'user data stream connecting');

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempts = 0;
      logger.info('user data stream ws open, subscribing...');
      this.sendSubscribe().catch((err) => {
        logger.error({ err: err.message }, 'user data stream subscribe failed');
        try { ws.close(); } catch (e) { /* ignore */ }
      });
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        return;
      }
      this.handleMessage(msg);
    });

    ws.on('ping', (data) => {
      try { ws.pong(data); } catch (e) { /* ignore */ }
    });

    ws.on('close', (code, reason) => {
      logger.warn({ code, reason: reason.toString() }, 'user data stream closed');
      this.subscriptionId = null;
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      logger.error({ err: err.message }, 'user data stream error');
    });
  }

  scheduleReconnect() {
    if (!this.shouldRun) return;
    if (this.reconnectTimer) return;
    // FIX-2026-08-24 (P2 audit): max retry guard — เดิม reconnectAttempts โต unbounded
    const MAX_RECONNECT_ATTEMPTS = 20;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logger.error({
        attempts: this.reconnectAttempts,
        max: MAX_RECONNECT_ATTEMPTS,
      }, 'user data stream reconnect attempts exhausted — likely permanent outage. Stop retrying until manual restart.');
      this.shouldRun = false;
      return;
    }
    this.reconnectAttempts += 1;
    let wait = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 30000);
    // FIX-2026-08-24 (P2 audit): ±30% jitter — break thundering-herd alignment
    wait = Math.floor(wait * (0.7 + Math.random() * 0.6));
    // FIX-2026-08-22: respect HTTP 418 IP ban — extend wait ถ้า REST rate limiter บอกว่า IP ยังถูกแบน
    //   Binance ใช้ IP-level ban ทั้ง HTTP และ WS — ถ้า HTTP โดนแบน WS ก็โดนด้วย
    const status = binanceRest.getRateLimitStatus();
    if (status && status.banUntilMs && status.banUntilMs > Date.now()) {
      const banWaitMs = Math.max(wait, status.banUntilMs - Date.now() + 1000);
      logger.warn({
        attempt: this.reconnectAttempts,
        originalWaitMs: wait,
        extendedWaitMs: banWaitMs,
        banUntilMs: status.banUntilMs,
        banRemainingSec: status.banRemainingSec,
      }, 'user data stream reconnect extended — HTTP 418 IP ban still active');
      wait = banWaitMs;
    }
    logger.info({ attempt: this.reconnectAttempts, waitMs: wait }, 'user data stream reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  sendRpc(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('ws not open'));
      }
      this.requestId += 1;
      const id = String(this.requestId);
      // FIX-2026-08-24 (P2 audit): store timeout id + clearTimeout on resolve/reject
      //   - เดิม: setTimeout closure เก็บ id + this ไว้จนกว่าจะครบ 10s
      //   - fast RPC (success in 100ms) → timer ยังเดินจนกว่าจะครบ 10s + ทำ pendingRequests.delete (no-op)
      //   - ผล: 100 RPC/min × 10s overlap = มี setTimeout ค้าง ~17 ตัว → memory leak เล็กน้อย
      //   - fix: store timerId + clear ใน resolve/reject wrapper
      let timeoutId = null;
      const wrappedResolve = (val) => { if (timeoutId) clearTimeout(timeoutId); resolve(val); };
      const wrappedReject = (err) => { if (timeoutId) clearTimeout(timeoutId); reject(err); };
      this.pendingRequests.set(id, { resolve: wrappedResolve, reject: wrappedReject, method });
      const payload = { id, method, params };
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pendingRequests.delete(id);
        return wrappedReject(err);
      }
      // safety timeout: ถ้า 10 วินาทีไม่ตอบ ถือว่า fail
      timeoutId = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error('rpc timeout'));
        }
      }, 10000);
    });
  }

  async sendSubscribe() {
    // FIX-2026-07-14: signUserStreamParams is now async (awaits ensureTimeOffset) — await it
    const params = await binanceRest.signUserStreamParams();
    const resp = await this.sendRpc('userDataStream.subscribe.signature', params);
    this.subscriptionId = resp.result && resp.result.subscriptionId;
    logger.info({ subscriptionId: this.subscriptionId }, 'user data stream connected');
  }

  handleMessage(msg) {
    // JSON-RPC response to our subscribe request
    if (msg.id && this.pendingRequests.has(msg.id)) {
      const { resolve, reject, method } = this.pendingRequests.get(msg.id);
      this.pendingRequests.delete(msg.id);
      if (msg.status === 200) {
        resolve(msg);
      } else {
        const err = new Error(`${method} failed: ${msg.error?.msg || JSON.stringify(msg)}`);
        err.code = msg.error?.code;
        reject(err);
      }
      return;
    }

    // Event frame: { subscriptionId, event: { e, ... } }
    const ev = msg.event;
    if (!ev) return;
    const e = ev.e;
    if (e === 'executionReport') {
      eventBus.emit('order:update', {
        symbol: ev.s,
        clientOrderId: ev.c,
        orderId: ev.i,
        side: ev.S,
        type: ev.o,
        status: ev.X, // NEW/PARTIALLY_FILLED/FILLED/CANCELED/...
        executedQty: parseFloat(ev.z),
        cumulativeQuoteQty: parseFloat(ev.Z),
        price: parseFloat(ev.p || ev.ap || 0),
        avgPrice: parseFloat(ev.ap || ev.p || 0),
        commission: parseFloat(ev.n || 0),
        commissionAsset: ev.N || '',
        tradeId: ev.t,
        ts: ev.T || Date.now(),
        raw: ev,
      });
    } else if (e === 'outboundAccountPosition') {
      eventBus.emit('account:update', ev);
    } else if (e === 'balanceUpdate') {
      eventBus.emit('balance:update', ev);
    } else if (e === 'listStatus') {
      // OCO list status (we don't use OCO yet, but log)
      eventBus.emit('listStatus', ev);
    }
  }

  isConnected() {
    return this.subscriptionId !== null && this.ws && this.ws.readyState === WebSocket.OPEN;
  }
}

module.exports = {
  marketWs: new MarketWsManager(),
  userDataWs: new UserDataStreamManager(),
};