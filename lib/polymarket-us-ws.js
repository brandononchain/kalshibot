'use strict';

/**
 * Read-only Polymarket US Markets WebSocket client.
 *
 * Connects to wss://api.polymarket.us/v1/ws/markets with Ed25519 handshake
 * auth, subscribes to MARKET_DATA_LITE (BBO) for the active 5m CPC slug, and
 * rolls subscriptions cleanly every 300s window.
 *
 * NEVER places or cancels orders — markets data only.
 */

const crypto = require('crypto');
const EventEmitter = require('events');
const WebSocket = require('ws');
const {
  activeMarketSlug,
  nextRolloverMs,
  parseBboPayload,
} = require('./polymarket-us');

const DEFAULT_WS_URL = 'wss://api.polymarket.us/v1/ws/markets';
const WS_PATH = '/v1/ws/markets';
const SUB_LITE = 'SUBSCRIPTION_TYPE_MARKET_DATA_LITE';
const SUB_FULL = 'SUBSCRIPTION_TYPE_MARKET_DATA';

/**
 * Load an Ed25519 private key from:
 *   - PKCS#8 PEM
 *   - base64-encoded 32-byte seed or 64-byte expanded key
 */
function loadEd25519PrivateKey(secretKey) {
  const raw = String(secretKey || '').trim();
  if (!raw) throw new Error('POLYMARKET_US_SECRET_KEY is empty');

  if (raw.includes('BEGIN')) {
    const key = crypto.createPrivateKey(raw);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error('POLYMARKET_US_SECRET_KEY PEM must be Ed25519');
    }
    return key;
  }

  const buf = Buffer.from(raw, 'base64');
  if (buf.length < 32) {
    throw new Error('POLYMARKET_US_SECRET_KEY base64 must decode to ≥32 bytes');
  }
  const seed = buf.subarray(0, 32);
  // PKCS#8 DER prefix for Ed25519 private key + 32-byte seed
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    seed,
  ]);
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

/**
 * Build Polymarket US API auth headers for a request.
 * Signature message: `${timestamp}${method}${path}`
 */
function buildAuthHeaders({
  keyId,
  secretKey,
  method = 'GET',
  path = WS_PATH,
  timestampMs = Date.now(),
} = {}) {
  if (!keyId) throw new Error('POLYMARKET_US_KEY_ID is required');
  const ts = String(timestampMs);
  const message = `${ts}${String(method).toUpperCase()}${path}`;
  const key = typeof secretKey === 'object' && secretKey?.asymmetricKeyType
    ? secretKey
    : loadEd25519PrivateKey(secretKey);
  const signature = crypto.sign(null, Buffer.from(message, 'utf8'), key).toString('base64');
  return {
    'X-PM-Access-Key': String(keyId),
    'X-PM-Timestamp': ts,
    'X-PM-Signature': signature,
  };
}

function hasWsCredentials(config = {}) {
  const keyId = config.keyId || config.POLYMARKET_US_KEY_ID || process.env.POLYMARKET_US_KEY_ID;
  const secret = config.secretKey || config.POLYMARKET_US_SECRET_KEY || process.env.POLYMARKET_US_SECRET_KEY;
  return Boolean(keyId && secret);
}

class PolymarketUsWs extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.keyId
   * @param {string} options.secretKey
   * @param {string} [options.wsUrl]
   * @param {string} [options.subscriptionType]
   * @param {number} [options.maxRetryMs]
   */
  constructor(options = {}) {
    super();
    this.keyId = options.keyId || process.env.POLYMARKET_US_KEY_ID || '';
    this.secretKey = options.secretKey || process.env.POLYMARKET_US_SECRET_KEY || '';
    this.wsUrl = options.wsUrl
      || process.env.POLYMARKET_US_WS_URL
      || DEFAULT_WS_URL;
    this.subscriptionType = options.subscriptionType || SUB_LITE;
    this.maxRetryMs = options.maxRetryMs || 30000;

    this.ws = null;
    this.running = false;
    this.connected = false;
    this.retryMs = 1000;
    this._reconnectTimer = null;
    this._rolloverTimer = null;
    this._requestId = null;
    this._subscribedSlug = null;
    this._latest = null;
    this._privateKey = null;
  }

  get transport() {
    return this.connected ? 'ws' : 'none';
  }

  start() {
    if (!hasWsCredentials(this)) {
      this.emit('fallback', { reason: 'missing_credentials' });
      return false;
    }
    this.running = true;
    this._connect();
    return true;
  }

  stop() {
    this.running = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._rolloverTimer) {
      clearTimeout(this._rolloverTimer);
      this._rolloverTimer = null;
    }
    this._closeSocket();
    this.connected = false;
  }

  getLatest() {
    return this._latest ? { ...this._latest } : null;
  }

  getStatus() {
    const q = this._latest;
    return {
      connected: this.connected,
      transport: this.connected ? 'ws' : 'none',
      slug: q?.slug || this._subscribedSlug || null,
      bid: q?.upBid ?? q?.bid ?? null,
      ask: q?.upAsk ?? q?.ask ?? null,
      mid: q?.upMid ?? q?.mid ?? null,
      updatedAt: q?.updatedAt ?? null,
    };
  }

  _loadKey() {
    if (!this._privateKey) {
      this._privateKey = loadEd25519PrivateKey(this.secretKey);
    }
    return this._privateKey;
  }

  _closeSocket() {
    if (!this.ws) return;
    try {
      this.ws.removeAllListeners();
      this.ws.close();
    } catch (_) { /* ignore */ }
    this.ws = null;
  }

  _connect() {
    if (!this.running) return;
    let headers;
    try {
      headers = buildAuthHeaders({
        keyId: this.keyId,
        secretKey: this._loadKey(),
        method: 'GET',
        path: WS_PATH,
      });
    } catch (err) {
      console.error('[PolymarketUS-WS] Auth failed:', err.message);
      this.emit('fallback', { reason: 'auth_error', error: err.message });
      this._scheduleReconnect();
      return;
    }

    try {
      this.ws = new WebSocket(this.wsUrl, {
        headers,
        handshakeTimeout: 10000,
      });
    } catch (err) {
      console.error('[PolymarketUS-WS] Connect error:', err.message);
      this.emit('fallback', { reason: 'connect_error', error: err.message });
      this._scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      this.connected = true;
      this.retryMs = 1000;
      this.emit('open');
      this._subscribeActive();
      this._scheduleRollover();
    });

    this.ws.on('message', (data) => this._onMessage(data));

    this.ws.on('close', () => {
      const wasConnected = this.connected;
      this.connected = false;
      this._subscribedSlug = null;
      this._requestId = null;
      this.emit('close');
      if (wasConnected) {
        this.emit('fallback', { reason: 'disconnected' });
      }
      this._scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.warn('[PolymarketUS-WS] Error:', err.message);
      this.emit('error', err);
      // close handler schedules reconnect
      try { this.ws?.close(); } catch (_) { /* ignore */ }
    });
  }

  _scheduleReconnect() {
    if (!this.running) return;
    if (this._reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, this.maxRetryMs);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._closeSocket();
      this._connect();
    }, delay);
  }

  _scheduleRollover() {
    if (this._rolloverTimer) clearTimeout(this._rolloverTimer);
    if (!this.running) return;
    const now = Date.now();
    const delay = Math.max(250, nextRolloverMs(now) - now + 50);
    this._rolloverTimer = setTimeout(() => {
      this._rolloverTimer = null;
      if (!this.running || !this.connected) return;
      this._rollSubscription();
      this._scheduleRollover();
    }, delay);
  }

  _nextRequestId(prefix = 'pm') {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      console.warn('[PolymarketUS-WS] Send failed:', err.message);
      return false;
    }
  }

  _unsubscribe() {
    if (!this._requestId) return;
    this._send({ unsubscribe: { requestId: this._requestId } });
    this._requestId = null;
    this._subscribedSlug = null;
  }

  _subscribe(slug) {
    if (!slug) return;
    const requestId = this._nextRequestId('mdl');
    this._requestId = requestId;
    this._subscribedSlug = slug;
    this._send({
      subscribe: {
        requestId,
        subscriptionType: this.subscriptionType,
        marketSlugs: [slug],
      },
    });
  }

  _subscribeActive(nowMs = Date.now()) {
    const slug = activeMarketSlug(nowMs);
    if (this._subscribedSlug === slug && this._requestId) return;
    if (this._requestId) this._unsubscribe();
    this._subscribe(slug);
  }

  _rollSubscription(nowMs = Date.now()) {
    const nextSlug = activeMarketSlug(nowMs);
    if (nextSlug === this._subscribedSlug) return;
    this._unsubscribe();
    this._subscribe(nextSlug);
    this.emit('rollover', { slug: nextSlug });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.heartbeat != null) {
      // Echo heartbeat to keep the session alive when the server expects a reply.
      this._send({ heartbeat: {} });
      return;
    }

    if (msg.error) {
      console.warn('[PolymarketUS-WS] Server error:', msg.error);
      this.emit('error', new Error(String(msg.error)));
      return;
    }

    const quotes = parseBboPayload(msg, this._subscribedSlug);
    if (!quotes) return;

    const now = Date.now();
    const result = {
      ...quotes,
      slug: quotes.slug || this._subscribedSlug,
      source: 'polymarket_us_ws',
      transport: 'ws',
      updatedAt: now,
      fetchedAt: now,
    };
    this._latest = result;
    this.emit('bbo', result);
  }
}

module.exports = {
  DEFAULT_WS_URL,
  WS_PATH,
  SUB_LITE,
  SUB_FULL,
  loadEd25519PrivateKey,
  buildAuthHeaders,
  hasWsCredentials,
  PolymarketUsWs,
};
