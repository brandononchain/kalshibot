'use strict';

/**
 * Guards that keep paper fills honest vs a fresh book.
 *
 * Root cause class (live run Jan 1 paper vs live): BBO-cross / trade matching
 * credited fills at resting quote prices while the local book was minutes stale,
 * producing fills better than the contemporaneous touch with no trade print.
 */

/**
 * True when the book event timestamp is older than staleBookGapMs relative to now.
 * @param {number|null|undefined} eventTs
 * @param {number} now
 * @param {number} staleBookGapMs
 */
function isBookEventStale(eventTs, now, staleBookGapMs) {
  const gap = Number(staleBookGapMs);
  if (!(gap > 0)) return false;
  if (!Number.isFinite(eventTs)) return false;
  return (Number(now) - Number(eventTs)) > gap;
}

/**
 * True when the last book update is older than staleBookGapMs.
 * If lastBookTs is missing/NaN: returns `missingIsStale` (live watchdog: true;
 * paper trade path: false so tests / trade-only ticks still work).
 */
function isBookSilenceStale(lastBookTs, now, staleBookGapMs, { missingIsStale = false } = {}) {
  const gap = Number(staleBookGapMs);
  if (!(gap > 0)) return false;
  if (!Number.isFinite(lastBookTs)) return Boolean(missingIsStale);
  return (Number(now) - Number(lastBookTs)) > gap;
}

/**
 * Reject a paper maker fill that is better than the current touch unless a trade
 * print at/through our price justifies it.
 *
 * Bid buy: fillPx < yesAsk → better than touch (buying below ask)
 * Ask sell: fillPx > yesBid → better than touch (selling above bid)
 * NO-buy via ask quote: YES fillPx is the YES-ask level; same as ask sell check.
 *
 * @returns {{ ok: boolean, reason?: string }}
 */
function assertFillNotBetterThanTouch({
  side, // 'bid' | 'ask'
  fillPx,
  yesBid,
  yesAsk,
  viaTrade = false,
  tradePrice = null,
  ourPrice = null,
} = {}) {
  const px = Number(fillPx);
  if (!Number.isFinite(px)) return { ok: false, reason: 'bad_fill_px' };

  if (viaTrade) {
    const tp = Number(tradePrice);
    const our = Number(ourPrice != null ? ourPrice : fillPx);
    if (!Number.isFinite(tp) || !Number.isFinite(our)) {
      return { ok: false, reason: 'trade_missing_price' };
    }
    // Trade must be at or through our price to justify a maker fill at our quote
    if (side === 'bid') {
      if (tp > our + 1e-12) return { ok: false, reason: 'trade_not_through_bid' };
    } else if (tp < our - 1e-12) {
      return { ok: false, reason: 'trade_not_through_ask' };
    }
    return { ok: true };
  }

  // Book-only path: allow touch / through only when fill is not better than touch.
  // Through-the-book without a trade print is rejected (fill would be > touch favorably).
  if (side === 'bid') {
    const ask = Number(yesAsk);
    if (!Number.isFinite(ask)) return { ok: false, reason: 'no_ask' };
    // Buying below the ask is better than touch
    if (px + 1e-12 < ask) return { ok: false, reason: 'better_than_touch' };
    return { ok: true };
  }

  const bid = Number(yesBid);
  if (!Number.isFinite(bid)) return { ok: false, reason: 'no_bid' };
  // Selling above the bid is better than touch
  if (px - 1e-12 > bid) return { ok: false, reason: 'better_than_touch' };
  return { ok: true };
}

/**
 * Absolute distance in dollars between a resting quote and the touch on that side.
 * Bid → touch is bestBid; ask → touch is bestAsk. Returns null if missing.
 */
function quoteTouchDistance(quotePx, touchPx) {
  if (!Number.isFinite(quotePx) || !Number.isFinite(touchPx)) return null;
  return Math.abs(Number(quotePx) - Number(touchPx));
}

const DEFAULT_QUOTE_TOUCH_MAX_CENTS = 3; // 3¢

module.exports = {
  isBookEventStale,
  isBookSilenceStale,
  assertFillNotBetterThanTouch,
  quoteTouchDistance,
  DEFAULT_QUOTE_TOUCH_MAX_CENTS,
};
