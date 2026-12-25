'use strict';

/**
 * Standard normal CDF Φ(z) via Abramowitz & Stegun 7.1.26 (erf).
 *
 * Φ(z) = 1/2 * (1 + erf(z / √2)). Previous code mixed erf coefficients with a
 * density formula and omitted the /√2 transform, so Φ(0) ≈ 0.80 and ATM
 * fair-value swung ~0.82 ↔ 0.20 on tiny spot noise.
 */
function normalCDF(value) {
  if (value < -8) return 0;
  if (value > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = value < 0 ? -1 : 1;
  // erf(|z|/√2) — required for these A&S coefficients
  const x = Math.abs(value) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t *
    Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

/**
 * Equivalent Brownian time remaining for arithmetic BRTI average settlement.
 * @param {number} timeRemainingSec
 * @param {{ windowSec?: number, observedPrints?: number }} [options]
 */
function effectiveTau(timeRemainingSec, options = {}) {
  const windowSec = options.windowSec ?? 60;
  const observedPrints = options.observedPrints ?? 0;
  if (timeRemainingSec <= 0) return 0;
  if (timeRemainingSec > windowSec) return timeRemainingSec;

  const N = windowSec;
  const locked = Math.min(observedPrints, N);
  const remaining = Math.max(0, N - locked);
  if (remaining === 0) return 0;
  // Continuous-time average of Brownian motion over the remaining window
  // has variance ~ sigma^2 * (remaining/3). Scale by (remaining/N)^2 when
  // some prints are already locked into the N-sample settlement average.
  const weight = remaining / N;
  return weight * weight * (remaining / 3);
}

/**
 * Calibrate per-sample (≈per-second) log-return volatility.
 * SIGMA_FLOOR defaults to 1e-4 ≈ realistic BTC 1s vol lower bound.
 * Pass horizonSec > 0 to return horizon-scaled sigma = perSec * sqrt(horizonSec).
 */
function calibrateSigma(returns, floor = 1e-4, horizonSec = 0) {
  let perSec = floor;
  if (Array.isArray(returns) && returns.length >= 2) {
    const finite = returns.filter((r) => Number.isFinite(r));
    if (finite.length >= 2) {
      const mean = finite.reduce((s, v) => s + v, 0) / finite.length;
      const variance = finite.reduce((s, v) => s + (v - mean) ** 2, 0) / finite.length;
      perSec = Math.max(floor, Math.sqrt(Math.max(0, variance)));
    }
  }
  if (horizonSec > 0) return perSec * Math.sqrt(horizonSec);
  return perSec;
}

/**
 * Shrink model fair value toward a liquid Kalshi mid.
 *
 * bookMidWeight = weight on Kalshi mid (default 0.65 → 35% model / 65% mid).
 * Caps |fair - mid| at maxDev (default 6¢) unless spot has clearly moved
 * through floor_strike (deep ITM/OTM), in which case the clamp is skipped.
 *
 * `blend` is accepted as an alias for bookMidWeight (legacy callers).
 */
function shrinkFairToKalshiMid(modelProb, kalshiMid, {
  spot = null,
  floorStrike = null,
  maxDev = 0.06,
  bookMidWeight = undefined,
  blend = undefined,
} = {}) {
  if (!Number.isFinite(modelProb)) return 0.5;
  if (!Number.isFinite(kalshiMid)) {
    return Math.max(0.001, Math.min(0.999, modelProb));
  }
  const midW = Number.isFinite(bookMidWeight) ? bookMidWeight
    : (Number.isFinite(blend) ? blend : 0.65);
  const w = Math.max(0, Math.min(1, midW));
  let blended = (1 - w) * modelProb + w * kalshiMid;
  const deepThrough = Number.isFinite(spot) && Number.isFinite(floorStrike) && floorStrike > 0
    && Math.abs(spot - floorStrike) / floorStrike >= 0.001; // ~$87 on $87k BTC
  if (!deepThrough && Number.isFinite(maxDev) && maxDev >= 0) {
    blended = Math.min(kalshiMid + maxDev, Math.max(kalshiMid - maxDev, blended));
  }
  return Math.max(0.001, Math.min(0.999, blended));
}

/**
 * Fair probability BTC settlement finishes above floor_strike (YES).
 *
 * @param {number} sigma Horizon-scaled log-return vol over totalDurationSec
 *   (i.e. per-second vol × √T). Remaining vol = sigma × √(τ_eff / T).
 */
function fairProbUp({
  spot,
  floorStrike,
  sigma,
  timeRemainingSec,
  observedBrtiPrints = 0,
  averagingWindowSec = 60,
  totalDurationSec = 900,
}) {
  if (!(spot > 0 && floorStrike > 0 && sigma > 0 && totalDurationSec > 0)) return 0.5;
  if (timeRemainingSec <= 0) {
    return spot >= floorStrike ? 1 : 0;
  }

  const move = (spot - floorStrike) / floorStrike;
  const tauEff = effectiveTau(timeRemainingSec, {
    windowSec: averagingWindowSec,
    observedPrints: observedBrtiPrints,
  });
  const remainingSigma = sigma * Math.sqrt(Math.max(1e-12, tauEff / totalDurationSec));
  if (remainingSigma < 1e-10) {
    return move >= 0 ? 0.99 : 0.01;
  }
  return Math.max(0.001, Math.min(0.999, normalCDF(move / remainingSigma)));
}

/**
 * Rolling store of BRTI second prints for settlement-window averaging.
 */
class BrtiWindow {
  constructor(maxHistorySec = 120) {
    this.maxHistorySec = maxHistorySec;
    /** @type {{ ts: number, price: number }[]} */
    this.prints = [];
  }

  push(ts, price) {
    const t = Number(ts);
    const p = Number(price);
    if (!Number.isFinite(t) || !Number.isFinite(p) || p <= 0) return;
    this.prints.push({ ts: t, price: p });
    const cutoff = t - this.maxHistorySec * 1000;
    while (this.prints.length > 0 && this.prints[0].ts < cutoff) {
      this.prints.shift();
    }
  }

  getPrintsInWindow(endTs, windowSec = 60) {
    const end = Number(endTs);
    const start = end - windowSec * 1000;
    if (!Number.isFinite(end)) return [];
    return this.prints.filter((row) => row.ts > start && row.ts <= end);
  }

  count(endTs, windowSec = 60) {
    return this.getPrintsInWindow(endTs, windowSec).length;
  }

  average(endTs, windowSec = 60) {
    const rows = this.getPrintsInWindow(endTs, windowSec);
    if (rows.length === 0) return null;
    const sum = rows.reduce((s, r) => s + r.price, 0);
    return sum / rows.length;
  }

  /** Yes settles if average of last windowSec prints before close >= floorStrike. */
  settleYes(closeTs, floorStrike, windowSec = 60) {
    const avg = this.average(closeTs, windowSec);
    if (avg === null || !Number.isFinite(floorStrike)) return null;
    return avg >= floorStrike;
  }
}

module.exports = {
  normalCDF,
  effectiveTau,
  calibrateSigma,
  shrinkFairToKalshiMid,
  fairProbUp,
  BrtiWindow,
};