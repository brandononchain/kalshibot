/**
 * ProbabilityModel — floor_strike + BRTI 60s averaging effective tau.
 *
 * Fair value is anchored to BRTI/spot vs floor_strike with horizon-scaled
 * sigma (per-second vol × √T). Polymarket US is NOT averaged into fair value;
 * it only contributes a bounded lead-lag micro-adjustment. Liquid Kalshi mid
 * is used for shrinkage/sanity so fair never runs ±30¢ away unless spot has
 * clearly moved through the strike.
 */

const BaseSkill = require('../../core/base-skill');
const {
  fairProbUp,
  effectiveTau,
  calibrateSigma,
  shrinkFairToKalshiMid,
  normalCDF,
} = require('../../../lib/brti-settlement');

const MAX_POLY_LEADLAG_ADJ = 0.03;
const DEFAULT_BOOK_MID_WEIGHT = 0.65;
const DEFAULT_MAX_FAIR_MID_DEV = 0.06;
const DEFAULT_POLY_LEAD_WEIGHT = 0.5;
/** @deprecated use DEFAULT_MAX_FAIR_MID_DEV — kept for older imports */
const KALSHI_MID_MAX_DEV = DEFAULT_MAX_FAIR_MID_DEV;

class ProbabilityModel extends BaseSkill {
  constructor() {
    super({
      name: 'probability-model',
      description: 'BRTI/floor_strike fair value with 60s averaging tau_eff',
      domain: 'analysis',
      capabilities: ['calculate-probability', 'kelly-size', 'fair-prob-up'],
      dependencies: ['binance-price-feed', 'state-manager', 'kalshi-market-data'],
    });
    this.volFloor = 1e-4; // per-second log-return floor
    this.bookMidWeight = DEFAULT_BOOK_MID_WEIGHT;
    this.maxFairMidDev = DEFAULT_MAX_FAIR_MID_DEV;
    this.polyLeadWeight = DEFAULT_POLY_LEAD_WEIGHT;
    this.maxPolyLeadLagAdj = MAX_POLY_LEADLAG_ADJ;
  }

  async initialize(context) {
    await super.initialize(context);
    this.volFloor = context.config.SIGMA_FLOOR || 1e-4;
    const midW = Number(context.config.BOOK_MID_WEIGHT);
    this.bookMidWeight = Number.isFinite(midW) ? midW : DEFAULT_BOOK_MID_WEIGHT;
    const maxDev = Number(context.config.MAX_FAIR_MID_DEV);
    this.maxFairMidDev = Number.isFinite(maxDev) ? maxDev : DEFAULT_MAX_FAIR_MID_DEV;
    const polyW = Number(context.config.POLY_LEAD_WEIGHT);
    this.polyLeadWeight = Number.isFinite(polyW) ? polyW : DEFAULT_POLY_LEAD_WEIGHT;
  }

  async handleTask(task) {
    switch (task.action) {
      case 'calculate-probability': {
        const {
          currentPrice, openPrice, timeRemainingMs, totalDurationMs, observedBrtiPrints,
          kalshiMid, polymarketLeadLag,
        } = task.params || {};
        const binanceFeed = this.context.registry.get('binance-price-feed').getFeed();
        return this.calculateImpliedProbability(
          currentPrice, openPrice, timeRemainingMs, totalDurationMs, binanceFeed,
          observedBrtiPrints, { kalshiMid, polymarketLeadLag }
        );
      }

      case 'fair-prob-up': {
        return this.fairValue(task.params || {});
      }

      case 'kelly-size': {
        const { probability, price, feePerContract = 0 } = task.params || {};
        const kellyFraction = this.context.config.KELLY_FRACTION ?? 0.08;
        return { size: this.kellySize(probability, price, feePerContract, kellyFraction) };
      }

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  normalCDF(x) {
    return normalCDF(x);
  }

  fairValue({
    spot, floorStrike, timeRemainingSec, totalDurationSec = 900, observedBrtiPrints = 0, sigma,
    kalshiMid = null, polymarketLeadLag = null,
  }) {
    const binanceFeed = this.context.registry.get('binance-price-feed')?.getFeed();
    const returns = binanceFeed?.priceHistory
      ? this._returnsFromHistory(binanceFeed.priceHistory, totalDurationSec)
      : [];
    const sig = sigma || this._horizonSigma(returns, totalDurationSec, binanceFeed);
    const rawProb = fairProbUp({
      spot,
      floorStrike,
      sigma: sig,
      timeRemainingSec,
      observedBrtiPrints,
      totalDurationSec,
    });
    const adjusted = this._applyAnchors(rawProb, {
      spot, floorStrike, kalshiMid, polymarketLeadLag,
    });
    const tauEff = effectiveTau(timeRemainingSec, { observedPrints: observedBrtiPrints });
    return {
      probUp: adjusted.probUp,
      probDown: 1 - adjusted.probUp,
      rawProbUp: rawProb,
      sigma: sig,
      tauEff,
      move: floorStrike > 0 ? (spot - floorStrike) / floorStrike : 0,
      kalshiShrink: adjusted.kalshiShrink,
      polyLeadLagAdj: adjusted.polyLeadLagAdj,
    };
  }

  _returnsFromHistory(history, windowSec) {
    const cutoff = Date.now() - windowSec * 1000;
    const rows = (history || []).filter((h) => (h.timestamp || h.ts) >= cutoff);
    const rets = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1].price;
      const b = rows[i].price;
      if (a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    return rets;
  }

  /**
   * Horizon-scaled sigma over totalDurationSec.
   * getRecentVolatility already returns horizon vol; calibrateSigma returns
   * per-sample (≈per-second) and must be × √T. SIGMA_FLOOR is per-second.
   */
  _horizonSigma(returns, totalDurationSec, binanceFeed) {
    const T = Math.max(1, totalDurationSec || 900);
    const minHorizon = this.volFloor * Math.sqrt(T);
    let sigma = null;
    if (binanceFeed?.getRecentVolatility) {
      sigma = binanceFeed.getRecentVolatility(T);
    }
    if (!Number.isFinite(sigma) || sigma <= 0) {
      sigma = calibrateSigma(returns, this.volFloor, T);
    }
    return Math.max(minHorizon, sigma);
  }

  _applyAnchors(rawProb, { spot, floorStrike, kalshiMid, polymarketLeadLag }) {
    // Blend calibrated fair with Kalshi book mid, then apply bounded poly lead-lag.
    const midAnchored = shrinkFairToKalshiMid(rawProb, kalshiMid, {
      spot,
      floorStrike,
      maxDev: this.maxFairMidDev ?? DEFAULT_MAX_FAIR_MID_DEV,
      bookMidWeight: this.bookMidWeight ?? DEFAULT_BOOK_MID_WEIGHT,
    });
    let polyLeadLagAdj = 0;
    if (Number.isFinite(polymarketLeadLag)) {
      const w = this.polyLeadWeight ?? DEFAULT_POLY_LEAD_WEIGHT;
      const cap = this.maxPolyLeadLagAdj ?? MAX_POLY_LEADLAG_ADJ;
      polyLeadLagAdj = Math.max(-cap, Math.min(cap, w * polymarketLeadLag));
    }
    const probUp = Math.max(0.001, Math.min(0.999, midAnchored + polyLeadLagAdj));
    return {
      probUp,
      kalshiShrink: Number.isFinite(kalshiMid) ? midAnchored - rawProb : 0,
      polyLeadLagAdj,
    };
  }

  calculateImpliedProbability(
    currentPrice, openPrice, timeRemainingMs, totalDurationMs, binanceFeed,
    observedBrtiPrints = 0,
    anchors = {}
  ) {
    if (!currentPrice || !openPrice || openPrice === 0) {
      return { probUp: 0.5, probDown: 0.5 };
    }

    // Prefer BRTI window observed prints when inside final minute
    let observed = observedBrtiPrints;
    if (observed == null) {
      const kalshi = this.context?.registry?.get('kalshi-market-data');
      const window = kalshi?.getBrtiWindow?.();
      if (window && timeRemainingMs <= 60000) {
        observed = window.count(Date.now() + timeRemainingMs, 60);
      } else {
        observed = 0;
      }
    }

    const totalDurationSec = totalDurationMs / 1000;
    const timeRemainingSec = Math.max(0, timeRemainingMs / 1000);
    const returns = this._returnsFromHistory(binanceFeed?.priceHistory || [], totalDurationSec);
    const sigma = this._horizonSigma(returns, totalDurationSec, binanceFeed);

    const rawProb = fairProbUp({
      spot: currentPrice,
      floorStrike: openPrice,
      sigma,
      timeRemainingSec,
      observedBrtiPrints: observed || 0,
      totalDurationSec,
    });

    const { kalshiMid = null, polymarketLeadLag = null } = anchors || {};
    const adjusted = this._applyAnchors(rawProb, {
      spot: currentPrice,
      floorStrike: openPrice,
      kalshiMid,
      polymarketLeadLag,
    });

    const move = (currentPrice - openPrice) / openPrice;
    const tauEff = effectiveTau(timeRemainingSec, { observedPrints: observed || 0 });
    const remainingSigma = sigma * Math.sqrt(Math.max(1e-12, tauEff / totalDurationSec));

    return {
      probUp: adjusted.probUp,
      probDown: 1 - adjusted.probUp,
      rawProbUp: rawProb,
      move,
      movePct: move * 100,
      z: remainingSigma > 0 ? move / remainingSigma : 0,
      sigma,
      remainingSigma,
      tauEff,
      kalshiShrink: adjusted.kalshiShrink,
      polyLeadLagAdj: adjusted.polyLeadLagAdj,
      reference: 'floor_strike_or_open',
    };
  }

  kellySize(probability, executablePrice, feePerContract = 0, kellyFraction = 0.08) {
    const { kellyBankrollFraction } = require('../../../lib/kalshi-economics');
    return kellyBankrollFraction(probability, executablePrice, feePerContract, kellyFraction);
  }
}

module.exports = ProbabilityModel;
module.exports.MAX_POLY_LEADLAG_ADJ = MAX_POLY_LEADLAG_ADJ;
module.exports.KALSHI_MID_MAX_DEV = KALSHI_MID_MAX_DEV;
module.exports.DEFAULT_BOOK_MID_WEIGHT = DEFAULT_BOOK_MID_WEIGHT;
module.exports.DEFAULT_MAX_FAIR_MID_DEV = DEFAULT_MAX_FAIR_MID_DEV;
module.exports.DEFAULT_POLY_LEAD_WEIGHT = DEFAULT_POLY_LEAD_WEIGHT;
