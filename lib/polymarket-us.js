'use strict';

/**
 * Polymarket US BTC Up/Down helpers.
 *
 * Live series uses 5-minute UTC windows:
 *   event slug:  btc-updown-5m-YYYY-MM-DD-HHMMz
 *   market slug: cpc-btc-updown-5m-YYYY-MM-DD-HHMMz
 */

const WINDOW_SEC = 300;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad4(n) {
  return String(n).padStart(4, '0');
}

/**
 * Floor a timestamp (ms) to the active UTC 5-minute window start.
 */
function activeWindowStartMs(nowMs = Date.now()) {
  const sec = Math.floor(Number(nowMs) / 1000);
  const windowStartSec = Math.floor(sec / WINDOW_SEC) * WINDOW_SEC;
  return windowStartSec * 1000;
}

/**
 * Format UTC window start as YYYY-MM-DD-HHMMz (e.g. 2026-03-24-1430z).
 */
function formatWindowSlugSuffix(windowStartMs) {
  const d = new Date(windowStartMs);
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  return `${yyyy}-${mm}-${dd}-${hh}${mi}z`;
}

function eventSlugForWindow(windowStartMs) {
  return `btc-updown-5m-${formatWindowSlugSuffix(windowStartMs)}`;
}

function marketSlugForWindow(windowStartMs) {
  return `cpc-btc-updown-5m-${formatWindowSlugSuffix(windowStartMs)}`;
}

/**
 * Active market slug for "now", or for a Kalshi close time by mapping the
 * overlapping 5m Polymarket window that is live near the Kalshi slot.
 * For KXBTC15M alignment we use the current UTC 5m window (live prior).
 */
function activeMarketSlug(nowMs = Date.now()) {
  return marketSlugForWindow(activeWindowStartMs(nowMs));
}

function activeEventSlug(nowMs = Date.now()) {
  return eventSlugForWindow(activeWindowStartMs(nowMs));
}

/**
 * Extract a numeric price from:
 *   - plain number / numeric string
 *   - money object { value: "0.9000", currency: "USD" }
 *   - nested { price|amount|mid: ... }
 */
function moneyValue(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof raw === 'object') {
    if (raw.value != null) return moneyValue(raw.value);
    if (raw.amount != null) return moneyValue(raw.amount);
    if (raw.price != null) return moneyValue(raw.price);
    if (raw.mid != null) return moneyValue(raw.mid);
  }
  return null;
}

/**
 * Unwrap gateway / WS envelopes: marketData / marketDataLite / bbo / book / market / data.
 */
function unwrapBboBody(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.marketData
    || payload.marketDataLite
    || payload.market_data
    || payload.market_data_lite
    || payload.bbo
    || payload.book
    || payload.market
    || payload.data
    || payload;
}

/**
 * Parse Polymarket US BBO / book payloads into up/down quote fields.
 * Accepts gateway `/v1/markets/{slug}/bbo` or `/book` shapes and marketSides.
 * Handles live envelopes `{ marketData: { bestBid: { value, currency }, ... } }`.
 */
function parseBboPayload(payload, slug = null) {
  if (!payload || typeof payload !== 'object') return null;

  const body = unwrapBboBody(payload);
  if (!body || typeof body !== 'object') return null;

  let upBid = null;
  let upAsk = null;
  let downBid = null;
  let downAsk = null;

  const pick = (...vals) => {
    for (const v of vals) {
      const n = moneyValue(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
  };

  upBid = pick(
    body.up_bid, body.upBid, body.yes_bid, body.yesBid,
    body.best_bid, body.bestBid, body.bid
  );
  upAsk = pick(
    body.up_ask, body.upAsk, body.yes_ask, body.yesAsk,
    body.best_ask, body.bestAsk, body.ask
  );
  downBid = pick(body.down_bid, body.downBid, body.no_bid, body.noBid);
  downAsk = pick(body.down_ask, body.downAsk, body.no_ask, body.noAsk);

  // Full MARKET_DATA book: bids[] / offers[] with { px: { value }, qty }
  if ((upBid == null || upAsk == null) && (Array.isArray(body.bids) || Array.isArray(body.offers))) {
    const topBid = Array.isArray(body.bids) && body.bids[0]
      ? pick(body.bids[0].px, body.bids[0].price, body.bids[0])
      : null;
    const topAsk = Array.isArray(body.offers) && body.offers[0]
      ? pick(body.offers[0].px, body.offers[0].price, body.offers[0])
      : (Array.isArray(body.asks) && body.asks[0]
        ? pick(body.asks[0].px, body.asks[0].price, body.asks[0])
        : null);
    upBid = upBid ?? topBid;
    upAsk = upAsk ?? topAsk;
  }

  // marketSides array
  if ((upBid == null || downBid == null) && Array.isArray(body.marketSides || payload.marketSides)) {
    for (const side of body.marketSides || payload.marketSides) {
      const label = `${side.description || ''} ${side.identifier || ''}`.toLowerCase();
      const price = pick(side.price, side.mid, side.bestBid);
      const bid = pick(side.bestBid, side.bid, side.price);
      const ask = pick(side.bestAsk, side.ask, side.price);
      if (!Number.isFinite(price) && bid == null && ask == null) continue;
      if (label.includes('up') || label.includes('yes') || side.long === true) {
        upBid = upBid ?? bid ?? price;
        upAsk = upAsk ?? ask ?? price;
      }
      if (label.includes('down') || label.includes('no') || side.long === false) {
        downBid = downBid ?? bid ?? price;
        downAsk = downAsk ?? ask ?? price;
      }
    }
  }

  // outcomePrices ["up","down"]
  if ((upBid == null || downBid == null) && (body.outcomePrices || payload.outcomePrices)) {
    try {
      const prices = typeof (body.outcomePrices || payload.outcomePrices) === 'string'
        ? JSON.parse(body.outcomePrices || payload.outcomePrices)
        : (body.outcomePrices || payload.outcomePrices);
      if (Array.isArray(prices) && prices.length >= 2) {
        upBid = upBid ?? moneyValue(prices[0]);
        upAsk = upAsk ?? moneyValue(prices[0]);
        downBid = downBid ?? moneyValue(prices[1]);
        downAsk = downAsk ?? moneyValue(prices[1]);
      }
    } catch (_) { /* ignore */ }
  }

  // If only up mid known, imply down ≈ 1 - up
  if (upBid != null && downBid == null) downBid = Math.max(0, 1 - (upAsk ?? upBid));
  if (upAsk != null && downAsk == null) downAsk = Math.max(0, 1 - (upBid ?? upAsk));
  if (downBid != null && upBid == null) upBid = Math.max(0, 1 - (downAsk ?? downBid));
  if (downAsk != null && upAsk == null) upAsk = Math.max(0, 1 - (downBid ?? downAsk));

  if (!Number.isFinite(upBid) && !Number.isFinite(upAsk)) return null;

  const upMid = Number.isFinite(upBid) && Number.isFinite(upAsk)
    ? (upBid + upAsk) / 2
    : (upBid ?? upAsk);
  const downMid = Number.isFinite(downBid) && Number.isFinite(downAsk)
    ? (downBid + downAsk) / 2
    : (downBid ?? downAsk ?? (Number.isFinite(upMid) ? 1 - upMid : null));

  return {
    slug: slug || body.marketSlug || body.slug || payload.slug || null,
    upBuy: upAsk ?? upBid,
    upSell: upBid ?? upAsk,
    upBid,
    upAsk,
    upMid,
    downBuy: downAsk ?? downBid,
    downSell: downBid ?? downAsk,
    downBid,
    downAsk,
    downMid,
    combinedMid: (upMid ?? 0) + (downMid ?? 0),
  };
}

function nextRolloverMs(nowMs = Date.now()) {
  const start = activeWindowStartMs(nowMs);
  return start + WINDOW_SEC * 1000;
}

/**
 * Active Polymarket US 5m window end (ms).
 */
function activeWindowEndMs(nowMs = Date.now()) {
  return activeWindowStartMs(nowMs) + WINDOW_SEC * 1000;
}

/**
 * True when the live Polymarket 5m window shares the same expiry as a Kalshi
 * market close (final 5 minutes of a 15m KXBTC15M slot).
 */
function windowsAligned(kalshiCloseMs, nowMs = Date.now(), toleranceMs = 2000) {
  const close = Number(kalshiCloseMs);
  if (!Number.isFinite(close)) return false;
  return Math.abs(activeWindowEndMs(nowMs) - close) <= toleranceMs;
}

/**
 * Verified strike match between Kalshi floor_strike and a Polymarket
 * price-to-beat / strike. Both must be finite and positive; unknown /
 * missing strikes never match (prevents raw-mid arb across venues).
 */
function strikesMatch(kalshiStrike, polyStrike, { absTol = 1, relTol = 1e-4 } = {}) {
  const a = Number(kalshiStrike);
  const b = Number(polyStrike);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  const diff = Math.abs(a - b);
  return diff <= absTol || diff / Math.max(a, b) <= relTol;
}

/**
 * Pull a numeric strike / price-to-beat from Polymarket US payloads when present.
 */
function extractStrike(payload) {
  if (payload == null) return null;
  if (typeof payload === 'number') return Number.isFinite(payload) && payload > 0 ? payload : null;
  if (typeof payload !== 'object') return null;
  const candidates = [
    payload.strike,
    payload.floorStrike,
    payload.floor_strike,
    payload.priceToBeat,
    payload.price_to_beat,
    payload.priceToBeatUsd,
    payload.referencePrice,
    payload.reference_price,
    payload.openPrice,
    payload.open_price,
  ];
  for (const c of candidates) {
    const n = moneyValue(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

module.exports = {
  WINDOW_SEC,
  activeWindowStartMs,
  activeWindowEndMs,
  formatWindowSlugSuffix,
  eventSlugForWindow,
  marketSlugForWindow,
  activeMarketSlug,
  activeEventSlug,
  moneyValue,
  unwrapBboBody,
  parseBboPayload,
  nextRolloverMs,
  windowsAligned,
  strikesMatch,
  extractStrike,
  pad2,
  pad4,
};
