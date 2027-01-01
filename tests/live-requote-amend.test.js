'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const TradingStore = require('../bot/trading-store');
const KalshiClient = require('../bot/kalshi');
const { DEFAULTS } = require('../lib/live-rate-limit');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requote-amend-'));
  return new TradingStore(path.join(dir, 't.db'));
}

describe('LIVE_POST_FILL_REQUOTE_MS defaults', () => {
  it('defaults to 2000ms', () => {
    assert.equal(DEFAULTS.LIVE_POST_FILL_REQUOTE_MS, 2000);
  });
});

describe('post-fill requote cooldown', () => {
  it('suppresses cancel+place right after a fill', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveMinRequoteMs = 1000;
    mq.livePostFillRequoteMs = 2000;
    mq.liveRequoteHysteresis = 0.01;
    mq.twoSidedFlatQuoting = true;
    mq.maxContractsPerOrder = 5;
    mq.baseHalfSpread = 0.02;
    mq.delta = 0.02;
    mq.noNewInventorySecs = 0;
    mq.flattenSecs = 90;
    mq.staleBookGapMs = 0;
    mq.liveReconcileMs = 60_000;

    const places = [];
    const cancels = [];
    const amends = [];
    const client = {
      amendOrder: async (id, body) => {
        amends.push({ id, body });
        return { orderId: id, fillCount: 0, remainingCount: 5, status: 'resting' };
      },
      placeOrder: async (body) => {
        places.push(body);
        return { orderId: `ord-${places.length}`, status: 'resting', fillCount: 0, remainingCount: 5 };
      },
      cancelOrder: async (id) => {
        cancels.push(id);
        return { orderId: id, status: 'canceled' };
      },
      getOrder: async (id) => ({ orderId: id, status: 'canceled', fillCount: 0, remainingCount: 0 }),
      fetchBalance: async () => ({ total: 100, available: 100 }),
      fetchPositions: async () => ([{
        ticker: 'T-FILL',
        side: 'yes',
        contracts: 3,
        remainingContracts: 3,
      }]),
      fetchOpenOrders: async () => ([{
        orderId: 'bid-1',
        clientOrderId: 'maker-bid-old',
        ticker: 'T-FILL',
        status: 'resting',
        bookSide: 'bid',
        outcomeSide: 'yes',
        action: 'buy',
        yesPrice: 0.40,
        remainingCount: 3,
      }]),
      fetchFills: async () => ({ fills: [] }),
      writeCircuit: { isOpen: () => false, remainingMs: () => 0 },
    };

    const state = {
      pendingOrders: [{
        orderId: 'bid-1',
        clientOrderId: 'maker-bid-old',
        ticker: 'T-FILL',
        signalType: 'maker_bid',
        side: 'yes',
        action: 'buy',
        fillCount: 2,
        contracts: 5,
        priceDecimal: 0.40,
      }],
      openPositions: [{
        ticker: 'T-FILL',
        side: 'yes',
        contracts: 3,
        filledContracts: 3,
        remainingContracts: 3,
        totalCost: 1.2,
        priceDecimal: 0.40,
        dryRun: false,
      }],
      balance: { total: 100, available: 100 },
      activeMarkets: [{
        ticker: 'T-FILL',
        closeTime: Date.now() + 600_000,
        openTime: Date.now() - 300_000,
        yesBid: 0.40,
        yesAsk: 0.46,
        floorStrike: 100000,
      }],
      marketOpenPrices: { 'T-FILL': 100000 },
      btcPrice: { lastUpdate: Date.now(), coinbase: 100000, binance: 100000 },
    };

    const equitySyncs = [];
    mq.context = {
      config: {
        LIVE_MIN_REQUOTE_MS: 1000,
        LIVE_POST_FILL_REQUOTE_MS: 2000,
        MAX_POSITION_SIZE: 5,
      },
      registry: {
        get(name) {
          if (name === 'state-manager') return { botState: state };
          if (name === 'kalshi-market-data') {
            return {
              getClient: () => client,
              getWs: () => ({
                getQuotes: () => ({
                  yesBid: { price: 0.40, size: 50 },
                  yesAsk: { price: 0.46, size: 50 },
                }),
              }),
              getBrtiWindow: () => ({ count: () => 10 }),
            };
          }
          if (name === 'probability-model') {
            return {
              calculateImpliedProbability: () => ({
                probUp: 0.43, rawProbUp: 0.43, remainingSigma: 0.01,
              }),
            };
          }
          if (name === 'order-executor') {
            return {
              canSubmitLive: () => true,
              orderManager: {
                harvestOrderFills() {},
                addPendingOrder() {},
              },
              enforceLiveOrderCaps: () => ({ blocked: false }),
            };
          }
          if (name === 'risk-manager') {
            return {
              isTradingAllowed: () => ({ allowed: true }),
              getDailyLossStatus: () => ({ tripped: false }),
              syncEquityDailyRisk: (s) => {
                equitySyncs.push(s.balance.total);
                return { dailyPnL: 1.9, equity: s.balance.total };
              },
            };
          }
          if (name === 'binance-price-feed' || name === 'coinbase-price-feed') {
            return { getFeed: () => ({ mid: 100000, lastUpdate: Date.now() }) };
          }
          if (name === 'polymarket-price-feed') {
            return { getStatus: () => null, getArbStatus: () => null };
          }
          return null;
        },
      },
    };

    mq.activeQuotes.set('T-FILL', {
      bidOrderId: 'bid-1',
      askOrderId: null,
      bid: 0.40,
      ask: null,
      bidRemaining: 3, // after partial fill
      bidSize: 5,
      askRemaining: 0,
      askSize: 0,
      closeTime: Date.now() + 600_000,
    });
    mq._inv('T-FILL').qty = 2;
    mq._inv('T-FILL').avgEntry = 0.40;

    // Stamp a fill just now
    mq.onLiveMakerFill({
      pendingOrder: state.pendingOrders[0],
      newFills: 1,
      currentFills: 3,
      source: 'test',
    });
    assert.equal(mq._withinPostFillRequoteCooldown('T-FILL'), true);
    // Avoid forced post-fill reconcile clearing quotes mid-assertion
    mq._lastLiveReconcileAt.set('T-FILL', Date.now());
    mq._lastLiveReconcile.set('T-FILL', { ok: true, skipped: true, exchQty: 3 });

    const out = await mq.quoteMarket({ ticker: 'T-FILL' });
    assert.equal(out.reason, 'live_post_fill_cooldown', JSON.stringify(out));
    assert.equal(out.unchanged, true);
    assert.equal(places.length, 0);
    assert.equal(cancels.length, 0);
    assert.equal(amends.length, 0);
  });
});

describe('per-side min requote applies to amend and fallback', () => {
  it('does not amend a side still inside LIVE_MIN_REQUOTE_MS', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveMinRequoteMs = 5000;
    mq.livePostFillRequoteMs = 0;
    const amends = [];
    const client = {
      amendOrder: async (id, body) => {
        amends.push({ id, body });
        return { orderId: id, status: 'resting', fillCount: 0, remainingCount: 5 };
      },
    };
    const now = Date.now();
    mq._markLiveQuoteSide('T1', 'bid', now - 100); // still cool
    mq.context = {
      registry: {
        get: (name) => {
          if (name === 'state-manager') {
            return {
              botState: {
                pendingOrders: [{
                  orderId: 'bid-1', fillCount: 0, contracts: 5, priceDecimal: 0.40,
                  clientOrderId: 'c1', side: 'yes', action: 'buy',
                }],
              },
            };
          }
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
      quotes: { bid: 0.42, ask: null },
      wantBidSz: 5,
      wantAskSz: 0,
      inventory: 0,
      market: { closeTime: now + 600_000 },
      fair: { probUp: 0.43 },
      now,
      client,
      tick: 0.01,
      orderExecutor: {},
      amendBid: true,
      amendAsk: true,
    });
    // Side cool → nothing_amended (inner guard), not a write
    assert.equal(out.ok, false);
    assert.equal(amends.length, 0);
  });
});

describe('amend records updated price in bot_orders', () => {
  it('updates price_dollars and updated_at on amend', async () => {
    const store = tmpStore();
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.tradingStore = store;
    mq.liveMinRequoteMs = 0;
    mq.livePostFillRequoteMs = 0;

    store.saveOrder({
      orderId: 'bid-1',
      clientOrderId: 'maker-bid-old',
      ticker: 'T-AMEND',
      side: 'yes',
      action: 'buy',
      priceDecimal: 0.40,
      contracts: 5,
      fillCount: 0,
      remainingCount: 5,
      status: 'resting',
      signalType: 'maker_bid',
      placedAt: Date.now() - 10_000,
      mode: 'LIVE',
    });
    const before = store.getOrder('bid-1');
    assert.equal(Number(before.price_dollars), 0.40);
    const beforeUpdated = Number(before.updated_at);
    await new Promise((r) => setTimeout(r, 5));

    const client = {
      amendOrder: async (id, body) => ({
        orderId: id,
        clientOrderId: body.updatedClientOrderId,
        fillCount: 0,
        remainingCount: 5,
        status: 'resting',
      }),
    };
    mq.context = {
      registry: {
        get: (name) => {
          if (name === 'state-manager') {
            return {
              botState: {
                pendingOrders: [{
                  orderId: 'bid-1',
                  clientOrderId: 'maker-bid-old',
                  ticker: 'T-AMEND',
                  signalType: 'maker_bid',
                  side: 'yes',
                  action: 'buy',
                  fillCount: 0,
                  contracts: 5,
                  priceDecimal: 0.40,
                  placedAt: Date.now() - 10_000,
                }],
              },
            };
          }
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
      ticker: 'T-AMEND',
      existing,
      quotes: { bid: 0.43, ask: null },
      wantBidSz: 5,
      wantAskSz: 0,
      inventory: 0,
      market: { closeTime: Date.now() + 600_000 },
      fair: { probUp: 0.44 },
      now: Date.now(),
      client,
      tick: 0.01,
      orderExecutor: {},
    });
    assert.equal(out.ok, true);
    const after = store.getOrder('bid-1');
    assert.equal(Number(after.price_dollars), 0.43);
    assert.ok(Number(after.updated_at) >= beforeUpdated);
  });
});

describe('amend 404 clears side only after exchange verify', () => {
  it('verifies rem=0 via getOrder; clears only when truly gone', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.liveMinRequoteMs = 0;
    mq.livePostFillRequoteMs = 2000;
    mq._lastLiveFillAt.set('T-404', Date.now());

    const amends = [];
    const gets = [];
    const client = {
      amendOrder: async (id, body) => {
        amends.push({ id, body });
        const err = new Error('not found');
        err.status = 404;
        throw err;
      },
      getOrder: async (id) => {
        gets.push(id);
        return null; // gone
      },
      fetchOpenOrders: async () => [],
    };
    mq.context = {
      registry: {
        get: (name) => {
          if (name === 'state-manager') {
            return {
              botState: {
                pendingOrders: [{
                  orderId: 'bid-gone',
                  fillCount: 5,
                  contracts: 5,
                  priceDecimal: 0.40,
                  side: 'yes',
                  action: 'buy',
                }],
              },
            };
          }
          if (name === 'order-executor') {
            return { orderManager: { harvestOrderFills() {} } };
          }
          return null;
        },
      },
    };
    const existing = {
      bidOrderId: 'bid-gone',
      askOrderId: null,
      bid: 0.40,
      ask: null,
      bidRemaining: 0,
      askRemaining: 0,
    };
    const out = await mq._tryAmendLiveQuotes({
      ticker: 'T-404',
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
      orderExecutor: {},
    });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'amend_gone_verified');
    assert.equal(amends.length, 0);
    assert.ok(gets.includes('bid-gone'));
    assert.equal(existing.bidOrderId, null);
  });
});

describe('equity refresh after fill uses fresh balance', () => {
  it('syncEquityDailyRisk sees updated balance after fill', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    let balCalls = 0;
    const state = {
      balance: { total: 100, available: 100 },
      openPositions: [],
    };
    const seen = [];
    mq.context = {
      registry: {
        get(name) {
          if (name === 'kalshi-market-data') {
            return {
              getClient: () => ({
                fetchBalance: async () => {
                  balCalls += 1;
                  return { total: 103.85, available: 103.85 };
                },
              }),
            };
          }
          if (name === 'state-manager') return { botState: state };
          if (name === 'risk-manager') {
            return {
              syncEquityDailyRisk: (s) => {
                seen.push(Number(s.balance.total));
                return { dailyPnL: 1.90, equity: Number(s.balance.total) };
              },
            };
          }
          return null;
        },
      },
    };
    const out = await mq._refreshEquityAfterActivity({ reason: 'fill', ticker: 'T' });
    assert.equal(balCalls, 1);
    assert.equal(seen[0], 103.85);
    assert.equal(out.dailyPnL, 1.90);
  });
});

describe('startup settle drops per-order turnover rows', () => {
  it('records only settle-${ticker}, not payout-cost per position id', async () => {
    const store = tmpStore();
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.tradingStore = store;
    mq.livePostFillRequoteMs = 0;

    const posId = 'fill-order-abc';
    const state = {
      openPositions: [{
        id: posId,
        orderId: posId,
        ticker: 'T-SETTLE',
        side: 'yes',
        contracts: 20,
        filledContracts: 20,
        remainingContracts: 20,
        totalCost: 11.80, // would produce nonsense payout-cost if recorded per-order
        priceDecimal: 0.59,
        closeTime: Date.now() - 1000,
        dryRun: false,
      }],
      activeMarkets: [{
        ticker: 'T-SETTLE',
        closeTime: Date.now() - 1000,
        yesBid: 0.01,
        yesAsk: 0.99,
        floorStrike: 100000,
      }],
      pendingOrders: [],
      balance: { total: 100, available: 100 },
    };
    mq._inv('T-SETTLE').qty = 20;
    mq._inv('T-SETTLE').avgEntry = 0.59;
    mq._inv('T-SETTLE').closeTime = Date.now() - 1000;

    mq.context = {
      registry: {
        get(name) {
          if (name === 'state-manager') return { botState: state };
          if (name === 'kalshi-market-data') {
            return {
              getClient: () => ({
                fetchMarket: async () => ({ status: 'finalized', result: 'yes' }),
                fetchSettlements: async () => ({ settlements: [] }),
                fetchBalance: async () => ({ total: 108.2, available: 108.2 }),
              }),
            };
          }
          if (name === 'order-executor') {
            return {
              canSubmitLive: () => true,
              orderManager: { netOpenPositionsForTicker() {} },
            };
          }
          if (name === 'risk-manager') {
            return {
              syncEquityDailyRisk: () => ({ dailyPnL: 8.2, equity: 108.2 }),
            };
          }
          return null;
        },
      },
    };

    const out = await mq.reconcilePaperSettlements({ now: Date.now() });
    assert.ok(out.settled >= 1);
    assert.ok(store.getSettlement('settle-T-SETTLE'));
    assert.equal(store.getSettlement(posId), null, 'must not book per-order payout-cost settle');
    // Inventory PnL: (1 - 0.59) * 20 = +8.20
    assert.ok(Math.abs(Number(store.getSettlement('settle-T-SETTLE').pnl) - 8.2) < 1e-9);
  });
});

describe('KalshiClient.amendOrder payload', () => {
  it('sends YES-leg bid|ask with fixed-point dollars and rejects zero count', async () => {
    const posts = [];
    const client = new KalshiClient({
      KALSHI_API_KEY: 'test',
      KALSHI_PRIVATE_KEY_BASE64: Buffer.from(
        // minimal PEM placeholder — request will fail auth before send if called;
        // we stub post instead
        '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----'
      ).toString('base64'),
      LIVE_REST_WRITE_RATE_PER_SEC: 100,
      LIVE_REST_WRITE_BURST: 100,
    }, {});
    client.post = async (apiPath, body) => {
      posts.push({ apiPath, body });
      return {
        data: {
          order_id: 'oid',
          client_order_id: body.updated_client_order_id,
          remaining_count: body.count,
          fill_count: '0.00',
          ts_ms: Date.now(),
        },
      };
    };
    client.loadPrivateKey = () => 'x';
    client.generateAuth = () => ({ headers: {} });

    await client.amendOrder('oid-1', {
      ticker: 'HIGHNY-24JAN01-T60',
      side: 'bid',
      price: 0.573,
      count: 8,
      updatedClientOrderId: 'c-new',
    });
    assert.equal(posts.length, 1);
    assert.match(posts[0].apiPath, /\/portfolio\/events\/orders\/oid-1\/amend$/);
    assert.equal(posts[0].body.side, 'bid');
    assert.equal(posts[0].body.price, '0.5700'); // rounded bid floor
    assert.equal(posts[0].body.count, '8.00');
    assert.equal(posts[0].body.ticker, 'HIGHNY-24JAN01-T60');

    await assert.rejects(
      () => client.amendOrder('oid-2', {
        ticker: 'T',
        side: 'ask',
        price: 0.50,
        count: 0,
      }),
      (err) => err.status === 404
    );
  });
});
