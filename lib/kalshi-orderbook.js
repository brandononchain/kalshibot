'use strict';

const PRICE_SCALE = 10000;

function fixedPointPrice(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new TypeError(`Invalid Kalshi price: ${value}`);
  return Math.round(n * PRICE_SCALE);
}

function fixedPointQuantity(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new TypeError(`Invalid Kalshi quantity: ${value}`);
  return n;
}

function levelsFromWire(levels, priceScale = 1) {
  if (!Array.isArray(levels)) return [];
  return levels.map(([price, quantity]) => ({
    priceTicks: Math.round(Number(price) * priceScale),
    quantity: fixedPointQuantity(quantity),
  })).filter(level => level.quantity > 0)
    .sort((a, b) => b.priceTicks - a.priceTicks);
}

function normalizeSnapshot(message) {
  const payload = message?.msg || message?.orderbook_fp || message?.orderbook || message;
  const yes = payload.yes_dollars_fp || payload.yes_dollars || payload.yes || [];
  const no = payload.no_dollars_fp || payload.no_dollars || payload.no || [];
  const cents = payload.yes_dollars_fp || payload.no_dollars_fp || payload.yes_dollars || payload.no_dollars ? PRICE_SCALE : 100;
  return {
    ticker: payload.market_ticker || payload.ticker || null,
    yes: levelsFromWire(yes, cents),
    no: levelsFromWire(no, cents),
    seq: Number.isInteger(message?.seq) ? message.seq : null,
    sid: Number.isInteger(message?.sid) ? message.sid : null,
  };
}

function applyDelta(book, message) {
  if (!book || !message?.msg) throw new TypeError('A normalized book and orderbook delta are required');
  const delta = message.msg;
  const side = String(delta.side || '').toLowerCase();
  if (side !== 'yes' && side !== 'no') throw new TypeError(`Invalid Kalshi book side: ${delta.side}`);
  const priceTicks = fixedPointPrice(delta.price_dollars);
  const change = Number(delta.delta_fp);
  if (!Number.isFinite(change)) throw new TypeError(`Invalid Kalshi size delta: ${delta.delta_fp}`);
  const levels = book[side];
  const existing = levels.find(level => level.priceTicks === priceTicks);
  const quantity = (existing?.quantity || 0) + change;
  if (quantity < -1e-8) throw new RangeError('Orderbook delta would produce a negative level quantity');
  if (existing) {
    if (quantity <= 1e-8) levels.splice(levels.indexOf(existing), 1);
    else existing.quantity = quantity;
  } else if (quantity > 1e-8) {
    levels.push({ priceTicks, quantity });
    levels.sort((a, b) => b.priceTicks - a.priceTicks);
  }
  book.seq = Number.isInteger(message.seq) ? message.seq : book.seq;
  return book;
}

function _levelBid(level) {
  return level ? {
    price: level.priceTicks / PRICE_SCALE,
    quantity: level.quantity,
  } : null;
}

function _asksFromOppositeBids(levels) {
  return levels.map(level => ({
    price: (PRICE_SCALE - level.priceTicks) / PRICE_SCALE,
    quantity: level.quantity,
  })).sort((a, b) => a.price - b.price);
}

/**
 * Hot-path BBO only — no depth arrays, no cloning of full books.
 */
function bboQuotes(book) {
  if (!book) return null;
  const yesBid = _levelBid(book.yes[0] || null);
  const noBid = _levelBid(book.no[0] || null);
  const yesAskLevel = book.no[0] || null;
  const noAskLevel = book.yes[0] || null;
  return {
    yesBid,
    yesAsk: yesAskLevel ? {
      price: (PRICE_SCALE - yesAskLevel.priceTicks) / PRICE_SCALE,
      quantity: yesAskLevel.quantity,
    } : null,
    noBid,
    noAsk: noAskLevel ? {
      price: (PRICE_SCALE - noAskLevel.priceTicks) / PRICE_SCALE,
      quantity: noAskLevel.quantity,
    } : null,
  };
}

/**
 * Full executable quotes including depth (for offline replay / research).
 * Prefer bboQuotes() on live hot paths.
 */
function executableQuotes(book, { includeDepth = true, topN = Infinity } = {}) {
  if (!book) return null;
  const limit = Number.isFinite(topN) ? Math.max(0, topN) : Infinity;
  const take = (levels) => (limit === Infinity ? levels : levels.slice(0, limit));
  const yesBids = take(book.yes).map(_levelBid);
  const noBids = take(book.no).map(_levelBid);
  const yesAsks = take(_asksFromOppositeBids(book.no));
  const noAsks = take(_asksFromOppositeBids(book.yes));
  const out = {
    yesBid: yesBids[0] || null,
    yesAsk: yesAsks[0] || null,
    noBid: noBids[0] || null,
    noAsk: noAsks[0] || null,
  };
  if (includeDepth) {
    out.depth = { yesBids, yesAsks, noBids, noAsks };
  }
  return out;
}

function hasSequenceGap(previous, current) {
  return Number.isInteger(previous) && Number.isInteger(current) && current !== previous + 1;
}

module.exports = {
  PRICE_SCALE,
  normalizeSnapshot,
  applyDelta,
  executableQuotes,
  bboQuotes,
  hasSequenceGap,
};
