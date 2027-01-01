'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isLiveKillActive,
  DEFAULT_KILL_FILE,
} = require('../lib/live-maker-safety');
const { roundCentPrice, buildCreateOrderV2 } = require('../lib/kalshi-v2');
const { riskDayKey } = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const RiskManager = require('../agents/skills/trading/risk-manager');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');
const KalshiClient = require('../bot/kalshi');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-flatten-settle-'));
  return new TradingStore(path.join(dir, 't.db'));
}

function makeLiveHarness({
  positions = [],
  closeTime = Date.now() + 600_000,
  dailyLossLimit = 15,
  dailyRiskTz = 'America/Chicago',
  store = null,
  placeImpl = null,
} = {}) {
  const tradingStore = store || tmpStore();
  const state = {
    openPositions: [...positions],
    pendingOrders: [],
    activeMarkets: [{
      ticker: 'KXBTC15M-T1',
      yesBid: 0.40,
      yesAsk: 0.45,
      closeTime,
      openTime: Date.now() - 300_000,
      floorStrike: 100000,
      priceLevelStructure: 'tapered_deci_cent',
    }],
    marketOpenPrices: { 'KXBTC15M-T1': 100000 },
    balance: { available: 300, total: 300 },
    startingBalance: 300,
    stats: { unrealizedPnL: 0, totalPnL: 0 },
    btcPrice: { lastUpdate: Date.now(), coinbase: 100000, binance: 100000 },
    addPendingOrder(o) { this.pendingOrders.push(o); },
    removePendingOrder(id) {
      this.pendingOrders = this.pendingOrders.filter((p) => p.orderId !== id);
    },
    addPosition(p) { this.openPositions.push(p); },
    logTrade() {},
    emit() {},
  };

  const placed = [];
  const cancelled = [];
  let orderSeq = 1;
  let writeCalls = 0;

  const client = {
    placeOrder: async (body) => {
      writeCalls += 1;
      if (placeImpl) return placeImpl(body, placed, orderSeq++);
      const orderId = `ex-${orderSeq++}`;
      placed.push({ orderId, body, at: Date.now() });
      // Simulate post_only rejection / IOC cancel with 0 fills
      return {
        orderId,
        status: 'canceled',
        clientOrderId: body.client_order_id,
        remainingCount: Number(body.count) || 0,
        fillCount: 0,
      };
    },
    cancelOrder: async (id) => {
      writeCalls += 1;
      cancelled.push(id);
      return { status: 'canceled' };
    },
    getOrder: async (id) => ({ orderId: id, status: 'canceled', fill_count_fp: '0' }),
    fetchOpenOrders: async () => [],
    fetchPositions: async () => positions.map((p) => ({
      ticker: p.ticker,
      side: p.side,
      contracts: p.contracts || p.remainingContracts,
      marketExposure: p.totalCost || 0,
    })),
    fetchFills: async () => ({ fills: [] }),
    fetchSettlements: async () => ({ settlements: [] }),
    fetchMarket: async () => ({ status: 'open', result: '' }),
    writeCircuit: { isOpen: () => false, remainingMs: () => 0 },
  };

  const mq = new MakerQuoter();
  mq.enabled = true;
  mq.dryRun = false;
  mq.staleBookGapMs = 0;
  mq.liveReconcileMs = 60_000;
  mq.cancelAckTimeoutMs = 50;
  mq.maxContractsPerOrder = 5;
  mq.baseHalfSpread = 0.02;
  mq.delta = 0.02;
  mq.maxHalfSpread = 0.06;
  mq.twoSidedFlatQuoting = true;
  mq.flattenAllowTaker = true;
  mq.noNewInventorySecs = 120;
  mq.flattenSecs = 90;
  mq.dailyStopFlattenRetries = 3;
  mq.flattenBackoffMs = 2000;
  mq.paperCash = 300;
  mq.tradingStore = tradingStore;
  mq.dailyRiskTz = dailyRiskTz;
  mq._sleep = async () => {}; // don't burn wall time in flatten verify

  const { DailyLossGuard } = require('../lib/daily-loss-guard');
  const risk = new RiskManager();
  risk.tradingStore = tradingStore;
  risk.dailyLossLimit = dailyLossLimit;
  risk.dailyRiskTz = dailyRiskTz;
  risk.dailyGuard = new DailyLossGuard({
    tradingStore,
    dailyLossLimit,
    timeZone: dailyRiskTz,
    label: 'primary',
  });

  const om = new OrderManager(client, state, tradingStore, { ORDER_POLL_INTERVAL: 60000 });
  om.db = { logFill() {} };
  om.onMakerFill = (evt) => mq.onLiveMakerFill(evt);

  const orderExecutor = {
    canSubmitLive: () => true,
    orderManager: om,
    enforceLiveOrderCaps: (args) => {
      const ex = new OrderExecutor();
      ex.maxContractsPerOrder = 5;
      ex.maxTotalExposureUsd = 50;
      ex.maxPositionSize = 5;
      return ex.enforceLiveOrderCaps(args);
    },
    maxContractsPerOrder: 5,
    maxTotalExposureUsd: 50,
  };

  mq.context = {
    config: {
      MAX_POSITION_SIZE: 5,
      MAX_NET_INVENTORY: 45,
      MAX_CONTRACTS_PER_ORDER: 5,
      MAX_TOTAL_EXPOSURE_USD: 50,
      SERIES_TICKER: 'KXBTC15M',
      PAPER_STARTING_CASH: 300,
      BASE_HALF_SPREAD: 0.02,
      AS_GAMMA: 0.1,
      TWO_SIDED_FLAT_QUOTING: true,
      POLY_LEAD_WEIGHT: 0,
      TOXIC_POLY_DELTA: 0.5,
      FLATTEN_SECS: 90,
      NO_NEW_INVENTORY_SECS: 120,
      LIVE_RECONCILE_MS: 60_000,
      CANCEL_ACK_TIMEOUT_MS: 50,
      DAILY_LOSS_LIMIT: dailyLossLimit,
      DAILY_RISK_TZ: dailyRiskTz,
      DAILY_STOP_FLATTEN_RETRIES: 3,
      LIVE_KILL_FILE: null, // isolate from repo data/KILL
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') return { botState: state };
        if (name === 'order-executor') return orderExecutor;
        if (name === 'risk-manager') return risk;
        if (name === 'kalshi-market-data') {
          return {
            getClient: () => client,
            getWs: () => ({
              getQuotes: () => ({
                yesBid: { price: 0.40, quantity: 50 },
                yesAsk: { price: 0.45, quantity: 50 },
              }),
            }),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        if (name === 'probability-model') {
          return {
            calculateImpliedProbability: () => ({
              probUp: 0.42, rawProbUp: 0.42, remainingSigma: 0.01,
            }),
          };
        }
        if (name === 'binance-price-feed' || name === 'coinbase-price-feed') {
          return { getFeed: () => ({}) };
        }
        if (name === 'polymarket-price-feed') {
          return { getStatus: () => null, getArbStatus: () => null };
        }
        return null;
      },
    },
  };

  return {
    mq, state, client, om, orderExecutor, risk, tradingStore, placed, cancelled,
    get writeCalls() { return writeCalls; },
  };
}

describe('aggressive cent rounding for flatten IOC', () => {
  it('never emits 0.999; aggressive buy ceils / sell floors within 0.01–0.99', () => {
    assert.equal(roundCentPrice(0.999, 'bid', { aggressive: true }), 0.99);
    assert.equal(roundCentPrice(0.999, 'ask', { aggressive: true }), 0.99);
    assert.equal(roundCentPrice(0.401, 'bid', { aggressive: true }), 0.41);
    assert.equal(roundCentPrice(0.399, 'ask', { aggressive: true }), 0.39);

    const buy = buildCreateOrderV2({
      ticker: 'T',
      outcomeSide: 'yes',
      action: 'buy',
      priceDecimal: 0.999,
      count: 5,
      postOnly: false,
      timeInForce: 'immediate_or_cancel',
      aggressive: true,
    });
    assert.equal(buy.post_only, false);
    assert.equal(buy.time_in_force || buy.timeInForce || 'immediate_or_cancel', 'immediate_or_cancel');
    assert.equal(Number(buy.price), 0.99);
    assert.ok(!String(buy.price).startsWith('0.999'));
  });
});

describe('pre-close flatten storm guards', () => {
  it('uses maker-preclose tag (not dailystop) and IOC post_only=false', async () => {
    const { mq, state, placed, client } = makeLiveHarness({
      positions: [{
        ticker: 'KXBTC15M-T1',
        side: 'no',
        contracts: 5,
        totalCost: 1.65,
      }],
    });
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'no',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 1.65,
      priceDecimal: 0.33,
      dryRun: false,
    }];
    mq._inv('KXBTC15M-T1').qty = -5;
    mq._inv('KXBTC15M-T1').avgEntry = 0.67;
    // Stay flat on exchange after place so we don't keep retrying in this unit
    let fetches = 0;
    client.fetchPositions = async () => {
      fetches += 1;
      if (fetches > 1) return [];
      return [{ ticker: 'KXBTC15M-T1', side: 'no', contracts: 5, marketExposure: 1.65 }];
    };

    const flat = await mq._flattenLiveInventory('KXBTC15M-T1', {
      bestBid: 0.40,
      bestAsk: 0.45,
      reason: 'pre_close_flatten',
    });
    assert.equal(flat.tag, 'preclose');
    assert.ok(placed.length >= 1);
    const body = placed[0].body;
    assert.ok(String(body.client_order_id).includes('maker-preclose-'));
    assert.ok(!String(body.client_order_id).includes('dailystop'));
    assert.equal(body.post_only, false);
    assert.ok(
      body.time_in_force === 'immediate_or_cancel'
      || body.timeInForce === 'immediate_or_cancel'
    );
    const px = Number(body.price);
    assert.ok(px >= 0.01 && px <= 0.99);
    assert.notEqual(px, 0.999);
  });

  it('bounds attempts + rate under post-only/no-fill rejections', async () => {
    const closeTime = Date.now() + 30_000; // inside flatten window
    const { mq, state, placed, client } = makeLiveHarness({ closeTime });
    state.activeMarkets[0].closeTime = closeTime;
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'no',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 1.65,
      priceDecimal: 0.33,
      dryRun: false,
      closeTime,
    }];
    mq._inv('KXBTC15M-T1').qty = -5;
    mq._inv('KXBTC15M-T1').avgEntry = 0.67;
    mq._inv('KXBTC15M-T1').closeTime = closeTime;
    mq._touchCloseTime('KXBTC15M-T1', closeTime);
    // Exchange always still short — every flatten is a no-fill cancel
    client.fetchPositions = async () => ([{
      ticker: 'KXBTC15M-T1', side: 'no', contracts: 5, marketExposure: 1.65,
    }]);

    const t0 = 1_000_000;
    const placeTimes = [];
    // Storm of ticks with advancing synthetic clocks (would be ~0.29s live)
    for (let i = 0; i < 40; i += 1) {
      const now = t0 + i * 290;
      const before = placed.length;
      await mq._flattenLiveInventory('KXBTC15M-T1', {
        bestBid: 0.40,
        bestAsk: 0.45,
        reason: 'pre_close_flatten',
        now,
      });
      if (placed.length > before) placeTimes.push(now);
    }
    assert.ok(
      placed.length <= mq.dailyStopFlattenRetries,
      `expected ≤${mq.dailyStopFlattenRetries} flatten places, got ${placed.length}`
    );
    assert.equal(mq._flattenState('KXBTC15M-T1').exhausted, true);

    // Backoff gaps between accepted attempts ≥ flattenBackoffMs (2s)
    for (let i = 1; i < placeTimes.length; i += 1) {
      assert.ok(
        placeTimes[i] - placeTimes[i - 1] >= mq.flattenBackoffMs,
        `attempt gap ${placeTimes[i] - placeTimes[i - 1]}ms < ${mq.flattenBackoffMs}`
      );
    }

    // Exhausted: further calls never place
    const before = placed.length;
    await mq._flattenLiveInventory('KXBTC15M-T1', {
      bestBid: 0.40,
      bestAsk: 0.45,
      reason: 'pre_close_flatten',
      now: t0 + 120_000,
    });
    assert.equal(placed.length, before, 'exhausted flatten must not place again');
  });

  it('single-flight rejects concurrent flatten for same ticker', async () => {
    const { mq, state, client } = makeLiveHarness();
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'yes',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 2,
      priceDecimal: 0.4,
      dryRun: false,
    }];
    mq._inv('KXBTC15M-T1').qty = 5;
    client.fetchPositions = async () => ([{
      ticker: 'KXBTC15M-T1', side: 'yes', contracts: 5, marketExposure: 2,
    }]);
    // Slow place to hold inFlight
    client.placeOrder = async (body) => {
      await sleep(80);
      return { orderId: 'slow', status: 'canceled', clientOrderId: body.client_order_id };
    };

    const p1 = mq._flattenLiveInventory('KXBTC15M-T1', {
      bestBid: 0.4, bestAsk: 0.45, reason: 'pre_close_flatten',
    });
    const p2 = mq._flattenLiveInventory('KXBTC15M-T1', {
      bestBid: 0.4, bestAsk: 0.45, reason: 'pre_close_flatten',
    });
    const [a, b] = await Promise.all([p1, p2]);
    const deferred = [a, b].filter((r) => r.reason === 'flatten_in_flight' || r.deferred);
    assert.ok(deferred.length >= 1, 'one call should defer while in-flight');
  });
});

describe('live settlement → settlements + risk_daily (Chicago day)', () => {
  it('records settlement row and Chicago risk_daily; trips daily stop on large loss', async () => {
    const store = tmpStore();
    const tz = 'America/Chicago';
    const { mq, state, client, risk } = makeLiveHarness({
      store,
      dailyLossLimit: 1.5,
      dailyRiskTz: tz,
    });

    // 5 NO @ 0.33 → yes avgEntry 0.67; YES settles → pnl = (1-0.67)*(-5) = -1.65
    mq._inv('KXBTC15M-SETTLE').qty = -5;
    mq._inv('KXBTC15M-SETTLE').avgEntry = 0.67;
    mq._inv('KXBTC15M-SETTLE').closeTime = Date.now() - 1000;
    state.openPositions = [{
      ticker: 'KXBTC15M-SETTLE',
      side: 'no',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 1.65,
      priceDecimal: 0.33,
      closeTime: Date.now() - 1000,
      dryRun: false,
    }];
    state.activeMarkets = [{
      ticker: 'KXBTC15M-SETTLE',
      closeTime: Date.now() - 1000,
      yesBid: 0.01,
      yesAsk: 0.99,
      floorStrike: 100000,
    }];

    client.fetchMarket = async (ticker) => ({
      ticker,
      status: 'finalized',
      result: 'yes',
    });

    // SOD equity includes open cost; after settle position is gone → equity drawdown
    risk.dailyGuard.ensureStartEquity(300 + 1.65, { force: true });
    const out = await mq.reconcilePaperSettlements({ now: Date.now() });
    assert.ok(out.settled >= 1, `expected settlement, got ${JSON.stringify(out)}`);
    assert.equal(mq._inv('KXBTC15M-SETTLE').qty, 0);

    const settleRow = store.getSettlement('settle-KXBTC15M-SETTLE')
      || store.getSettlement('settle-KXBTC15M-SETTLE-yes');
    assert.ok(settleRow, 'settlements row missing');
    assert.ok(Math.abs(Number(settleRow.pnl) - (-1.65)) < 1e-9, settleRow.pnl);

    const day = riskDayKey(Date.now(), tz);
    const daily = store.getDailyRisk(day);
    assert.equal(daily.day_utc, day);
    // Display fill/settle PnL; equity stop uses balance+positions vs SOD
    assert.ok(
      Math.abs(Number(daily.display_realized_pnl) - (-1.65)) < 1e-9
      || Math.abs(Number(daily.realized_pnl) - (-1.65)) < 1e-9,
      `daily=${JSON.stringify(daily)}`
    );

    // Equity drawdown vs SOD exceeds $1.50 limit → daily stop
    risk.syncEquityDailyRisk(state, { mark: 'cost' });
    assert.equal(risk.dailyGuard.isPaused(), true);
    const status = risk.getDailyLossStatus({ unrealizedPnL: 0 });
    assert.equal(status.tripped, true);
    assert.equal(status.day, day);
  });

  it('exchange /portfolio/settlements backstop books PnL when local qty is 0', async () => {
    const store = tmpStore();
    const tz = 'America/Chicago';
    const { mq, client, risk, state } = makeLiveHarness({
      store,
      dailyLossLimit: 15,
      dailyRiskTz: tz,
    });
    // Local empty (the desync that bit run #3)
    mq._inv('KXBTC15M-MISS').qty = 0;
    const { normalizeSettlement } = require('../lib/kalshi-v2');
    client.fetchSettlements = async () => ({
      settlements: [normalizeSettlement({
        ticker: 'KXBTC15M-MISS',
        market_result: 'yes',
        yes_count: 0,
        no_count: 5,
        revenue_dollars: '0.0000',
        yes_total_cost_dollars: '0.0000',
        no_total_cost_dollars: '1.6500',
        fee_cost: '0.0000',
        settled_time: new Date().toISOString(),
      })],
    });
    client.fetchFills = async () => ({
      fills: [{
        ticker: 'KXBTC15M-MISS',
        action: 'buy',
        side: 'no',
        count: 5,
        no_price_dollars: '0.3300',
        fee_cost: '0',
        created_time: new Date().toISOString(),
      }],
    });

    const out = await mq.reconcilePaperSettlements({ now: Date.now() });
    assert.ok(out.settled >= 1);
    const row = store.getSettlement('settle-KXBTC15M-MISS')
      || store.getSettlement('settle-KXBTC15M-MISS-yes');
    assert.ok(row);
    assert.ok(Math.abs(Number(row.pnl) - (-1.65)) < 1e-6);
    const day = riskDayKey(Date.now(), tz);
    assert.ok(
      Math.abs(Number(store.getDailyRisk(day).display_realized_pnl) - (-1.65)) < 1e-6
    );
    // Equity stop: seed SOD above current cash so −1.65 drawdown is visible
    risk.dailyGuard.ensureStartEquity(state.balance.total + 1.65, { force: true });
    risk.syncEquityDailyRisk(state, { mark: 'cost' });
    assert.ok(Math.abs(risk.dailyGuard.getRealized() - (-1.65)) < 1e-6);
  });

  it('closing trade (buy YES then cover via NO buy) realizes into risk_daily', async () => {
    const store = tmpStore();
    const tz = 'America/Chicago';
    const { mq, om, state } = makeLiveHarness({ store, dailyRiskTz: tz });

    // Open long YES 5 @ 0.40
    mq._registerLiveMakerOrder({
      order: { orderId: 'buy-1', status: 'resting' },
      intent: { client_order_id: 'maker-bid-1' },
      ticker: 'KXBTC15M-T1',
      side: 'yes',
      action: 'buy',
      priceDecimal: 0.40,
      contracts: 5,
      signalType: 'maker_bid',
      closeTime: Date.now() + 600_000,
      postOnly: true,
    });
    om.handleFillEvent({
      order_id: 'buy-1',
      trade_id: 't-open',
      count: 5,
      yes_price_dollars: '0.40',
      fill_count_fp: '5',
    });
    assert.equal(mq._inv('KXBTC15M-T1').qty, 5);

    // Close by buying NO 5 @ 0.55 → yes exit px = 0.45
    mq._registerLiveMakerOrder({
      order: { orderId: 'buy-no-1', status: 'resting' },
      intent: { client_order_id: 'maker-ask-1' },
      ticker: 'KXBTC15M-T1',
      side: 'no',
      action: 'buy',
      priceDecimal: 0.55,
      contracts: 5,
      signalType: 'maker_no_bid',
      closeTime: Date.now() + 600_000,
      postOnly: true,
    });
    om.handleFillEvent({
      order_id: 'buy-no-1',
      trade_id: 't-close',
      count: 5,
      yes_price_dollars: '0.45',
      fill_count_fp: '5',
    });
    assert.equal(mq._inv('KXBTC15M-T1').qty, 0);
    // Exit yesPx = 1 - 0.55 = 0.45; pnl = (0.45 - 0.40) * 5 = 0.25
    // Fill-based PnL is display-only under equity daily stop
    const day = riskDayKey(Date.now(), tz);
    const daily = store.getDailyRisk(day);
    assert.ok(
      Math.abs(Number(daily.display_realized_pnl) - 0.25) < 1e-9,
      `display_realized_pnl=${daily.display_realized_pnl}`
    );
    void state;
  });
});

describe('exchange qty preferred for caps; kill file hermetic under node:test', () => {
  it('prefers last reconcile exchQty over inflated local ledger', async () => {
    const { mq, state } = makeLiveHarness();
    // Local overcount (the 10 vs 0 blip)
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'yes',
      contracts: 10,
      filledContracts: 10,
      remainingContracts: 10,
      totalCost: 4,
      priceDecimal: 0.4,
      dryRun: false,
    }];
    mq._inv('KXBTC15M-T1').qty = 10;
    mq._lastLiveReconcile.set('KXBTC15M-T1', {
      ok: true,
      mismatch: false,
      exchQty: 0,
      localQty: 10,
      skipped: false,
    });
    assert.equal(mq._signedQty('KXBTC15M-T1'), 0);
  });

  it('ignores repo data/KILL under the test runner', () => {
    // Simulate production-like env without NODE_TEST; runner still detected via execArgv
    const killed = isLiveKillActive({ env: {} });
    assert.equal(killed.killed, false);
    // Explicit file still works
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-iso-'));
    const file = path.join(dir, 'KILL');
    fs.writeFileSync(file, '1');
    assert.equal(isLiveKillActive({ env: {}, killFile: file }).killed, true);
    assert.equal(isLiveKillActive({ env: {}, killFile: null }).killed, false);
    // Env override still wins
    assert.equal(isLiveKillActive({ env: { LIVE_KILL: '1' }, killFile: null }).killed, true);
    void DEFAULT_KILL_FILE;
  });

  it('KalshiClient write path paces placeOrder (token bucket)', async () => {
    const client = new KalshiClient({
      KALSHI_API_KEY: 'test',
      LIVE_REST_WRITE_RATE_PER_SEC: 5,
      LIVE_REST_WRITE_BURST: 2,
      KALSHI_HTTP_WRITE_MAX_RETRIES: 0,
      LIVE_429_TRIP_COUNT: 10,
    });
    client.loadPrivateKey = () => 'unused';
    client.generateAuth = () => ({ headers: {} });
    let concurrent = 0;
    let peak = 0;
    let calls = 0;
    client._rawRequest = async () => {
      calls += 1;
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await sleep(5);
      concurrent -= 1;
      return { data: { order: { order_id: `o-${calls}` } } };
    };
    // Fire more than burst; bucket should serialize beyond burst
    const jobs = [];
    for (let i = 0; i < 6; i += 1) {
      jobs.push(client.placeOrder({
        ticker: 'T',
        side: 'yes',
        action: 'buy',
        count: 1,
        yes_price: 0.5,
        client_order_id: `c-${i}`,
      }).catch(() => null));
    }
    await Promise.all(jobs);
    assert.ok(calls >= 1);
    // Peak concurrency should stay modest (bucket acquire is serial-ish with burst 2)
    assert.ok(peak <= 3, `peak concurrency ${peak}`);
  });
});
