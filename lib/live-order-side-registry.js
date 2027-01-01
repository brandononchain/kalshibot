'use strict';

/**
 * Per-ticker × book-side live order registry.
 *
 * Hard invariant: at most ONE live order per (ticker, bid|ask), counting
 * resting, in-flight places, in-flight amends, and unconfirmed cancels.
 * Place is refused while any of those are outstanding for that side.
 */

const STATUSES = new Set([
  'placing',
  'resting',
  'amending',
  'canceling',
]);

function sideKey(ticker, side) {
  const s = String(side || '').toLowerCase() === 'ask' ? 'ask' : 'bid';
  return `${ticker}::${s}`;
}

function bookSideFromIntent({ action, outcomeSide, bookSide } = {}) {
  if (bookSide === 'bid' || bookSide === 'ask') return bookSide;
  const a = String(action || 'buy').toLowerCase();
  const o = String(outcomeSide || 'yes').toLowerCase();
  if (a === 'buy' && o === 'yes') return 'bid';
  // YES sell or NO buy → ask book
  return 'ask';
}

/** Same-direction as position-increasing long (YES bid) or short (NO bid / YES ask). */
function directionForBookSide(bookSide) {
  return String(bookSide).toLowerCase() === 'ask' ? 'short' : 'long';
}

class LiveOrderSideRegistry {
  constructor() {
    /** @type {Map<string, object>} */
    this._sides = new Map();
  }

  _get(ticker, side) {
    return this._sides.get(sideKey(ticker, side)) || null;
  }

  _set(ticker, side, entry) {
    this._sides.set(sideKey(ticker, side), entry);
    return entry;
  }

  get(ticker, side) {
    return this._get(ticker, side);
  }

  /**
   * True when a new place is allowed on this side.
   * Blocks if resting / placing / amending / canceling.
   */
  canPlace(ticker, side, now = Date.now()) {
    if (this.hasUnconfirmedCancel(ticker, side)) return false;
    const cur = this._get(ticker, side);
    if (!cur) return true;
    if (!STATUSES.has(cur.status)) return true;
    // Stale placing lock (crash / hung await) — allow after 30s
    if (cur.status === 'placing' && now - (cur.updatedAt || 0) > 30_000) return true;
    return false;
  }

  blockReason(ticker, side) {
    if (this.hasUnconfirmedCancel(ticker, side)) {
      return { reason: 'side_unconfirmed_cancel', orderId: null, status: 'canceling' };
    }
    const cur = this._get(ticker, side);
    if (!cur || !STATUSES.has(cur.status)) return null;
    return {
      reason: `side_${cur.status}`,
      orderId: cur.orderId || null,
      clientOrderId: cur.clientOrderId || null,
      status: cur.status,
    };
  }

  markPlacing(ticker, side, {
    clientOrderId = null,
    contracts = 0,
    price = null,
    now = Date.now(),
  } = {}) {
    return this._set(ticker, side, {
      ticker,
      side: String(side).toLowerCase() === 'ask' ? 'ask' : 'bid',
      status: 'placing',
      orderId: null,
      clientOrderId,
      contracts: Math.max(0, Number(contracts) || 0),
      remaining: Math.max(0, Number(contracts) || 0),
      price: price != null ? Number(price) : null,
      updatedAt: now,
    });
  }

  markResting(ticker, side, {
    orderId,
    clientOrderId = null,
    contracts = 0,
    remaining = null,
    price = null,
    now = Date.now(),
  } = {}) {
    if (!orderId) return null;
    return this._set(ticker, side, {
      ticker,
      side: String(side).toLowerCase() === 'ask' ? 'ask' : 'bid',
      status: 'resting',
      orderId,
      clientOrderId,
      contracts: Math.max(0, Number(contracts) || 0),
      remaining: Math.max(0, remaining != null ? Number(remaining) : Number(contracts) || 0),
      price: price != null ? Number(price) : null,
      updatedAt: now,
    });
  }

  markAmending(ticker, side, { orderId = null, now = Date.now() } = {}) {
    const cur = this._get(ticker, side) || {
      ticker,
      side: String(side).toLowerCase() === 'ask' ? 'ask' : 'bid',
      contracts: 0,
      remaining: 0,
      price: null,
      clientOrderId: null,
    };
    return this._set(ticker, side, {
      ...cur,
      status: 'amending',
      orderId: orderId || cur.orderId || null,
      updatedAt: now,
    });
  }

  markCanceling(ticker, side, { orderId = null, now = Date.now() } = {}) {
    const cur = this._get(ticker, side) || {
      ticker,
      side: String(side).toLowerCase() === 'ask' ? 'ask' : 'bid',
      contracts: 0,
      remaining: 0,
      price: null,
      clientOrderId: null,
    };
    return this._set(ticker, side, {
      ...cur,
      status: 'canceling',
      orderId: orderId || cur.orderId || null,
      updatedAt: now,
    });
  }

  /** Confirmed gone — free the side for a new place. */
  clear(ticker, side) {
    this._sides.delete(sideKey(ticker, side));
  }

  clearOrderId(orderId) {
    if (!orderId) return;
    for (const [k, v] of this._sides.entries()) {
      // Only clear when this side is tracking that exact order (do not
      // wipe a kept resting order because an extra sibling was canceled).
      if (v.orderId === orderId) this._sides.delete(k);
    }
  }

  /**
   * Track an extra order id being canceled without displacing the kept side.
   * Blocks new places on that ticker×side until confirmed gone.
   */
  noteExtraCancel(ticker, side, orderId) {
    if (!orderId) return;
    if (!this._extraCancels) this._extraCancels = new Map(); // orderId -> sideKey
    this._extraCancels.set(orderId, sideKey(ticker, side));
  }

  clearExtraCancel(orderId) {
    this._extraCancels?.delete(orderId);
  }

  hasUnconfirmedCancel(ticker, side) {
    if (!this._extraCancels?.size) return false;
    const key = sideKey(ticker, side);
    for (const sk of this._extraCancels.values()) {
      if (sk === key) return true;
    }
    return false;
  }

  /**
   * Resting + in-flight (placing/amending/canceling) qty that increases |net|
   * in the given direction ('long' | 'short').
   */
  sameDirectionQty(ticker, direction) {
    const dir = direction === 'short' ? 'short' : 'long';
    const side = dir === 'long' ? 'bid' : 'ask';
    const cur = this._get(ticker, side);
    if (!cur || !STATUSES.has(cur.status)) return 0;
    return Math.max(0, Number(cur.remaining ?? cur.contracts) || 0);
  }

  /** Snapshot for tests / diagnostics */
  snapshot(ticker = null) {
    const out = [];
    for (const v of this._sides.values()) {
      if (ticker && v.ticker !== ticker) continue;
      out.push({ ...v });
    }
    return out;
  }
}

module.exports = {
  LiveOrderSideRegistry,
  bookSideFromIntent,
  directionForBookSide,
  sideKey,
  STATUSES,
};
