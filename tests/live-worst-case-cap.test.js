'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');
const {
  worstCaseSignedPosition,
  assertWorstCaseWithinCap,
  sameSideExposureRemaining,
  ExposureHoldRegistry,
  localFillsNotSeenByExchange,
} = require('../lib/live-worst-case-cap');
const { LiveOrderSideRegistry } = require('../lib/live-order-side-registry');

describe('live-worst-case-cap helpers', () => {
  it('computes unseen local fills and short worst-case', () => {
    assert.equal(localFillsNotSeenByExchange(-5, 0), -5);
    assert.equal(localFillsNotSeenByExchange(-5, -5), 0);
    const wc = worstCaseSignedPosition({
      confirmedExchangeQty: -5,
      localQty: -5,
      direction: 'short',
      sameSideRemaining: 0,
      proposedContracts: 5,
    });
    assert.equal(wc, -10);
    const gate = assertWorstCaseWithinCap({
      confirmedExchangeQty: -5,
      localQty: -5,
      direction: 'short',
      sameSideRemaining: 0,
      proposedContracts: 5,
      maxPositionSize: 5,
    });
    assert.equal(gate.ok, false);
    assert.equal(gate.reason, 'worst_case_position_cap');
  });

  it('counts cancel-pending holds against same-side remaining', () => {
    const holds = new ExposureHoldRegistry();
    holds.note({
      orderId: 'e313e4',
      ticker: 'T',
      direction: 'short',
      contracts: 5,
      remaining: 5,
      status: 'cancel_pending',
    });
    // Missing fill_count → keep
    const notYet = holds.confirmTerminal('e313e4', { status: 'canceled' });
    assert.equal(notYet.released, false);
    assert.equal(holds.remaining('T', 'short'), 5);

    // canceled + 0 fills → keep (run #8 race)
    const zero = holds.confirmTerminal('e313e4', {
      status: 'canceled',
      fillCount: 0,
      contracts: 5,
    });
    assert.equal(zero.released, false);
    assert.equal(holds.remaining('T', 'short'), 5);

    const done = holds.confirmTerminal('e313e4', {
      status: 'canceled',
      fillCount: 5,
      contracts: 5,
    });
    assert.equal(done.released, true);
    assert.equal(holds.remaining('T', 'short'), 0);
  });

  it('dedupes registry + pending + holds by orderId', () => {
    const reg = new LiveOrderSideRegistry();
    reg.markResting('T', 'ask', { orderId: 'o1', contracts: 5, remaining: 5 });
    const qty = sameSideExposureRemaining({
      direction: 'short',
      ticker: 'T',
      registry: reg,
      pendingOrders: [{
        orderId: 'o1',
        ticker: 'T',
        signalType: 'maker_no_bid',
        side: 'no',
        action: 'buy',
        contracts: 5,
        fillCount: 0,
      }],
      exposureHolds: [{
        orderId: 'o1',
        ticker: 'T',
        direction: 'short',
        remaining: 5,
        status: 'resting',
      }],
    });
    assert.equal(qty, 5);
  });
});

describe('run #8 replay: fill → second NO → cancel 0 fills → late fill', () => {
  it('never allows |pos| > 5 through the worst-case gate', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.maxContractsPerOrder = 5;
    mq.maxPositionSize = 5;
    mq.liveReconcileMs = 0;
    mq.cancelAckTimeoutMs = 80;
    mq._killLogEveryMs = 60_000;

    const ticker = 'KXBTC15M-27JAN010730-30';
    const places = [];
    const getOrderCalls = [];
    /** @type {Map<string, object>} */
    const orders = new Map();

    const state = {
      openPositions: [],
      pendingOrders: [],
      activeMarkets: [{
        ticker,
        closeTime: Date.now() + 600_000,
        yesBid: 0.45,
        yesAsk: 0.55,
      }],
      balance: { available: 100, total: 100, reserved: 0 },
      removePendingOrder(id) {
        state.pendingOrders = state.pendingOrders.filter((p) => p.orderId !== id);
      },
      addPosition(p) {
        state.openPositions.push(p);
      },
    };

    const client = {
      placeOrder: async (body) => {
        const id = `ord-${places.length + 1}`;
        places.push({ id, body });
        const order = {
          orderId: id,
          status: 'resting',
          clientOrderId: body.client_order_id,
          remainingCount: Number(body.count) || 5,
          fillCount: 0,
          fill_count_fp: '0',
        };
        orders.set(id, order);
        return order;
      },
      cancelOrder: async (id) => {
        const o = orders.get(id);
        if (o) o.status = 'canceled';
        return { status: 'canceled' };
      },
      getOrder: async (id) => {
        getOrderCalls.push(id);
        return orders.get(id) || null;
      },
      fetchOpenOrders: async () => [...orders.values()].filter((o) => o.status === 'resting'),
      fetchPositions: async () => {
        // Sum NO fills as short position
        let no = 0;
        for (const o of orders.values()) {
          no += Number(o.fillCount) || 0;
        }
        if (!(no > 0)) return [];
        return [{ ticker, side: 'no', contracts: no, marketExposure: no * 0.45 }];
      },
      fetchBalance: async () => ({ total: 100, available: 100 }),
    };

    const om = new OrderManager({
      state: {
        ...state,
        removePendingOrder: state.removePendingOrder,
        addPosition: state.addPosition,
        balance: state.balance,
        pendingOrders: state.pendingOrders,
        openPositions: state.openPositions,
      },
      kalshi: client,
      dryRun: false,
    });
    // Keep OM state aliased to our mutable arrays
    Object.defineProperty(om, 'state', {
      get() {
        return {
          pendingOrders: state.pendingOrders,
          openPositions: state.openPositions,
          balance: state.balance,
          removePendingOrder: state.removePendingOrder.bind(state),
          addPosition: state.addPosition.bind(state),
        };
      },
    });

    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxPositionSize = 5;
    ex.maxTotalExposureUsd = 500;
    ex.orderManager = om;
    ex.canSubmitLive = () => true;
    ex.enforceLiveOrderCaps = OrderExecutor.prototype.enforceLiveOrderCaps.bind(ex);

    mq.context = {
      config: { MAX_POSITION_SIZE: 5, LIVE_KILL_FILE: null },
      registry: {
        get(name) {
          if (name === 'state-manager') return { botState: state };
          if (name === 'order-executor') return ex;
          if (name === 'kalshi-market-data') {
            return {
              getClient: () => client,
              getWs: () => ({
                getQuotes: () => ({
                  yesBid: { price: 0.45, size: 50 },
                  yesAsk: { price: 0.55, size: 50 },
                }),
              }),
            };
          }
          if (name === 'risk-manager') return null;
          return null;
        },
      },
    };
    om.onMakerFill = (evt) => mq.onLiveMakerFill(evt);

    // --- 6:17:08 place first NO (ask) ---
    mq._sideRegistry.markPlacing(ticker, 'ask', { clientOrderId: 'maker-ask-1', contracts: 5 });
    const o1 = await client.placeOrder({
      client_order_id: 'maker-ask-1',
      count: 5,
      side: 'no',
      action: 'buy',
    });
    // Rename to match live log ids for readability
    orders.delete(o1.orderId);
    o1.orderId = 'e925e4';
    orders.set('e925e4', o1);
    state.pendingOrders.push({
      orderId: 'e925e4',
      clientOrderId: 'maker-ask-1',
      ticker,
      signalType: 'maker_no_bid',
      side: 'no',
      action: 'buy',
      contracts: 5,
      fillCount: 0,
      priceDecimal: 0.45,
      reservedCost: 2.25,
      dryRun: false,
    });
    mq._sideRegistry.markResting(ticker, 'ask', {
      orderId: 'e925e4', contracts: 5, remaining: 5, price: 0.45,
    });
    mq._exposureHolds.note({
      orderId: 'e925e4', ticker, direction: 'short', contracts: 5, remaining: 5, status: 'resting',
    });
    mq.activeQuotes.set(ticker, {
      askOrderId: 'e925e4', askRemaining: 5, ask: 0.55, bidOrderId: null,
    });

    // --- 6:17:09 first fill 5 ---
    orders.get('e925e4').status = 'executed';
    orders.get('e925e4').fillCount = 5;
    orders.get('e925e4').fill_count_fp = '5.00';
    om.handleFillEvent({
      order_id: 'e925e4',
      trade_id: 'fill-e925e4',
      count: 5,
      fill_count: 5,
      fill_count_fp: '5.00',
    });
    assert.equal(mq._inv(ticker).qty, -5);
    assert.equal(mq._isFillFrozen(ticker), true, 'fill must freeze ticker');

    // Registry cleared as order finished (simulate)
    mq._sideRegistry.clear(ticker, 'ask');
    mq.activeQuotes.delete(ticker);
    state.pendingOrders = state.pendingOrders.filter((p) => p.orderId !== 'e925e4');

    // --- Attempt second NO place (the run #8 bug) ---
    const worst = mq._assertWorstCaseExposureGate({
      ticker,
      direction: 'short',
      proposedContracts: 5,
      localQty: mq._inv(ticker).qty,
    });
    assert.equal(worst.ok, false, 'worst-case gate must block second NO');
    assert.ok(Math.abs(worst.worstCase) > 5);

    // Fill freeze also blocks
    assert.equal(mq._isFillFrozen(ticker), true);

    // Simulate what the bug did: cancel reports 0 fills then late fill arrives.
    // Place would have been blocked; still verify late-fill path keeps cap via holds.
    const o2 = {
      orderId: 'e313e4',
      status: 'resting',
      clientOrderId: 'maker-ask-2',
      remainingCount: 5,
      fillCount: 0,
      fill_count_fp: '0',
    };
    orders.set('e313e4', o2);
    state.pendingOrders.push({
      orderId: 'e313e4',
      clientOrderId: 'maker-ask-2',
      ticker,
      signalType: 'maker_no_bid',
      side: 'no',
      action: 'buy',
      contracts: 5,
      fillCount: 0,
      priceDecimal: 0.45,
      reservedCost: 2.25,
      dryRun: false,
    });
    mq._exposureHolds.note({
      orderId: 'e313e4', ticker, direction: 'short',
      contracts: 5, remaining: 5, status: 'cancel_pending',
    });

    // Cancel ACK with 0 fills — must NOT release hold
    orders.get('e313e4').status = 'canceled';
    orders.get('e313e4').fillCount = 0;
    const conf0 = mq._exposureHolds.confirmTerminal('e313e4', {
      status: 'canceled',
      fillCount: 0,
      contracts: 5,
    });
    assert.equal(conf0.released, false);
    assert.equal(mq._exposureHolds.remaining(ticker, 'short') >= 5, true);

    // Gate still blocks another place
    const worst2 = mq._assertWorstCaseExposureGate({
      ticker,
      direction: 'short',
      proposedContracts: 5,
      localQty: -5,
    });
    assert.equal(worst2.ok, false);

    // Late fill of 5 on e313e4
    orders.get('e313e4').fillCount = 5;
    orders.get('e313e4').fill_count_fp = '5.00';
    orders.get('e313e4').status = 'executed';
    // Re-register pending so OM can apply (as if cancel hadn't dropped it)
    if (!state.pendingOrders.find((p) => p.orderId === 'e313e4')) {
      state.pendingOrders.push({
        orderId: 'e313e4',
        clientOrderId: 'maker-ask-2',
        ticker,
        signalType: 'maker_no_bid',
        side: 'no',
        action: 'buy',
        contracts: 5,
        fillCount: 0,
        priceDecimal: 0.45,
        reservedCost: 2.25,
        dryRun: false,
      });
    }
    om.harvestOrderFills('e313e4', orders.get('e313e4'), 'late_fill');
    // Local may show -10; exchange truth after reconcile should adopt -10 and freeze
    mq._lastLiveReconcile.set(ticker, {
      ok: true, exchQty: -5, skipped: false,
    });
    // Force mismatch reconcile: local -10 vs we will report exch -10 after late fill
    // Ensure gate never proposes another increasing order past 5 from confirmed -10
    mq._lastLiveReconcile.set(ticker, {
      ok: true, exchQty: -10, skipped: false,
    });
    const worst3 = mq._assertWorstCaseExposureGate({
      ticker,
      direction: 'short',
      proposedContracts: 1,
      localQty: -10,
    });
    assert.equal(worst3.ok, false);
    assert.ok(Math.abs(worst3.worstCase) > 5);
  });
});

describe('LIVE_KILL log throttle', () => {
  it('logs once then suppresses until interval elapses', async () => {
    const mq = new MakerQuoter();
    mq._killLogEveryMs = 10_000;
    mq._sleep = async () => {};
    const errors = [];
    const prev = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      await mq._logLiveKillThrottled('env:LIVE_KILL', { sleepMs: 0 });
      await mq._logLiveKillThrottled('env:LIVE_KILL', { sleepMs: 0 });
      await mq._logLiveKillThrottled('env:LIVE_KILL', { sleepMs: 0 });
      assert.equal(errors.length, 1);
      assert.equal(mq._killLogSuppressed, 2);
      mq._lastKillLogAt = Date.now() - 20_000;
      await mq._logLiveKillThrottled('env:LIVE_KILL', { sleepMs: 0 });
      assert.equal(errors.length, 2);
      assert.match(errors[1], /suppressed=2/);
    } finally {
      console.error = prev;
    }
  });
});

describe('reconcile mismatch cancels all resting and freezes', () => {
  it('adopts exchange qty, cancels every resting maker order, fill-freezes', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveReconcileMs = 0;
    mq.cancelAckTimeoutMs = 50;
    mq.liveTickerStackPauseMs = 2000;

    const cancelled = [];
    const client = {
      fetchPositions: async () => [
        { ticker: 'T-M', side: 'no', contracts: 10, marketExposure: 4.5 },
      ],
      fetchOpenOrders: async () => [
        {
          orderId: 'a1', clientOrderId: 'maker-ask-1', ticker: 'T-M',
          bookSide: 'ask', outcomeSide: 'no', action: 'buy',
          yesPrice: 0.45, remainingCount: 5, status: 'resting',
        },
      ],
      cancelOrder: async (id) => {
        cancelled.push(id);
        return { status: 'canceled' };
      },
      getOrder: async (id) => ({ orderId: id, status: 'canceled', fillCount: 0 }),
    };
    const state = {
      openPositions: [{
        ticker: 'T-M', side: 'no', contracts: 5,
        remainingContracts: 5, dryRun: false,
      }],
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
    mq._inv('T-M').qty = -5;

    const out = await mq.reconcileTickerLive('T-M', { force: true, now: Date.now() });
    assert.equal(out.mismatch, true);
    assert.equal(out.exchQty, -10);
    assert.deepEqual(cancelled, ['a1']);
    assert.equal(out.blockAddInventory, true);
    assert.equal(mq._isFillFrozen('T-M'), true);
    assert.equal(mq._inv('T-M').qty, -10);
  });
});

describe('fuzz: worst-case position never exceeds cap', () => {
  it('random event orderings keep |worstCase| ≤ MAX after gate', () => {
    const MAX = 5;
    let blocked = 0;
    let allowed = 0;
    for (let seed = 0; seed < 400; seed += 1) {
      // Simple LCG
      let s = (seed * 1103515245 + 12345) >>> 0;
      const rnd = () => {
        s = (s * 1103515245 + 12345) >>> 0;
        return s / 0x100000000;
      };

      let exch = 0;
      let local = 0;
      let restingShort = 0;
      let restingLong = 0;
      const holdsShort = [];

      const steps = 20 + Math.floor(rnd() * 30);
      for (let i = 0; i < steps; i += 1) {
        const roll = rnd();
        if (roll < 0.25) {
          // Fill on resting short
          if (restingShort > 0 || holdsShort.length) {
            const fill = 1 + Math.floor(rnd() * 5);
            const take = Math.min(fill, restingShort || 5);
            restingShort = Math.max(0, restingShort - take);
            local -= take;
            if (rnd() < 0.7) exch -= take; // exchange lag sometimes
          }
        } else if (roll < 0.45) {
          // Exchange catches up to local
          exch = local;
          holdsShort.length = 0;
        } else if (roll < 0.7) {
          // Try place short
          const size = 1 + Math.floor(rnd() * 5);
          const holdRem = holdsShort.reduce((a, h) => a + h, 0);
          const gate = assertWorstCaseWithinCap({
            confirmedExchangeQty: exch,
            localQty: local,
            direction: 'short',
            sameSideRemaining: restingShort + holdRem,
            proposedContracts: size,
            maxPositionSize: MAX,
          });
          if (!gate.ok) {
            blocked += 1;
            assert.ok(
              Math.abs(gate.worstCase) > MAX - 1e-9,
              `blocked worstCase=${gate.worstCase}`
            );
          } else {
            allowed += 1;
            assert.ok(
              Math.abs(gate.worstCase) <= MAX + 1e-9,
              `allowed worstCase=${gate.worstCase} exceeds MAX`
            );
            restingShort += size;
          }
        } else if (roll < 0.85) {
          // Cancel resting → hold (untrusted 0-fill)
          if (restingShort > 0) {
            holdsShort.push(restingShort);
            restingShort = 0;
          }
        } else {
          // Try place long symmetrically
          const size = 1 + Math.floor(rnd() * 5);
          const gate = assertWorstCaseWithinCap({
            confirmedExchangeQty: exch,
            localQty: local,
            direction: 'long',
            sameSideRemaining: restingLong,
            proposedContracts: size,
            maxPositionSize: MAX,
          });
          if (!gate.ok) {
            blocked += 1;
          } else {
            allowed += 1;
            assert.ok(Math.abs(gate.worstCase) <= MAX + 1e-9);
            restingLong += size;
          }
        }
      }
    }
    assert.ok(blocked > 0, 'fuzz should block some places');
    assert.ok(allowed > 0, 'fuzz should allow some places');
  });
});
