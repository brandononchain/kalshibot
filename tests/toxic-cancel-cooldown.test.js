'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const { ToxicFlowGuard } = require('../lib/toxic-flow');

function makeQuoter(config = {}) {
  const mq = new MakerQuoter();
  mq.context = {
    config: {
      TOXIC_CANCEL_COOLDOWN_MS: 2000,
      TOXIC_SIGMA_THRESHOLD: 2.0,
      ...config,
    },
    registry: {
      get: (name) => {
        if (name === 'binance-price-feed') {
          return { getFeed: () => ({ getRecentVolatility: () => 0.0005 }) };
        }
        if (name === 'order-executor') {
          return { canSubmitLive: () => false };
        }
        if (name === 'kalshi-market-data') {
          return {
            getClient: () => ({}),
            getWs: () => null,
          };
        }
        if (name === 'state-manager') {
          return { botState: { activeMarkets: [], openPositions: [] } };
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
  mq.toxicCancelCooldownMs = Number(config.TOXIC_CANCEL_COOLDOWN_MS) || 2000;
  mq.toxic = new ToxicFlowGuard({ sigmaThreshold: 2.0, lookbackSec: 60 });
  // Seed a stable return series then a toxic jump
  let t = 1000;
  for (let i = 0; i < 20; i++) {
    mq.toxic.updateSpot(t, 100 + i * 0.01);
    t += 1000;
  }
  mq.toxic.updateSpot(t, 105);
  return mq;
}

test('toxic jump-cancel arms cooldown and cancels resting quotes once', async () => {
  const mq = makeQuoter({ TOXIC_CANCEL_COOLDOWN_MS: 2000 });
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bidOrderId: 'dry-bid-1',
    askOrderId: 'dry-ask-1',
    bid: 0.4,
    ask: 0.5,
  });

  assert.equal(mq.toxicCheck().shouldCancel, true);

  const first = await mq.handleToxicCancel();
  assert.equal(first.shouldLog, true);
  assert.equal(first.reason, 'toxic_flow');
  assert.ok(first.quotesCancelled >= 1);
  assert.equal(mq.activeQuotes.size, 0);
  assert.ok(mq.isToxicCooldownActive());

  // Burst of duplicate toxic checks within cooldown — no log, no re-cancel
  const second = await mq.handleToxicCancel();
  assert.equal(second.suppressed, true);
  assert.equal(second.shouldLog, false);
  assert.equal(second.cancelled, false);

  const third = await mq.handleToxicCancel();
  assert.equal(third.suppressed, true);
  assert.equal(third.shouldLog, false);
});

test('refreshAll suppresses toxic_flow re-log during cooldown', async () => {
  const mq = makeQuoter({ TOXIC_CANCEL_COOLDOWN_MS: 5000 });
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bidOrderId: 'dry-1',
    askOrderId: null,
  });

  const first = await mq.refreshAll();
  assert.equal(first.reason, 'toxic_flow');
  assert.equal(first.shouldLog, true);

  const second = await mq.refreshAll();
  assert.equal(second.reason, 'toxic_flow');
  assert.equal(second.cooldown, true);
  assert.equal(second.shouldLog, false);
});

test('quoteMarket refuses to place quotes during toxic cooldown', async () => {
  const mq = makeQuoter({ TOXIC_CANCEL_COOLDOWN_MS: 5000 });
  mq._toxicCooldownUntil = Date.now() + 5000;
  mq.enabled = true;

  const result = await mq.quoteMarket({ ticker: 'KX-TEST' });
  assert.equal(result.quoted, false);
  assert.equal(result.reason, 'toxic_cooldown');
});

test('cancelQuotes is a no-op when nothing is resting', async () => {
  const mq = makeQuoter();
  const result = await mq.cancelQuotes();
  assert.equal(result.cancelled, 0);
  assert.equal(result.noop, true);
});
