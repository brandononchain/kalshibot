'use strict';

/**
 * Regression: DRY_RUN paper-fill simulator root causes that produced 0 fills
 * overnight despite resting maker quotes + millions of Kalshi WS trades.
 *
 * (a) handleBookEvent must fill-match BEFORE quoteMarket reprice
 *     (stale-gap cancel still happens first; no same-book self-fill)
 * (b) onTrade must accept live Kalshi WS yes_price_dollars + count_fp
 *     (and legacy price + count); backtest-maker parses count_fp trades
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const { normalizeWsTrade } = require('../lib/kalshi-v2');
const { KalshiCaptureReplay } = require('../lib/kalshi-capture-replay');
const {
  createHarness,
  processRecord,
  installSimulatedClock,
} = require('../scripts/backtest-maker');

function makeQuoter({
  book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
  config = {},
  closeInMs = 600_000,
} = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const spot = 87000;
  const liveBook = { ...book };
  const markets = [{
    ticker: 'T1',
    closeTime: now + closeInMs,
    openTime: now - 300_000,
    floorStrike: spot,
    yesBid: liveBook.yesBid?.price,
    yesAsk: liveBook.yesAsk?.price,
    priceLevelStructure: 'tapered_deci_cent',
  }];
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.staleBookGapMs = Number.isFinite(Number(config.STALE_BOOK_GAP_MS))
    ? Number(config.STALE_BOOK_GAP_MS)
    : MakerQuoter.DEFAULT_STALE_BOOK_GAP_MS;
  mq.baseHalfSpread = 0.025;
  mq.delta = 0.025;
  mq.gamma = 0.1;
  mq.twoSidedFlatQuoting = true;
  mq.flattenAllowTaker = true;
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      NEW_ENTRY_CUTOFF_SEC: 180,
      FLATTEN_SECS: 90,
      PRE_CLOSE_FLATTEN_SEC: 90,
      FLATTEN_ALLOW_TAKER: true,
      BASE_HALF_SPREAD: 0.025,
      AS_GAMMA: 0.1,
      AS_DELTA: 0.025,
      MAX_HALF_SPREAD: 0.06,
      STALE_BOOK_GAP_MS: mq.staleBookGapMs,
      PAPER_STARTING_CASH: 300,
      POLY_LEAD_WEIGHT: 0,
      TOXIC_POLY_DELTA: 0.08,
      TWO_SIDED_FLAT_QUOTING: true,
      SLOT_DURATION: 900,
      INVENTORY_STOP_LOSS_CENTS: 0,
      ...config,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              activeMarkets: markets,
              btcPrice: { coinbase: spot, binance: spot },
              marketOpenPrices: { T1: spot },
              openPositions: [],
              logTrade: () => {},
            },
          };
        }
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({ getQuotes: () => liveBook }),
            getClient: () => ({
              placeOrder: async () => ({ order_id: 'dry-1' }),
              cancelOrder: async () => ({}),
            }),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        if (name === 'probability-model') {
          return {
            calculateImpliedProbability: () => ({
              probUp: 0.50, rawProbUp: 0.50, remainingSigma: 0.01,
            }),
          };
        }
        if (name === 'binance-price-feed') {
          return { getFeed: () => ({ getRecentVolatility: () => 0.0003 }) };
        }
        if (name === 'order-executor') {
          return { canSubmitLive: () => false };
        }
        if (name === 'polymarket-price-feed') {
          return { getArbStatus: () => null, getStatus: () => null };
        }
        if (name === 'risk-manager') {
          return {
            isTradingAllowed: () => ({ allowed: true }),
            execute: async () => ({ ok: true }),
          };
        }
        return null;
      },
    },
  };
  return { mq, liveBook, markets };
}

function restQuote(mq, overrides = {}) {
  const q = {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.50,
    ask: 0.54,
    bidSize: 5,
    askSize: 5,
    bidRemaining: 5,
    askRemaining: 5,
    bidQueue: 0,
    askQueue: 0,
    bidRestGeneration: 1,
    askRestGeneration: 1,
    bidCooldownUntil: 0,
    askCooldownUntil: 0,
    pFair: 0.50,
    updatedAt: Date.now(),
    ...overrides,
  };
  mq.activeQuotes.set('T1', q);
  mq._marketEventGeneration = Math.max(
    mq._marketEventGeneration,
    q.bidRestGeneration || 0,
    q.askRestGeneration || 0
  );
  return q;
}

// ---------------------------------------------------------------------------
// (a) handleBookEvent ordering
// ---------------------------------------------------------------------------

test('handleBookEvent fills resting bid when incoming BBO crosses it', async () => {
  const { mq, liveBook } = makeQuoter({
    book: { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
    config: { STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  restQuote(mq, {
    bid: 0.50,
    ask: 0.56,
    bidRemaining: 5,
    askRemaining: 5,
    bidRestGeneration: 1,
    askRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;

  // Incoming book: ask drops through our resting bid (tight gap, not stale)
  liveBook.yesBid = { price: 0.47, quantity: 40 };
  liveBook.yesAsk = { price: 0.49, quantity: 40 };

  const result = await mq.handleBookEvent({
    ticker: 'T1',
    ts: t0 + 200, // << staleBookGapMs
    quotes: {
      yesBid: liveBook.yesBid,
      yesAsk: liveBook.yesAsk,
    },
  });

  assert.ok(result.fills >= 1, `expected BBO-cross fill, got fills=${result.fills}`);
  assert.ok(
    String(result.details[0].reason).startsWith('bbo_cross_bid'),
    `expected bbo_cross_bid*, got ${result.details[0].reason}`
  );
  assert.equal(result.details[0].price, 0.50);
  assert.ok(mq._inv('T1').qty > 0, 'inventory should rise after bid fill');
  assert.equal(result.repriced, true);
});

test('handleBookEvent cancels stale quotes BEFORE fill matching', async () => {
  const { mq, liveBook } = makeQuoter({
    config: { STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  restQuote(mq, {
    id: 'stale-q1',
    bid: 0.50,
    ask: 0.35, // would fill hard against a jump higher — must be cancelled first
    bidRemaining: 5,
    askRemaining: 10,
    bidRestGeneration: 1,
    askRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;

  liveBook.yesBid = { price: 0.80, quantity: 40 };
  liveBook.yesAsk = { price: 0.82, quantity: 40 };

  const result = await mq.handleBookEvent({
    ticker: 'T1',
    ts: t0 + 5000, // > staleBookGapMs
    quotes: {
      yesBid: liveBook.yesBid,
      yesAsk: liveBook.yesAsk,
    },
  });

  // Stale resting ask @ 0.35 must NOT fill against the jumped book
  assert.equal(result.fills, 0, 'stale quotes must be invalidated before fill match');
  const q = mq.activeQuotes.get('T1');
  assert.ok(!q || q.id !== 'stale-q1', 'stale quote id must be gone after gap');
});

test('handleBookEvent never self-fills newly posted quotes on the same book', async () => {
  const { mq, liveBook } = makeQuoter({
    book: { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
    config: { STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  // No resting quotes — first event only places via quoteMarket after fill match
  assert.equal(mq.activeQuotes.size, 0);

  const result = await mq.handleBookEvent({
    ticker: 'T1',
    ts: t0 + 100,
    quotes: {
      yesBid: liveBook.yesBid,
      yesAsk: liveBook.yesAsk,
    },
  });

  assert.equal(result.fills, 0, 'no resting quotes → no fills on placement tick');
  const q = mq.activeQuotes.get('T1');
  assert.ok(q, 'quoteMarket should rest new quotes after fill-match');
  // Newly rested sides must be ineligible at the current generation
  assert.equal(
    mq._sideFillEligible(q, 'bid', mq._marketEventGeneration),
    false,
    'new bid must not be fill-eligible on the placement generation'
  );
  assert.equal(
    mq._sideFillEligible(q, 'ask', mq._marketEventGeneration),
    false,
    'new ask must not be fill-eligible on the placement generation'
  );
});

test('handleBookEvent fill-then-reprice: old quote fills, reprice cannot erase the fill', async () => {
  const { mq, liveBook } = makeQuoter({
    config: { STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  restQuote(mq, {
    bid: 0.51,
    ask: 0.58,
    bidRemaining: 4,
    askRemaining: 4,
    bidRestGeneration: 2,
    askRestGeneration: 2,
  });
  mq._marketEventGeneration = 2;

  // Cross the resting bid; live book used by quoteMarket post_only clamp
  liveBook.yesBid = { price: 0.48, quantity: 40 };
  liveBook.yesAsk = { price: 0.50, quantity: 40 };

  const beforeFills = mq.metrics.virtualFills;
  const result = await mq.handleBookEvent({
    ticker: 'T1',
    ts: t0 + 500,
    quotes: {
      yesBid: liveBook.yesBid,
      yesAsk: liveBook.yesAsk,
    },
  });

  assert.ok(result.fills >= 1);
  assert.ok(mq.metrics.virtualFills > beforeFills);
  assert.ok(mq._inv('T1').qty > 0);
  // After reprice, any new resting bid must sit strictly below live ask (post_only)
  const q = mq.activeQuotes.get('T1');
  if (q && Number.isFinite(q.bid)) {
    assert.ok(q.bid < liveBook.yesAsk.price, 'post_only reprice must not cross live ask');
  }
});

// ---------------------------------------------------------------------------
// (b) onTrade live WS payload + backtest count_fp
// ---------------------------------------------------------------------------

test('normalizeWsTrade prefers yes_price_dollars + count_fp (live Kalshi WS)', () => {
  const t = normalizeWsTrade({
    market_ticker: 'KXBTC15M-LIVE',
    yes_price_dollars: '0.6900',
    count_fp: '70.77',
    taker_side: 'yes',
  });
  assert.equal(t.ticker, 'KXBTC15M-LIVE');
  assert.equal(t.price, 0.69);
  assert.equal(t.count, 70); // floor fractional count_fp
  assert.equal(t.side, 'yes');
});

test('normalizeWsTrade accepts legacy price + count', () => {
  const t = normalizeWsTrade({
    ticker: 'T1',
    price: 0.39,
    count: 2,
    side: 'yes',
  });
  assert.deepEqual(t, { ticker: 'T1', price: 0.39, count: 2, side: 'yes' });
});

test('normalizeWsTrade rejects missing count / non-finite price', () => {
  assert.equal(normalizeWsTrade({
    market_ticker: 'T1',
    yes_price_dollars: '0.50',
    // no count / count_fp — the overnight bug shape if count were required alone
  }), null);
  assert.equal(normalizeWsTrade({
    market_ticker: 'T1',
    count_fp: '10.00',
    // no price fields
  }), null);
  assert.equal(normalizeWsTrade(null), null);
});

test('onTrade fills from live Kalshi WS yes_price_dollars + count_fp payload', () => {
  const { mq } = makeQuoter();
  restQuote(mq, {
    bid: 0.70,
    ask: 0.80,
    bidRemaining: 10,
    askRemaining: 0,
    bidRestGeneration: 1,
    askRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;

  // Exact live WS shape (master-agent spreads this onto onTrade)
  const result = mq.onTrade({
    ticker: 'T1',
    market_ticker: 'T1',
    yes_price_dollars: '0.6900',
    count_fp: '70.77',
    taker_side: 'yes',
    // Explicitly omit legacy fields — overnight captures had 0/2.1M with `count`
  });

  assert.equal(result.fills, 1);
  assert.ok(
    String(result.details[0].reason).startsWith('trade_cross_bid'),
    `expected trade_cross_bid*, got ${result.details[0].reason}`
  );
  assert.ok(Math.abs(result.details[0].price - 0.70) < 1e-9);
  assert.equal(result.details[0].size, 10); // capped by remaining, not full 70
  assert.equal(mq._inv('T1').qty, 10);
});

test('onTrade still accepts legacy price + count', () => {
  const { mq } = makeQuoter();
  restQuote(mq, {
    bid: 0.40,
    ask: 0.60,
    bidRemaining: 4,
    askRemaining: 0,
    bidRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;

  const buy = mq.onTrade({ ticker: 'T1', price: 0.39, count: 2 });
  assert.equal(buy.fills, 1);
  assert.equal(mq._inv('T1').qty, 2);
  assert.equal(mq.activeQuotes.get('T1').bidRemaining, 2);
});

test('onTrade returns fills:0 on unparseable live payload without crashing', () => {
  const { mq } = makeQuoter();
  restQuote(mq, { bid: 0.50, bidRemaining: 5, bidRestGeneration: 1 });
  mq._marketEventGeneration = 1;

  // Pure live-shaped payload missing size → must not NaN-crash or invent fills
  const result = mq.onTrade({
    ticker: 'T1',
    yes_price_dollars: '0.4900',
    // no count_fp / count
  });
  assert.equal(result.fills, 0);
  assert.equal(mq._inv('T1').qty, 0);
});

test('backtest-maker processRecord parses count_fp trades into onTrade fills', async () => {
  const t0 = 1_700_000_000_000;
  const clock = installSimulatedClock(t0);
  try {
    const harness = createHarness({
      legacy: false,
      clock,
      options: { staleBookGapMs: 2000, stopLossCents: 0 },
    });
    const ticker = 'KXBTC15M-CFP';
    harness.setSpot(87000, t0);
    harness.markets.set(ticker, {
      ticker,
      openTime: t0 - 300_000,
      closeTime: t0 + 600_000,
      floorStrike: 87000,
      result: null,
    });
    harness.mq._touchCloseTime(ticker, t0 + 600_000);
    harness.books.set(ticker, {
      yesBid: { price: 0.48, quantity: 30 },
      yesAsk: { price: 0.52, quantity: 30 },
    });
    harness.lastBookTs.set(ticker, t0);

    // Rest a bid that a 0.69 print will cross
    harness.mq.activeQuotes.set(ticker, {
      id: `paper-${ticker}`,
      ticker,
      bid: 0.70,
      ask: 0.80,
      bidSize: 8,
      askSize: 0,
      bidRemaining: 8,
      askRemaining: 0,
      bidQueue: 0,
      askQueue: 0,
      bidRestGeneration: 1,
      askRestGeneration: 1,
      pFair: 0.50,
    });
    harness.mq._marketEventGeneration = 1;

    const record = {
      type: 'kalshi_ws',
      source_ts_ms: t0 + 100,
      received_at_ms: t0 + 100,
      payload: {
        type: 'trade',
        sid: 1,
        seq: 1,
        msg: {
          market_ticker: ticker,
          yes_price_dollars: '0.6900',
          count_fp: '12.50',
          taker_side: 'yes',
          // No legacy `count` field — mirrors live overnight captures
        },
      },
    };

    const replay = new KalshiCaptureReplay();
    await processRecord(harness, replay, record, clock);

    assert.ok(
      harness.mq.metrics.virtualFills >= 1,
      `expected count_fp trade fill, virtualFills=${harness.mq.metrics.virtualFills}`
    );
    assert.ok(harness.mq._inv(ticker).qty > 0);
  } finally {
    clock.restore();
  }
});
