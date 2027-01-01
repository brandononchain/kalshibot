'use strict';

/**
 * Absolute per-ticker live position cap helpers.
 *
 * MAX_POSITION_SIZE binds |net YES contracts| (YES and NO netted). When
 * MAX_NET_INVENTORY is also set, the effective cap is the smaller of the two.
 * Resting same-direction order qty counts against the room so fills cannot
 * push |position| past the cap.
 */

function finitePositive(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Effective hard contract cap for a ticker.
 * Prefer the tighter of MAX_POSITION_SIZE and MAX_NET_INVENTORY when both set.
 */
function effectiveMaxPositionSize(config = {}, adaptiveMax = null) {
  const caps = [];
  const adaptive = finitePositive(adaptiveMax);
  if (adaptive != null) caps.push(adaptive);
  const maxPos = finitePositive(config.MAX_POSITION_SIZE);
  if (maxPos != null) caps.push(maxPos);
  const maxNet = finitePositive(config.MAX_NET_INVENTORY);
  if (maxNet != null) caps.push(maxNet);
  if (!caps.length) return 15;
  return Math.min(...caps);
}

/**
 * Room to increase |net position| in one direction.
 * @returns {number} contracts (floored); 0 means do not quote that side
 */
function positionIncreasingRoom({
  absPosition = 0,
  restingSameDirection = 0,
  maxPositionSize,
  maxContractsPerOrder = null,
} = {}) {
  const maxPos = finitePositive(maxPositionSize);
  if (maxPos == null) return 0;
  const absPos = Math.max(0, Number(absPosition) || 0);
  const resting = Math.max(0, Number(restingSameDirection) || 0);
  const raw = maxPos - absPos - resting;
  if (!(raw > 0)) return 0;
  // Floor so fractional fills (e.g. 4.55) cannot leave 0.45 room that rounds up to 1
  let room = Math.floor(raw + 1e-9);
  if (room <= 0) return 0;
  const maxCpo = finitePositive(maxContractsPerOrder);
  if (maxCpo != null) room = Math.min(room, Math.floor(maxCpo));
  return Math.max(0, room);
}

/**
 * Whether a fill of `count` on this side would increase |net|.
 */
function orderIncreasesAbsPosition({
  currentPositionContracts = 0,
  action = 'buy',
  outcomeSide = 'yes',
  count = 0,
} = {}) {
  const qty = Number(currentPositionContracts) || 0;
  const c = Number(count) || 0;
  if (!(c > 0)) return false;
  const act = String(action || 'buy').toLowerCase();
  const side = String(outcomeSide || 'yes').toLowerCase();
  let delta = 0;
  if (act === 'buy' && side === 'yes') delta = c;
  else if (act === 'buy' && side === 'no') delta = -c;
  else if (act === 'sell' && side === 'yes') delta = -c;
  else if (act === 'sell' && side === 'no') delta = c;
  const next = qty + delta;
  return Math.abs(next) > Math.abs(qty) + 1e-12;
}

/**
 * Resting maker qty that would increase |net| in the given direction.
 * direction: 'long' (YES bids) | 'short' (NO bids / YES asks)
 */
function restingSameDirectionQty({
  direction,
  activeQuote = null,
  pendingOrders = [],
  ticker,
} = {}) {
  let qty = 0;
  const dir = direction === 'short' ? 'short' : 'long';
  if (activeQuote) {
    if (dir === 'long') {
      qty += Math.max(0, Number(activeQuote.bidRemaining ?? activeQuote.bidSize) || 0);
    } else {
      qty += Math.max(0, Number(activeQuote.askRemaining ?? activeQuote.askSize) || 0);
    }
  }
  for (const o of pendingOrders || []) {
    if (ticker && o.ticker !== ticker) continue;
    if (o.dryRun) continue;
    const sig = String(o.signalType || '');
    if (!sig.startsWith('maker')) continue;
    const rem = Math.max(
      0,
      (Number(o.contracts) || 0) - (Number(o.fillCount) || 0)
    );
    if (!(rem > 0)) continue;
    const side = String(o.side || 'yes').toLowerCase();
    const action = String(o.action || 'buy').toLowerCase();
    const isLong = action === 'buy' && side === 'yes';
    const isShort = (action === 'buy' && side === 'no')
      || (action === 'sell' && side === 'yes');
    if (dir === 'long' && isLong) qty += rem;
    if (dir === 'short' && isShort) qty += rem;
  }
  return qty;
}

module.exports = {
  effectiveMaxPositionSize,
  positionIncreasingRoom,
  orderIncreasesAbsPosition,
  restingSameDirectionQty,
  finitePositive,
};
