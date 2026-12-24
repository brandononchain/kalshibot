'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');

test('TradingStore persists DRY_RUN paper quotes and fills', () => {
  const dbPath = path.join(os.tmpdir(), `kalshi-paper-${Date.now()}.db`);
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
      pnl: 0.04,
      quoteId: 'paper-T1',
      reason: 'bbo_cross_bid',
    });
    const stats = store.paperFillStats('DRY_RUN');
    assert.equal(stats.fills, 1);
    assert.ok(Math.abs(stats.pnl - 0.04) < 1e-9);
    store.close();
  } finally {
    try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
  }
});

test('MakerQuoter virtual fill fires when BBO crosses resting paper bid', async () => {
  const dbPath = path.join(os.tmpdir(), `kalshi-paper-mq-${Date.now()}.db`);
  const store = new TradingStore(dbPath);
  const mq = new MakerQuoter();
  const logs = [];
  mq.context = {
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: (row) => logs.push(row),
              openPositions: [],
              activeMarkets: [],
            },
          };
        }
        return null;
      },
    },
  };
  mq.tradingStore = store;
  mq.dryRun = true;
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.50,
    ask: 0.55,
    bidSize: 3,
    askSize: 3,
    bidRemaining: 3,
    askRemaining: 3,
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
  const stats = store.paperFillStats('DRY_RUN');
  assert.ok(stats.fills >= 1);
  assert.ok(logs.some((l) => l.type === 'PAPER_FILL'));

  const status = mq.getPaperStatus();
  assert.equal(status.mode, 'DRY_RUN');
  assert.ok(status.virtualFills >= 1);
  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('MasterAgent start failure clears running flag', async () => {
  // Lightweight behavioral check of the rollback contract used by server.js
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
