'use strict';

/**
 * BTC-momentum + strike-distance adverse-selection filter for maker quotes.
 *
 * Default OFF. When enabled, pulls/widens the quote on the adverse side and
 * skips adding inventory that would sit on the losing side of a late move.
 *
 * Env / backtest keys:
 *   MOMENTUM_FILTER / --momentum-filter
 *   MOMENTUM_FILTER_BPS / --momentum-filter-bps
 *   MOMENTUM_FILTER_MID_DRIFT / --momentum-filter-mid-drift
 *   MOMENTUM_FILTER_STRIKE_PCT / --momentum-filter-strike-pct
 *   MOMENTUM_FILTER_WIDEN_TICKS / --momentum-filter-widen-ticks
 *   MOMENTUM_FILTER_MIN_SEC / --momentum-filter-min-sec
 */

const DEFAULT_MOMENTUM_FILTER_BPS = 8;
const DEFAULT_MID_DRIFT = 0.01;
const DEFAULT_STRIKE_PCT = 0.0015;
const DEFAULT_WIDEN_TICKS = 1;
const DEFAULT_MIN_SEC = 45;

function parseEnabled(value) {
  if (value === true || value === 'true' || value === '1' || value === 1) return true;
  if (value === false || value === 'false' || value === '0' || value === 0) return false;
  return false;
}

/**
 * Track Kalshi book mid over a short lookback for mid-drift signal.
 */
class BookMidTracker {
  constructor({ lookbackMs = 4000, maxPoints = 64 } = {}) {
    this.lookbackMs = Math.max(500, Number(lookbackMs) || 4000);
    this.maxPoints = Math.max(8, Number(maxPoints) || 64);
    /** @type {Map<string, { ts: number, mid: number }[]>} */
    this._byTicker = new Map();
  }

  update(ticker, mid, ts = Date.now()) {
    if (!ticker || !Number.isFinite(mid)) return;
    const t = Number.isFinite(ts) ? ts : Date.now();
    let hist = this._byTicker.get(ticker);
    if (!hist) {
      hist = [];
      this._byTicker.set(ticker, hist);
    }
    const last = hist[hist.length - 1];
    if (last && Math.abs(last.mid - mid) < 1e-12 && t - last.ts < 50) {
      last.ts = t;
      return;
    }
    hist.push({ ts: t, mid });
    const cutoff = t - this.lookbackMs * 2;
    while (hist.length > this.maxPoints || (hist.length > 2 && hist[0].ts < cutoff)) {
      hist.shift();
    }
  }

  /** Signed mid change over lookback (positive = YES mid rose). */
  drift(ticker, lookbackMs = this.lookbackMs, nowTs = Date.now()) {
    const hist = this._byTicker.get(ticker);
    if (!hist || hist.length < 2) return 0;
    const lb = Math.max(500, Number(lookbackMs) || this.lookbackMs);
    const latest = hist[hist.length - 1];
    const target = (Number.isFinite(nowTs) ? nowTs : latest.ts) - lb;
    let earlier = hist[0];
    for (let i = hist.length - 2; i >= 0; i -= 1) {
      if (hist[i].ts <= target) {
        earlier = hist[i];
        break;
      }
      earlier = hist[i];
    }
    if (!(Number.isFinite(earlier.mid) && Number.isFinite(latest.mid))) return 0;
    if (latest.ts <= earlier.ts) return 0;
    return latest.mid - earlier.mid;
  }
}

/**
 * @returns {{
 *   active: boolean,
 *   direction: 'up'|'down'|null,
 *   suppressBid: boolean,
 *   suppressAsk: boolean,
 *   widenBidTicks: number,
 *   widenAskTicks: number,
 *   skipAddLong: boolean,
 *   skipAddShort: boolean,
 *   reason: string|null,
 *   spotReturnBps: number,
 *   bookMidDrift: number,
 *   strikeBias: 'yes_favored'|'no_favored'|null,
 * }}
 */
function evaluateAdverseSelection({
  enabled = false,
  spotReturnBps = 0,
  bookMidDrift = 0,
  spot = null,
  floorStrike = null,
  secondsUntilClose = null,
  slotDurationSec = 900,
  momentumBps = DEFAULT_MOMENTUM_FILTER_BPS,
  midDriftThreshold = DEFAULT_MID_DRIFT,
  strikeProximityPct = DEFAULT_STRIKE_PCT,
  widenTicks = DEFAULT_WIDEN_TICKS,
  minSecondsToClose = DEFAULT_MIN_SEC,
  inventory = 0,
} = {}) {
  const empty = {
    active: false,
    direction: null,
    suppressBid: false,
    suppressAsk: false,
    widenBidTicks: 0,
    widenAskTicks: 0,
    skipAddLong: false,
    skipAddShort: false,
    reason: null,
    spotReturnBps: Number(spotReturnBps) || 0,
    bookMidDrift: Number(bookMidDrift) || 0,
    strikeBias: null,
  };
  if (!parseEnabled(enabled)) return empty;

  const mom = Number(spotReturnBps) || 0;
  const midDrift = Number(bookMidDrift) || 0;
  const momThresh = Math.max(0, Number(momentumBps) || 0);
  const midThresh = Math.max(0, Number(midDriftThreshold) || 0);
  const widen = Math.max(0, Math.floor(Number(widenTicks) || 0));

  const up = (momThresh > 0 && mom >= momThresh) || (midThresh > 0 && midDrift >= midThresh);
  const down = (momThresh > 0 && mom <= -momThresh) || (midThresh > 0 && midDrift <= -midThresh);

  let direction = null;
  if (up && !down) direction = 'up';
  else if (down && !up) direction = 'down';
  else if (up && down) {
    direction = Math.abs(mom) >= Math.abs(midDrift * 1e4)
      ? (mom >= 0 ? 'up' : 'down')
      : (midDrift >= 0 ? 'up' : 'down');
  }

  let strikeBias = null;
  const spotN = Number(spot);
  const strikeN = Number(floorStrike);
  const secs = Number(secondsUntilClose);
  const slot = Math.max(1, Number(slotDurationSec) || 900);
  const prox = Math.max(0, Number(strikeProximityPct) || 0);
  const minSec = Math.max(0, Number(minSecondsToClose) || 0);
  if (spotN > 0 && strikeN > 0 && Number.isFinite(secs)) {
    const distPct = (spotN - strikeN) / spotN;
    const timeFrac = Math.max(0, secs) / slot;
    if (timeFrac <= 0.4 || secs <= minSec * 3) {
      if (distPct > prox) strikeBias = 'yes_favored';
      else if (distPct < -prox) strikeBias = 'no_favored';
    }
  }

  // Adverse selection for makers:
  // BTC/mid up → informed flow lifts offers → pull/widen ask, skip adding short.
  // BTC/mid down → informed flow hits bids → pull/widen bid, skip adding long.
  let suppressBid = direction === 'down';
  let suppressAsk = direction === 'up';
  let skipAddLong = direction === 'down' || strikeBias === 'no_favored';
  let skipAddShort = direction === 'up' || strikeBias === 'yes_favored';
  let widenBidTicks = suppressBid || skipAddLong ? widen : 0;
  let widenAskTicks = suppressAsk || skipAddShort ? widen : 0;

  // Always allow exits: long inventory keeps ask; short keeps bid.
  const inv = Number(inventory) || 0;
  if (inv > 0) {
    suppressAsk = false;
    skipAddShort = false;
    widenAskTicks = 0;
  } else if (inv < 0) {
    suppressBid = false;
    skipAddLong = false;
    widenBidTicks = 0;
  }

  const reasons = [];
  if (direction) reasons.push(`mom_${direction}`);
  if (strikeBias) reasons.push(strikeBias);
  if (!direction && !strikeBias) {
    return { ...empty, active: true, reason: 'idle' };
  }

  return {
    active: true,
    direction,
    suppressBid,
    suppressAsk,
    widenBidTicks,
    widenAskTicks,
    skipAddLong,
    skipAddShort,
    reason: reasons.join('+') || null,
    spotReturnBps: mom,
    bookMidDrift: midDrift,
    strikeBias,
  };
}

/**
 * Apply filter to raw AS quotes (mutates copies; returns new bid/ask).
 * When skipAdd* and flat (or opening), null that side; otherwise widen.
 */
function applyAdverseSelectionToQuotes({
  bid,
  ask,
  inventory = 0,
  tick = 0.01,
  filter,
  roundFn = (px, t) => Math.round(Number(px) / t) * t,
} = {}) {
  if (!filter || !filter.active || filter.reason === 'idle') {
    return { bid, ask, filter };
  }
  let outBid = bid;
  let outAsk = ask;
  const inv = Number(inventory) || 0;
  const t = Number(tick) || 0.01;

  const openingLong = inv <= 0 && Number.isFinite(outBid);
  const openingShort = inv >= 0 && Number.isFinite(outAsk);

  if (filter.suppressBid && openingLong && inv >= 0) {
    // Flat: pull bid entirely when adverse.
    outBid = null;
  } else if (filter.skipAddLong && inv >= 0 && Number.isFinite(outBid)) {
    outBid = null;
  } else if (filter.widenBidTicks > 0 && Number.isFinite(outBid)) {
    outBid = roundFn(outBid - filter.widenBidTicks * t, t);
  }

  if (filter.suppressAsk && openingShort && inv <= 0) {
    outAsk = null;
  } else if (filter.skipAddShort && inv <= 0 && Number.isFinite(outAsk)) {
    outAsk = null;
  } else if (filter.widenAskTicks > 0 && Number.isFinite(outAsk)) {
    outAsk = roundFn(outAsk + filter.widenAskTicks * t, t);
  }

  return { bid: outBid, ask: outAsk, filter };
}

module.exports = {
  BookMidTracker,
  evaluateAdverseSelection,
  applyAdverseSelectionToQuotes,
  parseEnabled,
  DEFAULT_MOMENTUM_FILTER_BPS,
  DEFAULT_MID_DRIFT,
  DEFAULT_STRIKE_PCT,
  DEFAULT_WIDEN_TICKS,
  DEFAULT_MIN_SEC,
};
