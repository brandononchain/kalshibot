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
    equityBased = false,
  } = {}) {
    this.tradingStore = tradingStore || null;
    this.dailyLossLimit = Math.max(0, Number(dailyLossLimit) || DEFAULT_DAILY_LOSS_LIMIT);
    this.timeZone = timeZone || DEFAULT_TZ;
    this.label = label || 'primary';
    /**
     * When true (live primary), fill-based recordRealized is display-only and the
     * daily stop trips via syncEquityDailyRisk. Shadow/paper guards keep false.
     */
    this.equityBased = Boolean(equityBased);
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

  _loadRow(day) {
    let row = this.tradingStore
      ? this.tradingStore.getDailyRisk(day)
      : {
        day_utc: day,
        realized_pnl: 0,
        peak_equity: 0,
        halted: 0,
        halt_reason: null,
        trip_at: null,
        start_equity: null,
        display_realized_pnl: 0,
      };
    if (!this.tradingStore) {
      if (!this._mem) this._mem = new Map();
      row = this._mem.get(day) || row;
    }
    return row;
  }

  _persistRow(day, row) {
    if (this.tradingStore) {
      this.tradingStore.saveDailyRisk(row);
    } else if (this._mem) {
      this._mem.set(day, row);
    }
  }

  /**
   * Fill-based realized for display / metrics only when equityBased.
   * Does not trip the daily stop in equity mode.
   */
  recordRealized(pnl, { peakEquityHint = 0, now = Date.now() } = {}) {
    const delta = Number(pnl) || 0;
    const day = this.riskDay(now);
    const alreadyPaused = this.quotesPausedUntilDay === day;
    const row = this._loadRow(day);

    row.day_utc = day;
    row.display_realized_pnl = (Number(row.display_realized_pnl) || 0) + delta;
    row.peak_equity = Math.max(
      Number(row.peak_equity) || 0,
      Number(peakEquityHint) || 0
    );

    if (!this.equityBased) {
      row.realized_pnl = (Number(row.realized_pnl) || 0) + delta;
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
      this._persistRow(day, row);
      return {
        recorded: true,
        dailyPnL: row.realized_pnl,
        day,
        tripped: check.tripped,
        shouldFlatten: this.flattenRequested && this.flattenDoneDay !== day,
        newlyTripped: check.tripped && !alreadyPaused,
      };
    }

    this._persistRow(day, row);
    return {
      recorded: true,
      displayOnly: true,
      dailyPnL: Number(row.realized_pnl) || 0,
      displayPnL: row.display_realized_pnl,
      day,
      tripped: this.isPaused(now),
      shouldFlatten: this.flattenRequested && this.flattenDoneDay !== day,
      newlyTripped: false,
    };
  }

  /**
   * Persist Chicago midnight start-of-day equity (once per risk day).
   * Never overwrites an existing finite start_equity unless force=true.
   * Restarts must call with force=false so a persisted SOD is kept.
   */
  ensureStartEquity(equity, { now = Date.now(), force = false } = {}) {
    const day = this.riskDay(now);
    const row = this._loadRow(day);
    row.day_utc = day;
    const existing = Number(row.start_equity);
    if (!force && Number.isFinite(existing)) {
      return { day, startEquity: existing, set: false };
    }
    if (force || row.start_equity == null || !Number.isFinite(existing)) {
      row.start_equity = Number(equity);
      this._persistRow(day, row);
      return { day, startEquity: row.start_equity, set: true };
    }
    return { day, startEquity: existing, set: false };
  }

  getStartEquity(ts = Date.now()) {
    const day = this.riskDay(ts);
    const row = this._loadRow(day);
    const v = Number(row.start_equity);
    return Number.isFinite(v) ? v : null;
  }

  /**
   * Equity-based daily P&L: equityNow − startEquity − netDeposits.
   * Trips the daily stop when drawdown exceeds the limit.
   */
  syncEquityDailyPnL(equityNow, {
    now = Date.now(),
    netDeposits = 0,
    startEquity = null,
  } = {}) {
    const day = this.riskDay(now);
    const alreadyPaused = this.quotesPausedUntilDay === day;
    const row = this._loadRow(day);
    row.day_utc = day;

    let sod = startEquity;
    if (sod == null || !Number.isFinite(Number(sod))) {
      sod = row.start_equity;
    }
    if ((sod == null || !Number.isFinite(Number(sod))) && Number.isFinite(Number(equityNow))) {
      // First observation today — treat current equity as SOD until reconstruct runs
      sod = Number(equityNow);
      row.start_equity = sod;
    }
    sod = Number(sod);
    const equity = Number(equityNow);
    const deposits = Number(netDeposits) || 0;
    const dailyPnL = Number.isFinite(equity) && Number.isFinite(sod)
      ? equity - sod - deposits
      : Number(row.realized_pnl) || 0;

    row.realized_pnl = dailyPnL;
    row.peak_equity = Math.max(Number(row.peak_equity) || 0, Number.isFinite(equity) ? equity : 0);

    const check = evaluateDailyStop({
      realizedPnL: dailyPnL,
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

    this._persistRow(day, row);
    return {
      recorded: true,
      equityBased: true,
      dailyPnL,
      startEquity: sod,
      equityNow: equity,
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

  getDisplayRealized(ts = Date.now()) {
    const day = this.riskDay(ts);
    if (this.tradingStore) {
      return Number(this.tradingStore.getDailyRisk(day).display_realized_pnl) || 0;
    }
    return Number(this._mem?.get(day)?.display_realized_pnl) || 0;
  }

  /**
   * Evaluate stop using stored realized (+ live unrealized unless equity-based).
   * Equity mode already marks open inventory inside realized_pnl via syncEquityDailyPnL.
   * Pausing lasts until the next risk-day (auto-clear when day key changes).
   */
  evaluate({ unrealizedPnL = 0, now = Date.now() } = {}) {
    const day = this.riskDay(now);
    const realized = this.getRealized(now);
    const mtm = this.equityBased ? 0 : unrealizedPnL;
    const check = evaluateDailyStop({
      realizedPnL: realized,
      unrealizedPnL: mtm,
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
