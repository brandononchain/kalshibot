/**
 * RiskManager Skill — production guardrails for $300 pilot / $3k scale profiles.
 */

const BaseSkill = require('../../core/base-skill');

const PILOT_DEFAULTS = {
  MAX_POSITION_SIZE: 15,
  MAX_NET_INVENTORY: 45,
  DAILY_LOSS_LIMIT: 24,
  DRAWDOWN_PCT: 0.15,
  MAX_TOTAL_OPEN_POSITIONS: 10,
  MAX_POSITIONS_PER_CONTRACT: 1,
  STALE_FEED_MS: 15000,
};

class RiskManager extends BaseSkill {
  constructor() {
    super({
      name: 'risk-manager',
      description: 'Enforced risk guardrails: per-market caps, net inventory, daily loss, drawdown, stale feed',
      domain: 'trading',
      capabilities: [
        'check-risk', 'evaluate-signals', 'check-position-limits', 'check-balance',
        'check-circuit-breakers', 'record-pnl', 'is-halted',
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
    this.halted = false;
    this.haltReason = null;
    this.quotesPausedUntilUtcDay = null;
    this.tradingStore = null;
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
    this.tradingStore = context.tradingStore || null;
    this._restoreDailyState();
  }

  _utcDay(ts = Date.now()) {
    return new Date(ts).toISOString().slice(0, 10);
  }

  _restoreDailyState() {
    if (!this.tradingStore) return;
    const day = this._utcDay();
    const row = this.tradingStore.getDailyRisk(day);
    if (row.halted) {
      this.halted = true;
      this.haltReason = row.halt_reason || 'restored_halt';
    }
    if (row.realized_pnl <= -this.dailyLossLimit) {
      this.quotesPausedUntilUtcDay = day;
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
      realized_pnl: existing.realized_pnl || state.stats?.totalPnL || 0,
      peak_equity: peak,
      halted: this.halted ? 1 : 0,
      halt_reason: this.haltReason,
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
        return this._checkCircuitBreakers(state);

      case 'record-pnl': {
        const pnl = Number(task.params?.pnl) || 0;
        return this.recordPnL(pnl, state);
      }

      case 'is-halted':
        return {
          halted: this.halted || this._dailyLossPaused(),
          reason: this.haltReason,
          quotesPaused: this._dailyLossPaused(),
        };

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  _dailyLossPaused() {
    return this.quotesPausedUntilUtcDay === this._utcDay();
  }

  isTradingAllowed() {
    if (this.halted) return { allowed: false, reason: this.haltReason || 'halted' };
    if (this._dailyLossPaused()) {
      return { allowed: false, reason: 'daily_loss_stop' };
    }
    return { allowed: true };
  }

  _checkCircuitBreakers(state) {
    const feedAge = state.btcPrice?.lastUpdate
      ? Date.now() - state.btcPrice.lastUpdate
      : Infinity;
    if (feedAge > this.staleFeedMs) {
      return {
        ok: false,
        reason: 'stale_feed',
        feedAgeMs: feedAge,
        shouldCancelQuotes: true,
      };
    }

    const day = this._utcDay();
    const daily = this.tradingStore
      ? this.tradingStore.getDailyRisk(day)
      : { realized_pnl: state.stats.totalPnL, peak_equity: state.startingBalance };

    if ((daily.realized_pnl || 0) <= -this.dailyLossLimit) {
      this.quotesPausedUntilUtcDay = day;
      return {
        ok: false,
        reason: 'daily_loss_stop',
        dailyPnL: daily.realized_pnl,
        shouldCancelQuotes: true,
      };
    }

    const equity = (state.balance?.total || 0) + (state.stats?.unrealizedPnL || 0);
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
        haltUntilManualReview: true,
      };
    }

    return { ok: true };
  }

  recordPnL(pnl, state) {
    if (!this.tradingStore) {
      return { recorded: false };
    }
    const day = this._utcDay();
    const row = this.tradingStore.getDailyRisk(day);
    row.realized_pnl = (row.realized_pnl || 0) + pnl;
    const equity = (state.balance?.total || 0) + (state.stats?.unrealizedPnL || 0);
    row.peak_equity = Math.max(row.peak_equity || 0, equity, state.startingBalance || 0);
    if (row.realized_pnl <= -this.dailyLossLimit) {
      this.quotesPausedUntilUtcDay = day;
    }
    row.halted = this.halted ? 1 : 0;
    row.halt_reason = this.haltReason;
    this.tradingStore.saveDailyRisk(row);
    return { recorded: true, dailyPnL: row.realized_pnl };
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
    return {
      currentOpen: state.openPositions.length,
      currentPending: state.pendingOrders.length,
      totalExposure,
      maxOpenPositions: this.maxOpenPositions,
      maxPerContract: this.maxPerContract,
      maxPositionSize: this.maxPositionSize,
      maxNetInventory: this.maxNetInventory,
      dailyLossLimit: this.dailyLossLimit,
      drawdownPct: this.drawdownPct,
      halted: this.halted,
      quotesPaused: this._dailyLossPaused(),
      slotsAvailable: Math.max(0, this.maxOpenPositions - totalExposure),
      netInventory: this._netInventoryDollars(state),
    };
  }
}

module.exports = RiskManager;
module.exports.PILOT_DEFAULTS = PILOT_DEFAULTS;
