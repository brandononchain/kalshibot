'use strict';

/**
 * Kalshi WebSocket v2 client for orderbook + fill streaming.
 * Reconnects with exponential backoff and exposes a REST fallback flag.
 *
 * Wire subscribe format (verified live):
 *   { cmd: 'subscribe', params: { channels: ['orderbook_delta', ...], market_tickers: [...] } }
 */

const EventEmitter = require('events');
const WebSocket = require('ws');
const { normalizeSnapshot, applyDelta, bboQuotes, hasSequenceGap } = require('../lib/kalshi-orderbook');
const {
  buildSubscribeMessage,
  buildUnsubscribeMessage,
  buildUpdateSubscriptionMessage,
} = require('../lib/kalshi-ws-messages');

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
    this._sidByChannel = new Map();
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
    // Drop books for rolled-off markets
    for (const ticker of removed) {
      this._books.delete(ticker);
    }
    if (!this.connected || !this.ws) return;
    if (removed.length) this._unsubscribe(removed);
    if (added.length) this._subscribe(added);
  }

  getBook(ticker) {
    return this._books.get(ticker) || null;
  }

  /** Wall-clock ms of last accepted snapshot/delta for ticker (null if none). */
  getBookUpdatedAt(ticker) {
    const state = this._books.get(ticker);
    return state?.updatedAt ?? null;
  }

  getQuotes(ticker) {
    const state = this._books.get(ticker);
    if (!state?.valid) return null;
    const q = bboQuotes(state.book);
    if (q) q.bookUpdatedAt = state.updatedAt ?? null;
    return q;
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
      this._sidByChannel.clear();
      this._lastSeqBySid.clear();
      // Invalidate books across reconnect — wait for fresh snapshots
      for (const state of this._books.values()) state.valid = false;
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

  _enabledChannels() {
    const channels = [];
    if (this._channels.orderbook) channels.push('orderbook_delta');
    if (this._channels.fill) channels.push('fill');
    if (this._channels.trade) channels.push('trade');
    return channels;
  }

  _subscribe(tickers) {
    const channels = this._enabledChannels();
    if (!channels.length) return;
    const needsTickers = channels.some((c) => c === 'orderbook_delta' || c === 'trade');
    const msg = buildSubscribeMessage({
      id: this._nextId(),
      channels,
      marketTickers: needsTickers ? tickers : [],
    });
    this._send(msg);
  }

  _unsubscribe(tickers) {
    const channels = [];
    if (this._channels.orderbook) channels.push('orderbook_delta');
    if (this._channels.trade) channels.push('trade');
    if (!channels.length || !tickers.length) return;

    // Prefer incremental delete when we have an orderbook sid
    const bookSid = this._sidByChannel.get('orderbook_delta');
    if (Number.isInteger(bookSid)) {
      this._send(buildUpdateSubscriptionMessage({
        id: this._nextId(),
        sids: [bookSid],
        marketTickers: tickers,
        action: 'delete_markets',
      }));
      const tradeSid = this._sidByChannel.get('trade');
      if (Number.isInteger(tradeSid) && this._channels.trade) {
        this._send(buildUpdateSubscriptionMessage({
          id: this._nextId(),
          sids: [tradeSid],
          marketTickers: tickers,
          action: 'delete_markets',
        }));
      }
      return;
    }

    this._send(buildUnsubscribeMessage({
      id: this._nextId(),
      channels,
      marketTickers: tickers,
    }));
  }

  _requestSnapshot(ticker, sid) {
    if (!Number.isInteger(sid) || !ticker) return;
    this._send(buildUpdateSubscriptionMessage({
      id: this._nextId(),
      sids: [sid],
      marketTickers: [ticker],
      action: 'get_snapshot',
    }));
  }

  _handleMessage(msg) {
    const type = msg.type || msg.msg?.type;

    if (msg.type === 'subscribed') {
      const channel = msg.msg?.channel;
      const sid = msg.msg?.sid;
      if (channel && Number.isInteger(sid)) this._sidByChannel.set(channel, sid);
      this.emit('control', msg);
      this.emit('subscribed', msg);
      return;
    }

    if (msg.type === 'error') {
      console.error('[KalshiWS] Server error:', JSON.stringify(msg));
      this.emit('control', msg);
      return;
    }

    if (msg.type === 'ok') {
      this.emit('control', msg);
      return;
    }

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
    }
  }

  _onSnapshot(message) {
    try {
      const book = normalizeSnapshot(message);
      const ticker = book.ticker;
      if (!ticker) return;
      const sid = message.sid;
      const seq = message.seq;
      const updatedAt = Date.now();
      this._books.set(ticker, { book, sid, valid: true, updatedAt });
      if (Number.isInteger(sid) && Number.isInteger(seq)) {
        this._lastSeqBySid.set(sid, seq);
      }
      const quotes = bboQuotes(book);
      if (quotes) quotes.bookUpdatedAt = updatedAt;
      this.emit('orderbook', {
        ticker, book, quotes, source: 'snapshot', ts: updatedAt,
      });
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
        this._requestSnapshot(ticker, message.sid ?? this._sidByChannel.get('orderbook_delta'));
        return;
      }
      const sid = message.sid ?? state.sid;
      const seq = message.seq;
      const prev = this._lastSeqBySid.get(sid);
      if (hasSequenceGap(prev, seq)) {
        state.valid = false;
        this.emit('resync', { ticker, reason: 'sequence_gap', prev, seq });
        this._requestSnapshot(ticker, sid);
        return;
      }
      // Mutate in place — no deep clone on the hot path
      applyDelta(state.book, message);
      if (Number.isInteger(sid) && Number.isInteger(seq)) {
        this._lastSeqBySid.set(sid, seq);
      }
      const updatedAt = Date.now();
      state.updatedAt = updatedAt;
      const quotes = bboQuotes(state.book);
      if (quotes) quotes.bookUpdatedAt = updatedAt;
      this.emit('orderbook', {
        ticker,
        book: state.book,
        quotes,
        source: 'delta',
        ts: updatedAt,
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
module.exports.buildSubscribeMessage = buildSubscribeMessage;
module.exports.buildUnsubscribeMessage = buildUnsubscribeMessage;
