'use strict';

/**
 * Coinbase Exchange BTC-USD ticker feed (1s-ish ticks) for toxic-flow defense.
 * Uses public WebSocket; REST ticker as fallback poll.
 */

const EventEmitter = require('events');
const WebSocket = require('ws');
const axios = require('axios');

const WS_URL = 'wss://ws-feed.exchange.coinbase.com';
const REST_URL = 'https://api.exchange.coinbase.com/products/BTC-USD/ticker';

class CoinbaseFeed extends EventEmitter {
  constructor(options = {}) {
    super();
    this.productId = options.productId || 'BTC-USD';
    this.ws = null;
    this.running = false;
    this.price = null;
    this.bid = null;
    this.ask = null;
    this.lastUpdate = null;
    this.priceHistory = [];
    this.maxHistory = options.maxHistory || 900;
    this.retryMs = 1000;
    this._restTimer = null;
    this._reconnectTimer = null;
  }

  start() {
    this.running = true;
    this._connect();
    this._restTimer = setInterval(() => this._pollRest(), 5000);
  }

  stop() {
    this.running = false;
    if (this._restTimer) clearInterval(this._restTimer);
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
      this.ws = null;
    }
  }

  getPrice() {
    return this.price;
  }

  getRecentReturns(windowSec = 30) {
    const cutoff = Date.now() - windowSec * 1000;
    const rows = this.priceHistory.filter((r) => r.ts >= cutoff);
    const rets = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1].price;
      const b = rows[i].price;
      if (a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    return rets;
  }

  _connect() {
    if (!this.running) return;
    try {
      this.ws = new WebSocket(WS_URL);
    } catch (err) {
      console.error('[Coinbase] WS connect failed:', err.message);
      this._scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      this.retryMs = 1000;
      this.ws.send(JSON.stringify({
        type: 'subscribe',
        product_ids: [this.productId],
        channels: ['ticker'],
      }));
      console.log('[Coinbase] Connected');
    });

    this.ws.on('message', (buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        if (msg.type !== 'ticker') return;
        const price = Number(msg.price);
        const bid = Number(msg.best_bid);
        const ask = Number(msg.best_ask);
        if (!Number.isFinite(price)) return;
        this._update(price, bid, ask, Date.now());
      } catch (_) { /* ignore */ }
    });

    this.ws.on('close', () => {
      this.ws = null;
      this._scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.error('[Coinbase] WS error:', err.message);
    });
  }

  _scheduleReconnect() {
    if (!this.running || this._reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(30000, this.retryMs * 2);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  async _pollRest() {
    if (!this.running) return;
    if (this.lastUpdate && Date.now() - this.lastUpdate < 2000) return;
    try {
      const resp = await axios.get(REST_URL, { timeout: 4000 });
      const price = Number(resp.data.price);
      const bid = Number(resp.data.bid);
      const ask = Number(resp.data.ask);
      if (Number.isFinite(price)) this._update(price, bid, ask, Date.now());
    } catch (_) { /* ignore */ }
  }

  _update(price, bid, ask, ts) {
    this.price = price;
    this.bid = Number.isFinite(bid) ? bid : this.bid;
    this.ask = Number.isFinite(ask) ? ask : this.ask;
    this.lastUpdate = ts;
    this.priceHistory.push({ ts, price });
    if (this.priceHistory.length > this.maxHistory) {
      this.priceHistory.splice(0, this.priceHistory.length - this.maxHistory);
    }
    this.emit('tick', { price, bid: this.bid, ask: this.ask, ts });
  }
}

module.exports = CoinbaseFeed;
