/**
 * RiskManager Skill — production guardrails for $300 pilot / $3k scale profiles.
 */

const BaseSkill = require('../../core/base-skill');
const {
  DailyLossGuard,
  riskDayKey,
  DEFAULT_DAILY_LOSS_LIMIT,
  DEFAULT_TZ,
} = require('../../../lib/daily-loss-guard');

const PILOT_DEFAULTS = {
  MAX_POSITION_SIZE: 15,
  MAX_NET_INVENTORY: 45,
  DAILY_LOSS_LIMIT: DEFAULT_DAILY_LOSS_LIMIT,
  DRAWDOWN_PCT: 0.15,
  MAX_TOTAL_OPEN_POSITIONS: 10,
  MAX_POSITIONS_PER_CONTRACT: 1,
  STALE_FEED_MS: 15000,
  DAILY_RISK_TZ: DEFAULT_TZ,
};

class RiskManager extends BaseSkill {
  constructor() {
    super({
      name: 'risk-manager',
      description: 'Enforced risk guardrails: per-market caps, net inventory, daily loss, drawdown, stale feed',
      domain: 'trading',
      capabilities: [
        'check-risk', 'evaluate-signals', 'check-position-limits', 'check-balance',
        'check-circuit-breakers', 'record-pnl', 'is-halted', 'daily-loss-status',
      ],
      dependencies: ['state-manager', 'analytics-recorder'],
    });

    this.maxOpenPositions = PILOT_DEFAULTS.MAX_TOTAL_OPEN_POSITIONS;
    this.maxPerContract = PILOT_DEFAULTS.MAX_POSITIONS_PER_CONTRACT;
    this.maxPositionSize = PILOT_DEFAULTS.MAX_POSITION_SIZE;
    this.maxNetInventory = PILOT_DEFAULTS.MAX_NET_INVENTORY;
    this.dailyLossLimit = PILOT_DEFAULTS.DAILY_LOSS_LIMIT;
    this.drawdownPct = PILOT_DEFAULTS.DRAWDOWN_PCT;
    this.staleFeedMs = PILOT_DEFAULTS.STALE_FEED_MS;
    this.dailyRiskTz = PILOT_DEFAULTS.DAILY_RISK_TZ;
    this.halted = false;
    this.haltReason = null;
    /** @deprecated use dailyGuard.quotesPausedUntilDay */
    this.quotesPausedUntilUtcDay = null;
    this.tradingStore = null;
    /** @type {DailyLossGuard|null} */
    this.dailyGuard = null;
  }

  async initialize(context) {
    await super.initialize(context);
    const c = context.config;
    this.maxOpenPositions = c.MAX_TOTAL_OPEN_POSITIONS || PILOT_DEFAULTS.MAX_TOTAL_OPEN_POSITIONS;
    this.maxPerContract = c.MAX_POSITIONS_PER_CONTRACT || PILOT_DEFAULTS.MAX_POSITIONS_PER_CONTRACT;
    this.maxPositionSize = c.MAX_POSITION_SIZE || PILOT_DEFAULTS.MAX_POSITION_SIZE;
    this.maxNetInventory = c.MAX_NET_INVENTORY || PILOT_DEFAULTS.MAX_NET_INVENTORY;
    this.dailyLossLimit = c.DAILY_LOSS_LIMIT || PILOT_DEFAULTS.DAILY_LOSS_LIMIT;
    this.drawdownPct = c.DRAWDOWN_PCT || PILOT_DEFAULTS.DRAWDOWN_PCT;
    this.staleFeedMs = c.STALE_FEED_MS || PILOT_DEFAULTS.STALE_FEED_MS;
    this.dailyRiskTz = c.DAILY_RISK_TZ || PILOT_DEFAULTS.DAILY_RISK_TZ;
    this.tradingStore = context.tradingStore || null;
    this.dailyGuard = new DailyLossGuard({
      tradingStore: this.tradingStore,
      dailyLossLimit: this.dailyLossLimit,
      timeZone: this.dailyRiskTz,
      label: 'primary',
      equityBased: true,
    });
    this.quotesPausedUntilUtcDay = this.dailyGuard.quotesPausedUntilDay;
    this._restoreDailyState();
  }

  _utcDay(ts = Date.now()) {
    // Kept for callers; now timezone-aware via DAILY_RISK_TZ.
    return riskDayKey(ts, this.dailyRiskTz || DEFAULT_TZ);
  }

  _restoreDailyState() {
    if (!this.tradingStore) return;
    const day = this._utcDay();
    const row = this.tradingStore.getDailyRisk(day);
    if (row.halted) {
      this.halted = true;
      this.haltReason = row.halt_reason || 'restored_halt';
    }
    if (this.dailyGuard?.isPaused()) {
      this.quotesPausedUntilUtcDay = this.dailyGuard.quotesPausedUntilDay;
    } else if ((row.realized_pnl || 0) <= -this.dailyLossLimit) {
      this.quotesPausedUntilUtcDay = day;
      if (this.dailyGuard) this.dailyGuard.quotesPausedUntilDay = day;
    }
  }

  _persistDaily(state) {
    if (!this.tradingStore) return;
    const day = this._utcDay();
    const equity = (state.balance?.total || 0) + (state.stats?.unrealizedPnL || 0);
    const existing = this.tradingStore.getDailyRisk(day);
    const peak = Math.max(existing.peak_equity || 0, equity, state.startingBalance || 0);
    this.tradingStore.saveDailyRisk({
      day_utc: day,
      realized_pnl: existing.realized_pnl || 0,
      peak_equity: peak,
      halted: this.halted ? 1 : 0,
      halt_reason: this.haltReason,
      // Preserve trip_at; never substitute updated_at
      trip_at: existing.trip_at ?? this.dailyGuard?.lastTrip?.at ?? null,
    });
  }

  async handleTask(task) {
    const state = this.context.registry.get('state-manager').botState;

    switch (task.action) {
      case 'evaluate-signals': {
        const signals = task.params?.scoredSignals || task.params?.signals || [];
        const approved = [];
        for (const signal of signals) {
          const check = this._checkSignal(signal, state);
          if (check.approved) approved.push(signal);
          else {
            const db = this.context.registry.get('analytics-recorder');
            if (db) db.logBlockedSignal(signal, check.reason);
          }
        }
        return { approvedSignals: approved, rejected: signals.length - approved.length };
      }

      case 'check-risk': {
        const signal = task.params?.signal;
        if (!signal) throw new Error('signal required');
        return this._checkSignal(signal, state);
      }

      case 'check-position-limits':
        return this._getPositionLimits(state);

      case 'check-balance':
        return {
          available: state.balance.available,
          total: state.balance.total,
          reserved: state.balance.reserved,
        };

      case 'check-circuit-breakers':
        return this._checkCircuitBreakers(state, {
          extraUnrealized: Number(task.params?.extraUnrealized) || 0,
        });

      case 'record-pnl': {
        const pnl = Number(task.params?.pnl) || 0;
        return this.recordPnL(pnl, state);
      }

      case 'is-halted':
        return {
          halted: this.halted || this._dailyLossPaused(),
          reason: this.haltReason || (this._dailyLossPaused() ? 'daily_loss_stop' : null),
          quotesPaused: this._dailyLossPaused(),
          shouldFlatten: Boolean(this.dailyGuard?.flattenRequested),
        };

      case 'daily-loss-status':
        return this.getDailyLossStatus({
          unrealizedPnL: Number(task.params?.unrealizedPnL) || 0,
        });

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  _dailyLossPaused() {
    if (this.dailyGuard) return this.dailyGuard.isPaused();
    return this.quotesPausedUntilUtcDay === this._utcDay();
  }

  isTradingAllowed() {
    if (this.halted) return { allowed: false, reason: this.haltReason || 'halted' };
    if (this._dailyLossPaused()) {
      return {
        allowed: false,
        reason: 'daily_loss_stop',
        shouldFlatten: Boolean(this.dailyGuard?.flattenRequested),
      };
    }
    return { allowed: true };
  }

  /**
   * @param {object} state
   * @param {{ extraUnrealized?: number }} [opts] maker paper unrealized to fold into daily MTM
   */
  _checkCircuitBreakers(state, { extraUnrealized = 0 } = {}) {
    const feedAge = state.btcPrice?.lastUpdate
      ? Date.now() - state.btcPrice.lastUpdate
      : Infinity;
    if (feedAge > this.staleFeedMs) {
      return {
        ok: false,
        reason: 'stale_feed',
        feedAgeMs: feedAge,
        shouldCancelQuotes: true,
        shouldFlatten: false,
      };
    }

    const positionUnreal = Number(state.stats?.unrealizedPnL) || 0;
    const unrealized = positionUnreal + (Number(extraUnrealized) || 0);
    // Keep equity daily P&L current before evaluating the stop
    if (this.dailyGuard?.equityBased) {
      try {
        this.syncEquityDailyRisk(state, { mark: 'cost' });
      } catch (_) { /* ignore sync errors in breaker path */ }
    }
    const dailyEval = this.dailyGuard
      ? this.dailyGuard.evaluate({ unrealizedPnL: unrealized })
      : null;

    if (dailyEval?.tripped || this._dailyLossPaused()) {
      this.quotesPausedUntilUtcDay = dailyEval?.day || this._utcDay();
      return {
        ok: false,
        reason: 'daily_loss_stop',
        dailyPnL: dailyEval?.realizedPnL,
        unrealizedPnL: unrealized,
        totalPnL: dailyEval?.totalPnL,
        shouldCancelQuotes: true,
        shouldFlatten: true,
      };
    }

    const day = this._utcDay();
    const daily = this.tradingStore
      ? this.tradingStore.getDailyRisk(day)
      : { realized_pnl: state.stats?.totalPnL || 0, peak_equity: state.startingBalance };

    const equity = (state.balance?.total || 0) + positionUnreal + (Number(extraUnrealized) || 0);
    const peak = Math.max(daily.peak_equity || 0, state.startingBalance || 0, equity);
    if (peak > 0 && (peak - equity) / peak >= this.drawdownPct) {
      this.halted = true;
      this.haltReason = 'drawdown_circuit_breaker';
      this._persistDaily(state);
      return {
        ok: false,
        reason: 'drawdown_circuit_breaker',
        equity,
        peak,
        shouldCancelQuotes: true,
        shouldFlatten: true,
        haltUntilManualReview: true,
      };
    }

    return { ok: true };
  }

  /**
   * Sync daily stop from exchange equity (balance + open marked at cost).
   * SOD priority: persisted start_equity → START_EQUITY/REPAIR_START_EQUITY →
   * fill reconstruction (last resort, logged). Never overwrite a persisted SOD.
   */
  syncEquityDailyRisk(state, {
    now = Date.now(),
    fills = null,
    settlements = null,
    netDeposits = 0,
    mark = 'cost',
    orderHintsByOrderId = null,
  } = {}) {
    const {
      computeEquity,
      resolveStartEquity,
      readEnvStartEquity,
    } = require('../../../lib/cash-flow-pnl');
    if (!this.dailyGuard) return { recorded: false };

    const eq = computeEquity({
      balanceTotal: state?.balance?.total || 0,
      openPositions: state?.openPositions || [],
      mark,
    });

    const day = this._utcDay(now);
    let start = this.dailyGuard.getStartEquity(now);
    let sodSource = Number.isFinite(start) ? 'persisted' : null;

    // Chicago midnight rollover: snapshot equity for the NEW day only if unset
    if (this._lastEquitySyncDay && this._lastEquitySyncDay !== day) {
      const rolled = this.dailyGuard.ensureStartEquity(eq.equity, { now, force: false });
      start = rolled.startEquity;
      sodSource = rolled.set ? 'rollover_snapshot' : 'persisted';
    }
    this._lastEquitySyncDay = day;

    if (start == null || !Number.isFinite(start)) {
      const resolved = resolveStartEquity({
        persistedStartEquity: null,
        envStartEquity: readEnvStartEquity(this.context?.config || process.env),
        equityNow: eq.equity,
        cashNow: eq.cash,
        openPositionValue: eq.positionValue,
        fills: fills || [],
        settlements: settlements || [],
        dayKey: day,
        timeZone: this.dailyRiskTz,
        netDeposits,
        orderHintsByOrderId,
      });
      // Persist without force — never clobber a concurrent write
      this.dailyGuard.ensureStartEquity(resolved.startEquity, { now, force: false });
      start = this.dailyGuard.getStartEquity(now) ?? resolved.startEquity;
      sodSource = resolved.source;
    }

    const out = this.dailyGuard.syncEquityDailyPnL(eq.equity, {
      now,
      netDeposits,
      startEquity: start,
    });
    this.quotesPausedUntilUtcDay = this.dailyGuard.quotesPausedUntilDay;
    if (out.newlyTripped) {
      console.error(
        `[RiskManager] DAILY_LOSS_STOP (equity) day=${out.day} `
        + `equityPnL=$${Number(out.dailyPnL).toFixed(2)} `
        + `equity=$${eq.equity.toFixed(2)} start=$${Number(start).toFixed(2)} `
        + `sodSource=${sodSource} limit=-$${this.dailyLossLimit}`
      );
    }
    return { ...out, ...eq, sodSource };
  }

  recordPnL(pnl, state, { now = Date.now() } = {}) {
    const equity = (state?.balance?.total || 0) + (state?.stats?.unrealizedPnL || 0);
    if (this.dailyGuard) {
      const out = this.dailyGuard.recordRealized(pnl, {
        peakEquityHint: Math.max(equity, state?.startingBalance || 0),
        now,
      });
      this.quotesPausedUntilUtcDay = this.dailyGuard.quotesPausedUntilDay;
      if (out.tripped && !this.dailyGuard.equityBased) {
        console.error(
          `[RiskManager] DAILY_LOSS_STOP tripped label=${this.dailyGuard.label} `
          + `day=${out.day} dailyPnL=$${Number(out.dailyPnL).toFixed(2)} `
          + `limit=-$${this.dailyLossLimit}`
        );
      }
      return out;
    }
    if (!this.tradingStore) return { recorded: false };
    const day = this._utcDay(now);
    const row = this.tradingStore.getDailyRisk(day);
    row.realized_pnl = (row.realized_pnl || 0) + (Number(pnl) || 0);
    row.peak_equity = Math.max(row.peak_equity || 0, equity, state?.startingBalance || 0);
    if (row.realized_pnl <= -this.dailyLossLimit) {
      this.quotesPausedUntilUtcDay = day;
    }
    row.halted = this.halted ? 1 : 0;
    row.halt_reason = this.haltReason;
    this.tradingStore.saveDailyRisk(row);
    return { recorded: true, dailyPnL: row.realized_pnl, day };
  }

  getDailyLossStatus({ unrealizedPnL = 0 } = {}) {
    if (this.dailyGuard) {
      const st = this.dailyGuard.getStatus({ unrealizedPnL });
      const day = st.day || this.dailyGuard.riskDay();
      const flattenPending = Boolean(this.dailyGuard.flattenRequested)
        && this.dailyGuard.flattenDoneDay !== day;
      return {
        ...st,
        halted: this.halted,
        haltReason: this.haltReason,
        shouldFlatten: flattenPending || (st.tripped && this.dailyGuard.flattenDoneDay !== day),
        pausedUntil: st.pausedUntil ?? null,
        tripAt: st.tripAt ?? st.lastTrip?.at ?? null,
      };
    }
    return {
      label: 'primary',
      day: this._utcDay(),
      dailyLossLimit: this.dailyLossLimit,
      realizedPnL: 0,
      unrealizedPnL,
      totalPnL: unrealizedPnL,
      quotesPaused: false,
      tripped: false,
      halted: this.halted,
      haltReason: this.haltReason,
      shouldFlatten: false,
    };
  }

  clearFlattenRequest() {
    this.dailyGuard?.clearFlattenRequest();
  }

  _netInventoryDollars(state) {
    let net = 0;
    for (const p of state.openPositions || []) {
      net += (p.totalCost || (p.priceDecimal || 0) * (p.filledContracts || p.contracts || 0));
    }
    for (const o of state.pendingOrders || []) {
      net += o.reservedCost || 0;
    }
    return net;
  }

  _checkSignal(signal, state) {
    const gate = this.isTradingAllowed();
    if (!gate.allowed) return { approved: false, reason: gate.reason };

    const breakers = this._checkCircuitBreakers(state);
    if (!breakers.ok) return { approved: false, reason: breakers.reason };

    const totalExposure = state.openPositions.length + state.pendingOrders.length;
    if (totalExposure >= this.maxOpenPositions) {
      return { approved: false, reason: 'max_positions' };
    }

    const existingOnTicker = [
      ...state.openPositions.filter((p) => p.ticker === signal.ticker),
      ...state.pendingOrders.filter((p) => p.ticker === signal.ticker),
    ];
    if (existingOnTicker.length >= this.maxPerContract) {
      return { approved: false, reason: 'per_contract_cap' };
    }

    const cost = signal.priceDecimal * signal.contracts;
    if (cost > this.maxPositionSize) {
      return { approved: false, reason: 'max_per_market' };
    }
    if (cost > state.balance.available) {
      return { approved: false, reason: 'insufficient_balance' };
    }

    const existingCost = existingOnTicker.reduce(
      (sum, p) => sum + (p.totalCost || p.reservedCost || 0),
      0
    );
    if (existingCost + cost > this.maxPositionSize) {
      return { approved: false, reason: 'ticker_exposure_cap' };
    }

    const netInv = this._netInventoryDollars(state);
    if (netInv + cost > this.maxNetInventory) {
      return { approved: false, reason: 'max_net_inventory' };
    }

    return { approved: true, cost, existingExposure: existingCost, netInventory: netInv };
  }

  _getPositionLimits(state) {
    const totalExposure = state.openPositions.length + state.pendingOrders.length;
    const daily = this.getDailyLossStatus({
      unrealizedPnL: Number(state.stats?.unrealizedPnL) || 0,
    });
    return {
      currentOpen: state.openPositions.length,
      currentPending: state.pendingOrders.length,
      totalExposure,
      maxOpenPositions: this.maxOpenPositions,
      maxPerContract: this.maxPerContract,
      maxPositionSize: this.maxPositionSize,
      maxNetInventory: this.maxNetInventory,
      dailyLossLimit: this.dailyLossLimit,
      dailyRiskTz: this.dailyRiskTz,
      drawdownPct: this.drawdownPct,
      halted: this.halted,
      quotesPaused: this._dailyLossPaused(),
      dailyPnL: daily.realizedPnL,
      dailyTotalPnL: daily.totalPnL,
      shouldFlatten: daily.shouldFlatten,
      slotsAvailable: Math.max(0, this.maxOpenPositions - totalExposure),
      netInventory: this._netInventoryDollars(state),
    };
  }
}

module.exports = RiskManager;
module.exports.PILOT_DEFAULTS = PILOT_DEFAULTS;
