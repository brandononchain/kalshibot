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
  activeWindowEndMs,
  nextRolloverMs,
  parseBboPayload,
  marketSlugForWindow,
  windowsAligned,
  strikesMatch,
  extractStrike,
} = require('../lib/polymarket-us');
const {
  PolymarketUsWs,
  hasWsCredentials,
} = require('../lib/polymarket-us-ws');
const { withBackoff, parseRetryAfter } = require('../lib/http-backoff');

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const DEFAULT_WS_GRACE_MS = 5000;
const MID_HISTORY_MAX = 120;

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
    this._wsGraceTimer = null;
    this._wsGraceMs = Math.max(
      500,
      Number(config.POLYMARKET_WS_GRACE_MS) || DEFAULT_WS_GRACE_MS
    );
    this._wsWanted = hasWsCredentials({
      keyId: config.POLYMARKET_US_KEY_ID,
      secretKey: config.POLYMARKET_US_SECRET_KEY,
    });
    /** @type {{ ts: number, mid: number, slug: string|null }[]} */
    this._midHistory = [];
    this._lastMidSlug = null;
    this._polySlugResets = 0;
    this._startupRestSkipped = false;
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
      // WS-first: skip the immediate startup REST poll that caused HTTP 429
      // while the WebSocket was connecting in the same second.
      this._startupRestSkipped = true;
      this._startWs();
      this._wsGraceTimer = setTimeout(() => {
        this._wsGraceTimer = null;
        if (!this.running) return;
        if (this._transport === 'ws' && this._ws?.connected) return;
        console.warn(
          `[PolymarketFeed] WS grace ${this._wsGraceMs}ms elapsed without connect — REST fallback`
        );
        this._transport = 'rest';
        this._ensureRestPolling();
        this.pollActiveMarkets().catch(() => {});
      }, this._wsGraceMs);
    } else {
      this._transport = 'rest';
      this._startupRestSkipped = false;
      console.log(
        `[PolymarketFeed] No POLYMARKET_US_KEY_ID/SECRET — REST only ` +
        `(gateway ${this.gateway}, poll=${this.pollMs}ms)`
      );
      this._ensureRestPolling();
      this.pollActiveMarkets().catch(() => {});
    }
  }

  stop() {
    this.running = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    if (this._wsGraceTimer) {
      clearTimeout(this._wsGraceTimer);
      this._wsGraceTimer = null;
    }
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
      // WS is primary — cancel grace REST fallback and stop polling while healthy
      if (this._wsGraceTimer) {
        clearTimeout(this._wsGraceTimer);
        this._wsGraceTimer = null;
      }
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
   * Live Polymarket US 5m CPC market slug. closeTimeMs is accepted for API
   * compatibility; the active UTC 5-minute window is the cross-venue feed.
   * Do NOT treat a raw 5m probability as a 15m Kalshi fair-value prior.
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

  _recordMid(mid, slug, now = Date.now()) {
    if (!Number.isFinite(mid)) return;
    const s = slug || null;
    // 5m CPC slug rollover: clear history so Δmid never jumps ~50¢ across windows
    if (s && this._lastMidSlug && s !== this._lastMidSlug) {
      this._midHistory.length = 0;
      this._polySlugResets = (this._polySlugResets || 0) + 1;
    }
    if (s) this._lastMidSlug = s;
    this._midHistory.push({ ts: now, mid, slug: s });
    const cutoff = now - 15000;
    while (this._midHistory.length > MID_HISTORY_MAX || (this._midHistory[0] && this._midHistory[0].ts < cutoff)) {
      this._midHistory.shift();
    }
  }

  /**
   * Recent Δmid over lookbackMs (default 3s) for lead-lag / toxic-flow micro-adj.
   * Bounded by callers; never averaged raw into 15m fair value.
   * Returns 0 immediately after a 5m slug rollover (history cleared).
   */
  getLeadLagDelta(lookbackMs = 3000, now = Date.now()) {
    if (!this._midHistory.length) return null;
    const latest = this._midHistory[this._midHistory.length - 1];
    if (!latest || !Number.isFinite(latest.mid)) return null;
    // Only compare within the same slug
    const sameSlug = this._midHistory.filter(
      (h) => !latest.slug || !h.slug || h.slug === latest.slug
    );
    if (sameSlug.length < 2) return 0;
    const target = now - Math.max(250, lookbackMs);
    let older = null;
    for (let i = sameSlug.length - 1; i >= 0; i--) {
      if (sameSlug[i].ts <= target) {
        older = sameSlug[i];
        break;
      }
      older = sameSlug[i];
    }
    if (!older || older === latest) return 0;
    return latest.mid - older.mid;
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
      windowEndMs: activeWindowEndMs(now),
      fetchedAt: now,
      updatedAt: quotes.updatedAt || now,
    };
    this._currentSlug = result.slug;
    this._transport = transport;
    this.cache[slug] = { data: result, fetchedAt: now };
    this._recordMid(result.upMid, result.slug, now);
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
   * Snapshot for GET /api/status — includes lead-lag delta and aligned-window arb.
   * arbSpread is numeric only when BOTH expiry windows align AND strikes match;
   * otherwise null (never a misleading raw-mid diff across mismatched strikes).
   */
  getStatus(kalshiCloseMs = null, kalshiMid = null, kalshiStrike = null) {
    let live = null;
    if (this._ws?.connected) {
      live = this._ws.getLatest();
    }
    if (!live && this._currentSlug && this.cache[this._currentSlug]) {
      live = this.cache[this._currentSlug].data;
    }
    if (!live) live = this.getCachedPrice();

    const now = Date.now();
    const connected = this._transport === 'ws'
      ? Boolean(this._ws?.connected)
      : Boolean(live);
    const mid = live?.upMid ?? null;
    const closeMs = Number.isFinite(kalshiCloseMs) ? kalshiCloseMs : null;
    const aligned = closeMs != null ? windowsAligned(closeMs, now) : false;
    const polyStrike = extractStrike(live);
    const strikeMatched = strikesMatch(kalshiStrike, polyStrike);
    let arbSpread = null;
    if (
      aligned
      && strikeMatched
      && Number.isFinite(mid)
      && Number.isFinite(kalshiMid)
    ) {
      arbSpread = mid - kalshiMid;
    }

    return {
      connected,
      transport: this.running ? (this._transport || 'none') : 'none',
      slug: live?.slug || this._currentSlug || (this.running ? activeMarketSlug() : null),
      bid: live?.upBid ?? null,
      ask: live?.upAsk ?? null,
      mid,
      updatedAt: live?.updatedAt || live?.fetchedAt || null,
      rateLimitHits: this._rateLimitHits,
      leadLagDelta: this.getLeadLagDelta(3000, now),
      polySlugResets: this._polySlugResets || 0,
      alignedWindow: aligned,
      strikeMatched,
      polyStrike,
      arbSpread,
      windowEndMs: live?.windowEndMs ?? activeWindowEndMs(now),
      startupRestSkipped: this._startupRestSkipped,
    };
  }

  /**
   * Arb / lead-lag snapshot for a specific Kalshi close (maker / signal path).
   */
  getArbStatus(kalshiCloseMs, kalshiMid = null, kalshiStrike = null) {
    return this.getStatus(kalshiCloseMs, kalshiMid, kalshiStrike);
  }

  async pollActiveMarkets() {
    if (!this.running) return;
    if (this._transport === 'ws' && this._ws?.connected) return;
    if (Date.now() < this._backoffUntil) return;
    // Cross-venue signal only — never treated as 15m fair-value prior
    await this.fetchPrice(Date.now() + this.slotDuration * 1000);
  }
}

module.exports = PolymarketFeed;
