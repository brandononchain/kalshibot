'use strict';

function sleep(ms) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay < 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function parseRetryAfter(headerValue) {
  if (headerValue === null || headerValue === undefined || headerValue === '') return null;
  const trimmed = String(headerValue).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function jitteredDelay(baseMs) {
  const jitter = baseMs * (Math.random() * 0.2);
  return Math.round(baseMs + jitter);
}

function isRateLimitError(err) {
  const status = err?.response?.status ?? err?.status;
  return status === 429;
}

function retryAfterMs(err) {
  const header = err?.response?.headers?.['retry-after']
    ?? err?.response?.headers?.['Retry-After'];
  return parseRetryAfter(header);
}

async function withBackoff(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30000;
  const onRetry = options.onRetry;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt >= maxRetries) throw err;
      const headerDelay = retryAfterMs(err);
      const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      const delay = jitteredDelay(headerDelay !== null ? Math.max(headerDelay, expDelay) : expDelay);
      if (typeof onRetry === 'function') {
        onRetry({ attempt: attempt + 1, delay, err });
      }
      await sleep(delay);
      attempt += 1;
    }
  }
}

module.exports = { sleep, parseRetryAfter, withBackoff };