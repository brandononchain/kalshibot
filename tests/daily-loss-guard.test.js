'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  DailyLossGuard,
  riskDayKey,
  evaluateDailyStop,
} = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const RiskManager = require('../agents/skills/trading/risk-manager');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderExecutor = require('../agents/skills/trading/order-executor');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-daily-'));
  return new TradingStore(path.join(dir, 't.db'));
}

describe('daily-loss-guard', () => {
  it('evaluateDailyStop trips on realized + unrealized', () => {
    const a = evaluateDailyStop({
      realizedPnL: -10,
      unrealizedPnL: -6,
      dailyLossLimit: 15,
    });
    assert.equal(a.tripped, true);
    assert.equal(a.shouldFlatten, true);
    assert.equal(a.reason, 'daily_loss_stop');

    const b = evaluateDailyStop({
      realizedPnL: -10,
      unrealizedPnL: -4,
      dailyLossLimit: 15,
    });
    assert.equal(b.tripped, false);
  });

  it('riskDayKey respects America/Chicago', () => {
    // 2026-12-30 05:30 UTC → still Dec 29 in Chicago (CST)
    const ts = Date.parse('2026-12-30T05:30:00.000Z');
    assert.equal(riskDayKey(ts, 'UTC'), '2026-12-30');
    assert.equal(riskDayKey(ts, 'America/Chicago'), '2026-12-29');
  });

  it('recordRealized persists and pauses for the day', () => {
    const store = tmpStore();
    const guard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: 'UTC',
      label: 'test',
    });
    const day = guard.riskDay();
    guard.recordRealized(-8);
    guard.recordRealized(-8);
    assert.ok(guard.isPaused());
    assert.equal(store.getDailyRisk(day).realized_pnl, -16);
    assert.equal(guard.flattenRequested, true);
  });

  it('pause clears on next risk-day', () => {
    const guard = new DailyLossGuard({
      dailyLossLimit: 10,
      timeZone: 'UTC',
      label: 'rollover',
    });
    const day0 = '2026-12-29';
    guard.recordRealized(-12, { now: Date.parse(`${day0}T12:00:00.000Z`) });
    assert.equal(guard.isPaused(Date.parse(`${day0}T18:00:00.000Z`)), true);
    assert.equal(guard.isPaused(Date.parse('2026-12-30T01:00:00.000Z')), false);
  });
});

describe('RiskManager maker PnL wiring', () => {
  it('recordPnL from maker losses trips daily_loss_stop', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 15, DAILY_RISK_TZ: 'UTC' },
      tradingStore: store,
      registry: { get: () => null },
    });
    const state = {
      balance: { total: 300, available: 300 },
      stats: { unrealizedPnL: 0, totalPnL: 0 },
      startingBalance: 300,
      openPositions: [],
      pendingOrders: [],
      btcPrice: { lastUpdate: Date.now() },
    };
    risk.recordPnL(-10, state);
    risk.recordPnL(-6, state);
    const gate = risk.isTradingAllowed();
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'daily_loss_stop');
    const br = risk._checkCircuitBreakers(state, { extraUnrealized: 0 });
    assert.equal(br.reason, 'daily_loss_stop');
    assert.equal(br.shouldFlatten, true);
  });

  it('MTM unrealized alone can trip the breaker', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 15, DAILY_RISK_TZ: 'UTC' },
      tradingStore: store,
      registry: { get: () => null },
    });
    risk.recordPnL(-5, {
      balance: { total: 300 },
      stats: { unrealizedPnL: 0 },
      startingBalance: 300,
    });
    const br = risk._checkCircuitBreakers(
      {
        balance: { total: 300 },
        stats: { unrealizedPnL: 0 },
        startingBalance: 300,
        btcPrice: { lastUpdate: Date.now() },
      },
      { extraUnrealized: -12 }
    );
    assert.equal(br.ok, false);
    assert.equal(br.reason, 'daily_loss_stop');
  });
});

describe('MakerQuoter daily stop behavior', () => {
  it('maker fill PnL hits primary risk ledger and blocks quoting after flatten', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 5, DAILY_RISK_TZ: 'UTC', STALE_FEED_MS: 60_000 },
      tradingStore: store,
      registry: { get: () => null },
    });

    const mq = new MakerQuoter();
    mq.dryRun = true;
    mq.paperCash = 300;
    mq.tradingStore = store;
    mq.flattenAllowTaker = true;
    mq.context = {
      config: { DAILY_LOSS_LIMIT: 5, DAILY_RISK_TZ: 'UTC', KALSHI_TAKER_FEE_RATE: 0.07 },
      registry: {
        get: (name) => {
          if (name === 'risk-manager') return risk;
          if (name === 'state-manager') {
            return {
              botState: {
                activeMarkets: [{
                  ticker: 'T1',
                  yesBid: 0.40,
                  yesAsk: 0.45,
                  closeTime: Date.now() + 600_000,
                }],
                btcPrice: { lastUpdate: Date.now(), coinbase: 100000, binance: 100000 },
                openPositions: [],
                pendingOrders: [],
                balance: { total: 300, available: 300 },
                stats: { unrealizedPnL: 0 },
                startingBalance: 300,
                logTrade: () => {},
              },
            };
          }
          if (name === 'order-executor') return { canSubmitLive: () => false };
          if (name === 'kalshi-market-data') {
            return { getClient: () => ({}), getBrtiWindow: () => ({ count: () => 0 }) };
          }
          return null;
        },
      },
    };

    // Seed inventory with a losing position so flatten realizes a loss
    mq.inventory.set('T1', {
      qty: 10,
      avgEntry: 0.60,
      realizedPnL: 0,
      cash: 0,
      closeTime: Date.now() + 600_000,
      openedAt: Date.now() - 10_000,
    });
    // Record prior realized loss near the limit
    risk.recordPnL(-4, mq.context.registry.get('state-manager').botState);

    // Emit a closing fill that pushes over the limit
    mq._emitFill({
      ticker: 'T1',
      side: 'yes',
      action: 'sell',
      price: 0.40,
      size: 10,
      realizedDelta: -2.0,
      quoteId: 'q1',
      reason: 'test_loss',
      fee: 0,
    });
    // Manually apply inventory close for test simplicity
    mq.inventory.get('T1').qty = 0;
    mq.inventory.get('T1').realizedPnL = -2;

    assert.equal(risk.isTradingAllowed().allowed, false);

    const stop = await mq._enforceDailyLossStop();
    assert.ok(stop);
    assert.equal(stop.reason, 'daily_loss_stop');
    assert.equal(stop.cancelled, true);

    // Blocked from quoting
    mq.enabled = true;
    const refresh = await mq.refreshAll();
    assert.equal(refresh.reason, 'daily_loss_stop');
    assert.equal(refresh.cancelled, true);
  });

  it('shadow configs have isolated daily stops', async () => {
    const storeA = tmpStore();
    const storeB = tmpStore();
    const guardA = new DailyLossGuard({
      tradingStore: storeA,
      dailyLossLimit: 10,
      timeZone: 'UTC',
      label: 'A',
    });
    const guardB = new DailyLossGuard({
      tradingStore: storeB,
      dailyLossLimit: 10,
      timeZone: 'UTC',
      label: 'B',
    });
    guardA.recordRealized(-12);
    assert.equal(guardA.isPaused(), true);
    assert.equal(guardB.isPaused(), false);
    assert.equal(guardB.getRealized(), 0);
  });
});

describe('OrderExecutor live caps', () => {
  it('refuses live when MAX_CONTRACTS_PER_ORDER / MAX_TOTAL_EXPOSURE_USD unset', async () => {
    const ex = new OrderExecutor();
    const fakeRegistry = {
      get: (name) => {
        if (name === 'state-manager') return { botState: {} };
        if (name === 'kalshi-market-data') return { getClient: () => ({}) };
        if (name === 'analytics-recorder') return { getDB: () => null };
        return null;
      },
    };
    await ex.initialize({
      config: {
        DRY_RUN: false,
        LIVE_TRADING_ACK: true,
        MAX_POSITION_SIZE: 5,
        // caps intentionally unset
      },
      tradingStore: null,
      registry: fakeRegistry,
    });
    assert.equal(ex.dryRun, true);
    assert.equal(ex.canSubmitLive(), false);
  });

  it('enforceLiveOrderCaps blocks oversized count and exposure', async () => {
    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxTotalExposureUsd = 50;
    ex.dryRun = false;
    ex.liveAck = true;
    const blockedCount = ex.enforceLiveOrderCaps({
      count: 10,
      priceDecimal: 0.5,
      state: { openPositions: [], pendingOrders: [] },
    });
    assert.equal(blockedCount.reason, 'max_contracts_per_order');

    const blockedExp = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.5,
      state: {
        openPositions: [{ totalCost: 40 }],
        pendingOrders: [],
      },
      additionalCost: 15,
    });
    assert.equal(blockedExp.reason, 'max_total_exposure_usd');

    const ok = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.4,
      state: { openPositions: [], pendingOrders: [] },
      additionalCost: 2,
    });
    assert.equal(ok, null);
  });
});
