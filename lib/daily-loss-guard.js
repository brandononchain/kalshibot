'use strict';

/**
 * Per-ledger daily loss tracking + hard stop evaluation.
 *
 * Used by the primary RiskManager and by each shadow MakerQuoter (own store).
 * Day key is timezone-aware (default UTC; pilot docs recommend America/Chicago).
 */

const DEFAULT_DAILY_LOSS_LIMIT = 24;
const DEFAULT_TZ = 'UTC';

/**
 * Calendar day key in `timeZone` (IANA), e.g. "2026-12-30".
 */
function riskDayKey(ts = Date.now(), timeZone = DEFAULT_TZ) {
  const tz = timeZone || DEFAULT_TZ;
  try {
    // en-CA → YYYY-MM-DD
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ts));
  } catch (_) {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

function evaluateDailyStop({
  realizedPnL = 0,
  unrealizedPnL = 0,
  dailyLossLimit = DEFAULT_DAILY_LOSS_LIMIT,
} = {}) {
  const realized = Number(realizedPnL) || 0;
  const unrealized = Number(unrealizedPnL) || 0;
  const limit = Math.max(0, Number(dailyLossLimit) || 0);
  const total = realized + unrealized;
  const tripped = limit > 0 && total <= -limit;
  return {
    ok: !tripped,
    tripped,
    shouldCancel: tripped,
    shouldFlatten: tripped,
    reason: tripped ? 'daily_loss_stop' : null,
    realizedPnL: realized,
    unrealizedPnL: unrealized,
    totalPnL: total,
    dailyLossLimit: limit,
  };
}

class DailyLossGuard {
  constructor({
    tradingStore = null,
    dailyLossLimit = DEFAULT_DAILY_LOSS_LIMIT,
    timeZone = DEFAULT_TZ,
    label = 'primary',
  } = {}) {
    this.tradingStore = tradingStore || null;
    this.dailyLossLimit = Math.max(0, Number(dailyLossLimit) || DEFAULT_DAILY_LOSS_LIMIT);
    this.timeZone = timeZone || DEFAULT_TZ;
    this.label = label || 'primary';
    /** @type {string|null} */
    this.quotesPausedUntilDay = null;
    /** @type {object|null} */
    this.lastTrip = null;
    this.flattenRequested = false;
    this._restore();
  }

  riskDay(ts = Date.now()) {
    return riskDayKey(ts, this.timeZone);
  }

  _restore() {
    if (!this.tradingStore) return;
    const day = this.riskDay();
    const row = this.tradingStore.getDailyRisk(day);
    const check = evaluateDailyStop({
      realizedPnL: row.realized_pnl || 0,
      unrealizedPnL: 0,
      dailyLossLimit: this.dailyLossLimit,
    });
    if (check.tripped || row.halted) {
      this.quotesPausedUntilDay = day;
      this.lastTrip = {
        ...check,
        day,
        halted: Boolean(row.halted),
        haltReason: row.halt_reason || check.reason,
      };
    }
  }

  isPaused(ts = Date.now()) {
    return this.quotesPausedUntilDay === this.riskDay(ts);
  }

  /**
   * Accumulate realized P&L (fills, flattens, settlements; fees already netted).
   */
  recordRealized(pnl, { peakEquityHint = 0, now = Date.now() } = {}) {
    const delta = Number(pnl) || 0;
    const day = this.riskDay(now);
    let row = this.tradingStore
      ? this.tradingStore.getDailyRisk(day)
      : {
        day_utc: day,
        realized_pnl: 0,
        peak_equity: 0,
        halted: 0,
        halt_reason: null,
      };
    // In-memory fallback when no store (tests)
    if (!this.tradingStore) {
      if (!this._mem) this._mem = new Map();
      row = this._mem.get(day) || row;
    }

    row.day_utc = day;
    row.realized_pnl = (Number(row.realized_pnl) || 0) + delta;
    row.peak_equity = Math.max(
      Number(row.peak_equity) || 0,
      Number(peakEquityHint) || 0
    );

    const check = evaluateDailyStop({
      realizedPnL: row.realized_pnl,
      unrealizedPnL: 0,
      dailyLossLimit: this.dailyLossLimit,
    });
    if (check.tripped) {
      this.quotesPausedUntilDay = day;
      this.flattenRequested = true;
      this.lastTrip = { ...check, day, label: this.label, at: now };
      row.halt_reason = row.halt_reason || 'daily_loss_stop';
    }

    if (this.tradingStore) {
      this.tradingStore.saveDailyRisk(row);
    } else if (this._mem) {
      this._mem.set(day, row);
    }

    return {
      recorded: true,
      dailyPnL: row.realized_pnl,
      day,
      tripped: check.tripped,
      shouldFlatten: this.flattenRequested,
    };
  }

  getRealized(ts = Date.now()) {
    const day = this.riskDay(ts);
    if (this.tradingStore) {
      return Number(this.tradingStore.getDailyRisk(day).realized_pnl) || 0;
    }
    return Number(this._mem?.get(day)?.realized_pnl) || 0;
  }

  /**
   * Evaluate stop using stored realized + live unrealized.
   * Pausing lasts until the next risk-day (auto-clear when day key changes).
   */
  evaluate({ unrealizedPnL = 0, now = Date.now() } = {}) {
    const day = this.riskDay(now);
    const realized = this.getRealized(now);
    const check = evaluateDailyStop({
      realizedPnL: realized,
      unrealizedPnL,
      dailyLossLimit: this.dailyLossLimit,
    });

    // Already paused today — still blocked even if MTM recovered
    if (this.isPaused(now)) {
      return {
        ...check,
        ok: false,
        tripped: true,
        shouldCancel: true,
        shouldFlatten: this.flattenRequested || check.shouldFlatten,
        reason: 'daily_loss_stop',
        day,
        paused: true,
        label: this.label,
      };
    }

    if (check.tripped) {
      this.quotesPausedUntilDay = day;
      this.flattenRequested = true;
      this.lastTrip = { ...check, day, label: this.label, at: now };
      if (this.tradingStore) {
        const row = this.tradingStore.getDailyRisk(day);
        row.realized_pnl = realized;
        row.halt_reason = 'daily_loss_stop';
        this.tradingStore.saveDailyRisk(row);
      }
    }

    return {
      ...check,
      day,
      paused: this.isPaused(now),
      label: this.label,
    };
  }

  clearFlattenRequest() {
    this.flattenRequested = false;
  }

  getStatus({ unrealizedPnL = 0, now = Date.now() } = {}) {
    const ev = this.evaluate({ unrealizedPnL, now });
    // evaluate may trip; for status read-only prefer not to mutate — but trip is idempotent
    return {
      label: this.label,
      timeZone: this.timeZone,
      day: ev.day,
      dailyLossLimit: this.dailyLossLimit,
      realizedPnL: ev.realizedPnL,
      unrealizedPnL: ev.unrealizedPnL,
      totalPnL: ev.totalPnL,
      quotesPaused: this.isPaused(now),
      flattenRequested: this.flattenRequested,
      tripped: ev.tripped || this.isPaused(now),
      reason: (ev.tripped || this.isPaused(now)) ? 'daily_loss_stop' : null,
      lastTrip: this.lastTrip,
    };
  }
}

module.exports = {
  DailyLossGuard,
  riskDayKey,
  evaluateDailyStop,
  DEFAULT_DAILY_LOSS_LIMIT,
  DEFAULT_TZ,
};
