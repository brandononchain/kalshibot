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

module.exports = {
  reservationPrice,
  quotePrices,
  inventorySkew,
};