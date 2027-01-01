'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  DailyLossGuard,
  riskDayKey,
  nextRiskDayStartMs,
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

function restBid(mq, {
  ticker = 'T1',
  bid = 0.48,
  bidRemaining = 5,
  bidQueue = 0,
} = {}) {
  mq.activeQuotes.set(ticker, {
    id: `paper-${ticker}`,
    ticker,
    bid,
    ask: null,
    bidSize: bidRemaining,
    askSize: 0,
    bidRemaining,
    askRemaining: 0,
    bidQueue,
    askQueue: 0,
    bidRestGeneration: 1,
    askRestGeneration: 1,
    bidEligibleAt: 0,
    askEligibleAt: 0,
    updatedAt: Date.now() - 1000,
    closeTime: Date.now() + 600_000,
  });
}

function makeShadowQuoter({
  store,
  label = 'baseline',
  dailyLossLimit = 10,
  book = { yesBid: { price: 0.47, quantity: 40 }, yesAsk: { price: 0.49, quantity: 40 } },
} = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const liveBook = { ...book };
  mq.enabled = true;
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.tradingStore = store;
  mq.shadowConfigName = label;
  mq.paperLedgerMode = `SHADOW:${label}`;
  mq.dailyRiskTz = 'UTC';
  mq.flattenAllowTaker = true;
  mq.staleBookGapMs = 0;
  mq._dailyGuard = new DailyLossGuard({
    tradingStore: store,
    dailyLossLimit,
    timeZone: 'UTC',
    label,
  });
  mq.context = {
    config: {
      DAILY_LOSS_LIMIT: dailyLossLimit,
      DAILY_RISK_TZ: 'UTC',
      MAX_POSITION_SIZE: 15,
      KALSHI_TAKER_FEE_RATE: 0.07,
      PAPER_STARTING_CASH: 300,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              activeMarkets: [{
                ticker: 'T1',
                yesBid: liveBook.yesBid?.price,
                yesAsk: liveBook.yesAsk?.price,
                closeTime: now + 600_000,
                floorStrike: 100000,
              }],
              btcPrice: { lastUpdate: now, coinbase: 100000, binance: 100000 },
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
          return {
            getWs: () => ({ getQuotes: () => liveBook }),
            getClient: () => ({
              placeOrder: async () => ({ order_id: 'dry-1' }),
              cancelOrder: async () => ({}),
            }),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        if (name === 'risk-manager') return null;
        return null;
      },
    },
  };
  return mq;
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
  it('equity drawdown from maker losses trips daily_loss_stop', async () => {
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
    // Fill-based recordPnL is display-only; stop trips on equity vs SOD
    risk.dailyGuard.ensureStartEquity(300, { force: true });
    risk.recordPnL(-10, state);
    risk.recordPnL(-6, state);
    assert.equal(risk.isTradingAllowed().allowed, true);
    state.balance.total = 284;
    state.balance.available = 284;
    risk.syncEquityDailyRisk(state);
    const gate = risk.isTradingAllowed();
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'daily_loss_stop');
    const br = risk._checkCircuitBreakers(state, { extraUnrealized: 0 });
    assert.equal(br.reason, 'daily_loss_stop');
    assert.equal(br.shouldFlatten, true);
  });

  it('equity drawdown (open marked at cost) trips without fill PnL', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 15, DAILY_RISK_TZ: 'UTC' },
      tradingStore: store,
      registry: { get: () => null },
    });
    risk.dailyGuard.ensureStartEquity(300, { force: true });
    const br = risk._checkCircuitBreakers(
      {
        balance: { total: 280, available: 280 },
        openPositions: [],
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
    const state = mq.context.registry.get('state-manager').botState;
    risk.dailyGuard.ensureStartEquity(300, { force: true });
    // Display fill noise near the limit (does not trip under equity mode)
    risk.recordPnL(-4, state);

    // Emit a closing fill that would push fill-PnL over the limit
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

    // Equity drawdown trips the primary stop
    state.balance.total = 293;
    state.balance.available = 293;
    risk.syncEquityDailyRisk(state);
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

  it('place-order refuses when primary daily loss is tripped', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 5, DAILY_RISK_TZ: 'UTC', STALE_FEED_MS: 60_000 },
      tradingStore: store,
      registry: { get: () => null },
    });
    const st = {
      balance: { total: 294, available: 294 },
      openPositions: [],
      stats: { unrealizedPnL: 0 },
      startingBalance: 300,
    };
    risk.dailyGuard.ensureStartEquity(300, { force: true });
    risk.syncEquityDailyRisk(st);
    assert.equal(risk.isTradingAllowed().allowed, false);

    const ex = new OrderExecutor();
    ex.dryRun = false;
    ex.liveAck = true;
    ex.maxContractsPerOrder = 5;
    ex.maxTotalExposureUsd = 50;
    const placed = [];
    ex.context = {
      registry: {
        get: (name) => {
          if (name === 'risk-manager') return risk;
          if (name === 'state-manager') {
            return {
              botState: {
                openPositions: [],
                pendingOrders: [],
                balance: { available: 300, total: 300 },
              },
            };
          }
          if (name === 'kalshi-market-data') {
            return {
              getClient: () => ({
                placeOrder: async (od) => {
                  placed.push(od);
                  return { order_id: 'live-1', status: 'resting' };
                },
              }),
            };
          }
          if (name === 'analytics-recorder') return { getDB: () => null, logOrderDirect: () => {} };
          return null;
        },
      },
    };

    const out = await ex.handleTask({
      action: 'place-order',
      params: {
        orderData: {
          ticker: 'T1',
          count: 1,
          yes_price_dollars: 0.4,
        },
      },
    });
    assert.equal(out.blocked, true);
    assert.equal(out.reason, 'daily_loss_stop');
    assert.equal(placed.length, 0);
  });
});

describe('daily-stop gate on ALL quote/fill paths (bug + fix)', () => {
  it('BUG REPRO then FIX: shadow trip blocks handleBookEvent / quoteMarket / onTrade fills', async () => {
    const store = tmpStore();
    const mq = makeShadowQuoter({ store, label: 'baseline', dailyLossLimit: 10 });

    // Trip the shadow ledger (as /api/shadow lastTrip would show)
    mq._dailyGuard.recordRealized(-12);
    assert.equal(mq._dailyGuard.isPaused(), true);
    const status = mq._dailyLossStatus();
    assert.equal(status.tripped, true);
    assert.ok(status.pausedUntil > Date.now());
    assert.equal(store.getDailyRisk(mq._dailyGuard.riskDay()).halt_reason, 'daily_loss_stop');
    assert.ok(store.getDailyRisk(mq._dailyGuard.riskDay()).trip_at);

    // Resting quote that WOULD fill on a BBO cross / trade if gate missing
    restBid(mq, { bid: 0.48, bidRemaining: 5, bidQueue: 0 });
    assert.equal(mq.activeQuotes.has('T1'), true);

    // Pre-fix behavior (without gate): onBookUpdate/onTrade would fill.
    // With the fix they must not.
    const bookFill = mq.onBookUpdate({
      ticker: 'T1',
      quotes: {
        yesBid: { price: 0.46, quantity: 20 },
        yesAsk: { price: 0.47, quantity: 20 }, // ask crosses our 0.48 bid
      },
      ts: Date.now(),
    });
    assert.equal(bookFill.fills, 0);
    assert.equal(bookFill.reason, 'daily_loss_stop');
    assert.equal(mq.activeQuotes.has('T1'), false, 'resting quotes purged');

    restBid(mq, { bid: 0.48, bidRemaining: 5, bidQueue: 0 });
    const tradeFill = mq.onTrade({
      ticker: 'T1',
      yes_price_dollars: '0.47',
      count_fp: '5',
      taker_side: 'yes',
      ts: Date.now(),
    });
    assert.equal(tradeFill.fills, 0);
    assert.equal(tradeFill.reason, 'daily_loss_stop');
    assert.equal(mq.activeQuotes.has('T1'), false);

    restBid(mq, { bid: 0.48, bidRemaining: 5 });
    const hb = await mq.handleBookEvent({
      ticker: 'T1',
      quotes: {
        yesBid: { price: 0.46, quantity: 20 },
        yesAsk: { price: 0.47, quantity: 20 },
      },
      ts: Date.now(),
    });
    assert.equal(hb.fills, 0);
    assert.equal(hb.reason, 'daily_loss_stop');
    assert.equal(hb.repriced, false);
    assert.equal(mq.activeQuotes.has('T1'), false);

    const qm = await mq.quoteMarket({ ticker: 'T1' });
    assert.equal(qm.quoted, false);
    assert.equal(qm.reason, 'daily_loss_stop');

    const refresh = await mq.refreshAll();
    assert.equal(refresh.reason, 'daily_loss_stop');
    assert.equal(refresh.cancelled, true);
  });

  it('HARD STOP logs once; flatten once; pausedUntil exposed', async () => {
    const store = tmpStore();
    const mq = makeShadowQuoter({ store, label: 'hs035', dailyLossLimit: 5 });
    mq.inventory.set('T1', {
      qty: 2,
      avgEntry: 0.60,
      realizedPnL: 0,
      cash: 0,
      closeTime: Date.now() + 600_000,
      openedAt: Date.now() - 10_000,
    });
    mq._dailyGuard.recordRealized(-6);

    const logs = [];
    const orig = console.error;
    console.error = (...args) => { logs.push(args.join(' ')); };
    try {
      const first = await mq._gateDailyLossStop({ source: 'test' });
      assert.equal(first.reason, 'daily_loss_stop');
      assert.equal(first.shouldLog, true);
      assert.ok(first.dailyLoss?.pausedUntil);

      const second = await mq._gateDailyLossStop({ source: 'test' });
      assert.equal(second.reason, 'daily_loss_stop');
      assert.equal(second.shouldLog, false);
      assert.equal(second.flattened, null);
    } finally {
      console.error = orig;
    }
    const hard = logs.filter((l) => l.includes('HARD STOP') && l.includes('hs035'));
    assert.equal(hard.length, 1);
  });

  it('primary path: trip then quoteMarket/handleBookEvent/onTrade blocked', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    await risk.initialize({
      config: { DAILY_LOSS_LIMIT: 5, DAILY_RISK_TZ: 'UTC', STALE_FEED_MS: 60_000 },
      tradingStore: store,
      registry: { get: () => null },
    });
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = true;
    mq.paperCash = 300;
    mq.tradingStore = store;
    mq.dailyRiskTz = 'UTC';
    mq.staleBookGapMs = 0;
    mq.flattenAllowTaker = true;
    mq.context = {
      config: { DAILY_LOSS_LIMIT: 5, DAILY_RISK_TZ: 'UTC' },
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
            return {
              getWs: () => ({ getQuotes: () => ({
                yesBid: { price: 0.40, quantity: 10 },
                yesAsk: { price: 0.45, quantity: 10 },
              }) }),
              getClient: () => ({}),
              getBrtiWindow: () => ({ count: () => 0 }),
            };
          }
          return null;
        },
      },
    };

    const botState = mq.context.registry.get('state-manager').botState;
    risk.dailyGuard.ensureStartEquity(300, { force: true });
    botState.balance.total = 294;
    botState.balance.available = 294;
    risk.syncEquityDailyRisk(botState);
    assert.equal(risk.isTradingAllowed().reason, 'daily_loss_stop');
    const st = risk.getDailyLossStatus();
    assert.ok(st.pausedUntil);

    restBid(mq, { bid: 0.48, bidRemaining: 4 });
    const trade = mq.onTrade({
      ticker: 'T1',
      price: 0.47,
      count: 4,
      side: 'yes',
      ts: Date.now(),
    });
    assert.equal(trade.fills, 0);
    assert.equal(trade.reason, 'daily_loss_stop');

    const qm = await mq.quoteMarket({ ticker: 'T1' });
    assert.equal(qm.reason, 'daily_loss_stop');
  });

  it('pause clears on next risk day; quoting resumes', async () => {
    const store = tmpStore();
    const mq = makeShadowQuoter({ store, label: 'rollover', dailyLossLimit: 10 });
    const day0 = Date.parse('2026-12-29T12:00:00.000Z');
    const day1 = Date.parse('2026-12-30T01:00:00.000Z');
    mq._dailyGuard.recordRealized(-12, { now: day0 });
    assert.equal(mq._dailyGuard.isPaused(day0), true);
    assert.equal(mq._isDailyLossPaused(day0), true);
    assert.equal(mq._dailyGuard.isPaused(day1), false);
    assert.equal(mq._isDailyLossPaused(day1), false);

    // After day roll, gate returns null (not paused) even with yesterday's loss
    const gate = await mq._gateDailyLossStop({ now: day1, source: 'rollover' });
    assert.equal(gate, null);
  });

  it('trip in one shadow config does not pause another', async () => {
    const storeA = tmpStore();
    const storeB = tmpStore();
    const a = makeShadowQuoter({ store: storeA, label: 'A', dailyLossLimit: 10 });
    const b = makeShadowQuoter({ store: storeB, label: 'B', dailyLossLimit: 10 });

    a._dailyGuard.recordRealized(-15);
    assert.equal(a._isDailyLossPaused(), true);
    assert.equal(b._isDailyLossPaused(), false);

    restBid(a, { bid: 0.48, bidRemaining: 3 });
    restBid(b, { bid: 0.48, bidRemaining: 3 });

    const aTrade = a.onTrade({
      ticker: 'T1', price: 0.47, count: 3, side: 'yes', ts: Date.now(),
    });
    assert.equal(aTrade.fills, 0);
    assert.equal(aTrade.reason, 'daily_loss_stop');

    // B still eligible to fill
    b._nextMarketEvent = () => 2;
    const bFill = b.onBookUpdate({
      ticker: 'T1',
      quotes: {
        yesBid: { price: 0.46, quantity: 10 },
        yesAsk: { price: 0.47, quantity: 10 },
      },
      ts: Date.now(),
    });
    assert.ok(bFill.fills > 0, `expected B to fill, got ${JSON.stringify(bFill)}`);
  });

  it('nextRiskDayStartMs is after current risk day', () => {
    const now = Date.parse('2026-12-30T18:00:00.000Z');
    const next = nextRiskDayStartMs(now, 'UTC');
    assert.equal(riskDayKey(next, 'UTC'), '2026-12-31');
    assert.ok(next > now);
  });

  it('TradingStore persists trip_at on risk_daily', () => {
    const store = tmpStore();
    const day = '2026-12-31';
    store.saveDailyRisk({
      day_utc: day,
      realized_pnl: -20,
      peak_equity: 300,
      halted: 1,
      halt_reason: 'daily_loss_stop',
      trip_at: 1735689600000,
    });
    const row = store.getDailyRisk(day);
    assert.equal(row.trip_at, 1735689600000);
    assert.equal(row.halt_reason, 'daily_loss_stop');
  });
});
