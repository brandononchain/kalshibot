'use strict';

/**
 * Regression: real-shaped book + trade sequences for paper-fill queue bugs.
 * Does NOT hand-set queueAhead — queue comes from depth / restSideState.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  levelSizeAtPrice,
  restSideState,
  syncQueueAfterBookSize,
  consumeTradeAgainstQueue,
  consumeBboCross,
  parseCancelAheadFraction,
  DEFAULT_CANCEL_AHEAD_FRACTION,
} = require('../lib/paper-fill-sim');
const { executableQuotes, normalizeSnapshot, applyDelta } = require('../lib/kalshi-orderbook');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');

function makeQuoter(config = {}) {
  const mq = new MakerQuoter();
  let liveQuotes = null;
  let liveBook = null;
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      PAPER_SUMMARY_LOG_MS: 1e12,
      PAPER_FILL_MODEL: 'realistic',
      ORDER_ACK_LATENCY_MS: 0,
      CANCEL_ACK_LATENCY_MS: 0,
      CANCEL_AHEAD_FRACTION: 'prorata',
      KALSHI_MAKER_FEE_MULTIPLIER: 0,
      ...config,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: () => {},
              openPositions: [],
              activeMarkets: [],
              balance: { available: 300, total: 300 },
            },
          };
        }
        if (name === 'order-executor') return { canSubmitLive: () => false };
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({
              getQuotes: () => liveQuotes,
              getBook: () => (liveBook ? { book: liveBook, valid: true } : null),
            }),
            getClient: () => ({}),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        return null;
      },
    },
  };
  mq.tradingStore = null;
  mq.dryRun = true;
  mq.paperFillModel = String(config.PAPER_FILL_MODEL || 'realistic');
  mq.orderAckLatencyMs = Number(config.ORDER_ACK_LATENCY_MS) || 0;
  mq.cancelAckLatencyMs = Number(config.CANCEL_ACK_LATENCY_MS) || 0;
  mq.cancelAheadFraction = parseCancelAheadFraction(
    config.CANCEL_AHEAD_FRACTION ?? 'prorata'
  );
  mq.makerFeeMultiplier = Number(config.KALSHI_MAKER_FEE_MULTIPLIER) || 0;
  mq.paperCash = 300;
  mq.setLiveBook = (book, quotes) => {
    liveBook = book;
    liveQuotes = quotes;
  };
  return mq;
}

/** Build a Kalshi-shaped L2 book: yes bids + no bids (asks = 1 - no). */
function bookFromLevels({ yesBids = [], noBids = [] } = {}) {
  const snap = {
    type: 'orderbook_snapshot',
    sid: 1,
    seq: 1,
    msg: {
      market_ticker: 'T1',
      yes_dollars_fp: yesBids.map(([p, q]) => [String(p), String(q)]),
      no_dollars_fp: noBids.map(([p, q]) => [String(p), String(q)]),
    },
  };
  return normalizeSnapshot(snap);
}

function quotesOf(book) {
  return executableQuotes(book);
}

function restFromBook(mq, { bid, ask = null, bidSize = 5, askSize = 0 } = {}, book) {
  const quotes = quotesOf(book);
  mq.setLiveBook(book, quotes);
  const now = Date.now();
  const optimistic = mq.paperFillModel === 'optimistic';
  const bidRest = bid != null
    ? restSideState({
      price: bid, size: bidSize, side: 'bid', bookQuotes: quotes, now,
      orderAckLatencyMs: 0, optimistic,
    })
    : { queueAhead: 0, displayedSize: 0, eligibleAt: now };
  const askRest = ask != null
    ? restSideState({
      price: ask, size: askSize, side: 'ask', bookQuotes: quotes, now,
      orderAckLatencyMs: 0, optimistic,
    })
    : { queueAhead: 0, displayedSize: 0, eligibleAt: now };
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: bid ?? null,
    ask: ask ?? null,
    bidSize,
    askSize,
    bidRemaining: bid != null ? bidSize : 0,
    askRemaining: ask != null ? askSize : 0,
    bidQueue: bidRest.queueAhead,
    askQueue: askRest.queueAhead,
    bidDisplayedSize: bidRest.displayedSize,
    askDisplayedSize: askRest.displayedSize,
    bidPendingTradeVol: 0,
    askPendingTradeVol: 0,
    bidRestGeneration: 1,
    askRestGeneration: 1,
    bidEligibleAt: now - 1,
    askEligibleAt: now - 1,
    bidGhost: null,
    askGhost: null,
  });
  mq._marketEventGeneration = 1;
  return mq.activeQuotes.get('T1');
}

// ---------------------------------------------------------------------------
// Pure helpers / depth
// ---------------------------------------------------------------------------

test('default cancel policy is prorata', () => {
  assert.equal(DEFAULT_CANCEL_AHEAD_FRACTION, 'prorata');
  assert.equal(parseCancelAheadFraction(undefined), 'prorata');
  assert.equal(parseCancelAheadFraction('prorata'), 'prorata');
  assert.equal(parseCancelAheadFraction(1), 1);
});

test('levelSizeAtPrice reads behind-BBO depth', () => {
  const book = bookFromLevels({
    yesBids: [[0.48, 40], [0.46, 500], [0.45, 10]],
    noBids: [[0.52, 30]],
  });
  const quotes = quotesOf(book);
  assert.equal(levelSizeAtPrice(quotes, 'bid', 0.48), 40);
  assert.equal(levelSizeAtPrice(quotes, 'bid', 0.46), 500);
  assert.equal(levelSizeAtPrice(quotes, 'bid', 0.44), 0);
  assert.equal(levelSizeAtPrice({ yesBid: { price: 0.48, quantity: 40 } }, 'bid', 0.46), null);
});

test('restSideState joins behind displayed size when behind best bid', () => {
  const book = bookFromLevels({
    yesBids: [[0.48, 40], [0.46, 500]],
    noBids: [[0.52, 30]],
  });
  const rest = restSideState({
    price: 0.46,
    size: 5,
    side: 'bid',
    bookQuotes: quotesOf(book),
    now: 0,
    orderAckLatencyMs: 0,
  });
  assert.equal(rest.queueAhead, 500);
  assert.equal(rest.displayedSize, 500);
});

// ---------------------------------------------------------------------------
// MakerQuoter: bug regressions with book→trade→book sequences
// ---------------------------------------------------------------------------

test('behind-BBO quote joins behind 500 resting at our level (not queue 0)', () => {
  const mq = makeQuoter();
  const book = bookFromLevels({
    yesBids: [[0.48, 40], [0.46, 500]],
    noBids: [[0.52, 30]],
  });
  const q = restFromBook(mq, { bid: 0.46, bidSize: 5 }, book);
  assert.equal(q.bidQueue, 500);
  // At-price trade of 10 only eats queue — no fill yet
  const r = mq.onTrade({ ticker: 'T1', price: 0.46, count: 10 });
  assert.equal(r.fills, 0);
  assert.equal(q.bidQueue, 490);
});

test('repost/replenish at same price re-joins behind displayed size', () => {
  const mq = makeQuoter();
  const book = bookFromLevels({
    yesBids: [[0.48, 80]],
    noBids: [[0.52, 30]],
  });
  const q = restFromBook(mq, { bid: 0.48, bidSize: 5 }, book);
  assert.equal(q.bidQueue, 80);
  // Simulate fill emptying the side, then replenish at same BBO
  q.bidRemaining = 0;
  q.bidCooldownUntil = 0;
  mq._maybeReplenishSide(q, 'bid', 0.48, 0.01);
  assert.ok(q.bidRemaining > 0);
  assert.equal(q.bidQueue, 80, 'must re-join behind displayed BBO size, not jump queue');
});

test('trade is counted once — not again as a book decrease', () => {
  const mq = makeQuoter();
  const book0 = bookFromLevels({
    yesBids: [[0.48, 40]],
    noBids: [[0.52, 30]],
  });
  const q = restFromBook(mq, { bid: 0.48, bidSize: 5 }, book0);
  assert.equal(q.bidQueue, 40);

  // Public 10-lot print at our price
  mq.onTrade({ ticker: 'T1', price: 0.48, count: 10 });
  assert.equal(q.bidQueue, 30);
  assert.equal(q.bidPendingTradeVol, 10);

  // Matching book delta: level 40 → 30 (the trade's own footprint)
  const book1 = bookFromLevels({
    yesBids: [[0.48, 30]],
    noBids: [[0.52, 30]],
  });
  mq.setLiveBook(book1, quotesOf(book1));
  mq._updateQueueFromBook(q, quotesOf(book1));
  assert.equal(q.bidQueue, 30, 'trade volume must not shrink queue a second time');
  assert.equal(q.bidPendingTradeVol, 0);
});

test('BBO moving to our level does not compare sizes across prices', () => {
  const mq = makeQuoter();
  // Resting behind BBO with 100 at our level
  const book0 = bookFromLevels({
    yesBids: [[0.48, 300], [0.46, 100]],
    noBids: [[0.52, 30]],
  });
  const q = restFromBook(mq, { bid: 0.46, bidSize: 5 }, book0);
  assert.equal(q.bidQueue, 100);
  assert.equal(q.bidDisplayedSize, 100);

  // Best bid drops to our level; size at 0.46 still 100
  const book1 = bookFromLevels({
    yesBids: [[0.46, 100]],
    noBids: [[0.52, 30]],
  });
  mq.setLiveBook(book1, quotesOf(book1));
  mq._updateQueueFromBook(q, quotesOf(book1));
  assert.equal(q.bidQueue, 100, 'must not treat BBO 300→100 as cancels at our level');
  assert.equal(q.bidDisplayedSize, 100);
});

test('pro-rata cancel shrinks queue by share of level, not all of reduction', () => {
  // queueAhead=30 of prevSize=50 → frac=0.6; cancel 20 → clear 12
  const synced = syncQueueAfterBookSize({
    queueAhead: 30,
    prevDisplayedSize: 50,
    newDisplayedSize: 30,
    pendingTradeVol: 0,
    cancelAheadFraction: 'prorata',
  });
  assert.equal(synced.queueAhead, 18); // 30 - floor(20 * 30/50) = 30 - 12
});

test('optimistic BBO-through fills only displayed opposite size (PR #24 parity)', () => {
  const mq = makeQuoter({ PAPER_FILL_MODEL: 'optimistic' });
  // Join while not crossed; then move ask through our bid with only 2 displayed.
  const book = bookFromLevels({
    yesBids: [[0.50, 40]],
    noBids: [[0.48, 30]], // yesAsk = 0.52
  });
  restFromBook(mq, { bid: 0.50, bidSize: 10 }, book);
  const bookThrough = bookFromLevels({
    yesBids: [[0.40, 10]],
    noBids: [[0.55, 2]], // yesAsk = 0.45, size 2
  });
  mq.setLiveBook(bookThrough, quotesOf(bookThrough));
  const r = mq.onBookUpdate({ ticker: 'T1', quotes: quotesOf(bookThrough) });
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].size, 2, 'PR #24 caps through fills by displayed ask size');
  assert.equal(r.details[0].reason, 'bbo_cross_bid');
});

test('optimistic consumeBboCross matches PR #24 reference sizing', () => {
  // Reference from 3702f3f: available = max(0, askSize - ahead*0.1); fill min(rem, available)
  function pr24(remaining, ourBid, yesAsk, askSize, ahead = 0) {
    if (!(yesAsk <= ourBid)) return 0;
    const available = Math.max(0, askSize - ahead * 0.1);
    const fillSize = Math.min(remaining, Math.max(0, Math.floor(available)));
    if (fillSize > 0 && (yesAsk < ourBid || available >= 1)) return fillSize;
    return 0;
  }
  const cases = [
    { rem: 10, our: 0.50, ask: 0.45, sz: 2, ahead: 0 },
    { rem: 10, our: 0.50, ask: 0.50, sz: 2, ahead: 0 },
    { rem: 10, our: 0.50, ask: 0.50, sz: 0, ahead: 0 },
    { rem: 5, our: 0.48, ask: 0.47, sz: 100, ahead: 0 },
    { rem: 5, our: 0.48, ask: 0.48, sz: 3, ahead: 10 },
  ];
  for (const c of cases) {
    const expected = pr24(c.rem, c.our, c.ask, c.sz, c.ahead);
    const got = consumeBboCross({
      queueAhead: c.ahead,
      remaining: c.rem,
      ourPrice: c.our,
      crossPrice: c.ask,
      crossSize: c.sz,
      side: 'bid',
      optimistic: true,
    });
    assert.equal(got.fillQty, expected, JSON.stringify(c));
  }
});

test('optimistic onTrade matches PR #24 immediate at/through sizing', () => {
  const mq = makeQuoter({ PAPER_FILL_MODEL: 'optimistic' });
  const book = bookFromLevels({
    yesBids: [[0.48, 100]],
    noBids: [[0.52, 30]],
  });
  restFromBook(mq, { bid: 0.48, bidSize: 5 }, book);
  // Even with huge displayed size ahead, optimistic fills immediately
  const r = mq.onTrade({ ticker: 'T1', price: 0.48, count: 3 });
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].size, 3);
  assert.equal(r.details[0].reason, 'trade_cross_bid');
});

test('trade markMid uses book mid, not trade print', () => {
  const mq = makeQuoter();
  // yesBid 0.48 / noBid 0.48 → yesAsk 0.52 → mid 0.50
  const bookJoin = bookFromLevels({
    yesBids: [[0.48, 5]],
    noBids: [[0.48, 30]],
  });
  const q = restFromBook(mq, { bid: 0.48, bidSize: 5 }, bookJoin);
  // Alone at the level so the trade fills
  q.bidQueue = 0;
  q.bidDisplayedSize = 0;
  const r = mq.onTrade({ ticker: 'T1', price: 0.47, count: 2 }); // print ≠ mid
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].markMid, 0.50);
  assert.notEqual(r.details[0].markMid, 0.47);
});

test('end-to-end: depth join → trade eats queue → cancel residual → fill', () => {
  const mq = makeQuoter();
  let book = bookFromLevels({
    yesBids: [[0.48, 20]],
    noBids: [[0.52, 30]],
  });
  const q = restFromBook(mq, { bid: 0.48, bidSize: 5 }, book);
  assert.equal(q.bidQueue, 20);

  // 12-lot trade at price: queue 20→8, pending 12
  assert.equal(mq.onTrade({ ticker: 'T1', price: 0.48, count: 12 }).fills, 0);
  assert.equal(q.bidQueue, 8);

  // Book reflects trade (20→8) — no extra queue shrink
  book = bookFromLevels({ yesBids: [[0.48, 8]], noBids: [[0.52, 30]] });
  mq._updateQueueFromBook(q, quotesOf(book));
  assert.equal(q.bidQueue, 8);

  // Pure cancel of 4 (pro-rata: clear floor(4 * 8/8) = 4) → queue 4
  book = bookFromLevels({ yesBids: [[0.48, 4]], noBids: [[0.52, 30]] });
  mq._updateQueueFromBook(q, quotesOf(book));
  assert.equal(q.bidQueue, 4);

  // Trade of 6: eats 4 queue, fills 2
  const filled = mq.onTrade({ ticker: 'T1', price: 0.48, count: 6 });
  assert.equal(filled.fills, 1);
  assert.equal(filled.details[0].size, 2);
  assert.equal(filled.details[0].reason, 'trade_cross_bid_at');
});

test('realistic BBO-through caps by opposite size (not full remaining)', () => {
  const mq = makeQuoter({ PAPER_FILL_MODEL: 'realistic' });
  restFromBook(mq, { bid: 0.50, bidSize: 15 }, bookFromLevels({
    yesBids: [[0.50, 40]],
    noBids: [[0.48, 30]],
  }));
  const through = bookFromLevels({
    yesBids: [[0.40, 10]],
    noBids: [[0.55, 2]], // yesAsk 0.45 size 2
  });
  const r = mq.onBookUpdate({ ticker: 'T1', quotes: quotesOf(through) });
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].size, 2);
});

test('invariant: realistic contracts filled <= optimistic on same replay', () => {
  function runModel(model) {
    const mq = makeQuoter({ PAPER_FILL_MODEL: model });
    // Join alone at 0.50 so both models start fill-eligible with same remaining.
    restFromBook(mq, { bid: 0.50, bidSize: 15 }, bookFromLevels({
      yesBids: [[0.50, 0]],
      noBids: [[0.48, 30]],
    }));
    let contracts = 0;
    const add = (r) => {
      for (const d of r.details || []) {
        assert.equal(Math.floor(d.size), d.size, 'fills must be integer contracts');
        contracts += d.size;
      }
    };
    // At-price trades
    add(mq.onTrade({ ticker: 'T1', price: 0.50, count: 4 }));
    // Through trade
    add(mq.onTrade({ ticker: 'T1', price: 0.48, count: 3 }));
    // Thin BBO through (the old realistic bug filled all remaining here)
    const through = bookFromLevels({
      yesBids: [[0.40, 5]],
      noBids: [[0.55, 2]],
    });
    add(mq.onBookUpdate({ ticker: 'T1', quotes: quotesOf(through) }));
    // Another at-price print against whatever remains
    add(mq.onTrade({ ticker: 'T1', price: 0.50, count: 10 }));
    return contracts;
  }
  const opt = runModel('optimistic');
  const real = runModel('realistic');
  assert.ok(real <= opt, `realistic ${real} contracts must be <= optimistic ${opt}`);
  assert.ok(opt > 0);
});

test('opening size cap ramps down toward flatten', () => {
  const mq = makeQuoter();
  mq.inventoryRampDownSec = 300;
  mq.flattenSecs = 90;
  mq.context.config.MAX_POSITION_SIZE = 15;
  assert.equal(mq._openingSizeCap(0.50, 400), 15);
  assert.equal(mq._openingSizeCap(0.50, 300), 15);
  // Midway between 300 and 90: t = (195-90)/(300-90) = 0.5 → floor(15*0.5)=7
  assert.equal(mq._openingSizeCap(0.50, 195), 7);
  assert.equal(mq._openingSizeCap(0.50, 90), 0);
  assert.equal(mq._openingSizeCap(0.50, 30), 0);
});
