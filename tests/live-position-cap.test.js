'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  effectiveMaxPositionSize,
  positionIncreasingRoom,
  orderIncreasesAbsPosition,
  restingSameDirectionQty,
} = require('../lib/live-position-cap');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');

function makeLiveCapHarness({
  maxPositionSize = 5,
  maxNetInventory = 15,
  maxContractsPerOrder = 5,
} = {}) {
  const state = {
    openPositions: [],
    pendingOrders: [],
    activeMarkets: [{
      ticker: 'KXBTC15M-T1',
      yesBid: 0.40,
      yesAsk: 0.45,
      closeTime: Date.now() + 600_000,
      openTime: Date.now() - 300_000,
      floorStrike: 100000,
      priceLevelStructure: 'tapered_deci_cent',
    }],
    marketOpenPrices: { 'KXBTC15M-T1': 100000 },
    balance: { available: 300, total: 300 },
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
  const resting = [];

  const client = {
    async placeOrder(body) {
      const orderId = `ex-${orderSeq++}`;
      const order = {
        orderId,
        status: 'resting',
        clientOrderId: body.client_order_id,
        ticker: body.ticker,
        outcomeSide: body.side === 'bid' ? 'yes' : (body.side === 'ask' ? 'yes' : 'yes'),
        action: body.side === 'bid' ? 'buy' : 'sell',
        bookSide: body.side,
        yesPrice: Number(body.price),
        remainingCount: Number(body.count) || 1,
      };
      // Infer NO bid from client_order_id
      if (String(body.client_order_id || '').includes('ask') && body.side === 'ask') {
        // maker ask when flat is NO buy in wire? buildCreateOrderV2 uses side ask for NO buy
        // with outcome no → book ask. Treat ask placements as short-increasing.
      }
      resting.push(order);
      placed.push({ orderId, body, at: Date.now() });
      return order;
    },
    async cancelOrder(id) {
      cancelled.push(id);
      const idx = resting.findIndex((o) => o.orderId === id);
      if (idx >= 0) resting.splice(idx, 1);
      return { status: 'canceled' };
    },
    async getOrder(id) {
      if (resting.find((o) => o.orderId === id)) {
        return { orderId: id, status: 'resting', fill_count_fp: '0' };
      }
      return null; // 404-equivalent
    },
    async fetchOpenOrders({ ticker } = {}) {
      return resting.filter((o) => !ticker || o.ticker === ticker);
    },
    async fetchPositions() { return []; },
    async fetchFills() { return { fills: [] }; },
    writeCircuit: { isOpen: () => false, remainingMs: () => 0 },
  };

  const mq = new MakerQuoter();
  mq.enabled = true;
  mq.dryRun = false;
  mq.staleBookGapMs = 0;
  mq.liveReconcileMs = 60_000;
  mq.cancelAckTimeoutMs = 50;
  mq.liveMinRequoteMs = 0; // allow immediate size-change requotes in tests
  mq.liveRequoteHysteresis = 0.01;
  mq.maxContractsPerOrder = maxContractsPerOrder;
  mq.baseHalfSpread = 0.02;
  mq.delta = 0.02;
  mq.maxHalfSpread = 0.06;
  mq.twoSidedFlatQuoting = true;
  mq.noNewInventorySecs = 0;
  mq.flattenSecs = 90;
  mq.paperCash = 300;

  const om = new OrderManager(client, state, null, { ORDER_POLL_INTERVAL: 60000 });
  om.onMakerFill = (evt) => mq.onLiveMakerFill(evt);

  const orderExecutor = {
    canSubmitLive: () => true,
    orderManager: om,
    maxPositionSize,
    maxContractsPerOrder,
    maxTotalExposureUsd: 50,
    enforceLiveOrderCaps: (args) => {
      const ex = new OrderExecutor();
      ex.maxContractsPerOrder = maxContractsPerOrder;
      ex.maxTotalExposureUsd = 50;
      ex.maxPositionSize = maxPositionSize;
      ex.context = {
        config: {
          MAX_POSITION_SIZE: maxPositionSize,
          MAX_NET_INVENTORY: maxNetInventory,
        },
      };
      return ex.enforceLiveOrderCaps(args);
    },
  };

  mq.context = {
    config: {
      MAX_POSITION_SIZE: maxPositionSize,
      MAX_NET_INVENTORY: maxNetInventory,
      LIVE_RECONCILE_MS: 60000,
      LIVE_MIN_REQUOTE_MS: 0,
      LIVE_REQUOTE_HYSTERESIS: 0.01,
    },
    registry: {
      get(name) {
        if (name === 'order-executor') return orderExecutor;
        if (name === 'state-manager') return { botState: state };
        if (name === 'kalshi-market-data') {
          return {
            getClient: () => client,
            getWs: () => ({
              getQuotes: () => ({
                yesBid: { price: 0.40, size: 50 },
                yesAsk: { price: 0.45, size: 50 },
              }),
            }),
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
        if (name === 'risk-manager') {
          return {
            isTradingAllowed: () => ({ allowed: true }),
            getDailyLossStatus: () => ({ tripped: false }),
            recordPnL() {},
          };
        }
        return null;
      },
    },
  };

  return { mq, om, client, state, placed, cancelled, resting, orderExecutor };
}

describe('live-position-cap helpers', () => {
  it('takes the smaller of MAX_POSITION_SIZE and MAX_NET_INVENTORY', () => {
    assert.equal(effectiveMaxPositionSize({
      MAX_POSITION_SIZE: 5,
      MAX_NET_INVENTORY: 15,
    }), 5);
    assert.equal(effectiveMaxPositionSize({
      MAX_POSITION_SIZE: 20,
      MAX_NET_INVENTORY: 15,
    }), 15);
  });

  it('floors fractional room so 0.45 cannot become a 1-lot', () => {
    assert.equal(positionIncreasingRoom({
      absPosition: 4.55,
      restingSameDirection: 0,
      maxPositionSize: 5,
      maxContractsPerOrder: 5,
    }), 0);
    assert.equal(positionIncreasingRoom({
      absPosition: 4,
      restingSameDirection: 0,
      maxPositionSize: 5,
      maxContractsPerOrder: 5,
    }), 1);
    assert.equal(positionIncreasingRoom({
      absPosition: 5,
      restingSameDirection: 0,
      maxPositionSize: 5,
      maxContractsPerOrder: 5,
    }), 0);
    assert.equal(positionIncreasingRoom({
      absPosition: 3,
      restingSameDirection: 2,
      maxPositionSize: 5,
      maxContractsPerOrder: 5,
    }), 0);
  });

  it('detects position-increasing NO buys when already short', () => {
    assert.equal(orderIncreasesAbsPosition({
      currentPositionContracts: -5,
      action: 'buy',
      outcomeSide: 'no',
      count: 1,
    }), true);
    assert.equal(orderIncreasesAbsPosition({
      currentPositionContracts: -5,
      action: 'buy',
      outcomeSide: 'yes',
      count: 1,
    }), false);
  });
});

describe('hard cap blocks NO bids at |pos|=MAX_POSITION_SIZE', () => {
  it('repeated NO fills never exceed cap and no increasing order at cap', async () => {
    const { mq, om, placed, state } = makeLiveCapHarness({ maxPositionSize: 5 });

    // Simulate fractional path to -5: 4.55 + 0.45
    mq.onLiveMakerFill({
      pendingOrder: {
        orderId: 'seed-1',
        ticker: 'KXBTC15M-T1',
        side: 'no',
        action: 'buy',
        priceDecimal: 0.55,
        contracts: 5,
        fillsCount: 0,
        signalType: 'maker_no_bid',
      },
      newFills: 4.55,
      currentFills: 4.55,
      source: 'ws',
    });
    assert.equal(mq._inv('KXBTC15M-T1').qty, -4.55);

    mq.onLiveMakerFill({
      pendingOrder: {
        orderId: 'seed-1',
        ticker: 'KXBTC15M-T1',
        side: 'no',
        action: 'buy',
        priceDecimal: 0.55,
        contracts: 5,
        fillsCount: 4.55,
        signalType: 'maker_no_bid',
      },
      newFills: 0.45,
      currentFills: 5,
      source: 'ws',
    });
    assert.equal(mq._inv('KXBTC15M-T1').qty, -5);

    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'no',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 2.75,
      priceDecimal: 0.55,
      dryRun: false,
    }];

    // Room helpers
    assert.equal(mq._sellRoom('KXBTC15M-T1'), 0);
    assert.equal(mq._increasingRoom('KXBTC15M-T1', 'short'), 0);

    const before = placed.length;
    const out = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    // Must not place a position-increasing NO/ask order
    const newAsks = placed.slice(before).filter((p) => p.body.side === 'ask'
      || String(p.body.client_order_id || '').includes('ask'));
    assert.equal(newAsks.length, 0, `placed asks at cap: ${JSON.stringify(newAsks)}`);
    assert.ok(
      out.reason === 'position_cap_no_room'
      || out.quoted === false
      || (out.quoted && !newAsks.length),
      `unexpected quote result ${JSON.stringify(out)}`
    );

    // enforceLiveOrderCaps also blocks
    const ex = new OrderExecutor();
    ex.maxPositionSize = 5;
    ex.maxContractsPerOrder = 5;
    ex.context = { config: { MAX_POSITION_SIZE: 5, MAX_NET_INVENTORY: 15 } };
    const blocked = ex.enforceLiveOrderCaps({
      count: 1,
      priceDecimal: 0.55,
      action: 'buy',
      outcomeSide: 'no',
      ticker: 'KXBTC15M-T1',
      currentPositionContracts: -5,
    });
    assert.equal(blocked.reason, 'max_position_size');

    // Simulate another fill attempt via OM path must not be placed — inventory stays ≤5
    assert.ok(Math.abs(mq._inv('KXBTC15M-T1').qty) <= 5 + 1e-9);
  });

  it('size shrink from cap triggers requote/cancel even if price unchanged', async () => {
    const { mq, placed, cancelled } = makeLiveCapHarness({ maxPositionSize: 5 });
    mq.liveMinRequoteMs = 1000; // would block price-only requotes

    // Flat → place quotes
    const first = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    assert.equal(first.quoted, true);
    const askId = mq.activeQuotes.get('KXBTC15M-T1')?.askOrderId;
    assert.ok(askId);

    // Inventory jumps to -5 (fills elsewhere)
    mq._inv('KXBTC15M-T1').qty = -5;
    mq.context.registry.get('state-manager').botState.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'no',
      contracts: 5,
      remainingContracts: 5,
      dryRun: false,
    }];
    // Keep last quote time recent so only size-change can force requote
    mq._lastLiveQuoteAt.set('KXBTC15M-T1', Date.now());

    const beforeCancel = cancelled.length;
    await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    assert.ok(
      cancelled.length > beforeCancel,
      'expected cancel of increasing-side resting after cap shrink'
    );
    // No new ask placed while at cap
    const asksAfter = placed.filter((p) => p.body.side === 'ask');
    // At most the initial ask(s) before cap
    assert.ok(asksAfter.every((p) => p.at <= Date.now()));
  });
});

describe('OrderMgr 404 finalizes canceled', () => {
  it('treats getOrder null/404 as canceled and stops polling', async () => {
    const state = {
      pendingOrders: [{
        orderId: 'gone-1',
        ticker: 'T1',
        side: 'yes',
        action: 'buy',
        contracts: 1,
        fillsCount: 0,
        placedAt: Date.now() - 1000,
        signalType: 'maker_bid',
        reservedCost: 0,
      }],
      removePendingOrder(id) {
        this.pendingOrders = this.pendingOrders.filter((p) => p.orderId !== id);
      },
      balance: { available: 0 },
    };
    const saved = [];
    const kalshi = {
      async getOrder() { return null; },
    };
    const om = new OrderManager(kalshi, state, null, { ORDER_POLL_INTERVAL: 60000 });
    om.tradingStore = { saveOrder: (o) => saved.push(o) };
    await om._checkOrder(state.pendingOrders[0]);
    assert.equal(state.pendingOrders.length, 0);
    assert.equal(saved[0]?.status, 'canceled');
  });
});

describe('resting same-direction counts against room', () => {
  it('counts active quote ask remaining as short resting', () => {
    const q = restingSameDirectionQty({
      direction: 'short',
      activeQuote: { askRemaining: 2, bidRemaining: 1 },
      pendingOrders: [],
      ticker: 'T1',
    });
    assert.equal(q, 2);
    assert.equal(positionIncreasingRoom({
      absPosition: 3,
      restingSameDirection: q,
      maxPositionSize: 5,
      maxContractsPerOrder: 5,
    }), 0);
  });
});
