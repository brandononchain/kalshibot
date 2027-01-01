'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { DailyLossGuard } = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderExecutor = require('../agents/skills/trading/order-executor');
const KalshiMarketData = require('../agents/skills/market-data/kalshi-market-data');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-restore-'));
  return new TradingStore(path.join(dir, 't.db'));
}

function makePaperQuoter(store, {
  label = null,
  startingCash = 300,
  dailyLossLimit = 15,
} = {}) {
  const mq = new MakerQuoter();
  mq.enabled = true;
  mq.dryRun = true;
  mq.tradingStore = store;
  mq.paperCash = startingCash;
  mq.flattenAllowTaker = true;
  mq.staleBookGapMs = 0;
  if (label) {
    mq.shadowConfigName = label;
    mq.paperLedgerMode = `SHADOW:${label}`;
  }
  mq.context = {
    config: {
      PAPER_STARTING_CASH: startingCash,
      DAILY_LOSS_LIMIT: dailyLossLimit,
      DAILY_RISK_TZ: 'UTC',
      MAX_POSITION_SIZE: 5,
      KALSHI_TAKER_FEE_RATE: 0,
    },
    registry: {
      get: (name) => {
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
              logTrade: () => {},
            },
          };
        }
        if (name === 'order-executor') return { canSubmitLive: () => false };
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({ getQuotes: () => ({
              yesBid: { price: 0.40, quantity: 20 },
              yesAsk: { price: 0.45, quantity: 20 },
            }) }),
            getClient: () => ({
              fetchMarket: async () => null,
              placeOrder: async () => ({ order_id: 'x' }),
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

describe('paper state restore from DB', () => {
  it('restores cash, realized PnL, and open inventory with cost basis', () => {
    const store = tmpStore();
    const mode = 'DRY_RUN';
    // Buy 10 YES @ 0.40, then sell 4 @ 0.50 → leave 6 @ 0.40, realized = 0.40
    store.recordPaperFill({
      mode, ticker: 'T1', side: 'yes', action: 'buy', price: 0.40, size: 10, pnl: 0,
      filledAt: 1000,
    });
    store.recordPaperFill({
      mode, ticker: 'T1', side: 'yes', action: 'sell', price: 0.50, size: 4, pnl: 0.40,
      filledAt: 2000,
    });

    const mq = makePaperQuoter(store, { startingCash: 300 });
    const out = mq.restorePaperStateFromStore();
    assert.equal(out.restored, true);
    assert.equal(out.fills, 2);
    assert.equal(mq._inv('T1').qty, 6);
    assert.ok(Math.abs(mq._inv('T1').avgEntry - 0.40) < 1e-9);
    assert.ok(Math.abs(mq._totalRealized() - 0.40) < 1e-9);
    // cash = 300 + 0.40 - (6 * 0.40) = 298
    assert.ok(Math.abs(mq.paperCash - 298) < 1e-6);
    assert.ok(mq.checkCashConservation().ok);
  });

  it('restores NO short inventory and settles expired market on ensure', async () => {
    const store = tmpStore();
    const mode = 'SHADOW:baseline';
    store.recordPaperFill({
      mode, ticker: 'OLD', side: 'no', action: 'buy', price: 0.40, size: 15, pnl: 0,
      filledAt: 1000,
    });
    const mq = makePaperQuoter(store, { label: 'baseline', startingCash: 300 });
    mq.paperLedgerMode = mode;
    mq.restorePaperStateFromStore();
    assert.equal(mq._inv('OLD').qty, -15);
    // YES-equivalent avgEntry = 1 - 0.40 = 0.60
    assert.ok(Math.abs(mq._inv('OLD').avgEntry - 0.60) < 1e-9);

    mq._inv('OLD').closeTime = Date.now() - 1000;
    mq.context.registry.get = (name) => {
      if (name === 'kalshi-market-data') {
        return {
          getClient: () => ({
            fetchMarket: async () => ({ status: 'finalized', result: 'yes' }),
          }),
          getWs: () => ({ getQuotes: () => null }),
          getBrtiWindow: () => ({ count: () => 0 }),
        };
      }
      if (name === 'state-manager') {
        return { botState: { activeMarkets: [], logTrade: () => {} } };
      }
      if (name === 'order-executor') return { canSubmitLive: () => false };
      return null;
    };

    const settled = await mq.reconcilePaperSettlements({ now: Date.now() });
    assert.equal(settled.settled, 1);
    assert.equal(mq._inv('OLD').qty, 0);
    // Short YES settled yes → loss (0 - 0.60) * -15 = -9? wait (settle-avg)*qty = (1-0.60)*(-15)= -6
    assert.ok(mq._totalRealized() < 0);
  });
});

describe('restored daily stop flatten', () => {
  it('does not mark flatten done on restore; tripAt null when unknown', () => {
    const store = tmpStore();
    const day = new DailyLossGuard({
      tradingStore: store, dailyLossLimit: 15, timeZone: 'UTC',
    }).riskDay();
    store.saveDailyRisk({
      day_utc: day,
      realized_pnl: -20,
      peak_equity: 300,
      halted: 1,
      halt_reason: 'daily_loss_stop',
      trip_at: null,
    });
    const guard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: 'UTC',
      label: 'baseline',
    });
    assert.equal(guard.isPaused(), true);
    assert.equal(guard.flattenDoneDay, null);
    assert.equal(guard.hardStopLoggedDay, null);
    assert.equal(guard.restoredTrip, true);
    assert.equal(guard.lastTrip?.at, null);
    assert.equal(guard.getStatus().tripAt, null);
  });

  it('flattens open inventory and logs HARD STOP (restored)', async () => {
    const store = tmpStore();
    const day = new DailyLossGuard({
      tradingStore: store, dailyLossLimit: 10, timeZone: 'UTC',
    }).riskDay();
    store.saveDailyRisk({
      day_utc: day,
      realized_pnl: -12,
      peak_equity: 300,
      halted: 1,
      halt_reason: 'daily_loss_stop',
      trip_at: 1_700_000_000_000,
    });
    store.recordPaperFill({
      mode: 'SHADOW:baseline',
      ticker: 'T1',
      side: 'no',
      action: 'buy',
      price: 0.45,
      size: 15,
      pnl: 0,
      filledAt: 1000,
    });

    const mq = makePaperQuoter(store, { label: 'baseline', dailyLossLimit: 10 });
    mq.paperLedgerMode = 'SHADOW:baseline';
    mq._dailyGuard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 10,
      timeZone: 'UTC',
      label: 'baseline',
    });
    mq.restorePaperStateFromStore();
    assert.equal(mq._inv('T1').qty, -15);
    assert.equal(mq._dailyGuard.restoredTrip, true);

    const logs = [];
    const orig = console.error;
    console.error = (...args) => { logs.push(args.join(' ')); };
    try {
      const out = await mq.ensureDailyStopAfterRestore();
      assert.equal(out.gated, true);
      assert.equal(mq._inv('T1').qty, 0);
      assert.equal(mq._dailyGuard.flattenDoneDay, day);
      assert.equal(mq._dailyGuard.restoredTrip, false);
    } finally {
      console.error = orig;
    }
    assert.ok(logs.some((l) => l.includes('HARD STOP (restored)') && l.includes('baseline')));
  });
});

describe('live portfolio reconcile', () => {
  it('adopts Kalshi positions with cost basis into state and maker inventory', async () => {
    const store = tmpStore();
    const state = {
      openPositions: [],
      pendingOrders: [{ orderId: 'ghost', ticker: 'X' }],
      activeMarkets: [{
        ticker: 'KXBTC15M-T1',
        closeTime: Date.now() + 600_000,
      }],
      saveNow() {},
    };

    const mq = new MakerQuoter();
    mq.dryRun = false;
    mq.inventory.clear();

    const skill = new KalshiMarketData();
    skill.seriesTicker = 'KXBTC15M';
    skill.client = {
      fetchPositions: async () => ([{
        ticker: 'KXBTC15M-T1',
        side: 'no',
        contracts: 15,
        marketExposure: 6.0, // $0.40 NO premium * 15
        realizedPnl: 0,
      }]),
      fetchOpenOrders: async () => ([]),
    };
    skill.context = {
      tradingStore: store,
      registry: {
        get: (name) => {
          if (name === 'order-executor') {
            return {
              reconcileOpenOrders: async () => ({ cancelled: 0, adopted: 0 }),
            };
          }
          if (name === 'maker-quoter') return mq;
          return null;
        },
      },
    };

    const out = await skill._reconcilePositions(state);
    assert.equal(out.added, 1);
    assert.equal(state.openPositions.length, 1);
    assert.equal(state.openPositions[0].contracts, 15);
    assert.ok(state.openPositions[0].totalCost > 0);
    assert.equal(out.adopted.adopted, 1);
    assert.equal(mq._inv('KXBTC15M-T1').qty, -15);
  });

  it('caps count reconciled positions via totalCost', () => {
    const ex = new OrderExecutor();
    ex.maxContractsPerOrder = 5;
    ex.maxTotalExposureUsd = 50;
    const blocked = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.4,
      state: {
        openPositions: [{
          ticker: 'KXBTC15M-T1',
          side: 'no',
          contracts: 15,
          filledContracts: 15,
          totalCost: 40,
          type: 'RECONCILED',
        }],
        pendingOrders: [],
      },
      additionalCost: 15,
    });
    assert.equal(blocked.reason, 'max_total_exposure_usd');
    assert.ok(blocked.gross > 50);
  });

  it('reconcileOpenOrders cancels maker quotes and adopts bot working orders', async () => {
    const ex = new OrderExecutor();
    ex.dryRun = false;
    ex.liveAck = true;
    ex.maxContractsPerOrder = 5;
    ex.maxTotalExposureUsd = 50;
    const cancelled = [];
    const state = { pendingOrders: [{ orderId: 'old' }], openPositions: [] };
    ex.context = {
      config: { SERIES_TICKER: 'KXBTC15M' },
      registry: {
        get: (name) => {
          if (name === 'state-manager') return { botState: state };
          return null;
        },
      },
    };
    ex.canSubmitLive = () => true;
    ex.tradingStore = tmpStore();

    const kalshiSkill = {
      getClient: () => ({
        fetchOpenOrders: async () => ([
          {
            orderId: 'm1',
            clientOrderId: 'maker-bid-1',
            ticker: 'KXBTC15M-A',
            yesPrice: 0.4,
            remainingCount: 5,
            outcomeSide: 'yes',
            status: 'resting',
          },
          {
            orderId: 'b1',
            clientOrderId: 'bot-123',
            ticker: 'KXBTC15M-B',
            yesPrice: 0.5,
            remainingCount: 3,
            outcomeSide: 'yes',
            status: 'resting',
          },
        ]),
        cancelOrder: async (id) => { cancelled.push(id); },
      }),
    };

    const out = await ex.reconcileOpenOrders(kalshiSkill);
    assert.equal(out.cancelled, 1);
    assert.equal(out.adopted, 1);
    assert.deepEqual(cancelled, ['m1']);
    assert.equal(state.pendingOrders.length, 1);
    assert.equal(state.pendingOrders[0].orderId, 'b1');
    assert.ok(state.pendingOrders[0].reservedCost > 0);

    const cap = ex.enforceLiveOrderCaps({
      count: 5,
      priceDecimal: 0.5,
      state,
      additionalCost: 49, // pending reservedCost 1.5 + 49 > 50
    });
    assert.ok(cap);
    assert.equal(cap.reason, 'max_total_exposure_usd');
  });
});
