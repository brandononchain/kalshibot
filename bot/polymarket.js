'use strict';

/**
 * Polymarket US cross-venue feed via https://gateway.polymarket.us
 *
 * Live BTC Up/Down runs on 5-minute UTC windows:
 *   market slug: cpc-btc-updown-5m-YYYY-MM-DD-HHMMz
 * Fetches `/v1/markets/{slug}/bbo` with HTTP keep-alive + 429 backoff.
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
    this.pollMs = Math.max(1000, Number(config.POLYMARKET_POLL_MS) || 3000);
    this._backoffUntil = 0;
    this._backoffMs = 0;
    this._lastRateLimitLog = 0;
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
    this.pollInterval = setInterval(() => this.pollActiveMarkets(), this.pollMs);
    console.log(
      `[PolymarketFeed] Polymarket US gateway ${this.gateway} ` +
      `(5m UTC slug + keep-alive, poll=${this.pollMs}ms)`
    );
    this.pollActiveMarkets().catch(() => {});
  }

  stop() {
    this.running = false;
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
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
      this.pollActiveMarkets()
        .catch(() => {})
        .finally(() => this._scheduleRollover());
    }, delay);
  }

  _noteRateLimit(err) {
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

  async fetchPrice(closeTimeMs) {
    const now = Date.now();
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

      const result = {
        ...quotes,
        slug: quotes.slug || slug,
        source: 'polymarket_us',
        gateway: this.gateway,
        windowSec: WINDOW_SEC,
        fetchedAt: now,
      };

      this._currentSlug = result.slug;
      this.cache[slug] = { data: result, fetchedAt: now };
      this.state.updateConnection('polymarket', true);
      if (this.state.polymarketCache) {
        this.state.polymarketCache[slug] = result;
      }
      return result;
    } catch (err) {
      if (err.response?.status === 429) this._noteRateLimit(err);
      this.state.updateConnection('polymarket', false);
      return null;
    }
  }

  getCachedPrice(closeTimeMs) {
    const slug = this.getSlug(closeTimeMs);
    const cached = this.cache[slug];
    if (cached && Date.now() - cached.fetchedAt < this.cacheTTL * 3) return cached.data;
    for (const entry of Object.values(this.cache)) {
      if (entry?.data?.source === 'polymarket_us' && Date.now() - entry.fetchedAt < 8000) {
        return entry.data;
      }
    }
    return null;
  }

  async pollActiveMarkets() {
    if (!this.running) return;
    if (Date.now() < this._backoffUntil) return;
    // Always refresh the live 5m prior (aligns to KXBTC15M as cross-venue signal)
    await this.fetchPrice(Date.now() + this.slotDuration * 1000);
  }
}

module.exports = PolymarketFeed;
