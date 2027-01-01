'use strict';

/**
 * Hard pre-trade exposure gate: worst-case |position| if every resting /
 * in-flight / cancel-pending / unknown same-side order fills its remaining.
 *
 * Orders count against the cap until Kalshi confirms they are terminal AND
 * reports a final fill_count via GET order — never from a cancel ACK or a
 * local "closed" event alone.
 */

const { finitePositive } = require('./live-position-cap');

const HOLD_STATUSES = new Set([
  'placing',
  'resting',
  'amending',
  'canceling',
  'unknown',
  'cancel_pending',
]);

/**
 * Local fills the exchange has not yet reflected in its position snapshot.
 * Positive = local is longer than exchange; negative = local is shorter.
 */
function localFillsNotSeenByExchange(localQty, exchangeQty) {
  const local = Number(localQty);
  const exch = Number(exchangeQty);
  if (!Number.isFinite(local) || !Number.isFinite(exch)) return 0;
  return local - exch;
}

/**
 * Remaining contracts on orders that increase exposure in `direction`
 * ('long' | 'short'). Includes registry sides, pending maker orders, and
 * explicit exposure holds (cancel-pending / unknown until GET confirms).
 */
function sameSideExposureRemaining({
  direction,
  ticker,
  registry = null,
  pendingOrders = [],
  activeQuote = null,
  exposureHolds = [],
} = {}) {
  const dir = direction === 'short' ? 'short' : 'long';
  let qty = 0;
  const seen = new Set();

  const add = (orderId, rem) => {
    const r = Math.max(0, Number(rem) || 0);
    if (!(r > 0)) return;
    if (orderId) {
      if (seen.has(orderId)) return;
      seen.add(orderId);
    }
    qty += r;
  };

  if (registry?.sameDirectionQty) {
    qty += Math.max(0, Number(registry.sameDirectionQty(ticker, dir)) || 0);
    for (const snap of registry.snapshot?.(ticker) || []) {
      if (snap.orderId) seen.add(snap.orderId);
    }
  }

  if (activeQuote) {
    if (dir === 'long') {
      add(activeQuote.bidOrderId, activeQuote.bidRemaining ?? activeQuote.bidSize);
    } else {
      add(activeQuote.askOrderId, activeQuote.askRemaining ?? activeQuote.askSize);
    }
  }

  for (const o of pendingOrders || []) {
    if (ticker && o.ticker !== ticker) continue;
    if (o.dryRun) continue;
    const sig = String(o.signalType || '');
    if (sig && !sig.startsWith('maker')) continue;
    const rem = Math.max(
      0,
      (Number(o.contracts) || 0) - (Number(o.fillCount) || 0)
    );
    const side = String(o.side || 'yes').toLowerCase();
    const action = String(o.action || 'buy').toLowerCase();
    const isLong = action === 'buy' && side === 'yes';
    const isShort = (action === 'buy' && side === 'no')
      || (action === 'sell' && side === 'yes');
    if (dir === 'long' && isLong) add(o.orderId, rem);
    if (dir === 'short' && isShort) add(o.orderId, rem);
  }

  for (const h of exposureHolds || []) {
    if (ticker && h.ticker !== ticker) continue;
    const hDir = h.direction === 'short' ? 'short' : 'long';
    if (hDir !== dir) continue;
    if (h.status && !HOLD_STATUSES.has(h.status) && h.status !== 'terminal_unconfirmed') {
      continue;
    }
    add(h.orderId, h.remaining ?? h.contracts);
  }

  return qty;
}

/**
 * Worst-case signed position if every same-direction outstanding order fills.
 * For short-increasing risk: confirmedExch + min(0, localUnseen) − remainingShort
 * For long-increasing risk: confirmedExch + max(0, localUnseen) + remainingLong
 *
 * When evaluating a proposed order, pass its contracts as `proposedContracts`
 * and direction — they are included in the worst case.
 */
function worstCaseSignedPosition({
  confirmedExchangeQty = 0,
  localQty = null,
  direction = 'long',
  sameSideRemaining = 0,
  proposedContracts = 0,
} = {}) {
  const exch = Number(confirmedExchangeQty) || 0;
  const local = localQty == null ? exch : Number(localQty) || 0;
  const unseen = localFillsNotSeenByExchange(local, exch);
  const rem = Math.max(0, Number(sameSideRemaining) || 0);
  const prop = Math.max(0, Number(proposedContracts) || 0);
  const dir = direction === 'short' ? 'short' : 'long';

  if (dir === 'short') {
    // More negative is worse when increasing short
    const base = exch + Math.min(0, unseen);
    return base - rem - prop;
  }
  const base = exch + Math.max(0, unseen);
  return base + rem + prop;
}

/**
 * Refuse when |worstCase| exceeds maxPositionSize.
 * @returns {{ ok: boolean, worstCase: number, max: number, reason?: string }}
 */
function assertWorstCaseWithinCap({
  confirmedExchangeQty = 0,
  localQty = null,
  direction = 'long',
  sameSideRemaining = 0,
  proposedContracts = 0,
  maxPositionSize,
} = {}) {
  const maxPos = finitePositive(maxPositionSize);
  const worstCase = worstCaseSignedPosition({
    confirmedExchangeQty,
    localQty,
    direction,
    sameSideRemaining,
    proposedContracts,
  });
  if (maxPos == null) {
    return { ok: false, worstCase, max: 0, reason: 'no_max_position_size' };
  }
  if (Math.abs(worstCase) > maxPos + 1e-9) {
    return {
      ok: false,
      worstCase,
      max: maxPos,
      reason: 'worst_case_position_cap',
    };
  }
  return { ok: true, worstCase, max: maxPos };
}

/**
 * Track orders that must keep counting against the cap until GET confirms
 * terminal status + final fill_count.
 */
class ExposureHoldRegistry {
  constructor() {
    /** @type {Map<string, object>} orderId -> hold */
    this._holds = new Map();
  }

  note({
    orderId,
    ticker,
    direction,
    contracts = 0,
    remaining = null,
    status = 'unknown',
    fillCount = 0,
    now = Date.now(),
  } = {}) {
    if (!orderId || !ticker) return null;
    const rem = remaining != null
      ? Math.max(0, Number(remaining) || 0)
      : Math.max(0, (Number(contracts) || 0) - (Number(fillCount) || 0));
    const entry = {
      orderId,
      ticker,
      direction: direction === 'short' ? 'short' : 'long',
      contracts: Math.max(0, Number(contracts) || 0),
      remaining: rem,
      fillCount: Math.max(0, Number(fillCount) || 0),
      status,
      updatedAt: now,
    };
    this._holds.set(orderId, entry);
    return entry;
  }

  /**
   * Apply a GET-order terminal confirmation.
   * Releases when:
   *   - status=executed with a finite fill_count, or
   *   - status=canceled/cancelled with fill_count > 0 (partial fill then cancel)
   * Does NOT release on canceled + fill_count=0: that race (run #8) left a late
   * fill after a 0-fill cancel snapshot. Keep counting until reconcile absorbs it.
   * @returns {{ released: boolean, hold: object|null }}
   */
  confirmTerminal(orderId, {
    status,
    fillCount,
    contracts = null,
    now = Date.now(),
    trustZeroFillCancel = false,
  } = {}) {
    const cur = this._holds.get(orderId);
    if (!cur) return { released: true, hold: null };
    const st = String(status || '').toLowerCase();
    const terminal = st === 'canceled' || st === 'cancelled' || st === 'executed';
    if (!terminal || fillCount == null || !Number.isFinite(Number(fillCount))) {
      // Keep counting full remaining — cancel ACK / local closed is not enough
      cur.status = 'terminal_unconfirmed';
      cur.updatedAt = now;
      return { released: false, hold: { ...cur } };
    }
    const fills = Math.max(0, Number(fillCount) || 0);
    const total = contracts != null ? Number(contracts) : cur.contracts;
    cur.fillCount = fills;
    cur.remaining = Math.max(0, (Number.isFinite(total) ? total : cur.contracts) - fills);
    cur.status = st;
    cur.updatedAt = now;

    const canceled = st === 'canceled' || st === 'cancelled';
    if (canceled && fills === 0 && !trustZeroFillCancel) {
      cur.status = 'cancel_pending';
      cur.remaining = Math.max(cur.remaining, cur.contracts || cur.remaining || 0);
      return { released: false, hold: { ...cur } };
    }

    // Fully accounted — drop from worst-case
    this._holds.delete(orderId);
    return { released: true, hold: { ...cur, remaining: 0 } };
  }

  /** Keep counting after a suspicious 0-fill cancel until reconcile absorbs it. */
  markCancelUntrusted(orderId, { now = Date.now() } = {}) {
    const cur = this._holds.get(orderId);
    if (!cur) return null;
    cur.status = 'cancel_pending';
    cur.updatedAt = now;
    // Assume worst case: full remaining may still fill
    return cur;
  }

  release(orderId) {
    this._holds.delete(orderId);
  }

  releaseTicker(ticker) {
    for (const [id, h] of this._holds.entries()) {
      if (h.ticker === ticker) this._holds.delete(id);
    }
  }

  list(ticker = null) {
    const out = [];
    for (const h of this._holds.values()) {
      if (ticker && h.ticker !== ticker) continue;
      out.push({ ...h });
    }
    return out;
  }

  remaining(ticker, direction) {
    return sameSideExposureRemaining({
      direction,
      ticker,
      exposureHolds: this.list(ticker),
    });
  }
}

module.exports = {
  localFillsNotSeenByExchange,
  sameSideExposureRemaining,
  worstCaseSignedPosition,
  assertWorstCaseWithinCap,
  ExposureHoldRegistry,
  HOLD_STATUSES,
};
