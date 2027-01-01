'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normalizeSettlement,
  pickMoneyField,
  parseFixedPointMoney,
} = require('../lib/kalshi-v2');
const { DEFAULTS } = require('../lib/live-rate-limit');
const { riskDayKey } = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const OrderManager = require('../bot/order-manager');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const RiskManager = require('../agents/skills/trading/risk-manager');
const { DailyLossGuard } = require('../lib/daily-loss-guard');
const {
  isSuspectSettlement,
  recomputeRiskDaily,
} = require('../scripts/repair-settlements-risk-daily');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-units-'));
  return new TradingStore(path.join(dir, 't.db'));
}

describe('settlement money units', () => {
  it('prefers *_dollars and treats bare revenue/cost as cents', () => {
    assert.equal(pickMoneyField({ revenue_dollars: '8.0000', revenue: 800 }, 'revenue_dollars', 'revenue'), 8);
    assert.equal(pickMoneyField({ revenue: 800 }, 'revenue_dollars', 'revenue'), 8);
    assert.equal(parseFixedPointMoney('1.6500'), 1.65);

    const n = normalizeSettlement({
      ticker: 'KXBTC15M-27JAN010045-45',
      market_result: 'yes',
      yes_count: 8,
      no_count: 0,
      revenue: 800, // cents
      yes_total_cost: 320, // cents
      no_total_cost: 0,
      fee_cost: '0.0000',
      settled_time: '2027-01-01T06:45:00Z',
    });
    assert.equal(n.revenue, 8);
    assert.equal(n.cost, 3.2);
    assert.equal(n.pnl, null); // turnover formula removed
    assert.equal(n.settlementCashIn, 8); // revenue − fees
    assert.ok(Math.abs(n.legacyTurnoverPnl - (8 - 3.2)) < 1e-9);
    assert.equal(n.traded, true);

    const withDollars = normalizeSettlement({
      ticker: 'T',
      market_result: 'no',
      yes_count_fp: '0.00',
      no_count_fp: '5.00',
      revenue_dollars: '0.0000',
      no_total_cost_dollars: '1.6500',
      yes_total_cost_dollars: '0.0000',
      fee_cost: '0.0000',
      settled_time: '2027-01-01T06:30:00Z',
    });
    assert.equal(withDollars.revenue, 0);
    assert.equal(withDollars.cost, 1.65);
    assert.equal(withDollars.settlementCashIn, 0);
    assert.ok(Math.abs(withDollars.legacyTurnoverPnl - (-1.65)) < 1e-9);
  });
});

describe('write rate defaults', () => {
  it('defaults to 4/s burst 6', () => {
    assert.equal(DEFAULTS.LIVE_REST_WRITE_RATE_PER_SEC, 4);
    assert.equal(DEFAULTS.LIVE_REST_WRITE_BURST, 6);
  });
});

describe('exchange settlement reconcile uses dollars + Chicago day', () => {
  it('books cash-flow PnL from fills+settlements (not turnover)', async () => {
    const store = tmpStore();
    const tz = 'America/Chicago';
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.tradingStore = store;
    mq.dailyRiskTz = tz;
    const risk = new RiskManager();
    risk.tradingStore = store;
    risk.dailyLossLimit = 15;
    risk.dailyRiskTz = tz;
    risk.dailyGuard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: tz,
      label: 'primary',
      equityBased: true,
    });

    const state = {
      openPositions: [],
      pendingOrders: [],
      activeMarkets: [],
      balance: { total: 300, available: 300 },
      stats: { unrealizedPnL: 0 },
      startingBalance: 300,
    };

    const settlements = [
      {
        ticker: 'KXBTC15M-27JAN010045-45',
        market_result: 'yes',
        yes_count: 8,
        no_count: 0,
        // Mis-scaled would be 800 dollars — normalizeSettlement must yield $8 revenue
        revenue: 800,
        yes_total_cost: 320,
        no_total_cost: 0,
        fee_cost: '0',
        settled_time: '2027-01-01T12:45:00-06:00',
      },
      {
        ticker: 'KXBTC15M-27JAN010130-30',
        market_result: 'yes',
        yes_count: 0,
        no_count: 5,
        revenue_dollars: '0.0000',
        no_total_cost_dollars: '1.6500',
        yes_total_cost_dollars: '0.0000',
        fee_cost: '0.0000',
        settled_time: '2027-01-01T01:30:00-06:00',
      },
      {
        ticker: 'UNTOUCHED-MARKET',
        market_result: 'yes',
        yes_count: 0,
        no_count: 0,
        revenue: 0,
        yes_total_cost: 0,
        no_total_cost: 0,
      },
    ];

    const fills = [
      {
        ticker: 'KXBTC15M-27JAN010045-45',
        action: 'buy',
        side: 'yes',
        count: 8,
        yes_price_dollars: '0.4000',
        fee_cost: '0',
        created_time: '2027-01-01T18:30:00Z',
      },
      {
        ticker: 'KXBTC15M-27JAN010130-30',
        action: 'buy',
        side: 'no',
        count: 5,
        no_price_dollars: '0.3300',
        fee_cost: '0',
        created_time: '2027-01-01T07:20:00Z',
      },
    ];

    const client = {
      fetchSettlements: async () => ({
        settlements: settlements.map((r) => normalizeSettlement(r) || r),
      }),
      fetchFills: async () => ({ fills }),
    };

    mq.context = {
      config: { DAILY_RISK_TZ: tz, DAILY_LOSS_LIMIT: 15, LIVE_KILL_FILE: null },
      registry: {
        get: (name) => {
          if (name === 'state-manager') return { botState: state };
          if (name === 'risk-manager') return risk;
          if (name === 'order-executor') return { orderManager: null };
          return null;
        },
      },
    };

    const out = await mq._reconcileExchangeSettlements({
      client,
      state,
      now: Date.parse('2027-01-01T14:00:00-06:00'),
    });
    assert.ok(out.settled >= 1);

    // Untouched skipped
    assert.equal(store.getSettlement('settle-UNTOUCHED-MARKET'), null);

    // 12:30: fill −1.65 + settle 0 → −1.65
    const miss = store.getSettlement('settle-KXBTC15M-27JAN010130-30');
    assert.ok(miss);
    assert.ok(Math.abs(Number(miss.pnl) - (-1.65)) < 1e-6);

    // 0045-45: fill −3.20 + revenue $8 → +4.80 (NOT $800, NOT revenue-only $8)
    const win = store.getSettlement('settle-KXBTC15M-27JAN010045-45');
    assert.ok(win);
    assert.ok(Math.abs(Number(win.pnl) - 4.8) < 1e-6, `got ${win.pnl}`);
    assert.ok(Math.abs(Number(win.pnl)) < 50);

    const day = '2027-01-01';
    const daily = store.getDailyRisk(day);
    // Fill-based display only; equity stop uses balance snapshot (unchanged → ~0)
    assert.ok(
      Math.abs(Number(daily.display_realized_pnl) - (4.8 - 1.65)) < 1e-5,
      `display ${daily.display_realized_pnl}`
    );
  });
});

describe('missed exit fill + early fill buffer', () => {
  it('buffers fill before registration and harvests fills on cancel', async () => {
    const state = {
      pendingOrders: [],
      openPositions: [],
      addPendingOrder(o) { this.pendingOrders.push(o); },
      removePendingOrder(id) {
        this.pendingOrders = this.pendingOrders.filter((p) => p.orderId !== id);
      },
      addPosition(p) { this.openPositions.push(p); },
      emit() {},
      balance: { available: 300 },
    };
    const store = tmpStore();
    const client = {
      async getOrder() { return null; },
      async cancelOrder() { return {}; },
      async fetchFills() { return { fills: [] }; },
    };
    const om = new OrderManager(client, state, { logFill() {}, updateOrder() {} }, {}, store);

    // Fill arrives before pending registration (WS race)
    const early = om.handleFillEvent({
      order_id: 'ex-sell-1',
      trade_id: 'tr-1',
      count: 5,
      fill_count_fp: '5',
      yes_price_dollars: '0.45',
    });
    assert.equal(early.reason, 'buffered_unknown_order');

    const mq = new MakerQuoter();
    mq.dryRun = false;
    om.onMakerFill = (evt) => mq.onLiveMakerFill(evt);

    om.addPendingOrder({
      orderId: 'ex-sell-1',
      clientOrderId: 'maker-ask-1',
      ticker: 'KXBTC15M-27JAN010200-00',
      signalType: 'maker_ask',
      side: 'yes',
      action: 'sell',
      contracts: 5,
      fillCount: 0,
      priceDecimal: 0.45,
      placedAt: Date.now(),
      closeTime: Date.now() + 60_000,
      dryRun: false,
    });

    // Buffered fill applied → inventory reduced / fill_count set
    const pending = state.pendingOrders.find((p) => p.orderId === 'ex-sell-1');
    assert.equal(pending.fillCount, 5);
    assert.equal(mq._inv('KXBTC15M-27JAN010200-00').qty, -5);

    // Cancel harvest when exchange shows fills but pending was zeroed somehow
    om.addPendingOrder({
      orderId: 'ex-sell-2',
      clientOrderId: 'maker-ask-2',
      ticker: 'KXBTC15M-27JAN010200-00',
      signalType: 'maker_ask',
      side: 'yes',
      action: 'sell',
      contracts: 5,
      fillCount: 0,
      priceDecimal: 0.45,
      placedAt: Date.now(),
      dryRun: false,
    });
    // Seed long so sell nets flat
    mq._inv('KXBTC15M-27JAN010200-00').qty = 5;
    mq._inv('KXBTC15M-27JAN010200-00').avgEntry = 0.4;
    const harvested = om.harvestOrderFills('ex-sell-2', {
      orderId: 'ex-sell-2',
      status: 'executed',
      fillCount: 5,
      fill_count_fp: '5.00',
    }, 'test');
    assert.equal(harvested.harvested, true);
    assert.equal(mq._inv('KXBTC15M-27JAN010200-00').qty, 0);
  });

  it('nets YES and NO openPositions into one signed leg', () => {
    const state = {
      pendingOrders: [],
      openPositions: [
        {
          orderId: 'a', ticker: 'T1', side: 'yes', contracts: 5,
          filledContracts: 5, remainingContracts: 5, totalCost: 2, priceDecimal: 0.4,
        },
        {
          orderId: 'b', ticker: 'T1', side: 'no', contracts: 5,
          filledContracts: 5, remainingContracts: 5, totalCost: 1.65, priceDecimal: 0.33,
        },
      ],
      addPosition(p) { this.openPositions.push(p); },
      emit() {},
    };
    const om = new OrderManager({}, state, null, {}, null);
    const net = om.netOpenPositionsForTicker('T1');
    assert.equal(net, null); // fully netted
    assert.equal(state.openPositions.filter((p) => p.ticker === 'T1').length, 0);

    state.openPositions = [
      {
        orderId: 'c', ticker: 'T2', side: 'yes', contracts: 5,
        filledContracts: 5, remainingContracts: 5, totalCost: 2, priceDecimal: 0.4,
      },
      {
        orderId: 'd', ticker: 'T2', side: 'no', contracts: 2,
        filledContracts: 2, remainingContracts: 2, totalCost: 0.6, priceDecimal: 0.3,
      },
    ];
    const net2 = om.netOpenPositionsForTicker('T2');
    assert.equal(net2.side, 'yes');
    assert.equal(net2.contracts, 3);
    assert.equal(state.openPositions.length, 1);
  });
});

describe('repair script suspects cents-as-dollars rows', () => {
  it('flags +800 settle and recomputes risk_daily', () => {
    const store = tmpStore();
    store._repairTz = 'America/Chicago';
    const at = Date.parse('2027-01-01T12:00:00-06:00');
    store.recordSettlement({
      orderId: 'settle-KXBTC15M-BAD',
      ticker: 'KXBTC15M-BAD',
      side: 'yes',
      filled: 8,
      won: true,
      pnl: 800,
      payout: 800,
      cost: 0,
      result: 'yes',
      settledAt: at,
    });
    store.recordSettlement({
      orderId: 'settle-KXBTC15M-GOOD',
      ticker: 'KXBTC15M-GOOD',
      side: 'no',
      filled: 5,
      won: false,
      pnl: -1.65,
      payout: 0,
      cost: 1.65,
      result: 'yes',
      settledAt: at,
    });
    assert.equal(isSuspectSettlement(store.getSettlement('settle-KXBTC15M-BAD')), true);
    assert.equal(isSuspectSettlement(store.getSettlement('settle-KXBTC15M-GOOD')), false);

    store.deleteSettlement('settle-KXBTC15M-BAD');
    const out = recomputeRiskDaily(store, '2027-01-01');
    assert.ok(Math.abs(out.next.realized_pnl - (-1.65)) < 1e-9);
  });
});

describe('live amend uses one write path when available', () => {
  it('amends bid price without cancel+place', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    const amends = [];
    const client = {
      amendOrder: async (id, body) => {
        amends.push({ id, body });
        return {
          orderId: id,
          clientOrderId: body.updatedClientOrderId,
          fillCount: 0,
          remainingCount: Number(body.count),
          status: 'resting',
        };
      },
    };
    const state = {
      pendingOrders: [{
        orderId: 'bid-1',
        clientOrderId: 'maker-bid-old',
        ticker: 'T1',
        signalType: 'maker_bid',
        side: 'yes',
        action: 'buy',
        fillCount: 0,
        contracts: 5,
        priceDecimal: 0.40,
      }],
      openPositions: [],
    };
    mq.context = {
      registry: {
        get: (name) => {
          if (name === 'state-manager') return { botState: state };
          if (name === 'order-executor') return { orderManager: { harvestOrderFills() {} } };
          return null;
        },
      },
    };
    const existing = {
      bidOrderId: 'bid-1',
      askOrderId: null,
      bid: 0.40,
      ask: null,
      bidRemaining: 5,
      askRemaining: 0,
    };
    const out = await mq._tryAmendLiveQuotes({
      ticker: 'T1',
      existing,
      quotes: { bid: 0.41, ask: null },
      wantBidSz: 5,
      wantAskSz: 0,
      inventory: 0,
      market: { closeTime: Date.now() + 600_000 },
      fair: { probUp: 0.42 },
      now: Date.now(),
      client,
      tick: 0.01,
      orderExecutor: { orderManager: null },
    });
    assert.equal(out.ok, true);
    assert.equal(amends.length, 1);
    assert.equal(Number(amends[0].body.price), 0.41);
  });
});
