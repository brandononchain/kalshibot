'use strict';

/**
 * Live REST write pacing + 429 circuit breaker for Kalshi maker quoting.
 *
 * Defaults are intentionally well under typical exchange write budgets so a
 * 50ms coalesce loop cannot fan out into thousands of POST/DELETE calls.
 */

const DEFAULTS = {
  LIVE_REST_WRITE_RATE_PER_SEC: 4,
  LIVE_REST_WRITE_BURST: 6,
  LIVE_429_TRIP_COUNT: 5,
  LIVE_429_PAUSE_MS: 15_000,
  LIVE_MIN_REQUOTE_MS: 1000,
  /** Suppress cancel/place/amend churn right after a fill on that ticker */
  LIVE_POST_FILL_REQUOTE_MS: 2000,
  LIVE_REQUOTE_HYSTERESIS: 0.01,
  LIVE_TICKER_STACK_PAUSE_MS: 5_000,
  KALSHI_HTTP_WRITE_MAX_RETRIES: 0,
};

function numConfig(cfg, key, fallback) {
  const raw = cfg?.[key];
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

class TokenBucket {
  /**
   * @param {{ ratePerSec?: number, burst?: number, now?: () => number }} opts
   */
  constructor({
    ratePerSec = DEFAULTS.LIVE_REST_WRITE_RATE_PER_SEC,
    burst = DEFAULTS.LIVE_REST_WRITE_BURST,
    now = () => Date.now(),
  } = {}) {
    this.ratePerSec = Math.max(0.1, Number(ratePerSec) || DEFAULTS.LIVE_REST_WRITE_RATE_PER_SEC);
    this.burst = Math.max(1, Number(burst) || DEFAULTS.LIVE_REST_WRITE_BURST);
    this.tokens = this.burst;
    this._last = now();
    this._now = now;
    this.waitCount = 0;
  }

  _refill() {
    const t = this._now();
    const elapsed = Math.max(0, t - this._last) / 1000;
    this._last = t;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSec);
  }

  tryTake(cost = 1) {
    this._refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }

  /**
   * Block until a token is available (async). Returns wait ms.
   */
  async acquire(cost = 1) {
    for (;;) {
      if (this.tryTake(cost)) return 0;
      this.waitCount += 1;
      const need = cost - this.tokens;
      const waitMs = Math.max(5, Math.ceil((need / this.ratePerSec) * 1000));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

class RateLimitCircuitBreaker {
  /**
   * @param {{ tripCount?: number, pauseMs?: number, now?: () => number }} opts
   */
  constructor({
    tripCount = DEFAULTS.LIVE_429_TRIP_COUNT,
    pauseMs = DEFAULTS.LIVE_429_PAUSE_MS,
    now = () => Date.now(),
  } = {}) {
    this.tripCount = Math.max(1, Number(tripCount) || DEFAULTS.LIVE_429_TRIP_COUNT);
    this.pauseMs = Math.max(0, Number(pauseMs) || DEFAULTS.LIVE_429_PAUSE_MS);
    this._now = now;
    this._hits = [];
    this.openUntil = 0;
    this.trips = 0;
  }

  isOpen(now = this._now()) {
    return now < this.openUntil;
  }

  remainingMs(now = this._now()) {
    return Math.max(0, this.openUntil - now);
  }

  recordSuccess() {
    this._hits = [];
  }

  record429(now = this._now()) {
    this._hits.push(now);
    // Keep a rolling window equal to pause duration
    const windowMs = Math.max(this.pauseMs, 5_000);
    this._hits = this._hits.filter((t) => now - t <= windowMs);
    if (this._hits.length >= this.tripCount) {
      this.openUntil = now + this.pauseMs;
      this.trips += 1;
      this._hits = [];
      return { tripped: true, openUntil: this.openUntil };
    }
    return { tripped: false, openUntil: this.openUntil };
  }
}

function createLiveWriteLimiter(config = {}) {
  const rate = numConfig(config, 'LIVE_REST_WRITE_RATE_PER_SEC', DEFAULTS.LIVE_REST_WRITE_RATE_PER_SEC);
  const burst = numConfig(config, 'LIVE_REST_WRITE_BURST', DEFAULTS.LIVE_REST_WRITE_BURST);
  const tripCount = numConfig(config, 'LIVE_429_TRIP_COUNT', DEFAULTS.LIVE_429_TRIP_COUNT);
  const pauseMs = numConfig(config, 'LIVE_429_PAUSE_MS', DEFAULTS.LIVE_429_PAUSE_MS);
  return {
    bucket: new TokenBucket({ ratePerSec: rate, burst }),
    circuit: new RateLimitCircuitBreaker({ tripCount, pauseMs }),
    writeMaxRetries: Math.max(
      0,
      Math.floor(numConfig(config, 'KALSHI_HTTP_WRITE_MAX_RETRIES', DEFAULTS.KALSHI_HTTP_WRITE_MAX_RETRIES))
    ),
  };
}

function isRateLimitStatus(err) {
  const status = err?.response?.status ?? err?.status;
  return status === 429;
}

module.exports = {
  DEFAULTS,
  TokenBucket,
  RateLimitCircuitBreaker,
  createLiveWriteLimiter,
  isRateLimitStatus,
  numConfig,
};
