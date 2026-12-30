'use strict';

/**
 * Regime-adaptive half-spread and max inventory from realized vol, momentum,
 * and time-to-close. Default OFF.
 *
 * Env / backtest keys:
 *   REGIME_ADAPTIVE / --regime-adaptive
 *   REGIME_MIN_HALF_SPREAD / --regime-min-half-spread (default 0.025)
 *   REGIME_MAX_HALF_SPREAD / --regime-max-half-spread (default 0.035)
 *   REGIME_MIN_MAX_INVENTORY / --regime-min-max-inventory (default 5)
 *   REGIME_VOL_REF_BPS / --regime-vol-ref-bps (default 8)
 *   REGIME_MOMENTUM_REF_BPS / --regime-momentum-ref-bps (default 10)
 */

const { parseEnabled } = require('./momentum-filter');

const DEFAULT_MIN_HALF = 0.025;
const DEFAULT_MAX_HALF = 0.035;
const DEFAULT_MIN_MAX_INV = 5;
const DEFAULT_VOL_REF_BPS = 8;
const DEFAULT_MOM_REF_BPS = 10;

/**
 * @returns {{
 *   active: boolean,
 *   halfSpread: number,
 *   maxInventory: number,
 *   volScale: number,
 *   momScale: number,
 *   timeScale: number,
 * }}
 */
function adaptiveQuoteParams({
  enabled = false,
  realizedVolBps = 0,
  spotReturnBps = 0,
  secondsUntilClose = null,
  baseHalfSpread = DEFAULT_MIN_HALF,
  minHalfSpread = DEFAULT_MIN_HALF,
  maxHalfSpread = DEFAULT_MAX_HALF,
  baseMaxInventory = 15,
  minMaxInventory = DEFAULT_MIN_MAX_INV,
  volRefBps = DEFAULT_VOL_REF_BPS,
  momentumRefBps = DEFAULT_MOM_REF_BPS,
  exitUrgencyStartSec = 180,
  flattenSecs = 90,
} = {}) {
  const baseHalf = Number.isFinite(baseHalfSpread) && baseHalfSpread > 0
    ? baseHalfSpread
    : DEFAULT_MIN_HALF;
  const baseInv = Number.isFinite(baseMaxInventory) && baseMaxInventory > 0
    ? baseMaxInventory
    : 15;

  if (!parseEnabled(enabled)) {
    return {
      active: false,
      halfSpread: baseHalf,
      maxInventory: baseInv,
      volScale: 1,
      momScale: 1,
      timeScale: 1,
    };
  }

  const vol = Math.max(0, Number(realizedVolBps) || 0);
  const mom = Math.abs(Number(spotReturnBps) || 0);
  const volRef = Math.max(1e-6, Number(volRefBps) || DEFAULT_VOL_REF_BPS);
  const momRef = Math.max(1e-6, Number(momentumRefBps) || DEFAULT_MOM_REF_BPS);
  const volScale = 1 + vol / volRef;
  const momScale = 1 + (mom / momRef) * 0.5;
  const stress = Math.max(volScale, momScale);

  const minHalf = Math.max(0.001, Number(minHalfSpread) || DEFAULT_MIN_HALF);
  const maxHalf = Math.max(minHalf, Number(maxHalfSpread) || DEFAULT_MAX_HALF);
  let half = baseHalf * stress;
  half = Math.min(maxHalf, Math.max(minHalf, half));

  const minInv = Math.max(1, Math.floor(Number(minMaxInventory) || DEFAULT_MIN_MAX_INV));
  let inv = baseInv / Math.sqrt(Math.max(1, stress));
  inv = Math.round(inv);

  let timeScale = 1;
  const secs = Number(secondsUntilClose);
  const exitStart = Math.max(0, Number(exitUrgencyStartSec) || 0);
  const flatten = Math.max(0, Number(flattenSecs) || 0);
  if (Number.isFinite(secs)) {
    if (secs <= flatten) {
      timeScale = 0;
      inv = 0;
    } else if (exitStart > flatten && secs < exitStart) {
      timeScale = (secs - flatten) / Math.max(1e-9, exitStart - flatten);
      inv = Math.floor(inv * Math.max(0, Math.min(1, timeScale)));
    }
  }

  if (inv > 0) {
    inv = Math.max(minInv, Math.min(baseInv, inv));
  }

  return {
    active: true,
    halfSpread: half,
    maxInventory: inv,
    volScale,
    momScale,
    timeScale,
  };
}

module.exports = {
  adaptiveQuoteParams,
  DEFAULT_MIN_HALF,
  DEFAULT_MAX_HALF,
  DEFAULT_MIN_MAX_INV,
  DEFAULT_VOL_REF_BPS,
  DEFAULT_MOM_REF_BPS,
};
