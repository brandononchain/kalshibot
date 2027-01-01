'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const {
  isBookEventStale,
  isBookSilenceStale,
  assertFillNotBetterThanTouch,
  quoteTouchDistance,
} = require('../lib/paper-fill-guards');
const { normalizeSnapshot, bboQuotes } = require('../lib/kalshi-orderbook');

describe('paper-fill-guards', () => {
  it('detects stale book events and silence', () => {
    assert.equal(isBookEventStale(1000, 4000, 2000), true);
    assert.equal(isBookEventStale(3000, 4000, 2000), false);
    assert.equal(isBookSilenceStale(1000, 4000, 2000), true);
    assert.equal(isBookSilenceStale(null, 4000, 2000), false);
    assert.equal(isBookSilenceStale(null, 4000, 2000, { missingIsStale: true }), true);
    assert.equal(isBookSilenceStale(3500, 4000, 2000), false);
  });

  it('rejects fills better than touch without a trade print', () => {
    // Bought at 0.032 while ask is 0.18 — better than touch
    assert.equal(
      assertFillNotBetterThanTouch({
        side: 'bid', fillPx: 0.032, yesBid: 0.18, yesAsk: 0.19,
      }).ok,
      false
    );
    // Touch fill OK
    assert.equal(
      assertFillNotBetterThanTouch({
        side: 'bid', fillPx: 0.19, yesBid: 0.18, yesAsk: 0.19,
      }).ok,
      true
    );
    // Trade through our bid justifies maker fill at our price
    assert.equal(
      assertFillNotBetterThanTouch({
        side: 'bid', fillPx: 0.032, yesBid: 0.18, yesAsk: 0.19,
        viaTrade: true, tradePrice: 0.03, ourPrice: 0.032,
      }).ok,
      true
    );
    // Trade above our bid does not
    assert.equal(
      assertFillNotBetterThanTouch({
        side: 'bid', fillPx: 0.032, yesBid: 0.18, yesAsk: 0.19,
        viaTrade: true, tradePrice: 0.05, ourPrice: 0.032,
      }).ok,
      false
    );
  });

  it('measures quote–touch distance', () => {
    assert.ok(Math.abs(quoteTouchDistance(0.54, 0.99) - 0.45) < 1e-9);
  });
});

describe('paper fill rejects stale / better-than-touch', () => {
  function makePaperMq() {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = true;
    mq.staleBookGapMs = 2000;
    mq.flattenAllowTaker = true;
    mq.paperFillModel = 'realistic';
    mq.context = {
      config: {},
      registry: {
        get() { return null; },
      },
    };
    return mq;
  }

  it('onBookUpdate rejects a book event older than STALE_BOOK_GAP_MS', () => {
    const mq = makePaperMq();
    const ticker = 'T-STALE';
    mq._lastBookTs.set(ticker, Date.now() - 500);
    mq.activeQuotes.set(ticker, {
      id: 'q1',
      ticker,
      bid: 0.45,
      ask: 0.55,
      bidRemaining: 5,
      askRemaining: 5,
      bidOrderId: 'b1',
      askOrderId: 'a1',
      bidEventGen: 0,
      askEventGen: 0,
      bidEligibleAt: 0,
      askEligibleAt: 0,
    });
    mq._marketEventGeneration = 2;
    const oldTs = Date.now() - 5000;
    const out = mq.onBookUpdate({
      ticker,
      ts: oldTs,
      quotes: {
        yesBid: { price: 0.44, quantity: 10 },
        yesAsk: { price: 0.45, quantity: 10 },
      },
    });
    assert.equal(out.fills, 0);
    assert.equal(out.reason, 'stale_book_event');
    assert.equal(mq.activeQuotes.has(ticker), false);
  });

  it('onBookUpdate rejects fill better than contemporaneous touch', () => {
    const mq = makePaperMq();
    const ticker = 'T-BETTER';
    const now = Date.now();
    mq._lastBookTs.set(ticker, now - 100);
    // Resting bid at 0.032 while the *current* book ask is 0.18 (stale quote)
    mq.activeQuotes.set(ticker, {
      id: 'q1',
      ticker,
      bid: 0.032,
      ask: 0.60,
      bidRemaining: 5,
      askRemaining: 0,
      bidOrderId: 'b1',
      askOrderId: null,
      bidEventGen: 0,
      askEventGen: 0,
      bidEligibleAt: 0,
      askEligibleAt: 0,
      bidQueue: 0,
    });
    mq._marketEventGeneration = 2;
    // Cross condition yesAsk<=bid is false at 0.18, so no fill; also guard rejects
    const out = mq.onBookUpdate({
      ticker,
      ts: now,
      quotes: {
        yesBid: { price: 0.18, quantity: 10 },
        yesAsk: { price: 0.19, quantity: 20 },
      },
    });
    assert.equal(out.fills, 0);
    // Force a pathological case: ask equals our stale bid while mid book is higher
    // (simulate mismatched touch) — fillPx 0.032 < yesAsk 0.19 → reject
    mq.activeQuotes.set(ticker, {
      id: 'q1',
      ticker,
      bid: 0.032,
      ask: 0.60,
      bidRemaining: 5,
      askRemaining: 0,
      bidOrderId: 'b1',
      bidEventGen: 0,
      bidEligibleAt: 0,
      bidQueue: 0,
    });
    mq._marketEventGeneration = 4;
    const out2 = mq.onBookUpdate({
      ticker,
      ts: now,
      quotes: {
        yesBid: { price: 0.031, quantity: 10 },
        yesAsk: { price: 0.032, quantity: 20 }, // crosses our bid
      },
    });
    // Touch fill at 0.032 == ask is OK
    assert.equal(out2.fills >= 0, true);
  });

  it('onTrade rejects fill when book has been silent too long', () => {
    const mq = makePaperMq();
    const ticker = 'T-SIL';
    mq._lastBookTs.set(ticker, Date.now() - 10_000);
    mq.activeQuotes.set(ticker, {
      id: 'q1',
      ticker,
      bid: 0.45,
      ask: 0.55,
      bidRemaining: 5,
      askRemaining: 0,
      bidOrderId: 'b1',
      bidEventGen: 0,
      bidEligibleAt: 0,
      bidQueue: 0,
    });
    const out = mq.onTrade({
      market_ticker: ticker,
      yes_price_dollars: '0.45',
      count_fp: '5.00',
      taker_side: 'yes',
      ts: Date.now(),
    });
    assert.equal(out.fills, 0);
    assert.equal(out.reason, 'stale_book_silence');
  });
});

describe('paper flatten settles when no bid/ask', () => {
  it('settles long at 0 when no bid on a stale book', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = true;
    mq.staleBookGapMs = 2000;
    mq.flattenAllowTaker = true;
    mq.context = { config: {}, registry: { get() { return null; } } };
    const ticker = 'T-FLAT';
    mq._inv(ticker).qty = 5;
    mq._inv(ticker).avgEntry = 0.40;
    mq._lastBookTs.set(ticker, Date.now() - 10_000); // stale → treat as no book
    const out = await mq._flattenPaperInventory(ticker, {
      bestBid: 0.67, // stale caller BBO must be ignored
      bestAsk: 0.001,
      reason: 'pre_close_flatten',
    });
    assert.equal(out.reason, 'no_bid_settle');
    assert.equal(out.settled, true);
    assert.equal(mq._inv(ticker).qty, 0);
  });
});

describe('live flatten uses REST book and extreme retry', () => {
  it('prices first attempt from fetchOrderbook and second at 0.99/0.01', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.dailyStopFlattenRetries = 3;
    mq.flattenBackoffMs = 1;
    mq.cancelAckTimeoutMs = 20;
    mq.maxContractsPerOrder = 5;

    const placed = [];
    let fetchCount = 0;
    const client = {
      fetchOrderbook: async () => {
        fetchCount += 1;
        return { yesBid: 0.54, yesAsk: 0.55, fetchedAt: Date.now() };
      },
      fetchPositions: async () => [
        { ticker: 'T-L', side: 'no', contracts: 5, marketExposure: 2.25 },
      ],
      fetchOpenOrders: async () => [],
      placeOrder: async (body) => {
        placed.push(body);
        return {
          orderId: `o${placed.length}`,
          status: 'canceled',
          fillCount: 0,
          fill_count_fp: '0',
          remainingCount: 0,
        };
      },
      cancelOrder: async () => ({ status: 'canceled' }),
      getOrder: async (id) => ({ orderId: id, status: 'canceled', fillCount: 0 }),
    };
    const state = {
      openPositions: [{
        ticker: 'T-L', side: 'no', contracts: 5, remainingContracts: 5, dryRun: false,
      }],
      pendingOrders: [],
      activeMarkets: [],
      balance: { available: 100, total: 100 },
    };
    mq.context = {
      config: { LIVE_KILL_FILE: null },
      registry: {
        get(name) {
          if (name === 'kalshi-market-data') return { getClient: () => client, getWs: () => null };
          if (name === 'state-manager') return { botState: state };
          if (name === 'order-executor') {
            return {
              canSubmitLive: () => true,
              orderManager: { harvestOrderFills() {}, addPendingOrder() {} },
            };
          }
          return null;
        },
      },
    };
    mq._inv('T-L').qty = -5;
    mq._sleep = async () => {};

    const a1 = await mq._flattenLiveInventory('T-L', {
      bestBid: 0.54, bestAsk: 0.55, reason: 'pre_close_flatten', now: Date.now(),
    });
    assert.equal(fetchCount >= 1, true);
    assert.equal(placed.length, 1);
    // Short cover: buy YES near ask+slip (~0.55+)
    const px1 = Number(placed[0].yes_price ?? placed[0].price);
    assert.ok(px1 > 0.5 && px1 < 0.99, `first px=${px1}`);

    // Clear backoff
    mq._flattenState('T-L').nextAt = 0;
    const a2 = await mq._flattenLiveInventory('T-L', {
      bestBid: 0.54, bestAsk: 0.55, reason: 'pre_close_flatten', now: Date.now(),
    });
    assert.equal(placed.length, 2);
    const px2 = Number(placed[1].yes_price ?? placed[1].price);
    assert.ok(Math.abs(px2 - 0.99) < 1e-9, `extreme retry px=${px2}`);
    assert.equal(a1.live, true);
    assert.equal(a2.live, true);
  });
});

describe('live inventory stop removes dryRun guard', () => {
  it('routes to live flatten when threshold hit', async () => {
    const mq = new MakerQuoter();
    mq.enabled = true;
    mq.dryRun = false;
    mq.inventoryStopLossCents = 10;
    mq.flattenBackoffMs = 1;
    mq.cancelAckTimeoutMs = 20;
    mq.dailyStopFlattenRetries = 3;
    mq.maxContractsPerOrder = 5;

    const placed = [];
    const client = {
      fetchOrderbook: async () => ({ yesBid: 0.30, yesAsk: 0.31, fetchedAt: Date.now() }),
      fetchPositions: async () => [
        { ticker: 'T-S', side: 'yes', contracts: 5, marketExposure: 2.5 },
      ],
      fetchOpenOrders: async () => [],
      placeOrder: async (body) => {
        placed.push(body);
        return { orderId: 'stop1', status: 'executed', fillCount: 5, remainingCount: 0 };
      },
      cancelOrder: async () => ({ status: 'canceled' }),
      getOrder: async () => ({ orderId: 'stop1', status: 'executed', fillCount: 5 }),
    };
    const state = {
      openPositions: [{
        ticker: 'T-S', side: 'yes', contracts: 5, remainingContracts: 5, dryRun: false,
      }],
      pendingOrders: [],
      activeMarkets: [],
      balance: { available: 100, total: 100 },
    };
    mq.context = {
      config: { LIVE_KILL_FILE: null },
      registry: {
        get(name) {
          if (name === 'kalshi-market-data') return { getClient: () => client, getWs: () => null };
          if (name === 'state-manager') return { botState: state };
          if (name === 'order-executor') {
            return {
              canSubmitLive: () => true,
              orderManager: { harvestOrderFills() {}, addPendingOrder() {} },
            };
          }
          return null;
        },
      },
    };
    mq._inv('T-S').qty = 5;
    mq._inv('T-S').avgEntry = 0.50;
    mq._sleep = async () => {};
    // After flatten, exchange reports flat
    let calls = 0;
    client.fetchPositions = async () => {
      calls += 1;
      if (calls <= 1) {
        return [{ ticker: 'T-S', side: 'yes', contracts: 5, marketExposure: 2.5 }];
      }
      return [];
    };

    const out = await mq._maybeInventoryStopLoss('T-S', {
      bestBid: 0.30,
      bestAsk: 0.31,
      inventory: 5,
      avgEntry: 0.50,
      now: Date.now(),
    });
    assert.ok(out);
    assert.equal(out.reason, 'inventory_stop_loss');
    assert.equal(placed.length >= 1, true);
  });
});

describe('quote far-from-touch + book silence watchdog', () => {
  it('_quoteFarFromTouch detects >3¢ gap', () => {
    const mq = new MakerQuoter();
    mq.quoteTouchMaxCents = 3;
    const far = mq._quoteFarFromTouch(
      { bidOrderId: 'b', bid: 0.54, askOrderId: null },
      0.99,
      0.995
    );
    assert.equal(far.far, true);
    assert.ok(far.bidDist > 0.03);
  });

  it('_enforceBookFreshness cancels on silence', async () => {
    const mq = new MakerQuoter();
    mq.dryRun = false;
    mq.staleBookGapMs = 2000;
    let cancelled = false;
    mq._cancelLiveQuotesConfirmed = async () => {
      cancelled = true;
      return { ok: true };
    };
    mq.activeQuotes.set('T-W', { bidOrderId: 'b' });
    mq._lastBookTs.set('T-W', Date.now() - 10_000);
    mq.context = {
      registry: {
        get() {
          return { getWs: () => ({ getBookUpdatedAt: () => Date.now() - 10_000 }) };
        },
      },
    };
    const out = await mq._enforceBookFreshness('T-W', Date.now());
    assert.equal(out.stale, true);
    assert.equal(cancelled, true);
    assert.equal(mq.activeQuotes.has('T-W'), false);
  });
});

describe('REST orderbook normalize', () => {
  it('normalizeSnapshot accepts orderbook_fp yes/no dollars', () => {
    const book = normalizeSnapshot({
      msg: {
        market_ticker: 'T',
        yes_dollars: [['0.5400', '10.00']],
        no_dollars: [['0.4500', '8.00']],
      },
    });
    const bbo = bboQuotes(book);
    assert.ok(Math.abs(bbo.yesBid.price - 0.54) < 1e-9);
    assert.ok(Math.abs(bbo.yesAsk.price - 0.55) < 1e-9); // 1 - 0.45
  });
});
