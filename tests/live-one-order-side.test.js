'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');
const {
  LiveOrderSideRegistry,
  bookSideFromIntent,
} = require('../lib/live-order-side-registry');
const { FillDedupe, fillKeyFromEvent } = require('../lib/live-maker-safety');

describe('LiveOrderSideRegistry', () => {
  it('blocks place while resting / placing / amending / canceling', () => {
    const reg = new LiveOrderSideRegistry();
    assert.equal(reg.canPlace('T1', 'bid'), true);
    reg.markPlacing('T1', 'bid', { clientOrderId: 'c1', contracts: 5 });
    assert.equal(reg.canPlace('T1', 'bid'), false);
    assert.equal(reg.canPlace('T1', 'ask'), true);
    reg.markResting('T1', 'bid', { orderId: 'o1', contracts: 5, remaining: 5 });
    assert.equal(reg.canPlace('T1', 'bid'), false);
    reg.markAmending('T1', 'bid', { orderId: 'o1' });
    assert.equal(reg.canPlace('T1', 'bid'), false);
    reg.markCanceling('T1', 'bid', { orderId: 'o1' });
    assert.equal(reg.canPlace('T1', 'bid'), false);
    reg.clear('T1', 'bid');
    assert.equal(reg.canPlace('T1', 'bid'), true);
  });

  it('bookSideFromIntent maps NO buy → ask', () => {
    assert.equal(bookSideFromIntent({ action: 'buy', outcomeSide: 'yes' }), 'bid');
    assert.equal(bookSideFromIntent({ action: 'buy', outcomeSide: 'no' }), 'ask');
    assert.equal(bookSideFromIntent({ action: 'sell', outcomeSide: 'yes' }), 'ask');
  });
});

describe('amend 404 while old order still resting → no second place', () => {
  it('keeps tracking resting order and does not clear for replace', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveMinRequoteMs = 0;
    mq.livePostFillRequoteMs = 0;

    const amends = [];
    const places = [];
    const resting = new Map([
      ['bid-old', {
        orderId: 'bid-old',
        status: 'resting',
        clientOrderId: 'maker-bid-old',
        bookSide: 'bid',
        yesPrice: 0.45,
        remainingCount: 5,
        fillCount: 0,
      }],
    ]);

    const client = {
      amendOrder: async (id, body) => {
        amends.push({ id, body });
        const err = new Error('not found');
        err.status = 404;
        throw err;
      },
      getOrder: async (id) => resting.get(id) || null,
      fetchOpenOrders: async () => [...resting.values()],
      placeOrder: async (body) => {
        places.push(body);
        return { orderId: `new-${places.length}`, status: 'resting', remainingCount: 5 };
      },
    };

    const state = {
      pendingOrders: [{
        orderId: 'bid-old',
        clientOrderId: 'maker-bid-old',
        ticker: 'T-STACK',
        signalType: 'maker_bid',
        side: 'yes',
        action: 'buy',
        fillCount: 0,
        contracts: 5,
        priceDecimal: 0.45,
      }],
      openPositions: [],
    };

    mq.context = {
      registry: {
        get(name) {
          if (name === 'state-manager') return { botState: state };
          if (name === 'order-executor') {
            return {
              orderManager: { harvestOrderFills() {}, addPendingOrder() {} },
              canSubmitLive: () => true,
            };
          }
          return null;
        },
      },
    };

    mq._sideRegistry.markResting('T-STACK', 'bid', {
      orderId: 'bid-old', contracts: 5, remaining: 5, price: 0.45,
    });

    const existing = {
      bidOrderId: 'bid-old',
      askOrderId: null,
      bid: 0.45,
      ask: null,
      bidRemaining: 5,
      askRemaining: 0,
    };

    const out = await mq._tryAmendLiveQuotes({
      ticker: 'T-STACK',
      existing,
      quotes: { bid: 0.46, ask: null },
      wantBidSz: 5,
      wantAskSz: 0,
      inventory: 0,
      market: { closeTime: Date.now() + 600_000 },
      fair: { probUp: 0.47 },
      now: Date.now(),
      client,
      tick: 0.01,
      orderExecutor: {},
    });

    assert.equal(amends.length, 1);
    // Must keep tracking — not clear for a second place
    assert.equal(existing.bidOrderId, 'bid-old');
    assert.equal(out.ok, true);
    assert.equal(out.result?.reason, 'amend_kept_resting');
    assert.equal(mq._sideRegistry.canPlace('T-STACK', 'bid'), false);
    assert.equal(places.length, 0);
  });

  it('registry canPlace blocks a second place while canceling', () => {
    const mq = new MakerQuoter();
    mq._sideRegistry.markCanceling('T2', 'ask', { orderId: 'a1' });
    assert.equal(mq._sideRegistry.canPlace('T2', 'ask'), false);
    assert.equal(mq._sideRegistry.blockReason('T2', 'ask').reason, 'side_canceling');
  });
});

describe('fill dedupe across WS + REST/harvest', () => {
  it('applies the same trade_id only once; harvest watermark cannot re-apply', () => {
    const state = {
      pendingOrders: [],
      openPositions: [],
      addPendingOrder(o) { this.pendingOrders.push(o); },
      removePendingOrder(id) {
        this.pendingOrders = this.pendingOrders.filter((p) => p.orderId !== id);
      },
      addPosition(p) { this.openPositions.push(p); },
      emit() {},
    };
    const client = {};
    const om = new OrderManager(client, state, null, {});
    let makerCalls = 0;
    let makerQtyDelta = 0;
    om.onMakerFill = ({ newFills }) => {
      makerCalls += 1;
      makerQtyDelta += newFills;
    };

    const pending = {
      orderId: 'ord-236038',
      clientOrderId: 'maker-ask-1',
      ticker: 'KXBTC15M-T',
      signalType: 'maker_no_bid',
      side: 'no',
      action: 'buy',
      contracts: 5,
      fillCount: 0,
      priceDecimal: 0.45,
      placedAt: Date.now(),
      closeTime: Date.now() + 600_000,
      dryRun: false,
    };
    om.addPendingOrder(pending);

    const fill = {
      order_id: 'ord-236038',
      trade_id: 'trade-dup-1',
      count_fp: '5.00',
      fill_count_fp: '5.00',
      yes_price_dollars: '0.5500',
    };
    assert.equal(fillKeyFromEvent(fill), 'trade-dup-1');

    const a = om.handleFillEvent(fill);
    assert.equal(a.applied, true);
    assert.equal(makerCalls, 1);
    assert.equal(makerQtyDelta, 5);

    // Same WS event again
    const b = om.handleFillEvent(fill);
    assert.equal(b.reason, 'duplicate');
    assert.equal(makerCalls, 1);

    // Harvest/REST with same cumulative fill_count must not re-apply
    const h = om.harvestOrderFills('ord-236038', {
      orderId: 'ord-236038',
      fill_count_fp: '5.00',
      fillCount: 5,
      status: 'executed',
    }, 'cancel_harvest');
    assert.equal(h.harvested, false);
    // Either already at watermark (no new fills) or explicit duplicate key
    assert.ok(h.reason === 'duplicate' || h.fillCount === 5);
    assert.equal(makerCalls, 1);
    assert.equal(makerQtyDelta, 5);

    // Force a harvest path that sees a higher watermark already claimed by WS
    pending.fillCount = 0;
    const h2 = om.harvestOrderFills('ord-236038', {
      orderId: 'ord-236038',
      fill_count_fp: '5.00',
      fillCount: 5,
      status: 'executed',
    }, 'cancel_harvest');
    assert.equal(h2.harvested, false);
    assert.equal(h2.reason, 'duplicate');
    assert.equal(makerCalls, 1);
    assert.equal(makerQtyDelta, 5);
  });

  it('maker inventory onLiveMakerFill also dedupes by tradeId', () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    const pending = {
      orderId: 'o1',
      ticker: 'T1',
      side: 'no',
      action: 'buy',
      priceDecimal: 0.45,
      signalType: 'maker_no_bid',
    };
    mq.onLiveMakerFill({
      pendingOrder: pending,
      newFills: 5,
      currentFills: 5,
      source: 'ws',
      fillMeta: { tradeId: 't-1' },
    });
    assert.equal(mq._inv('T1').qty, -5);
    mq.onLiveMakerFill({
      pendingOrder: pending,
      newFills: 5,
      currentFills: 5,
      source: 'harvest',
      fillMeta: { tradeId: 't-1' },
    });
    assert.equal(mq._inv('T1').qty, -5, 'duplicate trade must not double inventory');
  });
});

describe('position cap with resting + in-flight', () => {
  it('enforceLiveOrderCaps rejects when |pos| + resting + new > MAX_POSITION_SIZE', () => {
    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxPositionSize = 5;
    ex.maxTotalExposureUsd = 100;
    const blocked = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.45,
      state: { openPositions: [], pendingOrders: [] },
      action: 'buy',
      outcomeSide: 'no',
      ticker: 'T',
      currentPositionContracts: -5, // already short 5
      restingSameDirection: 5, // another short-increasing resting/in-flight
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.reason, 'max_position_size');
  });

  it('|exchange position| cannot exceed 5 when second same-dir place is attempted', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.maxContractsPerOrder = 5;
    mq.maxPositionSize = 5;
    mq._sideRegistry.markResting('T-CAP', 'ask', {
      orderId: 'ask-1',
      contracts: 5,
      remaining: 5,
      price: 0.45,
    });
    // Already short 5 via exchange reconcile
    mq._lastLiveReconcile.set('T-CAP', {
      ok: true, exchQty: -5, skipped: false,
    });
    mq._inv('T-CAP').qty = -5;

    const resting = mq._restingAndInFlightSameDir('T-CAP', 'short');
    assert.equal(resting, 5);

    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxPositionSize = 5;
    const cap = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.45,
      state: { openPositions: [], pendingOrders: [] },
      action: 'buy',
      outcomeSide: 'no',
      ticker: 'T-CAP',
      currentPositionContracts: -5,
      restingSameDirection: resting,
    });
    assert.equal(cap.blocked, true);

    // Registry also refuses a second ask place
    assert.equal(mq._sideRegistry.canPlace('T-CAP', 'ask'), false);
  });
});

describe('reconcile resting stack keeps closest to target', () => {
  it('cancels extras and keeps the order nearest the target price', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveReconcileMs = 0;
    mq.cancelAckTimeoutMs = 50;
    mq.liveTickerStackPauseMs = 1000;

    const cancelled = [];
    const open = [
      {
        orderId: 'bid-a', clientOrderId: 'maker-bid-a', ticker: 'T-R',
        bookSide: 'bid', outcomeSide: 'yes', action: 'buy',
        yesPrice: 0.40, remainingCount: 5, status: 'resting',
      },
      {
        orderId: 'bid-b', clientOrderId: 'maker-bid-b', ticker: 'T-R',
        bookSide: 'bid', outcomeSide: 'yes', action: 'buy',
        yesPrice: 0.44, remainingCount: 5, status: 'resting',
      },
    ];
    const client = {
      fetchPositions: async () => [],
      fetchOpenOrders: async () => open.filter((o) => !cancelled.includes(o.orderId)),
      cancelOrder: async (id) => {
        cancelled.push(id);
        return { status: 'canceled' };
      },
      getOrder: async (id) => {
        if (cancelled.includes(id)) return { orderId: id, status: 'canceled' };
        return open.find((o) => o.orderId === id) || null;
      },
    };
    const state = {
      openPositions: [],
      pendingOrders: [],
      activeMarkets: [],
    };
    mq.context = {
      config: {},
      registry: {
        get(name) {
          if (name === 'kalshi-market-data') return { getClient: () => client };
          if (name === 'state-manager') return { botState: state };
          return null;
        },
      },
    };
    mq.activeQuotes.set('T-R', {
      bidOrderId: 'bid-a',
      bid: 0.44, // target near bid-b
      askOrderId: null,
      ask: null,
    });

    const out = await mq.reconcileTickerLive('T-R', { force: true, now: Date.now() });
    assert.equal(out.reason, 'resting_stack');
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0], 'bid-a'); // farther from 0.44
    const q = mq.activeQuotes.get('T-R');
    assert.equal(q.bidOrderId, 'bid-b');
    assert.equal(mq._sideRegistry.canPlace('T-R', 'bid'), false);
  });
});

describe('FillDedupe helpers', () => {
  it('prefer trade_id over composite keys', () => {
    assert.equal(fillKeyFromEvent({ trade_id: 'x', order_id: 'o', ts: 1, count: 5 }), 'x');
    const d = new FillDedupe();
    assert.equal(d.accept('x'), true);
    assert.equal(d.accept('x'), false);
  });
});
