'use strict';

/**
 * Kalshi WebSocket v2 client for orderbook + fill streaming.
 * Reconnects with exponential backoff and exposes a REST fallback flag.
 */

const EventEmitter = require('events');
const WebSocket = require('ws');
const { normalizeSnapshot, applyDelta, executableQuotes, hasSequenceGap } = require('../lib/kalshi-orderbook');

const DEFAULT_WS_URL = 'wss://api.elections.kalshi.com/trade-api/ws/v2';

class KalshiWebSocket extends EventEmitter {
  constructor(kalshiClient, options = {}) {
    super();
    this.client = kalshiClient;
    this.wsUrl = options.wsUrl
      || process.env.KALSHI_WS_URL
      || DEFAULT_WS_URL;
    this.ws = null;
    this.running = false;
    this.connected = false;
    this.restFallback = false;
    this.retryMs = 1000;
    this.maxRetryMs = options.maxRetryMs || 30000;
    this._reconnectTimer = null;
    this._commandId = 1;
    this._tickers = new Set();
    this._books = new Map();
    this._lastSeqBySid = new Map();
    this._channels = {
      orderbook: true,
      fill: true,
      trade: Boolean(options.subscribeTrades),
    };
  }

  start(tickers = []) {
    this.running = true;
    for (const t of tickers) this._tickers.add(t);
    this._connect();
  }

  stop() {
    this.running = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
      this.ws = null;
    }
    this.connected = false;
  }

  setTickers(tickers) {
    const next = new Set(tickers.filter(Boolean));
    const added = [...next].filter((t) => !this._tickers.has(t));
    const removed = [...this._tickers].filter((t) => !next.has(t));
    this._tickers = next;
    if (!this.connected || !this.ws) return;
    if (removed.length) this._unsubscribe(removed);
    if (added.length) this._subscribe(added);
  }

  getBook(ticker) {
    return this._books.get(ticker) || null;
  }

  getQuotes(ticker) {
    const state = this._books.get(ticker);
    if (!state?.valid) return null;
    return executableQuotes(state.book);
  }

  isHealthy() {
    return this.connected && !this.restFallback;
  }

  _connect() {
    if (!this.running) return;
    let auth;
    try {
      auth = this.client.generateAuth('GET', '/trade-api/ws/v2');
    } catch (err) {
      console.error('[KalshiWS] Auth failed:', err.message);
      this._scheduleReconnect();
      return;
    }

    try {
      this.ws = new WebSocket(this.wsUrl, {
        headers: auth.headers,
        handshakeTimeout: 10000,
      });
    } catch (err) {
      console.error('[KalshiWS] Connect error:', err.message);
      this.restFallback = true;
      this.emit('fallback', { reason: 'connect_error', error: err.message });
      this._scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      this.connected = true;
      this.restFallback = false;
      this.retryMs = 1000;
      console.log('[KalshiWS] Connected');
      this.emit('connected');
      if (this._tickers.size) this._subscribe([...this._tickers]);
    });

    this.ws.on('message', (buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        this._handleMessage(msg);
      } catch (err) {
        console.error('[KalshiWS] Bad message:', err.message);
      }
    });

    this.ws.on('close', (code, reason) => {
      this.connected = false;
      this.ws = null;
      console.warn(`[KalshiWS] Closed (${code}) ${reason || ''}`);
      this.emit('disconnected', { code, reason: String(reason || '') });
      this.restFallback = true;
      this.emit('fallback', { reason: 'disconnected' });
      this._scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.error('[KalshiWS] Error:', err.message);
      this.restFallback = true;
      this.emit('fallback', { reason: 'error', error: err.message });
    });
  }

  _scheduleReconnect() {
    if (!this.running || this._reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.maxRetryMs, this.retryMs * 2);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _nextId() {
    return this._commandId++;
  }

  _send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  _subscribe(tickers) {
    const channels = [];
    if (this._channels.orderbook) {
      channels.push({
        name: 'orderbook_delta',
        market_tickers: tickers,
      });
    }
    if (this._channels.fill) {
      channels.push({ name: 'fill' });
    }
    if (this._channels.trade) {
      channels.push({
        name: 'trade',
        market_tickers: tickers,
      });
    }
    this._send({
      id: this._nextId(),
      cmd: 'subscribe',
      params: { channels },
    });
  }

  _unsubscribe(tickers) {
    this._send({
      id: this._nextId(),
      cmd: 'unsubscribe',
      params: {
        channels: [{
          name: 'orderbook_delta',
          market_tickers: tickers,
        }],
      },
    });
  }

  _handleMessage(msg) {
    const type = msg.type || msg.msg?.type;
    if (type === 'orderbook_snapshot' || msg.msg?.yes || msg.msg?.yes_dollars || msg.msg?.yes_dollars_fp) {
      if (msg.type === 'orderbook_snapshot' || msg.msg?.market_ticker) {
        this._onSnapshot(msg);
        return;
      }
    }
    if (type === 'orderbook_delta' || msg.msg?.delta_fp !== undefined || msg.msg?.price_dollars !== undefined) {
      if (msg.type === 'orderbook_delta' || (msg.msg && msg.msg.market_ticker && msg.msg.side)) {
        this._onDelta(msg);
        return;
      }
    }
    if (type === 'fill' || msg.msg?.order_id) {
      if (msg.type === 'fill' || msg.channel === 'fill') {
        this.emit('fill', msg.msg || msg);
        return;
      }
    }
    if (type === 'trade') {
      this.emit('trade', msg.msg || msg);
      return;
    }
    if (msg.type === 'subscribed' || msg.type === 'ok' || msg.type === 'error') {
      if (msg.type === 'error') {
        console.error('[KalshiWS] Server error:', JSON.stringify(msg));
      }
      this.emit('control', msg);
    }
  }

  _onSnapshot(message) {
    try {
      const book = normalizeSnapshot(message);
      const ticker = book.ticker;
      if (!ticker) return;
      const sid = message.sid;
      const seq = message.seq;
      this._books.set(ticker, { book, sid, valid: true });
      if (Number.isInteger(sid) && Number.isInteger(seq)) {
        this._lastSeqBySid.set(sid, seq);
      }
      this.emit('orderbook', { ticker, book, quotes: executableQuotes(book), source: 'snapshot' });
    } catch (err) {
      console.error('[KalshiWS] Snapshot error:', err.message);
    }
  }

  _onDelta(message) {
    try {
      const ticker = message.msg?.market_ticker || message.msg?.ticker;
      if (!ticker) return;
      const state = this._books.get(ticker);
      if (!state?.valid) {
        this.emit('resync', { ticker, reason: 'missing_snapshot' });
        return;
      }
      const sid = message.sid ?? state.sid;
      const seq = message.seq;
      const prev = this._lastSeqBySid.get(sid);
      if (hasSequenceGap(prev, seq)) {
        state.valid = false;
        this.emit('resync', { ticker, reason: 'sequence_gap', prev, seq });
        return;
      }
      applyDelta(state.book, message);
      if (Number.isInteger(sid) && Number.isInteger(seq)) {
        this._lastSeqBySid.set(sid, seq);
      }
      this.emit('orderbook', {
        ticker,
        book: state.book,
        quotes: executableQuotes(state.book),
        source: 'delta',
      });
    } catch (err) {
      console.error('[KalshiWS] Delta error:', err.message);
      const ticker = message.msg?.market_ticker;
      if (ticker) {
        const state = this._books.get(ticker);
        if (state) state.valid = false;
        this.emit('resync', { ticker, reason: 'apply_error' });
      }
    }
  }
}

module.exports = KalshiWebSocket;
