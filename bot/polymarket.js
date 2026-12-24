'use strict';

/**
 * Polymarket US cross-venue feed — WS-first with polite REST fallback.
 *
 * Prefer wss://api.polymarket.us/v1/ws/markets (Ed25519 auth) whenever
 * POLYMARKET_US_KEY_ID + POLYMARKET_US_SECRET_KEY are set. On missing keys
 * or WS disconnect, fall back to gateway REST `/v1/markets/{slug}/bbo` with
 * exponential backoff + Retry-After on 429.
 *
 * Strictly read-only: never places or cancels Polymarket US orders.
 */

const http = require('http');
const https = require('https');
const axios = require('axios');
const {
  WINDOW_SEC,
  activeMarketSlug,
  activeWindowStartMs,
  nextRolloverMs,
  parseBboPayload,
  marketSlugForWindow,
} = require('../lib/polymarket-us');
const {
  PolymarketUsWs,
  hasWsCredentials,
} = require('../lib/polymarket-us-ws');
const { withBackoff, parseRetryAfter } = require('../lib/http-backoff');

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });

class PolymarketFeed {
  constructor(state, config) {
    this.state = state;
    this.config = config;
    this.gateway = config.POLYMARKET_US_GATEWAY || 'https://gateway.polymarket.us';
    this.cache = {};
    this.cacheTTL = 2000;
    this.pollInterval = null;
    this.rolloverTimer = null;
    this.running = false;
    this.slotDuration = config.SLOT_DURATION || 900;
    this._currentSlug = null;
    // Polite default: multiple services on the same IP share the gateway
    this.pollMs = Math.max(1000, Number(config.POLYMARKET_POLL_MS) || 5000);
    this._backoffUntil = 0;
    this._backoffMs = 0;
    this._lastRateLimitLog = 0;
    this._rateLimitHits = 0;
    this._transport = 'none';
    this._ws = null;
    this._wsWanted = hasWsCredentials({
      keyId: config.POLYMARKET_US_KEY_ID,
      secretKey: config.POLYMARKET_US_SECRET_KEY,
    });
    this._http = axios.create({
      timeout: 4000,
      httpAgent,
      httpsAgent,
      headers: { Connection: 'keep-alive' },
      validateStatus: (s) => s >= 200 && s < 300,
    });
  }

  start() {
    this.running = true;
    this.state.updateConnection('polymarket', false);
    this._scheduleRollover();

    if (this._wsWanted) {
      this._startWs();
    } else {
      this._transport = 'rest';
      console.log(
        `[PolymarketFeed] No POLYMARKET_US_KEY_ID/SECRET — REST only ` +
        `(gateway ${this.gateway}, poll=${this.pollMs}ms)`
      );
    }

    this._ensureRestPolling();
    this.pollActiveMarkets().catch(() => {});
  }

  stop() {
    this.running = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    if (this._ws) {
      this._ws.stop();
      this._ws = null;
    }
    this._transport = 'none';
  }

  _startWs() {
    if (this._ws) {
      this._ws.stop();
      this._ws = null;
    }
    this._ws = new PolymarketUsWs({
      keyId: this.config.POLYMARKET_US_KEY_ID || process.env.POLYMARKET_US_KEY_ID,
      secretKey: this.config.POLYMARKET_US_SECRET_KEY || process.env.POLYMARKET_US_SECRET_KEY,
      wsUrl: this.config.POLYMARKET_US_WS_URL || process.env.POLYMARKET_US_WS_URL,
    });

    this._ws.on('open', () => {
      this._transport = 'ws';
      this.state.updateConnection('polymarket', true);
      console.log('[PolymarketFeed] Polymarket US WebSocket connected (read-only markets)');
      // WS is primary — stop aggressive REST polling while healthy
      this._stopRestPolling();
    });

    this._ws.on('bbo', (quotes) => {
      this._applyQuotes(quotes, 'ws');
    });

    this._ws.on('fallback', ({ reason, error }) => {
      if (this._transport === 'ws') {
        console.warn(
          `[PolymarketFeed] WS fallback → REST (${reason}${error ? `: ${error}` : ''})`
        );
      }
      this._transport = 'rest';
      this.state.updateConnection('polymarket', Boolean(this.getCachedPrice()));
      this._ensureRestPolling();
    });

    this._ws.on('close', () => {
      if (this.running && this._transport === 'ws') {
        this._transport = 'rest';
        this._ensureRestPolling();
      }
    });

    const started = this._ws.start();
    if (!started) {
      this._transport = 'rest';
      this._ensureRestPolling();
    } else {
      console.log(
        `[PolymarketFeed] Polymarket US WS → ${this._ws.wsUrl} ` +
        `(REST fallback poll=${this.pollMs}ms)`
      );
    }
  }

  _ensureRestPolling() {
    if (!this.running) return;
    if (this._transport === 'ws' && this._ws?.connected) return;
    if (this.pollInterval) return;
    this.pollInterval = setInterval(() => this.pollActiveMarkets(), this.pollMs);
  }

  _stopRestPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * Prefer the live Polymarket US 5m window as a fair-value prior for KXBTC15M.
   * closeTimeMs is accepted for API compatibility but the live prior is the
   * active UTC 5-minute CPC market.
   */
  getSlug(_closeTimeMs, nowMs = Date.now()) {
    return activeMarketSlug(nowMs);
  }

  _scheduleRollover() {
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    const now = Date.now();
    const delay = Math.max(250, nextRolloverMs(now) - now + 50);
    this.rolloverTimer = setTimeout(() => {
      this._currentSlug = null;
      // WS client rolls its own subscription; REST path refreshes here
      if (this._transport !== 'ws') {
        this.pollActiveMarkets()
          .catch(() => {})
          .finally(() => this._scheduleRollover());
      } else {
        this._scheduleRollover();
      }
    }, delay);
  }

  _noteRateLimit(err) {
    this._rateLimitHits += 1;
    const header = err?.response?.headers?.['retry-after']
      ?? err?.response?.headers?.['Retry-After'];
    const retryMs = parseRetryAfter(header);
    const base = this._backoffMs > 0 ? this._backoffMs * 2 : Math.max(this.pollMs, 5000);
    this._backoffMs = Math.min(60000, retryMs != null ? Math.max(retryMs, base) : base);
    this._backoffUntil = Date.now() + this._backoffMs;
    const now = Date.now();
    if (now - this._lastRateLimitLog > 30000) {
      console.warn(`[PolymarketFeed] HTTP 429 — backing off ${this._backoffMs}ms`);
      this._lastRateLimitLog = now;
    }
  }

  async _get(url) {
    return withBackoff(
      async () => {
        try {
          return await this._http.get(url);
        } catch (err) {
          if (err.response?.status === 429) this._noteRateLimit(err);
          throw err;
        }
      },
      {
        maxRetries: 3,
        baseDelayMs: Math.max(1000, this.pollMs),
        maxDelayMs: 60000,
      }
    );
  }

  async fetchBbo(slug) {
    const url = `${this.gateway}/v1/markets/${encodeURIComponent(slug)}/bbo`;
    const resp = await this._get(url);
    return parseBboPayload(resp.data, slug);
  }

  async fetchBook(slug) {
    const url = `${this.gateway}/v1/markets/${encodeURIComponent(slug)}/book`;
    const resp = await this._get(url);
    return parseBboPayload(resp.data, slug);
  }

  _applyQuotes(quotes, transport, now = Date.now()) {
    if (!quotes) return null;
    const slug = quotes.slug || this.getSlug(now);
    const result = {
      ...quotes,
      slug,
      source: transport === 'ws' ? 'polymarket_us_ws' : 'polymarket_us',
      transport,
      gateway: this.gateway,
      windowSec: WINDOW_SEC,
      fetchedAt: now,
      updatedAt: quotes.updatedAt || now,
    };
    this._currentSlug = result.slug;
    this._transport = transport;
    this.cache[slug] = { data: result, fetchedAt: now };
    this.state.updateConnection('polymarket', true);
    if (this.state.polymarketCache) {
      this.state.polymarketCache[slug] = result;
    }
    return result;
  }

  async fetchPrice(closeTimeMs) {
    const now = Date.now();

    // Prefer live WS quote when healthy
    if (this._ws?.connected) {
      const live = this._ws.getLatest();
      if (live && now - (live.updatedAt || live.fetchedAt || 0) < 15000) {
        return this._applyQuotes(live, 'ws', now);
      }
    }

    if (now < this._backoffUntil) return this.getCachedPrice(closeTimeMs);

    const slug = this.getSlug(closeTimeMs, now);
    const cached = this.cache[slug];
    if (cached && now - cached.fetchedAt < this.cacheTTL) {
      return cached.data;
    }

    try {
      let quotes = null;
      try {
        quotes = await this.fetchBbo(slug);
        this._backoffMs = 0;
      } catch (err) {
        if (err.response?.status === 429) {
          this.state.updateConnection('polymarket', false);
          return cached?.data || null;
        }
        if (err.response?.status !== 404) {
          try { quotes = await this.fetchBook(slug); } catch (_) { /* ignore */ }
        }
      }

      // Adjacent window fallback near rollover
      if (!quotes) {
        const prevSlug = marketSlugForWindow(activeWindowStartMs(now) - WINDOW_SEC * 1000);
        try { quotes = await this.fetchBbo(prevSlug); } catch (_) { /* ignore */ }
      }

      if (!quotes) {
        if (!this._lastMissLog || now - this._lastMissLog > 60000) {
          console.log(`[PolymarketFeed] No BBO for Polymarket US slug ${slug}`);
          this._lastMissLog = now;
        }
        this.state.updateConnection('polymarket', false);
        return null;
      }

      return this._applyQuotes(quotes, 'rest', now);
    } catch (err) {
      if (err.response?.status === 429) this._noteRateLimit(err);
      this.state.updateConnection('polymarket', false);
      return null;
    }
  }

  getCachedPrice(closeTimeMs) {
    if (this._ws?.connected) {
      const live = this._ws.getLatest();
      if (live && Date.now() - (live.updatedAt || 0) < 15000) return live;
    }
    const slug = this.getSlug(closeTimeMs);
    const cached = this.cache[slug];
    if (cached && Date.now() - cached.fetchedAt < this.cacheTTL * 3) return cached.data;
    for (const entry of Object.values(this.cache)) {
      if (entry?.data?.source?.startsWith('polymarket_us') && Date.now() - entry.fetchedAt < 8000) {
        return entry.data;
      }
    }
    return null;
  }

  /**
   * Snapshot for GET /api/status.
   */
  getStatus() {
    let live = null;
    if (this._ws?.connected) {
      live = this._ws.getLatest();
    }
    if (!live && this._currentSlug && this.cache[this._currentSlug]) {
      live = this.cache[this._currentSlug].data;
    }
    if (!live) live = this.getCachedPrice();

    const connected = this._transport === 'ws'
      ? Boolean(this._ws?.connected)
      : Boolean(live);
    return {
      connected,
      transport: this.running ? (this._transport || 'none') : 'none',
      slug: live?.slug || this._currentSlug || (this.running ? activeMarketSlug() : null),
      bid: live?.upBid ?? null,
      ask: live?.upAsk ?? null,
      mid: live?.upMid ?? null,
      updatedAt: live?.updatedAt || live?.fetchedAt || null,
      rateLimitHits: this._rateLimitHits,
    };
  }

  async pollActiveMarkets() {
    if (!this.running) return;
    if (this._transport === 'ws' && this._ws?.connected) return;
    if (Date.now() < this._backoffUntil) return;
    // Always refresh the live 5m prior (aligns to KXBTC15M as cross-venue signal)
    await this.fetchPrice(Date.now() + this.slotDuration * 1000);
  }
}

module.exports = PolymarketFeed;
