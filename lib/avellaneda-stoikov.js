'use strict';

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundToTick(price, tick) {
  if (!(tick > 0)) return price;
  return Math.round(price / tick) * tick;
}

/**
 * Inventory-adjusted reservation price in probability space.
 * r = pFair - gamma * q * sigmaP^2 * tau
 */
function reservationPrice(pFair, inventory, gamma, sigmaP, tau) {
  if (![pFair, inventory, gamma, sigmaP, tau].every(Number.isFinite)) {
    throw new TypeError('reservationPrice expects finite numeric inputs');
  }
  const skew = gamma * inventory * sigmaP * sigmaP * tau;
  return pFair - skew;
}

function inventorySkew(inventory, gamma, sigmaP, tau) {
  return gamma * inventory * sigmaP * sigmaP * tau;
}

/**
 * Two-sided quotes around reservation with half-spread delta, tick-clamped.
 */
function quotePrices({
  pFair,
  inventory,
  gamma,
  sigmaP,
  tau,
  delta,
  tick = 0.01,
  // Callers with tapered_deci_cent pass [0.001, 0.999]
  minPrice = 0.01,
  maxPrice = 0.99,
}) {
  if (![pFair, inventory, gamma, sigmaP, tau, delta].every(Number.isFinite)) {
    throw new TypeError('quotePrices expects finite numeric inputs');
  }
  const reservation = reservationPrice(pFair, inventory, gamma, sigmaP, tau);
  let bid = reservation - delta;
  let ask = reservation + delta;
  bid = clamp(roundToTick(bid, tick), minPrice, maxPrice);
  ask = clamp(roundToTick(ask, tick), minPrice, maxPrice);
  if (bid > ask) {
    const mid = roundToTick(reservation, tick);
    bid = clamp(mid - delta, minPrice, maxPrice);
    ask = clamp(mid + delta, minPrice, maxPrice);
  }
  return { reservation, bid, ask, halfSpread: delta };
}

/**
 * Enforce post_only maker constraints against the live Kalshi BBO.
 *
 * YES bid must rest at <= bestAsk - tick (never cross the ask).
 * YES ask must rest at >= bestBid + tick (never cross the bid).
 * Strict bid < ask. Reject a side when the book leaves no valid maker price.
 *
 * @returns {{ bid: number|null, ask: number|null, bidRejected: boolean,
 *   askRejected: boolean, reason: string|null }}
 */
function clampPostOnlyQuotes({
  bid,
  ask,
  bestBid,
  bestAsk,
  tick = 0.01,
  // Callers with tapered_deci_cent pass [0.001, 0.999]
  minPrice = 0.01,
  maxPrice = 0.99,
}) {
  const t = tick > 0 ? tick : 0.01;
  let outBid = Number.isFinite(bid) ? roundToTick(bid, t) : null;
  let outAsk = Number.isFinite(ask) ? roundToTick(ask, t) : null;
  let bidRejected = false;
  let askRejected = false;
  let reason = null;

  // Clamp / reject bid so it never crosses the live ask.
  // Reject when bestAsk <= 0.02 (no room for a post_only bid at >= 0.01).
  if (outBid != null && Number.isFinite(bestAsk)) {
    const maxBid = roundToTick(bestAsk - t, t);
    if (bestAsk <= minPrice + t + 1e-12 || maxBid < minPrice - 1e-12) {
      outBid = null;
      bidRejected = true;
      reason = 'best_ask_too_low';
    } else if (outBid > maxBid + 1e-12) {
      outBid = clamp(maxBid, minPrice, maxPrice);
    }
  }

  // Clamp / reject ask so it never crosses the live bid.
  // Reject when bestBid >= 0.98 (no room for a post_only ask at <= 0.99).
  if (outAsk != null && Number.isFinite(bestBid)) {
    const minAsk = roundToTick(bestBid + t, t);
    if (bestBid >= maxPrice - t - 1e-12 || minAsk > maxPrice + 1e-12) {
      outAsk = null;
      askRejected = true;
      reason = reason || 'best_bid_too_high';
    } else if (outAsk < minAsk - 1e-12) {
      outAsk = clamp(minAsk, minPrice, maxPrice);
    }
  }

  if (outBid != null) outBid = clamp(roundToTick(outBid, t), minPrice, maxPrice);
  if (outAsk != null) outAsk = clamp(roundToTick(outAsk, t), minPrice, maxPrice);

  // Guarantee strict bid < ask when both sides would rest
  if (outBid != null && outAsk != null && outBid >= outAsk - 1e-12) {
    const mid = roundToTick((outBid + outAsk) / 2, t);
    let sepBid = clamp(mid - t, minPrice, maxPrice);
    let sepAsk = clamp(mid + t, minPrice, maxPrice);
    if (Number.isFinite(bestAsk)) {
      sepBid = Math.min(sepBid, roundToTick(bestAsk - t, t));
    }
    if (Number.isFinite(bestBid)) {
      sepAsk = Math.max(sepAsk, roundToTick(bestBid + t, t));
    }
    sepBid = clamp(roundToTick(sepBid, t), minPrice, maxPrice);
    sepAsk = clamp(roundToTick(sepAsk, t), minPrice, maxPrice);
    if (sepBid < sepAsk - 1e-12
      && (!Number.isFinite(bestAsk) || sepBid <= bestAsk - t + 1e-12)
      && (!Number.isFinite(bestBid) || sepAsk >= bestBid + t - 1e-12)) {
      outBid = sepBid;
      outAsk = sepAsk;
    } else {
      outBid = null;
      outAsk = null;
      bidRejected = true;
      askRejected = true;
      reason = 'bid_ask_collapse';
    }
  }

  return { bid: outBid, ask: outAsk, bidRejected, askRejected, reason };
}

module.exports = {
  reservationPrice,
  quotePrices,
  inventorySkew,
  clampPostOnlyQuotes,
  roundToTick,
  clamp,
};