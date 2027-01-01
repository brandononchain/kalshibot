'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isLiveKillActive,
  FillDedupe,
  liveExposureUsd,
  fillKeyFromEvent,
} = require('../lib/live-maker-safety');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeLiveHarness({
  positions = [],
  openOrders = [],
  cancelFailIds = new Set(),
  getOrderStatus = {},
} = {}) {
  const state = {
    openPositions: [...positions],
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

  const client = {
    placeOrder: async (body) => {
      const orderId = `ex-${orderSeq++}`;
      placed.push({ orderId, body });
      return { orderId, status: 'resting', clientOrderId: body.client_order_id };
    },
    cancelOrder: async (id) => {
      if (cancelFailIds.has(id)) {
        const err = new Error('cancel failed');
        throw err;
      }
      cancelled.push(id);
      getOrderStatus[id] = 'canceled';
      return { status: 'canceled' };
    },
    getOrder: async (id) => {
      const st = getOrderStatus[id] || 'canceled';
      return { orderId: id, status: st, fill_count_fp: '0' };
    },
    fetchOpenOrders: async ({ ticker } = {}) => {
      return openOrders.filter((o) => !ticker || o.ticker === ticker)
        .filter((o) => getOrderStatus[o.orderId] !== 'canceled');
    },
    fetchPositions: async () => positions.map((p) => ({
      ticker: p.ticker,
      side: p.side,
      contracts: p.contracts || p.remainingContracts,
      marketExposure: p.totalCost || 0,
    })),
    fetchFills: async () => ({ fills: [] }),
  };

  const mq = new MakerQuoter();
  mq.enabled = true;
  mq.dryRun = false;
  mq.staleBookGapMs = 0;
  mq.liveReconcileMs = 0; // always reconcile in tests
  mq.cancelAckTimeoutMs = 200;
  mq.maxContractsPerOrder = 5;
  mq.baseHalfSpread = 0.02;
  mq.delta = 0.02;
  mq.maxHalfSpread = 0.06;
  mq.twoSidedFlatQuoting = true;
  mq.flattenAllowTaker = true;
  mq.noNewInventorySecs = 0;
  mq.flattenSecs = 90;
  mq.paperCash = 300;

  const om = new OrderManager(client, state, null, { ORDER_POLL_INTERVAL: 60000 });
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
      NO_NEW_INVENTORY_SECS: 0,
      LIVE_RECONCILE_MS: 0,
      CANCEL_ACK_TIMEOUT_MS: 200,
      LIVE_KILL_FILE: null, // hermetic: ignore repo data/KILL
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') return { botState: state };
        if (name === 'order-executor') return orderExecutor;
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
        if (name === 'risk-manager') {
          return {
            isTradingAllowed: () => ({ allowed: true }),
            getDailyLossStatus: () => ({ tripped: false }),
          };
        }
        return null;
      },
    },
  };

  return { mq, state, client, om, orderExecutor, placed, cancelled, getOrderStatus };
}

describe('live-maker-safety helpers', () => {
  it('kill switch from env and file', () => {
    assert.equal(isLiveKillActive({ env: {} }).killed, false);
    assert.equal(isLiveKillActive({ env: { LIVE_KILL: '1' } }).killed, true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-'));
    const file = path.join(dir, 'KILL');
    fs.writeFileSync(file, '1');
    assert.equal(isLiveKillActive({ env: {}, killFile: file }).killed, true);
  });

  it('FillDedupe is idempotent', () => {
    const d = new FillDedupe();
    assert.equal(d.accept('a'), true);
    assert.equal(d.accept('a'), false);
    assert.equal(fillKeyFromEvent({ trade_id: 't1' }), 't1');
  });

  it('liveExposureUsd counts position + resting buys only', () => {
    const exp = liveExposureUsd({
      openPositions: [{ totalCost: 20, dryRun: false }],
      pendingOrders: [
        { action: 'buy', reservedCost: 10, dryRun: false },
        { action: 'sell', reservedCost: 99, dryRun: false },
      ],
      additionalBuyNotional: 5,
    });
    assert.equal(exp.total, 35);
  });
});

describe('live maker order registration + fills', () => {
  it('registers live maker orders and applies WS fills to inventory', async () => {
    const { mq, state, om, placed } = makeLiveHarness();
    // Seed empty exchange
    const out = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    // May or may not quote depending on fair/post-only — force register path
    if (!out.quoted) {
      // Manually register as quoteMarket would
      const order = { orderId: 'ex-manual', status: 'resting' };
      mq._registerLiveMakerOrder({
        order,
        intent: { client_order_id: 'maker-bid-1' },
        ticker: 'KXBTC15M-T1',
        side: 'yes',
        action: 'buy',
        priceDecimal: 0.40,
        contracts: 5,
        signalType: 'maker_bid',
        closeTime: Date.now() + 600_000,
      });
      mq.activeQuotes.set('KXBTC15M-T1', {
        bidOrderId: 'ex-manual',
        askOrderId: null,
        bidRemaining: 5,
        askRemaining: 0,
      });
    }

    assert.ok(state.pendingOrders.length >= 1, 'pending orders registered');
    const pending = state.pendingOrders.find((p) => String(p.signalType).startsWith('maker'));
    assert.ok(pending);

    const fillRes = om.handleFillEvent({
      order_id: pending.orderId,
      trade_id: 'trade-1',
      count: 3,
      yes_price_dollars: '0.40',
      fill_count_fp: '3',
    });
    assert.equal(fillRes.applied, true);
    assert.equal(mq._inv('KXBTC15M-T1').qty, 3);

    // Duplicate trade_id ignored
    const dup = om.handleFillEvent({
      order_id: pending.orderId,
      trade_id: 'trade-1',
      count: 3,
      fill_count_fp: '3',
    });
    assert.equal(dup.applied, false);
    assert.equal(mq._inv('KXBTC15M-T1').qty, 3);

    // Caps bind against real position
    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxTotalExposureUsd = 50;
    ex.maxPositionSize = 5;
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'yes',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 2.0,
      priceDecimal: 0.4,
    }];
    const blocked = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.4,
      state,
      action: 'buy',
      ticker: 'KXBTC15M-T1',
      currentPositionContracts: 5,
    });
    assert.equal(blocked.reason, 'max_position_size');
  });
});

describe('cancel failure does not stack', () => {
  it('skips place when cancel is unconfirmed', async () => {
    const stickyId = 'sticky-1';
    const openOrders = [{
      orderId: stickyId,
      clientOrderId: 'maker-bid-old',
      ticker: 'KXBTC15M-T1',
      outcomeSide: 'yes',
      action: 'buy',
      yesPrice: 0.4,
      remainingCount: 5,
    }];
    const getOrderStatus = { [stickyId]: 'resting' };
    const { mq, placed, client } = makeLiveHarness({
      openOrders,
      getOrderStatus,
    });
    // Cancel appears to succeed but order remains resting on exchange
    client.cancelOrder = async () => ({ status: 'ok' });
    client.getOrder = async (id) => ({ orderId: id, status: 'resting', fill_count_fp: '0' });
    client.fetchOpenOrders = async () => openOrders;

    mq.activeQuotes.set('KXBTC15M-T1', {
      bidOrderId: stickyId,
      askOrderId: null,
      bid: 0.40,
      ask: null,
      bidRemaining: 5,
      askRemaining: 0,
    });
    mq.cancelAckTimeoutMs = 150;

    const before = placed.length;
    const out = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    assert.equal(out.quoted, false);
    assert.equal(out.reason, 'cancel_unconfirmed');
    assert.equal(placed.length, before, 'no new orders placed');
  });
});

describe('reconcile mismatch blocks inventory add', () => {
  it('adopts exchange qty and blocks new long when mismatched', async () => {
    const { mq, state } = makeLiveHarness({
      positions: [{
        ticker: 'KXBTC15M-T1',
        side: 'yes',
        contracts: 5,
        totalCost: 2.0,
      }],
    });
    // Local thinks flat
    state.openPositions = [];
    mq._inv('KXBTC15M-T1').qty = 0;

    const recon = await mq.reconcileTickerLive('KXBTC15M-T1', { force: true });
    assert.equal(recon.mismatch, true);
    assert.equal(recon.exchQty, 5);
    assert.equal(mq._inv('KXBTC15M-T1').qty, 5);
    assert.equal(recon.blockAddInventory, true);
  });
});

describe('live kill switch', () => {
  it('quoteMarket cancels and stops when LIVE_KILL=1', async () => {
    const prev = process.env.LIVE_KILL;
    process.env.LIVE_KILL = '1';
    try {
      const { mq, cancelled } = makeLiveHarness();
      mq.activeQuotes.set('KXBTC15M-T1', {
        bidOrderId: 'ex-1',
        askOrderId: null,
        bidRemaining: 1,
        askRemaining: 0,
      });
      const out = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
      assert.equal(out.reason, 'live_kill');
      assert.equal(out.quoted, false);
    } finally {
      if (prev === undefined) delete process.env.LIVE_KILL;
      else process.env.LIVE_KILL = prev;
    }
  });
});

describe('pre-close and daily-stop flatten use live inventory', () => {
  it('flattenLiveInventory places IOC and verifies', async () => {
    const { mq, state, placed } = makeLiveHarness({
      positions: [{
        ticker: 'KXBTC15M-T1',
        side: 'yes',
        contracts: 5,
        totalCost: 2.0,
      }],
    });
    state.openPositions = [{
      ticker: 'KXBTC15M-T1',
      side: 'yes',
      contracts: 5,
      filledContracts: 5,
      remainingContracts: 5,
      totalCost: 2.0,
      priceDecimal: 0.4,
      dryRun: false,
    }];
    mq._inv('KXBTC15M-T1').qty = 5;
    mq.maxContractsPerOrder = 5;

    // After flatten place, fetchPositions returns flat
    const client = mq.context.registry.get('kalshi-market-data').getClient();
    const origFetch = client.fetchPositions;
    let calls = 0;
    client.fetchPositions = async () => {
      calls += 1;
      if (calls > 1) return [];
      return origFetch();
    };
    client.fetchOpenOrders = async () => [];

    const flat = await mq._flattenLiveInventory('KXBTC15M-T1', {
      bestBid: 0.40,
      bestAsk: 0.45,
      reason: 'pre_close_flatten',
    });
    assert.ok(placed.length >= 1);
    const cid = String(placed[0].body.client_order_id || '');
    assert.ok(cid.includes('maker-preclose-'), cid);
    assert.equal(placed[0].body.post_only, false);
    assert.equal(flat.tag, 'preclose');
    assert.equal(flat.live, true);
  });
});
