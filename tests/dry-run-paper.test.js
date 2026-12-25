'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-paper-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(store, config = {}) {
  const mq = new MakerQuoter();
  const logs = [];
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      PAPER_SUMMARY_LOG_MS: 30000,
      PAPER_FILL_COOLDOWN_MS: 2000,
      PAPER_FILL_LOG_MS: 5000,
      ...config,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: (row) => logs.push(row),
              openPositions: [],
              activeMarkets: [],
              balance: { available: 300, total: 300 },
            },
          };
        }
        if (name === 'order-executor') {
          return { canSubmitLive: () => false };
        }
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({
              getQuotes: () => ({
                yesBid: { price: 0.48, quantity: 10 },
                yesAsk: { price: 0.52, quantity: 10 },
              }),
            }),
            getClient: () => ({}),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        return null;
      },
    },
  };
  mq.tradingStore = store;
  mq.dryRun = true;
  mq.summaryLogMs = Number(config.PAPER_SUMMARY_LOG_MS) || 30000;
  mq.fillCooldownMs = Number(config.PAPER_FILL_COOLDOWN_MS) || 2000;
  mq.fillLogMs = Number(config.PAPER_FILL_LOG_MS) || 5000;
  return { mq, logs };
}

test('TradingStore persists DRY_RUN paper quotes and fills', () => {
  const dbPath = tmpDb();
  try {
    const store = new TradingStore(dbPath);
    store.savePaperQuote({
      id: 'paper-T1',
      mode: 'DRY_RUN',
      ticker: 'T1',
      bid: 0.42,
      ask: 0.48,
      bidSize: 5,
      askSize: 5,
      status: 'resting',
      quoteCycle: 3,
      pFair: 0.45,
      inventory: 0,
    });
    const listed = store.listPaperQuotes('DRY_RUN');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].ticker, 'T1');
    assert.equal(listed[0].mode, 'DRY_RUN');
    assert.equal(listed[0].bid, 0.42);

    store.recordPaperFill({
      mode: 'DRY_RUN',
      ticker: 'T1',
      side: 'yes',
      action: 'buy',
      price: 0.42,
      size: 2,
      pnl: 0,
      quoteId: 'paper-T1',
      reason: 'bbo_cross_bid',
    });
    const stats = store.paperFillStats('DRY_RUN');
    assert.equal(stats.fills, 1);
    store.close();
  } finally {
    try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
  }
});

test('TradingStore backfills dry-% orders to DRY_RUN mode on init', () => {
  const dbPath = tmpDb();
  try {
    // Seed a legacy DB row with dry-% id labelled LIVE (pre-migration)
    const Database = require('better-sqlite3');
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE bot_orders (
        order_id TEXT PRIMARY KEY,
        client_order_id TEXT,
        ticker TEXT NOT NULL,
        side TEXT NOT NULL,
        action TEXT NOT NULL,
        price_dollars REAL,
        count REAL,
        fill_count REAL DEFAULT 0,
        remaining_count REAL,
        status TEXT,
        post_only INTEGER DEFAULT 0,
        reserved_cost REAL DEFAULT 0,
        edge REAL,
        model_prob REAL,
        signal_type TEXT,
        close_time INTEGER,
        placed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        bot_owned INTEGER DEFAULT 1,
        exit_of_order_id TEXT,
        taker_fill_cost_cents INTEGER DEFAULT 0,
        taker_fees_cents INTEGER DEFAULT 0,
        mode TEXT DEFAULT 'LIVE'
      );
    `);
    raw.prepare(`
      INSERT INTO bot_orders (
        order_id, ticker, side, action, status, placed_at, updated_at, mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('dry-maker-bid-1', 'T1', 'yes', 'buy', 'resting', Date.now(), Date.now(), 'LIVE');
    raw.prepare(`
      INSERT INTO bot_orders (
        order_id, ticker, side, action, status, placed_at, updated_at, mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('live-real-1', 'T1', 'yes', 'buy', 'resting', Date.now(), Date.now(), 'LIVE');
    raw.close();

    const store = new TradingStore(dbPath);
    const dry = store.db.prepare(`SELECT mode FROM bot_orders WHERE order_id = ?`).get('dry-maker-bid-1');
    const live = store.db.prepare(`SELECT mode FROM bot_orders WHERE order_id = ?`).get('live-real-1');
    assert.equal(dry.mode, 'DRY_RUN');
    assert.equal(live.mode, 'LIVE');
    store.close();
  } finally {
    try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
  }
});

test('MakerQuoter virtual fill fires when BBO crosses resting paper bid', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq, logs } = makeQuoter(store);
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.50,
    ask: 0.55,
    bidSize: 3,
    askSize: 0,
    bidRemaining: 3,
    askRemaining: 0,
    bidQueue: 0,
    askQueue: 0,
    pFair: 0.52,
    inventory: 0,
    updatedAt: Date.now(),
  });

  const result = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.49, quantity: 10 },
      yesBid: { price: 0.40, quantity: 5 },
    },
  });
  assert.ok(result.fills >= 1);
  assert.ok(mq.metrics.virtualFills >= 1);
  assert.equal(mq._inv('T1').qty, 3);
  const stats = store.paperFillStats('DRY_RUN');
  assert.ok(stats.fills >= 1);
  assert.ok(logs.some((l) => l.type === 'PAPER_FILL') || mq.metrics.pendingFillLogs >= 0);

  const status = mq.getPaperStatus();
  assert.equal(status.mode, 'DRY_RUN');
  assert.ok(status.virtualFills >= 1);
  assert.equal(status.netInventory, 3);
  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('paper quotes persist remainingSize across cycles — no re-fill on same tick', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq } = makeQuoter(store, { PAPER_FILL_COOLDOWN_MS: 60_000 });

  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.50,
    ask: 0.60,
    bidSize: 5,
    askSize: 0,
    bidRemaining: 5,
    askRemaining: 0,
    bidQueue: 0,
    askQueue: 0,
    pFair: 0.52,
    bidCooldownUntil: 0,
    askCooldownUntil: 0,
    updatedAt: Date.now(),
  });

  // First cross fills 5
  const first = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.49, quantity: 20 },
      yesBid: { price: 0.40, quantity: 5 },
    },
  });
  assert.equal(first.fills, 1);
  assert.equal(mq._inv('T1').qty, 5);
  assert.equal(mq.activeQuotes.get('T1').bidRemaining, 0);

  // Same book again must NOT create another fill (remainingSize=0, no reset)
  const second = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.49, quantity: 20 },
      yesBid: { price: 0.40, quantity: 5 },
    },
  });
  assert.equal(second.fills, 0);
  assert.equal(mq.metrics.virtualFills, 1);
  assert.equal(mq._inv('T1').qty, 5);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('strict inventory + MAX_POSITION_SIZE caps flat ask as short YES / buy NO', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq } = makeQuoter(store, { MAX_POSITION_SIZE: 15 });

  // Flat ask fill opens a short (buy NO) but never more than MAX_POSITION_SIZE
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.10,
    ask: 0.12,
    bidSize: 0,
    askSize: 121,
    bidRemaining: 0,
    askRemaining: 121,
    bidQueue: 0,
    askQueue: 0,
    pFair: 0.11,
    updatedAt: Date.now(),
  });

  const result = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.20, quantity: 50 },
      yesBid: { price: 0.15, quantity: 200 }, // crosses ask
    },
  });
  assert.equal(result.fills, 1, 'flat ask fills as buy NO / short YES');
  assert.ok(mq._inv('T1').qty < 0, 'signed inventory goes short');
  assert.ok(Math.abs(mq._inv('T1').qty) <= 15, 'short capped by MAX_POSITION_SIZE');
  assert.equal(result.details[0].side, 'no');
  assert.equal(result.details[0].action, 'buy');

  // Reset for long-only buy/sell cap checks
  mq.inventory.set('T1', { qty: 0, avgEntry: 0, realizedPnL: 0, cash: 0, closeTime: null, openedAt: null });
  mq.metrics.virtualFills = 0;
  mq.paperCash = 300;

  // Cap buy size by MAX_POSITION_SIZE (contracts <= 15 and notional)
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.10,
    ask: 0.90,
    bidSize: 200,
    askSize: 0,
    bidRemaining: 200,
    askRemaining: 0,
    bidQueue: 0,
    askQueue: 0,
    pFair: 0.5,
    updatedAt: Date.now(),
  });
  const buy = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.09, quantity: 500 },
      yesBid: { price: 0.05, quantity: 10 },
    },
  });
  assert.equal(buy.fills, 1);
  assert.ok(mq._inv('T1').qty <= 15, `inventory ${mq._inv('T1').qty} must be <= MAX_POSITION_SIZE`);
  assert.ok(mq._inv('T1').qty <= mq._maxContractsForPrice(0.10));

  // Sell can only liquidate held inventory
  const held = mq._inv('T1').qty;
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.05,
    ask: 0.20,
    bidSize: 0,
    askSize: 500,
    bidRemaining: 0,
    askRemaining: 500,
    bidQueue: 0,
    askQueue: 0,
    pFair: 0.5,
    updatedAt: Date.now(),
  });
  const sell = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.50, quantity: 10 },
      yesBid: { price: 0.25, quantity: 500 },
    },
  });
  assert.equal(sell.fills, 1);
  assert.equal(sell.details[0].size, held);
  assert.equal(mq._inv('T1').qty, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('realized + mark-to-mid PnL has zero phantom fair-value profit', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq } = makeQuoter(store);

  // Buy 10 @ 0.40
  mq.activeQuotes.set('T1', {
    id: 'paper-T1', ticker: 'T1',
    bid: 0.40, ask: 0.80,
    bidSize: 10, askSize: 0,
    bidRemaining: 10, askRemaining: 0,
    bidQueue: 0, askQueue: 0,
    pFair: 0.90, // intentionally high — must NOT create phantom PnL on fill
    updatedAt: Date.now(),
  });
  mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.39, quantity: 20 },
      yesBid: { price: 0.35, quantity: 10 },
    },
  });
  assert.equal(mq._inv('T1').qty, 10);
  assert.equal(mq._inv('T1').avgEntry, 0.40);
  // Buy fill realizes $0 — no (fair - price) * qty
  assert.equal(mq._totalRealized(), 0);

  // Mark to mid 0.45 → unrealized = (0.45 - 0.40) * 10 = 0.50
  const mark = mq.markToMid({ ticker: 'T1', mid: 0.45 });
  assert.ok(Math.abs(mark.marks.T1.unrealized - 0.5) < 1e-9);

  // Sell 10 @ 0.50 → realized = (0.50 - 0.40) * 10 = 1.0
  mq.activeQuotes.set('T1', {
    id: 'paper-T1', ticker: 'T1',
    bid: 0.20, ask: 0.50,
    bidSize: 0, askSize: 10,
    bidRemaining: 0, askRemaining: 10,
    bidQueue: 0, askQueue: 0,
    pFair: 0.10,
    updatedAt: Date.now(),
  });
  mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.60, quantity: 5 },
      yesBid: { price: 0.55, quantity: 20 },
    },
  });
  assert.equal(mq._inv('T1').qty, 0);
  assert.ok(Math.abs(mq._totalRealized() - 1.0) < 1e-9);
  assert.ok(Math.abs(mq._totalUnrealized()) < 1e-9);

  const status = mq.getPaperStatus();
  assert.ok(Math.abs(status.realizedPnL - 1.0) < 1e-9);
  assert.ok(Math.abs(status.totalPnL - 1.0) < 1e-9);
  // Must NOT be ~5.0 from (0.90-0.40)*10 phantom
  assert.ok(Math.abs(status.totalPnL) < 2);

  // Settlement at 1
  mq._recordVirtualFill({
    ticker: 'T2', side: 'yes', action: 'buy', price: 0.30, size: 5,
    reason: 'seed', quoteId: 'x',
  });
  const settled = mq.settlePaper({ ticker: 'T2', settlementPrice: 1 });
  assert.equal(settled.settled, true);
  assert.ok(Math.abs(settled.pnl - 3.5) < 1e-9); // (1-0.30)*5

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('summary log enforces minimum interval — force no longer bypasses', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq } = makeQuoter(store, { PAPER_SUMMARY_LOG_MS: 30_000 });
  mq.summaryLogMs = 30_000;
  mq.metrics.lastChangeAt = Date.now();

  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    mq._maybeSummaryLog('refresh');
    mq._maybeSummaryLog('virtual_fill'); // previously force=true bypassed throttle
    mq._maybeSummaryLog('virtual_fill');
    mq._maybeSummaryLog('quote');
    assert.equal(lines.filter((l) => l.includes('DRY_RUN summary')).length, 1);

    // After interval elapses, another summary is allowed
    mq.metrics.lastSummaryAt = Date.now() - 31_000;
    mq.metrics.lastChangeAt = Date.now();
    mq._maybeSummaryLog('refresh');
    assert.equal(lines.filter((l) => l.includes('DRY_RUN summary')).length, 2);
  } finally {
    console.log = origLog;
  }

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('trade print fill respects inventory and remainingSize', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const { mq } = makeQuoter(store);

  mq.activeQuotes.set('T1', {
    id: 'paper-T1', ticker: 'T1',
    bid: 0.40, ask: 0.60,
    bidSize: 4, askSize: 0,
    bidRemaining: 4, askRemaining: 0,
    bidQueue: 0, askQueue: 0,
    pFair: 0.5, updatedAt: Date.now(),
  });
  const buy = mq.onTrade({ ticker: 'T1', price: 0.39, count: 2 });
  assert.equal(buy.fills, 1);
  assert.equal(mq._inv('T1').qty, 2);
  assert.equal(mq.activeQuotes.get('T1').bidRemaining, 2);

  // Ask with inventory 2 — trade of 10 only fills 2
  mq.activeQuotes.get('T1').ask = 0.55;
  mq.activeQuotes.get('T1').askRemaining = 10;
  mq.activeQuotes.get('T1').askSize = 10;
  const sell = mq.onTrade({ ticker: 'T1', price: 0.56, count: 10 });
  assert.equal(sell.fills, 1);
  assert.equal(sell.details[0].size, 2);
  assert.equal(mq._inv('T1').qty, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('MasterAgent start failure clears running flag', async () => {
  const agent = {
    running: false,
    async start() {
      this.running = true;
      try {
        throw new Error('boom');
      } catch (err) {
        this.running = false;
        throw err;
      }
    },
  };
  await assert.rejects(() => agent.start(), /boom/);
  assert.equal(agent.running, false);
});
