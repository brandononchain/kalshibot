'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseFillModel,
  initialQueueAhead,
  applyDisplayedSizeDecrease,
  consumeTradeAgainstQueue,
  consumeBboCross,
  isLatencyEligible,
  tradeCrossReason,
  restSideState,
  DEFAULT_ORDER_ACK_LATENCY_MS,
} = require('../lib/paper-fill-sim');
const {
  estimateMakerFeeDollars,
  estimateTakerFeeDollars,
  MAKER_FEE_RATE,
} = require('../lib/kalshi-economics');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const TradingStore = require('../bot/trading-store');
const fs = require('fs');
const os = require('os');
const path = require('path');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-pfs-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(config = {}) {
  const mq = new MakerQuoter();
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      PAPER_SUMMARY_LOG_MS: 1e12,
      PAPER_FILL_MODEL: 'realistic',
      ORDER_ACK_LATENCY_MS: 0,
      CANCEL_ACK_LATENCY_MS: 0,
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
            getWs: () => ({ getQuotes: () => null }),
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
  mq.makerFeeMultiplier = Number(config.KALSHI_MAKER_FEE_MULTIPLIER) || 0;
  mq.paperCash = 300;
  return mq;
}

function rest(mq, overrides = {}) {
  const now = Date.now();
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.48,
    ask: 0.52,
    bidSize: 5,
    askSize: 5,
    bidRemaining: 5,
    askRemaining: 5,
    bidQueue: 0,
    askQueue: 0,
    bidRestGeneration: 1,
    askRestGeneration: 1,
    bidEligibleAt: now - 1,
    askEligibleAt: now - 1,
    bidGhost: null,
    askGhost: null,
    ...overrides,
  });
  mq._marketEventGeneration = 1;
  return mq.activeQuotes.get('T1');
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('parseFillModel defaults to realistic', () => {
  assert.equal(parseFillModel(undefined), 'realistic');
  assert.equal(parseFillModel('optimistic'), 'optimistic');
  assert.equal(parseFillModel('legacy'), 'optimistic');
});

test('initialQueueAhead joins behind displayed BBO size', () => {
  assert.equal(initialQueueAhead({
    side: 'bid', price: 0.48, bestBid: 0.48, bestAsk: 0.52, bidSize: 40,
  }), 40);
  assert.equal(initialQueueAhead({
    side: 'ask', price: 0.52, bestBid: 0.48, bestAsk: 0.52, askSize: 25,
  }), 25);
});

test('initialQueueAhead improve-by-tick is front of queue', () => {
  assert.equal(initialQueueAhead({
    side: 'bid', price: 0.49, bestBid: 0.48, bestAsk: 0.52, bidSize: 40, tick: 0.01,
  }), 0);
  assert.equal(initialQueueAhead({
    side: 'ask', price: 0.51, bestBid: 0.48, bestAsk: 0.52, askSize: 40, tick: 0.01,
  }), 0);
});

test('applyDisplayedSizeDecrease: fixed fraction and prorata', () => {
  assert.equal(applyDisplayedSizeDecrease(30, 50, 20, 1), 0); // reduction 30 clears all 30 ahead
  assert.equal(applyDisplayedSizeDecrease(30, 50, 40, 1), 20); // reduction 10
  assert.equal(applyDisplayedSizeDecrease(30, 50, 20, 0.5), 15); // half of 30
  // prorata: clear floor(30 * 30/50) = 18 → queue 12
  assert.equal(applyDisplayedSizeDecrease(30, 50, 20, 'prorata'), 12);
});

test('consumeTradeAgainstQueue: join behind, partial queue, then fill', () => {
  let state = { queueAhead: 10, remaining: 5 };
  let r = consumeTradeAgainstQueue({
    ...state, tradePrice: 0.48, tradeSize: 8, ourPrice: 0.48, side: 'bid',
  });
  assert.equal(r.fillQty, 0);
  assert.equal(r.queueAhead, 2);

  r = consumeTradeAgainstQueue({
    queueAhead: r.queueAhead,
    remaining: 5,
    tradePrice: 0.48,
    tradeSize: 7,
    ourPrice: 0.48,
    side: 'bid',
  });
  assert.equal(r.fillQty, 5);
  assert.equal(r.fillKind, 'at_price');
  assert.equal(r.queueAhead, 0);
});

test('consumeTradeAgainstQueue: trade-through fills despite queue', () => {
  const r = consumeTradeAgainstQueue({
    queueAhead: 100,
    remaining: 5,
    tradePrice: 0.47,
    tradeSize: 3,
    ourPrice: 0.48,
    side: 'bid',
  });
  assert.equal(r.fillQty, 3);
  assert.equal(r.fillKind, 'through');
  assert.equal(r.queueAhead, 100); // through does not eat queue
});

test('consumeTradeAgainstQueue: optimistic ignores queue at price', () => {
  const r = consumeTradeAgainstQueue({
    queueAhead: 100,
    remaining: 5,
    tradePrice: 0.48,
    tradeSize: 4,
    ourPrice: 0.48,
    side: 'bid',
    optimistic: true,
  });
  assert.equal(r.fillQty, 4);
  assert.equal(r.fillKind, 'at_price');
});

test('consumeBboCross through vs touch', () => {
  const through = consumeBboCross({
    queueAhead: 50, remaining: 5, ourPrice: 0.50, crossPrice: 0.49, crossSize: 10, side: 'bid',
  });
  assert.equal(through.fillKind, 'through');
  assert.equal(through.fillQty, 5); // min(5, floor(10 - 50*0.1))

  const thin = consumeBboCross({
    queueAhead: 0, remaining: 15, ourPrice: 0.50, crossPrice: 0.49, crossSize: 2, side: 'bid',
  });
  assert.equal(thin.fillKind, 'through');
  assert.equal(thin.fillQty, 2, 'realistic must not dump full remaining into thin through-book');

  const empty = consumeBboCross({
    queueAhead: 0, remaining: 15, ourPrice: 0.50, crossPrice: 0.49, crossSize: 0, side: 'bid',
  });
  assert.equal(empty.fillQty, 0);

  const blocked = consumeBboCross({
    queueAhead: 50, remaining: 5, ourPrice: 0.50, crossPrice: 0.50, crossSize: 40, side: 'bid',
  });
  assert.equal(blocked.fillQty, 0);

  const touch = consumeBboCross({
    queueAhead: 10, remaining: 5, ourPrice: 0.50, crossPrice: 0.50, crossSize: 15, side: 'bid',
  });
  assert.equal(touch.fillQty, 5);
});

test('isLatencyEligible and restSideState', () => {
  const t0 = 1_000_000;
  assert.equal(isLatencyEligible(t0 + 200, t0 + 100, false), false);
  assert.equal(isLatencyEligible(t0 + 200, t0 + 200, false), true);
  assert.equal(isLatencyEligible(t0 + 200, t0, true), true);

  const rest = restSideState({
    price: 0.48,
    size: 5,
    side: 'bid',
    bookQuotes: { yesBid: { price: 0.48, quantity: 33 }, yesAsk: { price: 0.52, quantity: 10 } },
    now: t0,
    orderAckLatencyMs: DEFAULT_ORDER_ACK_LATENCY_MS,
  });
  assert.equal(rest.queueAhead, 33);
  assert.equal(rest.eligibleAt, t0 + DEFAULT_ORDER_ACK_LATENCY_MS);
});

test('tradeCrossReason tags at vs through', () => {
  assert.equal(tradeCrossReason('bid', 'at_price'), 'trade_cross_bid_at');
  assert.equal(tradeCrossReason('ask', 'through'), 'trade_cross_ask_through');
});

// ---------------------------------------------------------------------------
// Maker fee math
// ---------------------------------------------------------------------------

test('estimateMakerFeeDollars: M=0 → $0 (KXBTC15M schedule)', () => {
  assert.equal(estimateMakerFeeDollars(0.5, 100, 0), 0);
  assert.equal(estimateMakerFeeDollars(0.5, 1, 0), 0);
});

test('estimateMakerFeeDollars: M=1 rounds up to centicent', () => {
  // 0.0175 * 100 * 0.5 * 0.5 = 0.4375 exactly
  assert.equal(estimateMakerFeeDollars(0.5, 100, 1), 0.4375);
  // 0.0175 * 1 * 0.5 * 0.5 = 0.004375 → ceil to 0.0044
  assert.equal(estimateMakerFeeDollars(0.5, 1, 1), 0.0044);
  assert.equal(MAKER_FEE_RATE, 0.0175);
});

test('maker fee is smaller than taker at same M=1', () => {
  const maker = estimateMakerFeeDollars(0.5, 100, 1);
  const taker = estimateTakerFeeDollars(0.5, 100, 0.07, 1);
  assert.ok(maker < taker);
  assert.equal(taker, 1.75);
});

// ---------------------------------------------------------------------------
// MakerQuoter integration: queue / latency / fees / optimistic flag
// ---------------------------------------------------------------------------

test('MakerQuoter onTrade respects queue ahead at price', () => {
  const mq = makeQuoter({ ORDER_ACK_LATENCY_MS: 0 });
  rest(mq, { bid: 0.48, bidRemaining: 5, bidQueue: 10, askRemaining: 0 });

  const blocked = mq.onTrade({ ticker: 'T1', price: 0.48, count: 8 });
  assert.equal(blocked.fills, 0);
  assert.equal(mq.activeQuotes.get('T1').bidQueue, 2);

  const filled = mq.onTrade({ ticker: 'T1', price: 0.48, count: 7 });
  assert.equal(filled.fills, 1);
  assert.equal(filled.details[0].reason, 'trade_cross_bid_at');
  assert.equal(filled.details[0].size, 5);
});

test('MakerQuoter onTrade fills through-price despite queue', () => {
  const mq = makeQuoter({ ORDER_ACK_LATENCY_MS: 0 });
  rest(mq, { bid: 0.48, bidRemaining: 5, bidQueue: 100, askRemaining: 0 });
  const r = mq.onTrade({ ticker: 'T1', price: 0.47, count: 3 });
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].reason, 'trade_cross_bid_through');
  assert.equal(mq.activeQuotes.get('T1').bidQueue, 100);
});

test('MakerQuoter improve-by-tick posts front of queue', () => {
  const state = restSideState({
    price: 0.49,
    side: 'bid',
    bookQuotes: { yesBid: { price: 0.48, quantity: 99 }, yesAsk: { price: 0.52, quantity: 10 } },
    now: Date.now(),
    orderAckLatencyMs: 0,
    tick: 0.01,
  });
  assert.equal(state.queueAhead, 0);
});

test('MakerQuoter reprice resets queue and arms latency', () => {
  const mq = makeQuoter({ ORDER_ACK_LATENCY_MS: 200, CANCEL_ACK_LATENCY_MS: 50 });
  const q = rest(mq, {
    bid: 0.48, bidRemaining: 5, bidQueue: 0, askRemaining: 0,
  });
  const book = {
    yesBid: { price: 0.49, quantity: 20 },
    yesAsk: { price: 0.53, quantity: 10 },
  };
  mq._repostSide(q, 'bid', 0.49, book);
  assert.equal(q.bid, 0.49);
  assert.equal(q.bidQueue, 20); // join new BBO behind 20
  assert.ok(q.bidEligibleAt > Date.now());
  assert.ok(q.bidGhost, 'prior price should ghost until cancel ack');
  assert.equal(q.bidGhost.price, 0.48);
});

test('MakerQuoter latency blocks fills until eligible', () => {
  const mq = makeQuoter({ ORDER_ACK_LATENCY_MS: 5000 });
  const now = Date.now();
  rest(mq, {
    bid: 0.48, bidRemaining: 5, bidQueue: 0, askRemaining: 0,
    bidEligibleAt: now + 5000,
  });
  const blocked = mq.onTrade({ ticker: 'T1', price: 0.48, count: 5, ts: now });
  assert.equal(blocked.fills, 0);

  const q = mq.activeQuotes.get('T1');
  q.bidEligibleAt = now - 1;
  const ok = mq.onTrade({ ticker: 'T1', price: 0.48, count: 5, ts: now });
  assert.equal(ok.fills, 1);
});

test('optimistic model fills at-price ignoring queue', () => {
  const mq = makeQuoter({ PAPER_FILL_MODEL: 'optimistic', ORDER_ACK_LATENCY_MS: 5000 });
  rest(mq, {
    bid: 0.48, bidRemaining: 5, bidQueue: 100, askRemaining: 0,
    bidEligibleAt: Date.now() + 60_000,
  });
  const r = mq.onTrade({ ticker: 'T1', price: 0.48, count: 2 });
  assert.equal(r.fills, 1);
  assert.equal(r.details[0].size, 2);
});

test('maker fee with M=1 deducts from paper cash and ledger', () => {
  const db = tmpDb();
  try {
    const store = new TradingStore(db);
    const mq = makeQuoter({
      ORDER_ACK_LATENCY_MS: 0,
      KALSHI_MAKER_FEE_MULTIPLIER: 1,
      MAX_POSITION_SIZE: 100,
    });
    mq.tradingStore = store;
    mq.makerFeeMultiplier = 1;
    rest(mq, { bid: 0.50, bidRemaining: 100, bidQueue: 0, askRemaining: 0 });
    const before = mq.paperCash;
    const r = mq.onTrade({ ticker: 'T1', price: 0.50, count: 100 });
    assert.equal(r.fills, 1);
    const size = r.details[0].size;
    const fee = r.details[0].fee;
    assert.ok(fee > 0);
    assert.equal(fee, estimateMakerFeeDollars(0.50, size, 1));
    // Spent size*0.50 + fee
    assert.ok(Math.abs((before - mq.paperCash) - (size * 0.50 + fee)) < 1e-9);
    const stats = store.paperFillStats('DRY_RUN');
    assert.equal(stats.fills, 1);
    // Opening fill has pnl = -fee
    assert.ok(Math.abs(stats.pnl + fee) < 1e-9);
  } finally {
    try { fs.unlinkSync(db); } catch (_) { /* */ }
  }
});

test('cancel-ahead shrinks queue on displayed size drop (fixed fraction=1)', () => {
  const mq = makeQuoter({ ORDER_ACK_LATENCY_MS: 0, CANCEL_AHEAD_FRACTION: 1 });
  mq.cancelAheadFraction = 1;
  rest(mq, {
    bid: 0.48, bidRemaining: 5, bidQueue: 30, bidDisplayedSize: 50, askRemaining: 0,
  });
  mq._updateQueueFromBook(mq.activeQuotes.get('T1'), {
    yesBid: { price: 0.48, quantity: 20 },
    yesAsk: { price: 0.52, quantity: 10 },
  });
  assert.equal(mq.activeQuotes.get('T1').bidQueue, 0);
});

test('initialQueueAhead with depth joins behind non-BBO level', () => {
  const rest = restSideState({
    price: 0.46,
    size: 5,
    side: 'bid',
    bookQuotes: {
      yesBid: { price: 0.48, quantity: 40 },
      yesAsk: { price: 0.52, quantity: 10 },
      depth: {
        yesBids: [
          { price: 0.48, quantity: 40 },
          { price: 0.46, quantity: 500 },
        ],
        yesAsks: [{ price: 0.52, quantity: 10 }],
      },
    },
    now: 0,
    orderAckLatencyMs: 0,
  });
  assert.equal(rest.queueAhead, 500);
});
