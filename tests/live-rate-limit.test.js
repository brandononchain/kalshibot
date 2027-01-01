'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  TokenBucket,
  RateLimitCircuitBreaker,
  createLiveWriteLimiter,
  DEFAULTS,
} = require('../lib/live-rate-limit');
const { buildCreateOrderV2, roundCentPrice } = require('../lib/kalshi-v2');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const OrderManager = require('../bot/order-manager');
const OrderExecutor = require('../agents/skills/trading/order-executor');
const KalshiClient = require('../bot/kalshi');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('live-rate-limit helpers', () => {
  it('token bucket paces acquires under rate', async () => {
    let now = 0;
    const bucket = new TokenBucket({
      ratePerSec: 5,
      burst: 2,
      now: () => now,
    });
    assert.equal(bucket.tryTake(), true);
    assert.equal(bucket.tryTake(), true);
    assert.equal(bucket.tryTake(), false);
    now += 400; // ~2 tokens
    assert.equal(bucket.tryTake(), true);
  });

  it('circuit breaker opens after repeated 429s and stays open for pauseMs', () => {
    let now = 1000;
    const c = new RateLimitCircuitBreaker({
      tripCount: 3,
      pauseMs: 5000,
      now: () => now,
    });
    assert.equal(c.isOpen(), false);
    c.record429(now);
    c.record429(now + 1);
    const trip = c.record429(now + 2);
    assert.equal(trip.tripped, true);
    assert.equal(c.isOpen(now + 2), true);
    assert.equal(c.isOpen(now + 2 + 4999), true);
    assert.equal(c.isOpen(now + 2 + 5001), false);
  });

  it('createLiveWriteLimiter defaults match exported DEFAULTS', () => {
    const lim = createLiveWriteLimiter({});
    assert.equal(lim.writeMaxRetries, DEFAULTS.KALSHI_HTTP_WRITE_MAX_RETRIES);
    assert.equal(lim.bucket.ratePerSec, DEFAULTS.LIVE_REST_WRITE_RATE_PER_SEC);
    assert.equal(lim.circuit.tripCount, DEFAULTS.LIVE_429_TRIP_COUNT);
  });
});

describe('cent price rounding for live orders', () => {
  it('roundCentPrice floors bids and ceils asks, clamps 0.01–0.99', () => {
    assert.equal(roundCentPrice(0.846, 'bid'), 0.84);
    assert.equal(roundCentPrice(0.846, 'ask'), 0.85);
    assert.equal(roundCentPrice(0.001, 'bid'), 0.01);
    assert.equal(roundCentPrice(0.999, 'ask'), 0.99);
  });

  it('buildCreateOrderV2 never emits sub-cent wire prices', () => {
    const bid = buildCreateOrderV2({
      ticker: 'T',
      outcomeSide: 'yes',
      action: 'buy',
      priceDecimal: 0.846,
      count: 1,
    });
    assert.equal(bid.price, '0.8400');

    const ask = buildCreateOrderV2({
      ticker: 'T',
      outcomeSide: 'yes',
      action: 'sell',
      priceDecimal: 0.846,
      count: 1,
    });
    assert.equal(ask.price, '0.8500');
  });
});

describe('KalshiClient write path does not blindly retry 429 POST', () => {
  it('POST placeOrder fails once on 429 without parallel retries', async () => {
    const client = new KalshiClient({
      KALSHI_API_KEY: 'test',
      KALSHI_HTTP_WRITE_MAX_RETRIES: 0,
      LIVE_REST_WRITE_RATE_PER_SEC: 100,
      LIVE_REST_WRITE_BURST: 100,
      LIVE_429_TRIP_COUNT: 10,
      LIVE_429_PAUSE_MS: 1000,
    });
    client.loadPrivateKey = () => {
      // Minimal valid-enough PEM for generateAuth — we stub _rawRequest instead
      return 'unused';
    };
    client.generateAuth = () => ({ headers: {} });

    let calls = 0;
    let concurrent = 0;
    let peak = 0;
    client._rawRequest = async () => {
      calls += 1;
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await sleep(20);
      concurrent -= 1;
      const err = new Error('rate limited');
      err.response = { status: 429, headers: {} };
      throw err;
    };

    await assert.rejects(
      () => client.placeOrder({
        ticker: 'T',
        side: 'bid',
        price: '0.4000',
        count: '1.00',
        time_in_force: 'good_till_canceled',
        client_order_id: 'maker-test-1',
      }),
      (err) => err.response?.status === 429 || err.status === 429
    );
    assert.equal(calls, 1, 'no withBackoff fan-out on write 429');
    assert.equal(peak, 1);
    assert.equal(client._writeRetries, 0);
  });
});

function makeLiveHarness({
  placeDelayMs = 80,
  fail429Every = 0,
  openOrdersSeed = [],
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

  const resting = [...openOrdersSeed];
  const placed = [];
  const cancelled = [];
  let orderSeq = 1;
  let placeCalls = 0;
  let cancelCalls = 0;
  let concurrentWrites = 0;
  let peakConcurrentWrites = 0;
  let place429s = 0;

  const client = {
    async placeOrder(body) {
      placeCalls += 1;
      concurrentWrites += 1;
      peakConcurrentWrites = Math.max(peakConcurrentWrites, concurrentWrites);
      try {
        if (fail429Every > 0 && placeCalls % fail429Every === 0) {
          place429s += 1;
          const err = new Error('rate limited');
          err.response = { status: 429 };
          throw err;
        }
        await sleep(placeDelayMs);
        const orderId = `ex-${orderSeq++}`;
        const order = {
          orderId,
          status: 'resting',
          clientOrderId: body.client_order_id,
          ticker: body.ticker,
          outcomeSide: body.side === 'bid' ? 'yes' : 'yes',
          action: body.side === 'bid' ? 'buy' : 'sell',
          bookSide: body.side,
          yesPrice: Number(body.price),
          remainingCount: Number(body.count) || 1,
        };
        // Enforce test model of exchange: replace same side
        const book = body.side;
        for (let i = resting.length - 1; i >= 0; i -= 1) {
          if (resting[i].bookSide === book || resting[i].ticker === body.ticker
            && ((book === 'bid' && resting[i].action === 'buy' && resting[i].outcomeSide === 'yes')
              || (book === 'ask' && !(resting[i].action === 'buy' && resting[i].outcomeSide === 'yes')))) {
            // leave stacking to quoter mistakes — do not auto-dedupe
          }
        }
        resting.push(order);
        placed.push({ orderId, body, at: Date.now() });
        return order;
      } finally {
        concurrentWrites -= 1;
      }
    },
    async cancelOrder(id) {
      cancelCalls += 1;
      concurrentWrites += 1;
      peakConcurrentWrites = Math.max(peakConcurrentWrites, concurrentWrites);
      try {
        await sleep(Math.min(40, placeDelayMs));
        cancelled.push(id);
        const idx = resting.findIndex((o) => o.orderId === id);
        if (idx >= 0) resting.splice(idx, 1);
        return { status: 'canceled' };
      } finally {
        concurrentWrites -= 1;
      }
    },
    async getOrder(id) {
      if (resting.find((o) => o.orderId === id)) {
        return { orderId: id, status: 'resting', fill_count_fp: '0' };
      }
      return { orderId: id, status: 'canceled', fill_count_fp: '0' };
    },
    async fetchOpenOrders({ ticker } = {}) {
      return resting.filter((o) => !ticker || o.ticker === ticker);
    },
    async fetchPositions() { return []; },
    async fetchFills() { return { fills: [] }; },
    writeCircuit: new RateLimitCircuitBreaker({ tripCount: 3, pauseMs: 2000 }),
  };

  // Wire 429s into circuit like real client
  const rawPlace = client.placeOrder.bind(client);
  client.placeOrder = async (body) => {
    try {
      return await rawPlace(body);
    } catch (err) {
      if (err.response?.status === 429) client.writeCircuit.record429();
      throw err;
    }
  };

  const mq = new MakerQuoter();
  mq.enabled = true;
  mq.dryRun = false;
  mq.staleBookGapMs = 0;
  mq.liveReconcileMs = 10_000; // avoid reconcile dominating the tick storm
  mq.cancelAckTimeoutMs = 80;
  mq.liveMinRequoteMs = 1000;
  mq.liveRequoteHysteresis = 0.01;
  mq.liveTickerStackPauseMs = 2000;
  mq.maxContractsPerOrder = 5;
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
      LIVE_RECONCILE_MS: 10000,
      LIVE_MIN_REQUOTE_MS: 1000,
      LIVE_REQUOTE_HYSTERESIS: 0.01,
      MAX_POSITION_SIZE: 5,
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
          };
        }
        return null;
      },
    },
  };

  return {
    mq,
    client,
    state,
    resting,
    placed,
    cancelled,
    stats: () => ({
      placeCalls,
      cancelCalls,
      peakConcurrentWrites,
      place429s,
      restingBid: resting.filter((o) => o.bookSide === 'bid' || (o.action === 'buy' && o.outcomeSide === 'yes')).length,
      restingAsk: resting.filter((o) => o.bookSide === 'ask' || !(o.action === 'buy' && o.outcomeSide === 'yes')).length,
    }),
  };
}

describe('50ms tick stream stays bounded under slow/429 REST', () => {
  it('single-flight + min requote: bounded places, ≤1 resting/side, no parallel retries', async () => {
    const { mq, resting, stats } = makeLiveHarness({
      placeDelayMs: 120,
      fail429Every: 0,
    });

    const ticker = 'KXBTC15M-T1';
    const started = Date.now();
    const fires = [];
    // ~1s of 50ms ticks (like QUOTE_COALESCE_MS)
    for (let t = 0; t < 1000; t += 50) {
      fires.push(
        (async () => {
          await sleep(t);
          return mq.quoteMarket({ ticker });
        })()
      );
    }
    const results = await Promise.all(fires);
    const elapsed = Date.now() - started;
    const s = stats();

    const inFlight = results.filter((r) => r.reason === 'in_flight').length;
    const unchanged = results.filter((r) => r.unchanged || r.reason === 'live_min_requote'
      || r.reason === 'live_hysteresis').length;
    assert.ok(
      inFlight + unchanged >= 10,
      `expected coalesced/skipped ticks, in_flight=${inFlight} unchanged=${unchanged}`
    );

    // Without guards: 20 ticks × 2 sides ≈ 40 places. With guards: a few.
    assert.ok(
      s.placeCalls <= 12,
      `placeCalls=${s.placeCalls} should be bounded (≤12) over ~1s`
    );
    assert.ok(
      s.peakConcurrentWrites <= 2,
      `peakConcurrentWrites=${s.peakConcurrentWrites} must not fan out`
    );
    assert.equal(s.place429s, 0);

    // At most one resting order per side
    const bids = resting.filter((o) => o.bookSide === 'bid' || (o.action === 'buy' && o.outcomeSide === 'yes'));
    const asks = resting.filter((o) => !(o.bookSide === 'bid' || (o.action === 'buy' && o.outcomeSide === 'yes')));
    assert.ok(bids.length <= 1, `resting bids=${bids.length}`);
    assert.ok(asks.length <= 1, `resting asks=${asks.length}`);

    // Rough rate: places / elapsed seconds well under storm
    const placesPerSec = s.placeCalls / Math.max(0.2, elapsed / 1000);
    assert.ok(placesPerSec < 15, `placesPerSec=${placesPerSec.toFixed(1)} too high`);
  });

  it('429s trip circuit without parallel write retries during tick storm', async () => {
    const { mq, stats } = makeLiveHarness({
      placeDelayMs: 30,
      fail429Every: 1, // every place 429s
    });
    mq.liveReconcileMs = 10_000;
    const fires = [];
    for (let t = 0; t < 400; t += 50) {
      fires.push((async () => {
        await sleep(t);
        return mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
      })());
    }
    await Promise.all(fires);
    const s = stats();
    assert.ok(s.place429s >= 1);
    assert.ok(s.peakConcurrentWrites <= 2, `peak=${s.peakConcurrentWrites}`);
    // Circuit should open after tripCount 429s → later ticks skip
    assert.ok(
      s.placeCalls <= 6,
      `placeCalls=${s.placeCalls} should stop after circuit opens`
    );
  });

  it('resting-stack mismatch cancels extras and pauses ticker (no more places)', async () => {
    const seed = [
      {
        orderId: 'old-ask-1',
        clientOrderId: 'maker-ask-1',
        ticker: 'KXBTC15M-T1',
        outcomeSide: 'yes',
        action: 'sell',
        bookSide: 'ask',
        yesPrice: 0.45,
        remainingCount: 1,
      },
      {
        orderId: 'old-ask-2',
        clientOrderId: 'maker-ask-2',
        ticker: 'KXBTC15M-T1',
        outcomeSide: 'yes',
        action: 'sell',
        bookSide: 'ask',
        yesPrice: 0.46,
        remainingCount: 1,
      },
      {
        orderId: 'old-bid-1',
        clientOrderId: 'maker-bid-1',
        ticker: 'KXBTC15M-T1',
        outcomeSide: 'yes',
        action: 'buy',
        bookSide: 'bid',
        yesPrice: 0.40,
        remainingCount: 1,
      },
    ];
    const { mq, resting, stats, cancelled } = makeLiveHarness({
      placeDelayMs: 10,
      openOrdersSeed: seed,
    });
    mq.liveReconcileMs = 0;

    const out = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    assert.equal(out.reason, 'resting_stack');
    assert.ok(cancelled.includes('old-ask-1') || cancelled.includes('old-ask-2'));
    // One ask kept, extras cancelled
    const asks = resting.filter((o) => o.bookSide === 'ask');
    assert.ok(asks.length <= 1, `asks after cleanup=${asks.length}`);

    const before = stats().placeCalls;
    const out2 = await mq.quoteMarket({ ticker: 'KXBTC15M-T1' });
    assert.equal(out2.reason, 'ticker_paused_stack');
    assert.equal(stats().placeCalls, before, 'no places while paused');
  });
});
