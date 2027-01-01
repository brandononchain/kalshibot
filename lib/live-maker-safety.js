'use strict';

/**
 * Live maker safety helpers: kill switch, fill idempotency, exposure math.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_KILL_FILE = path.join(__dirname, '..', 'data', 'KILL');

/** True when the call stack includes a repo test file (hermetic kill default). */
function isCalledFromTestFile() {
  const stack = new Error().stack || '';
  return /[/\\]tests[/\\][^:\n]+\.test\.js/.test(stack);
}

/**
 * LIVE_KILL=1/true or presence of data/KILL (or LIVE_KILL_FILE) stops quoting.
 *
 * killFile semantics:
 *   - string → check that path
 *   - null → do not check any file (tests / explicit disable)
 *   - undefined → LIVE_KILL_FILE env, else data/KILL (skipped under tests)
 */
function isLiveKillActive({
  env = process.env,
  killFile = undefined,
} = {}) {
  const v = env.LIVE_KILL;
  if (v === '1' || v === 'true' || v === 'TRUE' || v === 'yes') {
    return { killed: true, source: 'env:LIVE_KILL' };
  }
  let file;
  if (killFile === null) {
    file = null;
  } else if (killFile !== undefined && killFile !== '') {
    file = killFile;
  } else if (env.LIVE_KILL_FILE) {
    file = env.LIVE_KILL_FILE;
  } else if (env.NODE_TEST || env.NODE_ENV === 'test') {
    // Explicit test env — ignore repo data/KILL
    file = null;
  } else if (isCalledFromTestFile()) {
    // Custom `node --test` wrappers may omit NODE_TEST; still keep suites hermetic
    file = null;
  } else {
    file = DEFAULT_KILL_FILE;
  }
  try {
    if (file && fs.existsSync(file)) {
      return { killed: true, source: `file:${file}` };
    }
  } catch (_) { /* ignore */ }
  return { killed: false, source: null };
}

class FillDedupe {
  constructor({ max = 5000 } = {}) {
    this.max = max;
    this._seen = new Set();
    this._order = [];
  }

  /** @returns {boolean} true if this is a new fill id (should apply) */
  accept(id) {
    if (id == null || id === '') return true;
    const key = String(id);
    if (this._seen.has(key)) return false;
    this._seen.add(key);
    this._order.push(key);
    while (this._order.length > this.max) {
      const old = this._order.shift();
      this._seen.delete(old);
    }
    return true;
  }

  has(id) {
    return id != null && this._seen.has(String(id));
  }
}

/**
 * Worst-case exposure: open position cost basis + resting BUY notional.
 * Sells reduce inventory and do not add buy exposure.
 */
function liveExposureUsd({
  openPositions = [],
  pendingOrders = [],
  additionalBuyNotional = 0,
} = {}) {
  let positionCost = 0;
  for (const p of openPositions) {
    if (p.dryRun) continue;
    const cost = Number(p.totalCost);
    if (Number.isFinite(cost) && cost > 0) {
      positionCost += cost;
      continue;
    }
    const px = Number(p.priceDecimal) || 0;
    const qty = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
    positionCost += px * qty;
  }

  let restingBuy = 0;
  for (const o of pendingOrders) {
    if (o.dryRun) continue;
    const action = String(o.action || 'buy').toLowerCase();
    // Maker asks that are YES sells do not add buy exposure; NO bids are buys.
    if (action === 'sell') continue;
    const reserved = Number(o.reservedCost);
    if (Number.isFinite(reserved) && reserved > 0) {
      restingBuy += reserved;
      continue;
    }
    const rem = Number(o.contracts) - (Number(o.fillCount) || 0);
    const qty = Math.max(0, rem);
    const px = Number(o.priceDecimal) || 0;
    restingBuy += px * qty;
  }

  const add = Number(additionalBuyNotional) || 0;
  return {
    positionCost,
    restingBuyNotional: restingBuy,
    additionalBuyNotional: add,
    total: positionCost + restingBuy + add,
  };
}

function signedContractsFromPositions(positions, ticker) {
  let q = 0;
  for (const p of positions || []) {
    if (p.ticker !== ticker || p.dryRun) continue;
    const c = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
    q += String(p.side).toLowerCase() === 'no' ? -c : c;
  }
  return q;
}

function fillKeyFromEvent(fill = {}) {
  return fill.trade_id
    || fill.tradeId
    || fill.fill_id
    || fill.fillId
    || fill.id
    || (fill.order_id && fill.ts
      ? `${fill.order_id}:${fill.ts}:${fill.count || fill.count_fp || ''}`
      : null);
}

module.exports = {
  isLiveKillActive,
  FillDedupe,
  liveExposureUsd,
  signedContractsFromPositions,
  fillKeyFromEvent,
  DEFAULT_KILL_FILE,
};
