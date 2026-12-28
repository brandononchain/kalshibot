'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDollars,
  formatDollars,
  parseFixedPointCount,
  normalizeMarket,
  normalizeOrder,
  normalizePosition,
  normalizeWsTrade,
  buildCreateOrderV2,
  extractFillCount,
} = require('../lib/kalshi-v2');
const { parseRetryAfter, withBackoff } = require('../lib/http-backoff');
const {
  effectiveTau,
  fairProbUp,
  calibrateSigma,
  BrtiWindow,
} = require('../lib/brti-settlement');
const { quotePrices, reservationPrice } = require('../lib/avellaneda-stoikov');
const { ToxicFlowGuard } = require('../lib/toxic-flow');
const { MakerReplay, brierScore, evaluateTrainHoldout } = require('../lib/maker-replay');
const { createDashboardAuth } = require('../lib/dashboard-auth');
const TradingStore = require('../bot/trading-store');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('parse dollars and fixed-point counts', () => {
  assert.equal(parseDollars('0.3700'), 0.37);
  assert.equal(formatDollars(0.37), '0.3700');
  assert.equal(parseFixedPointCount('10.00'), 10);
  // Empty-book stubs must not parse as a real BBO
  assert.equal(parseDollars('0.0000'), null);
  assert.equal(parseDollars(0), null);
});

test('normalizeMarket prefers *_dollars and floor_strike', () => {
  const m = normalizeMarket({
    ticker: 'KXBTC15M-TEST',
    yes_bid_dollars: '0.3600',
    yes_ask_dollars: '0.3700',
    no_bid_dollars: '0.6300',
    no_ask_dollars: '0.6400',
    yes_ask_size_fp: '100.00',
    floor_strike: 46971.78,
    open_time: '2026-12-24T01:00:00Z',
    close_time: '2026-12-24T01:15:00Z',
    status: 'active',
  });
  assert.equal(m.yesAsk, 0.37);
  assert.equal(m.yesBid, 0.36);
  assert.equal(m.floorStrike, 46971.78);
  assert.equal(m.yesAskSize, 100);
  assert.ok(m.openTime > 0);
});

test('normalizeOrder reads fill_count_fp', () => {
  const o = normalizeOrder({
    order_id: 'abc',
    status: 'resting',
    fill_count_fp: '3.00',
    remaining_count_fp: '7.00',
    yes_price_dollars: '0.5500',
    outcome_side: 'yes',
    book_side: 'bid',
  });
  assert.equal(extractFillCount(o), 3);
  assert.equal(o.remainingCount, 7);
  assert.equal(o.yesPrice, 0.55);
});

test('normalizeWsTrade reads live yes_price_dollars + count_fp and legacy price + count', () => {
  const live = normalizeWsTrade({
    market_ticker: 'KXBTC15M-T',
    yes_price_dollars: '0.6900',
    count_fp: '70.77',
    taker_side: 'no',
  });
  assert.deepEqual(live, {
    ticker: 'KXBTC15M-T',
    price: 0.69,
    count: 70,
    side: 'no',
  });

  const legacy = normalizeWsTrade({
    ticker: 'T1',
    price: 0.42,
    count: 3,
    side: 'yes',
  });
  assert.deepEqual(legacy, { ticker: 'T1', price: 0.42, count: 3, side: 'yes' });

  // count_fp preferred over legacy count when both present
  const both = normalizeWsTrade({
    ticker: 'T2',
    yes_price_dollars: '0.5000',
    count_fp: '5.90',
    count: 99,
  });
  assert.equal(both.count, 5);

  assert.equal(normalizeWsTrade({ market_ticker: 'T', yes_price_dollars: '0.5' }), null);
});

test('normalizePosition uses signed position_fp', () => {
  const yes = normalizePosition({ ticker: 'T', position_fp: '12.00' });
  assert.equal(yes.side, 'yes');
  assert.equal(yes.contracts, 12);
  const no = normalizePosition({ ticker: 'T', position_fp: '-4.50' });
  assert.equal(no.side, 'no');
  assert.equal(no.contracts, 4.5);
});

test('buildCreateOrderV2 matches Kalshi wire schema', () => {
  const buyYes = buildCreateOrderV2({
    ticker: 'KXBTC15M-TEST',
    outcomeSide: 'yes',
    action: 'buy',
    priceDecimal: 0.55,
    count: 10,
    postOnly: true,
    clientOrderId: 'bot-1',
  });
  assert.equal(buyYes.side, 'bid');
  assert.equal(buyYes.price, '0.5500');
  assert.equal(buyYes.count, '10.00');
  assert.equal(buyYes.time_in_force, 'good_till_canceled');
  assert.equal(buyYes.self_trade_prevention_type, 'taker_at_cross');
  assert.equal(buyYes.post_only, true);

  const buyNo = buildCreateOrderV2({
    ticker: 'KXBTC15M-TEST',
    outcomeSide: 'no',
    action: 'buy',
    priceDecimal: 0.4,
    count: 2,
  });
  assert.equal(buyNo.side, 'ask');
  assert.equal(buyNo.price, '0.6000');

  const sellYes = buildCreateOrderV2({
    ticker: 'KXBTC15M-TEST',
    outcomeSide: 'yes',
    action: 'sell',
    priceDecimal: 0.7,
    count: 1,
  });
  assert.equal(sellYes.side, 'ask');
  assert.equal(sellYes.price, '0.7000');
});

test('429 backoff honors Retry-After', async () => {
  assert.equal(parseRetryAfter('2'), 2000);
  let calls = 0;
  const result = await withBackoff(async () => {
    calls += 1;
    if (calls < 3) {
      const err = new Error('rate limited');
      err.response = { status: 429, headers: { 'retry-after': '0' } };
      throw err;
    }
    return 'ok';
  }, { maxRetries: 5, baseDelayMs: 1, maxDelayMs: 5 });
  assert.equal(result, 'ok');
  assert.ok(calls >= 3);
});

test('effectiveTau shrinks inside final 60s (~tau/3 at window start)', () => {
  assert.equal(effectiveTau(120), 120);
  const atWindow = effectiveTau(60, { observedPrints: 0 });
  assert.ok(Math.abs(atWindow - 20) < 1e-9); // 60/3 = 20
  const mid = effectiveTau(30, { observedPrints: 30 });
  assert.ok(mid < atWindow);
  assert.equal(effectiveTau(10, { observedPrints: 60 }), 0);
});

test('fairProbUp uses floor_strike and tau_eff', () => {
  const up = fairProbUp({
    spot: 47000,
    floorStrike: 46900,
    sigma: 0.002,
    timeRemainingSec: 300,
    totalDurationSec: 900,
  });
  assert.ok(up > 0.5 && up < 1);
  const done = fairProbUp({
    spot: 47000,
    floorStrike: 46900,
    sigma: 0.002,
    timeRemainingSec: 0,
  });
  assert.equal(done, 1);
});

test('BrtiWindow averages settlement prints', () => {
  const w = new BrtiWindow(120);
  const end = 1_000_000;
  for (let i = 0; i < 60; i++) w.push(end - (59 - i) * 1000, 100 + i);
  assert.equal(w.count(end, 60), 60);
  assert.ok(w.average(end, 60) > 100);
  assert.equal(w.settleYes(end, 100, 60), true);
});

test('Avellaneda-Stoikov inventory skew', () => {
  const r = reservationPrice(0.5, 10, 0.1, 0.2, 1);
  assert.ok(r < 0.5);
  const q = quotePrices({
    pFair: 0.5, inventory: 0, gamma: 0.1, sigmaP: 0.2, tau: 1, delta: 0.02,
  });
  assert.ok(q.bid < q.ask);
  assert.equal(q.halfSpread, 0.02);
});

test('ToxicFlowGuard cancels on jump', () => {
  const g = new ToxicFlowGuard({ sigmaThreshold: 2.0, lookbackSec: 60 });
  let t = 1000;
  for (let i = 0; i < 20; i++) {
    g.updateSpot(t, 100 + i * 0.01);
    t += 1000;
  }
  g.updateSpot(t, 105); // jump
  assert.equal(g.shouldCancel({ sigma: 0.0005, threshold: 2 }), true);
});

test('queue-aware maker replay fills only after queue clears', () => {
  const sim = new MakerReplay();
  sim.recordMid(1000, 0.5);
  sim.placeRestingOrder({
    id: 'o1', outcomeSide: 'yes', bookSide: 'bid', price: 0.49, count: 5, ts: 1000, levelSize: 10,
  });
  // Trade hits our price but queue ahead of 10 — no fill yet
  sim.onTrade({ outcomeSide: 'yes', bookSide: 'bid', price: 0.49, count: 8, ts: 1100 });
  assert.equal(sim.getFills().length, 0);
  // Remaining queue ahead cleared + our size
  sim.onTrade({ outcomeSide: 'yes', bookSide: 'bid', price: 0.49, count: 7, ts: 1200 });
  assert.ok(sim.getFills().length >= 1);
  sim.recordMid(6200, 0.45);
  const fill = sim.getFills()[0];
  assert.ok(fill.count > 0);
});

test('Brier and 70/30 train/holdout report', () => {
  const events = [];
  for (let i = 0; i < 100; i++) {
    events.push({ ts: i, p: 0.6, y: i % 2 });
  }
  const report = evaluateTrainHoldout(events, { trainRatio: 0.7 });
  assert.equal(report.train.count, 70);
  assert.equal(report.holdout.count, 30);
  assert.ok(report.train.brier !== null);
  assert.ok(brierScore([{ p: 0.5, y: 1 }]) === 0.25);
});

test('dashboard auth requires token', () => {
  const auth = createDashboardAuth({ DASHBOARD_TOKEN: 'secret' });
  assert.equal(auth.required, true);
  const req = { headers: { 'x-dashboard-token': 'secret' }, query: {} };
  assert.equal(auth.isAuthorized(req), true);
  assert.equal(auth.isAuthorized({ headers: {}, query: {} }), false);
});

test('TradingStore persists positions across reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-store-'));
  const dbPath = path.join(dir, 'trading.db');
  const store = new TradingStore(dbPath);
  store.savePosition({
    orderId: 'ord-1',
    ticker: 'KXBTC15M-T',
    side: 'yes',
    contracts: 5,
    filledContracts: 5,
    priceDecimal: 0.4,
    totalCost: 2,
    closeTime: Date.now() - 1000,
    status: 'open',
  });
  store.close();

  const store2 = new TradingStore(dbPath);
  const rows = store2.listOpenPositions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ticker, 'KXBTC15M-T');
  const due = store2.positionsDueForSettlement(Date.now());
  assert.equal(due.length, 1);
  store2.recordSettlement({
    orderId: 'ord-1', ticker: 'KXBTC15M-T', side: 'yes', filled: 5,
    won: true, pnl: 3, payout: 5, cost: 2, result: 'yes',
  });
  assert.equal(store2.listOpenPositions().length, 0);
  store2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('RiskManager pilot defaults block oversized trades', async () => {
  const RiskManager = require('../agents/skills/trading/risk-manager');
  const risk = new RiskManager();
  await risk.initialize({
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      DAILY_LOSS_LIMIT: 24,
      DRAWDOWN_PCT: 0.15,
      STALE_FEED_MS: 60000,
    },
    registry: {
      get: () => ({ botState: {
        openPositions: [],
        pendingOrders: [],
        balance: { available: 300, total: 300 },
        btcPrice: { lastUpdate: Date.now() },
        stats: { totalPnL: 0, unrealizedPnL: 0 },
        startingBalance: 300,
      } }),
    },
  });
  risk.context = {
    config: risk.context?.config || {},
    registry: {
      get: () => ({
        botState: {
          openPositions: [],
          pendingOrders: [],
          balance: { available: 300, total: 300 },
          btcPrice: { lastUpdate: Date.now() },
          stats: { totalPnL: 0, unrealizedPnL: 0 },
          startingBalance: 300,
        },
        logBlockedSignal() {},
      }),
    },
    tradingStore: null,
  };
  // Re-bind check with fake state
  const state = {
    openPositions: [],
    pendingOrders: [],
    balance: { available: 300, total: 300 },
    btcPrice: { lastUpdate: Date.now() },
    stats: { totalPnL: 0, unrealizedPnL: 0 },
    startingBalance: 300,
  };
  const blocked = risk._checkSignal({
    ticker: 'T', priceDecimal: 0.5, contracts: 40,
  }, state);
  assert.equal(blocked.approved, false);
  assert.equal(blocked.reason, 'max_per_market');

  const ok = risk._checkSignal({
    ticker: 'T', priceDecimal: 0.5, contracts: 10,
  }, state);
  assert.equal(ok.approved, true);
});
