/**
 * ProbabilityModel — floor_strike + BRTI 60s averaging effective tau.
 */

const BaseSkill = require('../../core/base-skill');
const {
  fairProbUp,
  effectiveTau,
  calibrateSigma,
  normalCDF,
} = require('../../../lib/brti-settlement');

class ProbabilityModel extends BaseSkill {
  constructor() {
    super({
      name: 'probability-model',
      description: 'BRTI/floor_strike fair value with 60s averaging tau_eff',
      domain: 'analysis',
      capabilities: ['calculate-probability', 'kelly-size', 'fair-prob-up'],
      dependencies: ['binance-price-feed', 'state-manager', 'kalshi-market-data'],
    });
    this.volFloor = 1e-4;
  }

  async initialize(context) {
    await super.initialize(context);
    this.volFloor = context.config.SIGMA_FLOOR || 1e-4;
  }

  async handleTask(task) {
    switch (task.action) {
      case 'calculate-probability': {
        const {
          currentPrice, openPrice, timeRemainingMs, totalDurationMs, observedBrtiPrints,
        } = task.params || {};
        const binanceFeed = this.context.registry.get('binance-price-feed').getFeed();
        return this.calculateImpliedProbability(
          currentPrice, openPrice, timeRemainingMs, totalDurationMs, binanceFeed, observedBrtiPrints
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
  }) {
    const binanceFeed = this.context.registry.get('binance-price-feed')?.getFeed();
    const returns = binanceFeed?.priceHistory
      ? this._returnsFromHistory(binanceFeed.priceHistory, totalDurationSec)
      : [];
    const sig = sigma || calibrateSigma(returns, this.volFloor);
    const probUp = fairProbUp({
      spot,
      floorStrike,
      sigma: sig,
      timeRemainingSec,
      observedBrtiPrints,
      totalDurationSec,
    });
    const tauEff = effectiveTau(timeRemainingSec, { observedPrints: observedBrtiPrints });
    return {
      probUp,
      probDown: 1 - probUp,
      sigma: sig,
      tauEff,
      move: floorStrike > 0 ? (spot - floorStrike) / floorStrike : 0,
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

  calculateImpliedProbability(
    currentPrice, openPrice, timeRemainingMs, totalDurationMs, binanceFeed, observedBrtiPrints = 0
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
    // Scale per-sample returns to a contract-horizon sigma roughly: use getRecentVolatility when available
    let sigma = binanceFeed?.getRecentVolatility
      ? binanceFeed.getRecentVolatility(totalDurationSec)
      : calibrateSigma(returns, this.volFloor);
    sigma = Math.max(this.volFloor, sigma);

    const result = fairProbUp({
      spot: currentPrice,
      floorStrike: openPrice,
      sigma,
      timeRemainingSec,
      observedBrtiPrints: observed || 0,
      totalDurationSec,
    });

    const move = (currentPrice - openPrice) / openPrice;
    const tauEff = effectiveTau(timeRemainingSec, { observedPrints: observed || 0 });
    const remainingSigma = sigma * Math.sqrt(Math.max(1e-12, tauEff / totalDurationSec));

    return {
      probUp: result,
      probDown: 1 - result,
      move,
      movePct: move * 100,
      z: remainingSigma > 0 ? move / remainingSigma : 0,
      sigma,
      remainingSigma,
      tauEff,
      reference: 'floor_strike_or_open',
    };
  }

  kellySize(probability, executablePrice, feePerContract = 0, kellyFraction = 0.08) {
    const { kellyBankrollFraction } = require('../../../lib/kalshi-economics');
    return kellyBankrollFraction(probability, executablePrice, feePerContract, kellyFraction);
  }
}

module.exports = ProbabilityModel;
