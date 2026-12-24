'use strict';

class ToxicFlowGuard {
  constructor({ sigmaThreshold = 2.5, lookbackSec = 30 } = {}) {
    this.sigmaThreshold = sigmaThreshold;
    this.lookbackSec = lookbackSec;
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
}

module.exports = { ToxicFlowGuard };