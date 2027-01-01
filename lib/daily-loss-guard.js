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

/**
 * UTC ms of the next risk-day boundary after `ts` in `timeZone`.
 * Used as pausedUntil while a daily stop is active.
 */
function nextRiskDayStartMs(ts = Date.now(), timeZone = DEFAULT_TZ) {
  const day = riskDayKey(ts, timeZone);
  let lo = Number(ts) || Date.now();
  let hi = lo + 36 * 3600 * 1000;
  while (riskDayKey(hi, timeZone) === day) hi += 12 * 3600 * 1000;
  while (hi - lo > 250) {
    const mid = Math.floor((lo + hi) / 2);
    if (riskDayKey(mid, timeZone) === day) lo = mid;
    else hi = mid;
  }
  return hi;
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
    /** Day key for which HARD STOP was logged / flatten completed */
    this.hardStopLoggedDay = null;
    this.flattenDoneDay = null;
    /**
     * True when pause was restored from DB and flatten/HARD STOP may still
     * need to run if open inventory exists after ledger restore.
     */
    this.restoredTrip = false;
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
    if (check.tripped || row.halted || row.halt_reason === 'daily_loss_stop') {
      this.quotesPausedUntilDay = day;
      this.lastTrip = {
        ...check,
        day,
        // Persist only trip_at — never fall back to row update time
        at: row.trip_at != null ? Number(row.trip_at) : null,
        halted: Boolean(row.halted),
        haltReason: row.halt_reason || check.reason || 'daily_loss_stop',
        restored: true,
      };
      this.flattenRequested = true;
      // Do NOT mark flatten/HARD STOP done: open inventory abandoned across
      // restart must still be flattened, and we re-log HARD STOP (restored).
      this.restoredTrip = true;
      this.flattenDoneDay = null;
      this.hardStopLoggedDay = null;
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
    const alreadyPaused = this.quotesPausedUntilDay === day;
    let row = this.tradingStore
      ? this.tradingStore.getDailyRisk(day)
      : {
        day_utc: day,
        realized_pnl: 0,
        peak_equity: 0,
        halted: 0,
        halt_reason: null,
        trip_at: null,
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
      this.lastTrip = { ...check, day, label: this.label, at: row.trip_at || now };
      row.halt_reason = row.halt_reason || 'daily_loss_stop';
      row.halted = 1;
      if (!row.trip_at) row.trip_at = now;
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
      shouldFlatten: this.flattenRequested && this.flattenDoneDay !== day,
      newlyTripped: check.tripped && !alreadyPaused,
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
        shouldFlatten: this.flattenRequested && this.flattenDoneDay !== day,
        reason: 'daily_loss_stop',
        day,
        paused: true,
        newlyTripped: false,
        pausedUntil: nextRiskDayStartMs(now, this.timeZone),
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
        row.halted = 1;
        if (!row.trip_at) row.trip_at = now;
        this.tradingStore.saveDailyRisk(row);
      } else if (this._mem) {
        const row = this._mem.get(day) || { day_utc: day, realized_pnl: realized };
        row.halt_reason = 'daily_loss_stop';
        row.halted = 1;
        row.trip_at = row.trip_at || now;
        this._mem.set(day, row);
      }
    }

    return {
      ...check,
      day,
      paused: this.isPaused(now),
      newlyTripped: Boolean(check.tripped),
      shouldFlatten: check.tripped && this.flattenDoneDay !== day,
      pausedUntil: this.isPaused(now) ? nextRiskDayStartMs(now, this.timeZone) : null,
      label: this.label,
    };
  }

  clearFlattenRequest() {
    this.flattenRequested = false;
  }

  markFlattenDone(day = this.riskDay()) {
    this.flattenDoneDay = day;
    this.flattenRequested = false;
    this.restoredTrip = false;
  }

  markHardStopLogged(day = this.riskDay()) {
    this.hardStopLoggedDay = day;
  }

  clearRestoredTrip() {
    this.restoredTrip = false;
  }

  shouldLogHardStop(day = this.riskDay()) {
    return this.hardStopLoggedDay !== day;
  }

  getStatus({ unrealizedPnL = 0, now = Date.now() } = {}) {
    const ev = this.evaluate({ unrealizedPnL, now });
    const paused = this.isPaused(now) || ev.tripped;
    return {
      label: this.label,
      timeZone: this.timeZone,
      day: ev.day,
      dailyLossLimit: this.dailyLossLimit,
      realizedPnL: ev.realizedPnL,
      unrealizedPnL: ev.unrealizedPnL,
      totalPnL: ev.totalPnL,
      quotesPaused: paused,
      flattenRequested: this.flattenRequested && this.flattenDoneDay !== ev.day,
      tripped: paused,
      reason: paused ? 'daily_loss_stop' : null,
      lastTrip: this.lastTrip,
      tripAt: this.lastTrip?.at || null,
      pausedUntil: paused ? nextRiskDayStartMs(now, this.timeZone) : null,
    };
  }
}

module.exports = {
  DailyLossGuard,
  riskDayKey,
  nextRiskDayStartMs,
  evaluateDailyStop,
  DEFAULT_DAILY_LOSS_LIMIT,
  DEFAULT_TZ,
};
