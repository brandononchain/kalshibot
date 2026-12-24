'use strict';

class ToxicFlowGuard {
  constructor({
    sigmaThreshold = 2.5,
    lookbackSec = 30,
    momentumLookbackMs = 4000,
  } = {}) {
    this.sigmaThreshold = sigmaThreshold;
    this.lookbackSec = lookbackSec;
    this.momentumLookbackMs = momentumLookbackMs;
    /** @type {{ ts: number, price: number }[]} */
    this.spots = [];
    /** @type {{ ts: number, ret: number }[]} */
    this.returns = [];
    this._lastJump = null;
    this._sigma = null;
  }

  updateSpot(ts, price) {
    const t = Number(ts);
    const p = Number(price);
    if (!Number.isFinite(t) || !Number.isFinite(p) || p <= 0) return;

    if (this.spots.length > 0) {
      const prev = this.spots[this.spots.length - 1];
      const dt = t - prev.ts;
      if (dt > 0 && dt <= 1500) {
        const ret = Math.log(p / prev.price);
        if (Number.isFinite(ret)) {
          this.returns.push({ ts: t, ret });
          this._recalcSigma(t);
          const sigma = this._sigma;
          if (sigma && sigma > 0) {
            const z = ret / sigma;
            if (Math.abs(z) >= this.sigmaThreshold) {
              this._lastJump = { ret, z, ts: t };
            }
          }
        }
      }
    }

    this.spots.push({ ts: t, price: p });
    this._trim(t);
  }

  _trim(nowTs) {
    const cutoff = nowTs - this.lookbackSec * 1000;
    while (this.spots.length > 0 && this.spots[0].ts < cutoff) {
      this.spots.shift();
    }
    while (this.returns.length > 0 && this.returns[0].ts < cutoff) {
      this.returns.shift();
    }
  }

  _recalcSigma(nowTs) {
    this._trim(nowTs);
    if (this.returns.length < 3) {
      this._sigma = null;
      return;
    }
    const values = this.returns.map((r) => r.ret);
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    this._sigma = Math.sqrt(Math.max(variance, 1e-12));
  }

  shouldCancel({ sigma, threshold } = {}) {
    const thresh = threshold ?? this.sigmaThreshold;
    const sig = sigma ?? this._sigma;
    if (!this.returns.length || !(sig && sig > 0)) return false;
    const last = this.returns[this.returns.length - 1];
    return Math.abs(last.ret) >= thresh * sig;
  }

  lastJump() {
    return this._lastJump ? { ...this._lastJump } : null;
  }

  getSigma() {
    return this._sigma;
  }

  /**
   * Short-horizon log return in basis points over `lookbackMs`.
   * Positive = upward spot move.
   */
  spotReturnBps(lookbackMs = this.momentumLookbackMs, nowTs = Date.now()) {
    const lb = Math.max(500, Number(lookbackMs) || this.momentumLookbackMs);
    if (this.spots.length < 2) return 0;
    const latest = this.spots[this.spots.length - 1];
    const targetTs = (Number.isFinite(nowTs) ? nowTs : latest.ts) - lb;
    let earlier = this.spots[0];
    for (let i = this.spots.length - 2; i >= 0; i -= 1) {
      if (this.spots[i].ts <= targetTs) {
        earlier = this.spots[i];
        break;
      }
      earlier = this.spots[i];
    }
    if (!(earlier.price > 0) || !(latest.price > 0)) return 0;
    if (latest.ts <= earlier.ts) return 0;
    const ret = Math.log(latest.price / earlier.price);
    if (!Number.isFinite(ret)) return 0;
    return ret * 1e4;
  }

  /**
   * Realized short-horizon vol in bps (std of log returns over lookback).
   */
  realizedVolBps(lookbackMs = this.momentumLookbackMs, nowTs = Date.now()) {
    const lb = Math.max(500, Number(lookbackMs) || this.momentumLookbackMs);
    const cutoff = (Number.isFinite(nowTs) ? nowTs : Date.now()) - lb;
    const rets = this.returns.filter((r) => r.ts >= cutoff).map((r) => r.ret);
    if (rets.length < 3) return 0;
    const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
    const variance = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length;
    return Math.sqrt(Math.max(variance, 0)) * 1e4;
  }

  /**
   * Directional toxic-flow shield from spot momentum + Polymarket lead-lag.
   * @returns {{ direction: 'up'|'down'|null, spotReturnBps: number, leadLagDelta: number|null, suppressBid: boolean, suppressAsk: boolean }}
   */
  directionalShield({
    leadLagDelta = null,
    toxicMomentumBps = 6,
    toxicPolyDelta = 0.03,
    lookbackMs = this.momentumLookbackMs,
    nowTs = Date.now(),
  } = {}) {
    const spotBps = this.spotReturnBps(lookbackMs, nowTs);
    const poly = Number.isFinite(leadLagDelta) ? Number(leadLagDelta) : null;
    const momThresh = Math.max(0, Number(toxicMomentumBps) || 0);
    const polyThresh = Math.max(0, Number(toxicPolyDelta) || 0);

    const down = (momThresh > 0 && spotBps <= -momThresh)
      || (poly != null && polyThresh > 0 && poly <= -polyThresh);
    const up = (momThresh > 0 && spotBps >= momThresh)
      || (poly != null && polyThresh > 0 && poly >= polyThresh);

    let direction = null;
    if (down && !up) direction = 'down';
    else if (up && !down) direction = 'up';
    else if (down && up) {
      // Conflicting signals: prefer the larger absolute spot move
      direction = Math.abs(spotBps) >= momThresh ? (spotBps < 0 ? 'down' : 'up') : null;
    }

    return {
      direction,
      spotReturnBps: spotBps,
      leadLagDelta: poly,
      suppressBid: direction === 'down',
      suppressAsk: direction === 'up',
    };
  }
}

module.exports = { ToxicFlowGuard };
