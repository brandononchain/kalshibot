'use strict';

const http = require('http');
const https = require('https');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const {
  normalizeMarket,
  normalizeOrder,
  normalizePosition,
  normalizeSettlement,
  buildCreateOrderV2,
  extractFillCount,
  formatDollars,
  formatFixedPointCount,
  roundCentPrice,
} = require('../lib/kalshi-v2');
const { withBackoff } = require('../lib/http-backoff');
const {
  createLiveWriteLimiter,
  isRateLimitStatus,
} = require('../lib/live-rate-limit');

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

class KalshiClient {
  constructor(config, state) {
    this.config = config;
    this.state = state;
    this.privateKeyPem = null;
    this.baseUrl = config.KALSHI_API_BASE || 'https://api.elections.kalshi.com';
    this.readBaseUrl = config.KALSHI_READ_API_BASE || this.baseUrl;
    this.maxRetries = config.KALSHI_HTTP_MAX_RETRIES ?? 5;
    const limiter = createLiveWriteLimiter(config || {});
    this._writeBucket = limiter.bucket;
    this.writeCircuit = limiter.circuit;
    this.writeMaxRetries = limiter.writeMaxRetries;
    /** @type {number} concurrent in-flight write calls (for tests / metrics) */
    this._inflightWrites = 0;
    this._peakInflightWrites = 0;
    this._writeAttempts = 0;
    this._writeRetries = 0;
    this._http = axios.create({
      httpAgent,
      httpsAgent,
      headers: { Connection: 'keep-alive' },
    });
  }

  loadPrivateKey() {
    if (!this.privateKeyPem) {
      if (process.env.KALSHI_PRIVATE_KEY_BASE64) {
        this.privateKeyPem = Buffer.from(process.env.KALSHI_PRIVATE_KEY_BASE64, 'base64').toString('utf8');
      } else {
        const keyPath = this.config.KALSHI_PRIVATE_KEY_PATH || './kalshi_private_key.pem';
        if (!fs.existsSync(keyPath)) {
          throw new Error(`Private key not found: ${keyPath}. Set KALSHI_PRIVATE_KEY_BASE64 env var for serverless deployments.`);
        }
        this.privateKeyPem = fs.readFileSync(keyPath, 'utf8');
      }
    }
    return this.privateKeyPem;
  }

  generateAuth(method, apiPath) {
    const pem = this.loadPrivateKey();
    const timestampMs = Date.now().toString();
    const pathWithoutQuery = apiPath.split('?')[0];
    const message = timestampMs + method + pathWithoutQuery;

    const sign = crypto.createSign('RSA-SHA256');
    sign.update(message);
    sign.end();

    const signature = sign.sign({
      key: pem,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
    }, 'base64');

    return {
      headers: {
        'Content-Type': 'application/json',
        'KALSHI-ACCESS-KEY': this.config.KALSHI_API_KEY,
        'KALSHI-ACCESS-SIGNATURE': signature,
        'KALSHI-ACCESS-TIMESTAMP': timestampMs,
      },
    };
  }

  async _rawRequest(method, apiPath, { body, baseUrl, timeout = 8000 } = {}) {
    const urlBase = baseUrl || this.baseUrl;
    const auth = this.generateAuth(method, apiPath);
    const url = `${urlBase}${apiPath}`;
    const opts = { ...auth, timeout, httpAgent, httpsAgent };
    if (method === 'GET') {
      return this._http.get(url, opts);
    }
    if (method === 'POST') {
      return this._http.post(url, body, opts);
    }
    if (method === 'DELETE') {
      return this._http.delete(url, { ...opts, data: body });
    }
    throw new Error(`Unsupported method: ${method}`);
  }

  /**
   * HTTP wrapper. GETs may retry 429s with backoff.
   * Writes (POST/DELETE) are token-bucket paced, trip a circuit on repeated
   * 429s, and do NOT blindly retry (POST place risks duplicate orders unless
   * the same client_order_id is reused and writeMaxRetries > 0).
   */
  async _request(method, apiPath, {
    body,
    baseUrl,
    timeout = 8000,
    idempotent = false,
  } = {}) {
    const isWrite = method === 'POST' || method === 'DELETE';
    if (isWrite) {
      if (this.writeCircuit?.isOpen?.()) {
        const err = new Error(
          `Kalshi write circuit open — pausing ${this.writeCircuit.remainingMs()}ms after repeated 429s`
        );
        err.status = 429;
        err.code = 'LIVE_WRITE_CIRCUIT_OPEN';
        throw err;
      }
      await this._writeBucket.acquire();
    }

    const maxRetries = isWrite
      ? (idempotent ? Math.max(0, this.writeMaxRetries) : 0)
      : this.maxRetries;

    const runOnce = async () => {
      if (isWrite) {
        this._inflightWrites += 1;
        this._writeAttempts += 1;
        this._peakInflightWrites = Math.max(this._peakInflightWrites, this._inflightWrites);
      }
      try {
        const resp = await this._rawRequest(method, apiPath, { body, baseUrl, timeout });
        if (isWrite) this.writeCircuit?.recordSuccess?.();
        return resp;
      } catch (err) {
        if (isWrite && isRateLimitStatus(err)) {
          const trip = this.writeCircuit?.record429?.() || {};
          if (trip.tripped) {
            console.error(
              `[Kalshi] LIVE 429 circuit OPEN for ${this.writeCircuit.pauseMs}ms `
              + `(${method} ${apiPath})`
            );
          }
        }
        throw err;
      } finally {
        if (isWrite) this._inflightWrites = Math.max(0, this._inflightWrites - 1);
      }
    };

    if (maxRetries <= 0) {
      return runOnce();
    }

    return withBackoff(runOnce, {
      maxRetries,
      onRetry: ({ attempt, delay }) => {
        if (isWrite) this._writeRetries += 1;
        console.warn(`[Kalshi] HTTP 429 — retry ${attempt} after ${delay}ms (${method} ${apiPath})`);
      },
    });
  }

  async get(apiPath) {
    return this._request('GET', apiPath);
  }

  async post(apiPath, body) {
    return this._request('POST', apiPath, { body });
  }

  async delete(apiPath) {
    return this._request('DELETE', apiPath);
  }

  async fetchBalance() {
    try {
      const resp = await this.get('/trade-api/v2/portfolio/balance');
      const totalCents = resp.data.balance;
      const reservedCents = resp.data.payout || 0;

      const balance = {
        total: totalCents / 100,
        available: (totalCents - reservedCents) / 100,
        reserved: reservedCents / 100,
      };

      if (this.state?.updateBalance) this.state.updateBalance(balance);
      if (this.state?.updateKalshiConnection) this.state.updateKalshiConnection(true);
      return balance;
    } catch (error) {
      if (this.state?.updateKalshiConnection) this.state.updateKalshiConnection(false);
      throw error;
    }
  }

  async discoverMarkets(seriesTicker) {
    const apiPath = `/trade-api/v2/markets?series_ticker=${seriesTicker}&limit=20&status=open`;
    const resp = await this.get(apiPath);
    return resp.data.markets || [];
  }

  async fetchMarket(ticker) {
    try {
      const resp = await this.get(`/trade-api/v2/markets/${ticker}`);
      const m = resp.data.market;
      return normalizeMarket(m);
    } catch (error) {
      if (error.response?.status === 404) return null;
      throw error;
    }
  }

  /**
   * Fresh REST orderbook for a ticker (yes/no bids only; asks are reciprocal).
   * GET /trade-api/v2/markets/{ticker}/orderbook
   * @see https://docs.kalshi.com/api-reference/market/get-market-orderbook
   * @returns {{ book, quotes, yesBid, yesAsk, fetchedAt }}
   */
  async fetchOrderbook(ticker, { depth = 10 } = {}) {
    const { normalizeSnapshot, bboQuotes, executableQuotes } = require('../lib/kalshi-orderbook');
    const q = new URLSearchParams();
    const d = Number(depth);
    if (Number.isFinite(d) && d > 0) q.set('depth', String(Math.min(100, Math.floor(d))));
    const qs = q.toString();
    const path = `/trade-api/v2/markets/${encodeURIComponent(ticker)}/orderbook${qs ? `?${qs}` : ''}`;
    const resp = await this.get(path);
    const raw = resp?.data || resp || {};
    const book = normalizeSnapshot({
      msg: {
        market_ticker: ticker,
        ...(raw.orderbook_fp || raw.orderbook || raw),
      },
    });
    book.ticker = ticker;
    const quotes = executableQuotes(book);
    const bbo = bboQuotes(book);
    return {
      book,
      quotes,
      yesBid: bbo?.yesBid?.price ?? null,
      yesAsk: bbo?.yesAsk?.price ?? null,
      fetchedAt: Date.now(),
      raw,
    };
  }

  /**
   * Place an order via V2 /portfolio/events/orders.
   * Accepts either a raw V2 body or a legacy-style intent converted via buildCreateOrderV2.
   */
  async placeOrder(orderData) {
    const body = orderData?.side && orderData?.price && orderData?.count && orderData?.time_in_force
      ? orderData
      : buildCreateOrderV2({
        ticker: orderData.ticker,
        outcomeSide: orderData.outcomeSide || orderData.side,
        action: orderData.action || 'buy',
        priceDecimal: orderData.priceDecimal
          ?? (orderData.yes_price != null ? orderData.yes_price / 100 : null)
          ?? (orderData.no_price != null ? orderData.no_price / 100 : null)
          ?? (orderData.price != null ? Number(orderData.price) : null),
        count: orderData.count ?? orderData.contracts,
        clientOrderId: orderData.client_order_id || orderData.clientOrderId,
        postOnly: orderData.post_only ?? orderData.postOnly,
        timeInForce: orderData.time_in_force || orderData.timeInForce,
        selfTradePreventionType: orderData.self_trade_prevention_type || orderData.selfTradePreventionType,
        expirationTime: orderData.expiration_time || orderData.expirationTime,
      });

    // Only allow 429 retries when a stable client_order_id makes the POST idempotent.
    const idempotent = Boolean(body.client_order_id);
    const resp = await this._request(
      'POST',
      '/trade-api/v2/portfolio/events/orders',
      { body, idempotent }
    );
    const order = resp.data.order || resp.data;
    return normalizeOrder(order) || order;
  }

  async getOrder(orderId) {
    try {
      const resp = await this.get(`/trade-api/v2/portfolio/orders/${orderId}`);
      const order = resp.data.order || resp.data;
      return normalizeOrder(order) || order;
    } catch (error) {
      // Canceled/replaced orders often 404 on the read path — treat as gone.
      if (error.response?.status === 404 || error.status === 404) return null;
      throw error;
    }
  }

  /**
   * Cancel via V2. marketTicker is required for auto-routing across exchange shards.
   */
  async cancelOrder(orderId, { marketTicker, exchangeIndex } = {}) {
    const params = new URLSearchParams();
    if (marketTicker) params.set('market_ticker', marketTicker);
    if (exchangeIndex !== undefined && exchangeIndex !== null) {
      params.set('exchange_index', String(exchangeIndex));
    } else if (marketTicker) {
      params.set('exchange_index', '-1');
    }
    const qs = params.toString();
    const path = `/trade-api/v2/portfolio/events/orders/${orderId}${qs ? `?${qs}` : ''}`;
    const resp = await this.delete(path);
    return resp.data;
  }

  /**
   * Amend resting order price and/or max fillable count (1 write vs cancel+place).
   * POST /portfolio/events/orders/{order_id}/amend
   * Required: ticker, side (bid|ask), price (fixed-point dollars), count
   * where count = already-filled + desired resting remaining.
   * @see https://docs.kalshi.com/api-reference/orders/amend-order-v2
   */
  async amendOrder(orderId, {
    ticker,
    side,
    price,
    count,
    clientOrderId,
    updatedClientOrderId,
    exchangeIndex,
  } = {}) {
    if (!orderId) {
      const err = new Error('amendOrder requires orderId');
      err.status = 400;
      throw err;
    }
    if (!ticker) {
      const err = new Error('amendOrder requires ticker');
      err.status = 400;
      throw err;
    }
    const bookSide = String(side || '').toLowerCase();
    if (bookSide !== 'bid' && bookSide !== 'ask') {
      const err = new Error(`amendOrder side must be bid|ask, got ${side}`);
      err.status = 400;
      throw err;
    }
    // V2 amend: side is YES-leg book side (bid=buy YES, ask=sell YES); price is
    // always the YES dollar price. Round to 1¢ like create to avoid invalid_price.
    let yesPx = typeof price === 'string' ? Number(price) : Number(price);
    if (!Number.isFinite(yesPx) || yesPx <= 0) {
      const err = new Error(`amendOrder invalid price ${price}`);
      err.status = 400;
      throw err;
    }
    const rounded = roundCentPrice(yesPx, bookSide);
    if (rounded == null) {
      const err = new Error(`amendOrder invalid price ${price}`);
      err.status = 400;
      throw err;
    }
    const px = formatDollars(rounded);
    const cntNum = typeof count === 'string' ? Number(count) : Number(count);
    if (!Number.isFinite(cntNum) || cntNum < 0) {
      const err = new Error(`amendOrder invalid count ${count}`);
      err.status = 400;
      throw err;
    }
    // Fully filled / gone orders cannot be amended — avoid a wasted 404 write
    if (cntNum <= 0) {
      const err = new Error('amendOrder count must be > 0 (order likely gone)');
      err.status = 404;
      throw err;
    }
    const cnt = formatFixedPointCount(cntNum);
    const body = {
      ticker,
      side: bookSide,
      price: px,
      count: cnt,
    };
    if (clientOrderId) body.client_order_id = clientOrderId;
    if (updatedClientOrderId) body.updated_client_order_id = updatedClientOrderId;
    if (exchangeIndex !== undefined && exchangeIndex !== null) {
      body.exchange_index = exchangeIndex;
    }
    try {
      const resp = await this.post(
        `/trade-api/v2/portfolio/events/orders/${orderId}/amend`,
        body
      );
      // V2 returns a flat amend result (not always wrapped in {order})
      const raw = resp.data?.order || resp.data || {};
      const normalized = normalizeOrder({
        ...raw,
        order_id: raw.order_id || raw.orderId || orderId,
        client_order_id: raw.client_order_id || raw.clientOrderId
          || updatedClientOrderId || clientOrderId,
        // Amend result uses remaining_count / fill_count at top level
        remaining_count_fp: raw.remaining_count_fp ?? raw.remaining_count
          ?? raw.remainingCount,
        fill_count_fp: raw.fill_count_fp ?? raw.fill_count ?? raw.fillCount,
        yes_price_dollars: raw.yes_price_dollars || raw.price || px,
        status: raw.status || 'resting',
      });
      return normalized || raw;
    } catch (err) {
      const status = err.response?.status || err.status;
      if (status) err.status = status;
      const code = err.response?.data?.code || err.code;
      // Treat no-op amend as success-shaped so callers do not cancel+place
      if (status === 400 && String(code || '').toUpperCase().includes('NO_OP')) {
        return normalizeOrder({
          order_id: orderId,
          client_order_id: updatedClientOrderId || clientOrderId,
          yes_price_dollars: px,
          remaining_count_fp: cnt,
          fill_count_fp: '0',
          status: 'resting',
          _amendNoOp: true,
        }) || { orderId, status: 'resting', _amendNoOp: true };
      }
      err.amendBody = body;
      throw err;
    }
  }

  /**
   * Decrease remaining size without full cancel+replace.
   * POST /portfolio/events/orders/{order_id}/decrease
   */
  async decreaseOrder(orderId, { reduceBy, reduceTo } = {}) {
    const body = {};
    if (reduceTo != null) body.reduce_to = formatFixedPointCount(Number(reduceTo));
    else if (reduceBy != null) body.reduce_by = formatFixedPointCount(Number(reduceBy));
    else throw new TypeError('decreaseOrder requires reduceBy or reduceTo');
    const resp = await this.post(
      `/trade-api/v2/portfolio/events/orders/${orderId}/decrease`,
      body
    );
    const order = resp.data.order || resp.data;
    return normalizeOrder(order) || order;
  }

  async fetchOpenOrders({ ticker, eventTicker, limit = 100 } = {}) {
    const params = new URLSearchParams({ status: 'resting', limit: String(limit) });
    if (ticker) params.set('ticker', ticker);
    if (eventTicker) params.set('event_ticker', eventTicker);
    const resp = await this.get(`/trade-api/v2/portfolio/orders?${params.toString()}`);
    const orders = resp.data.orders || [];
    return orders.map((o) => normalizeOrder(o) || o);
  }

  async fetchPositions(seriesTicker) {
    try {
      const apiPath = `/trade-api/v2/portfolio/positions?settlement_status=unsettled&limit=200`;
      const resp = await this.get(apiPath);
      const all = resp.data.market_positions || [];
      const filtered = all.filter((p) => p.ticker && (!seriesTicker || p.ticker.startsWith(seriesTicker)));
      const normalized = [];
      for (const p of filtered) {
        const n = normalizePosition(p);
        if (!n) continue;
        if (Array.isArray(n)) normalized.push(...n);
        else if (n.contracts > 0) normalized.push(n);
      }
      return normalized;
    } catch (error) {
      console.error('[Kalshi] Failed to fetch positions:', error.message);
      return [];
    }
  }

  /**
   * Recent portfolio fills (REST backstop for WS fill channel).
   * GET /trade-api/v2/portfolio/fills
   */
  async fetchFills({ ticker, limit = 100, cursor = null } = {}) {
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (ticker) params.set('ticker', ticker);
      if (cursor) params.set('cursor', cursor);
      const resp = await this.get(`/trade-api/v2/portfolio/fills?${params.toString()}`);
      const fills = resp.data.fills || resp.data.fill_data || [];
      return {
        fills: Array.isArray(fills) ? fills : [],
        cursor: resp.data.cursor || null,
      };
    } catch (error) {
      console.error('[Kalshi] Failed to fetch fills:', error.message);
      return { fills: [], cursor: null, error: error.message };
    }
  }

  /**
   * Settled market positions from Kalshi (backstop when local inventory lagged).
   * GET /trade-api/v2/portfolio/settlements
   */
  async fetchSettlements({ ticker, limit = 100, cursor = null } = {}) {
    try {
      const params = new URLSearchParams({ limit: String(limit) });
      if (ticker) params.set('ticker', ticker);
      if (cursor) params.set('cursor', cursor);
      const resp = await this.get(`/trade-api/v2/portfolio/settlements?${params.toString()}`);
      const rows = resp.data.settlements
        || resp.data.market_settlements
        || resp.data.data
        || [];
      const list = Array.isArray(rows) ? rows : [];
      return {
        settlements: list.map((r) => normalizeSettlement(r) || r),
        cursor: resp.data.cursor || null,
      };
    } catch (error) {
      // Endpoint may 404 on some shards — treat as empty, not fatal
      if (error.response?.status === 404 || error.status === 404) {
        return { settlements: [], cursor: null };
      }
      console.error('[Kalshi] Failed to fetch settlements:', error.message);
      return { settlements: [], cursor: null, error: error.message };
    }
  }

  /**
   * Sell existing position (take-profit). Uses V2 ask/bid with YES-leg price.
   */
  async sellPosition(ticker, side, count, priceCentsOrDecimal, options = {}) {
    const priceDecimal = priceCentsOrDecimal > 1
      ? priceCentsOrDecimal / 100
      : priceCentsOrDecimal;

    return this.placeOrder(buildCreateOrderV2({
      ticker,
      outcomeSide: side,
      action: 'sell',
      priceDecimal,
      count,
      clientOrderId: options.clientOrderId || `sell-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      postOnly: options.postOnly === true,
      timeInForce: options.timeInForce || (options.postOnly ? 'good_till_canceled' : 'immediate_or_cancel'),
      selfTradePreventionType: options.selfTradePreventionType || 'taker_at_cross',
      reduceOnly: options.reduceOnly !== false,
    }));
  }

  /**
   * Optional CF Benchmarks BRTI passthrough (requires entitlement).
   * Falls back gracefully when unauthorized.
   */
  async fetchBrti() {
    try {
      const path = '/trade-api/v2/cfbenchmarks/values?id=BRTI';
      const resp = await this._request('GET', path, {
        baseUrl: this.readBaseUrl.replace('api.elections.kalshi.com', 'external-api-read.kalshi.com')
          .replace('external-api.kalshi.com', 'external-api-read.kalshi.com'),
        timeout: 5000,
      });
      const data = resp.data?.data || resp.data;
      const value = Number(data?.value ?? data?.price ?? data?.amount);
      if (!Number.isFinite(value)) return null;
      return { value, raw: data, ts: Date.now() };
    } catch (err) {
      if (err.response?.status === 401 || err.response?.status === 403) return null;
      throw err;
    }
  }
}

module.exports = KalshiClient;
module.exports.buildCreateOrderV2 = buildCreateOrderV2;
module.exports.formatDollars = formatDollars;
module.exports.formatFixedPointCount = formatFixedPointCount;
module.exports.extractFillCount = extractFillCount;
