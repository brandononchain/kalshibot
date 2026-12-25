'use strict';

/**
 * Regression tests for live DRY_RUN bugs caught on copybot-ash:
 *  1. Expired paper inventory never settled → inventory deadlock
 *  2. Unhedged inventory held into close → pin risk
 *  3. Legacy POLY_ARB_* taker on mismatched 5m/15m strikes
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const SignalGenerator = require('../agents/skills/analysis/signal-generator');
const { windowsAligned, strikesMatch, activeWindowEndMs } = require('../lib/polymarket-us');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-exp-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(store, {
  config = {},
  fetchMarket = null,
  activeMarkets = [],
  book = { yesBid: { price: 0.40, quantity: 20 }, yesAsk: { price: 0.45, quantity: 20 } },
  spot = 87000,
} = {}) {
  const mq = new MakerQuoter();
  const logs = [];
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      FLATTEN_SECS: 60,
      FLATTEN_ALLOW_TAKER: true,
      KALSHI_TAKER_FEE_RATE: 0.07,
      PAPER_SUMMARY_LOG_MS: 60_000,
      ...config,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: (row) => logs.push(row),
              openPositions: [],
              activeMarkets,
              marketOpenPrices: Object.fromEntries(
                activeMarkets.map((m) => [m.ticker, m.floorStrike || spot])
              ),
              btcPrice: { coinbase: spot, binance: spot },
              balance: { available: 300, total: 300 },
            },
          };
        }
        if (name === 'order-executor') {
          return { canSubmitLive: () => false };
        }
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({ getQuotes: () => book }),
            getClient: () => ({
              fetchMarket: fetchMarket || (async () => null),
              placeOrder: async () => ({ orderId: 'live-x' }),
              cancelOrder: async () => ({}),
            }),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        if (name === 'probability-model') {
          return {
            calculateImpliedProbability: () => ({
              probUp: 0.45,
              remainingSigma: 0.01,
            }),
          };
        }
        if (name === 'binance-price-feed') {
          return { getFeed: () => ({ getRecentVolatility: () => 0.0003, priceHistory: [] }) };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({ leadLagDelta: 0, alignedWindow: false, arbSpread: null }),
            getStatus: () => ({ leadLagDelta: 0, alignedWindow: false, arbSpread: null }),
          };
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
  mq.tradingStore = store;
  mq.dryRun = true;
  mq.noNewInventorySecs = Number(config.NO_NEW_INVENTORY_SECS) || 180;
  mq.flattenSecs = Number(config.FLATTEN_SECS) || 60;
  mq.flattenAllowTaker = config.FLATTEN_ALLOW_TAKER !== false;
  mq.inventoryStopLossCents = Number.isFinite(Number(config.INVENTORY_STOP_LOSS_CENTS))
    ? Number(config.INVENTORY_STOP_LOSS_CENTS)
    : 0;
  mq.paperCash = 300;
  return { mq, logs };
}

// ---------------------------------------------------------------------------
// Bug 1 — expired paper settlement
// ---------------------------------------------------------------------------

test('expired YES paper position settles at $1.00 and frees netInventory', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const closeTime = Date.now() - 60_000;
  const ticker = 'KXBTC15M-26DEC240145-45';

  const { mq } = makeQuoter(store, {
    fetchMarket: async (t) => {
      assert.equal(t, ticker);
      return { ticker, status: 'finalized', result: 'yes', closeTime };
    },
  });

  mq._recordVirtualFill({
    ticker, side: 'yes', action: 'buy', price: 0.37, size: 15,
    reason: 'seed', quoteId: `paper-${ticker}`,
  });
  mq._touchCloseTime(ticker, closeTime);
  mq.activeQuotes.set(ticker, {
    id: `paper-${ticker}`, ticker, closeTime,
    bid: 0.36, ask: 0.40, bidRemaining: 0, askRemaining: 0,
  });

  assert.equal(mq._inv(ticker).qty, 15);
  // Expired inventory must NOT count toward the global cap
  assert.equal(mq._netInventoryContracts(), 0);
  assert.equal(mq._expiredPendingCount(), 1);

  const cashBefore = mq.paperCash;
  const out = await mq.reconcilePaperSettlements();
  assert.equal(out.settled, 1);
  assert.equal(mq._inv(ticker).qty, 0);
  assert.equal(mq._inv(ticker).avgEntry, 0);
  assert.equal(mq.activeQuotes.has(ticker), false);
  assert.ok(Math.abs(mq.paperCash - (cashBefore + 15 * 1.0)) < 1e-9);
  assert.ok(Math.abs(mq._totalRealized() - 15 * (1 - 0.37)) < 1e-9);
  assert.equal(mq.settledMarkets, 1);

  const status = mq.getPaperStatus();
  assert.equal(status.netInventory, 0);
  assert.equal(status.expiredPendingSettlement, 0);
  assert.equal(status.settledMarkets, 1);

  const fills = store.db.prepare(
    `SELECT action, reason, price, size FROM paper_fills WHERE ticker = ? ORDER BY id DESC LIMIT 1`
  ).get(ticker);
  assert.equal(fills.action, 'settle');
  assert.equal(fills.reason, 'expiry_settlement_yes');
  assert.equal(fills.price, 1);
  assert.equal(fills.size, 15);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('expired NO paper position settles at $0.00', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const closeTime = Date.now() - 90_000;
  const ticker = 'KXBTC15M-26DEC240200-00';

  const { mq } = makeQuoter(store, {
    fetchMarket: async () => ({ ticker, status: 'settled', result: 'no' }),
  });

  mq._recordVirtualFill({
    ticker, side: 'yes', action: 'buy', price: 0.49, size: 15,
    reason: 'seed', quoteId: `paper-${ticker}`,
  });
  mq._touchCloseTime(ticker, closeTime);
  const cashBefore = mq.paperCash;

  const out = await mq.reconcilePaperSettlements();
  assert.equal(out.settled, 1);
  assert.equal(mq._inv(ticker).qty, 0);
  // NO settlement pays $0 — cash unchanged by payout (already paid entry)
  assert.ok(Math.abs(mq.paperCash - cashBefore) < 1e-9);
  assert.ok(Math.abs(mq._totalRealized() - 15 * (0 - 0.49)) < 1e-9);

  const fills = store.db.prepare(
    `SELECT reason, price FROM paper_fills WHERE ticker = ? AND action = 'settle'`
  ).get(ticker);
  assert.equal(fills.reason, 'expiry_settlement_no');
  assert.equal(fills.price, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('pending finalized does not block next-window quoting via netInventory', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const expired = [
    'KXBTC15M-26DEC240145-45',
    'KXBTC15M-26DEC240200-00',
    'KXBTC15M-26DEC240245-45',
  ];
  const next = 'KXBTC15M-NEXT';
  const now = Date.now();

  const { mq } = makeQuoter(store, {
    fetchMarket: async (t) => ({ ticker: t, status: 'closed', result: null }),
    activeMarkets: [{
      ticker: next,
      closeTime: now + 600_000,
      openTime: now - 300_000,
      floorStrike: 87000,
      yesBid: 0.40,
      yesAsk: 0.45,
      priceLevelStructure: 'tapered_deci_cent',
    }],
  });

  // Live deadlock: 15 YES each across three expired 15m windows (net 45)
  for (const ticker of expired) {
    mq._recordVirtualFill({
      ticker, side: 'yes', action: 'buy', price: 0.47, size: 15, reason: 'seed',
    });
    mq._touchCloseTime(ticker, now - 120_000);
    assert.equal(mq._inv(ticker).qty, 15);
  }

  assert.equal(mq._netInventoryContracts({ includeExpired: true }), 45);
  // Cap must ignore expired → room available for next window
  assert.equal(mq._netInventoryContracts(), 0);
  assert.ok(mq._buyRoom(next, 0.40) > 0);

  const pending = await mq.reconcilePaperSettlements();
  assert.equal(pending.settled, 0);
  assert.equal(pending.pending, 3);
  assert.equal(mq.getPaperStatus().expiredPendingSettlement, 3);
  assert.equal(mq.getPaperStatus().netInventory, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Bug 2 — pre-close phases
// ---------------------------------------------------------------------------

test('NO_NEW_INVENTORY_SECS: ask-only when holding, no new YES bids', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const now = Date.now();
  const ticker = 'KXBTC15M-PRECLOSE';
  const market = {
    ticker,
    closeTime: now + 120_000, // 2 min left → inside 180s, outside 60s flatten
    openTime: now - 780_000,
    floorStrike: 87000,
    yesBid: 0.40,
    yesAsk: 0.45,
    priceLevelStructure: 'tapered_deci_cent',
  };

  const { mq } = makeQuoter(store, {
    activeMarkets: [market],
    book: { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.45, quantity: 50 } },
  });

  mq._recordVirtualFill({
    ticker, side: 'yes', action: 'buy', price: 0.42, size: 10, reason: 'seed',
  });
  mq._touchCloseTime(ticker, market.closeTime);

  const result = await mq.quoteMarket({ ticker });
  assert.equal(result.quoted, true);
  assert.equal(result.askOnly, true);
  const q = mq.activeQuotes.get(ticker);
  assert.ok(q);
  assert.equal(q.bid, null);
  assert.equal(q.bidRemaining, 0);
  assert.ok(q.ask != null, 'ask should rest to sell inventory');
  assert.ok(q.askRemaining > 0);
  // Strict post_only: ask >= bestBid + tick
  assert.ok(q.ask >= 0.40 + 0.01 - 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('FLATTEN_SECS: DRY_RUN taker flatten zeros inventory and stops quoting', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const now = Date.now();
  const ticker = 'KXBTC15M-FLATTEN';
  const market = {
    ticker,
    closeTime: now + 45_000, // inside 60s flatten window
    openTime: now - 855_000,
    floorStrike: 87000,
    yesBid: 0.38,
    yesAsk: 0.42,
    priceLevelStructure: 'tapered_deci_cent',
  };

  const { mq } = makeQuoter(store, {
    activeMarkets: [market],
    book: { yesBid: { price: 0.38, quantity: 50 }, yesAsk: { price: 0.42, quantity: 50 } },
  });

  mq._recordVirtualFill({
    ticker, side: 'yes', action: 'buy', price: 0.50, size: 10, reason: 'seed',
  });
  mq._touchCloseTime(ticker, market.closeTime);
  const cashBefore = mq.paperCash;

  const result = await mq.quoteMarket({ ticker });
  assert.equal(result.quoted, false);
  assert.equal(result.reason, 'pre_close_flatten');
  assert.equal(result.flattened, true);
  assert.equal(mq._inv(ticker).qty, 0);
  assert.equal(mq.activeQuotes.has(ticker), false);
  // Proceeds at bestBid minus fee
  assert.ok(mq.paperCash > cashBefore);

  const fill = store.db.prepare(
    `SELECT reason, action, price, size FROM paper_fills WHERE ticker = ? ORDER BY id DESC LIMIT 1`
  ).get(ticker);
  assert.equal(fill.reason, 'pre_close_flatten');
  assert.equal(fill.action, 'sell');
  assert.equal(fill.price, 0.38);
  assert.equal(fill.size, 10);

  // Once flat inside flatten window, stop quoting completely
  const again = await mq.quoteMarket({ ticker });
  assert.equal(again.quoted, false);
  assert.equal(again.reason, 'pre_close_flat');

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('pre-close with zero inventory stops quoting before flatten window', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const now = Date.now();
  const ticker = 'KXBTC15M-EMPTY';
  const market = {
    ticker,
    closeTime: now + 100_000,
    openTime: now - 800_000,
    floorStrike: 87000,
    yesBid: 0.40,
    yesAsk: 0.45,
  };
  const { mq } = makeQuoter(store, { activeMarkets: [market] });
  const result = await mq.quoteMarket({ ticker });
  assert.equal(result.quoted, false);
  assert.equal(result.reason, 'pre_close_no_inventory');
  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Bug 3 — POLY_ARB taker gating
// ---------------------------------------------------------------------------

function makeSignalGen({ enablePolyArb = false, poly = null, arbStatus = null } = {}) {
  const sg = new SignalGenerator();
  sg.minEdge = 10;
  sg.minDivergence = 10;
  sg.kellyFraction = 0.08;
  sg.useKelly = false;
  sg.maxPositionSize = 15;
  sg.tradingWindow = 4 * 60 * 1000;
  sg.minContractPrice = 0.35;
  sg.maxContractPrice = 0.65;
  sg.enablePolyArbTaker = enablePolyArb;

  const now = Date.now();
  const closeTime = now + 180_000;
  const market = {
    ticker: 'KXBTC15M-ARB',
    openTime: now - 60_000,
    closeTime,
    floorStrike: 87000,
    yesBid: 0.44,
    yesAsk: 0.45,
    yesAskCents: 45,
    noAsk: 0.55,
    noAskCents: 55,
  };

  const polyData = poly || {
    upSell: 0.64,
    upMid: 0.63,
    fetchedAt: now,
    source: 'polymarket_us_ws',
  };

  sg.context = {
    config: {
      ENABLE_POLY_ARB_TAKER: enablePolyArb,
      KALSHI_TAKER_FEE_RATE: 0.07,
      MIN_EDGE: 10,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              btcPrice: { binance: 87100 },
              balance: { available: 300 },
              marketOpenPrices: { [market.ticker]: 87000 },
              marketOpenPriceMeta: {
                [market.ticker]: { source: 'floor_strike', timestamp: market.openTime },
              },
              updateModel: () => {},
              activeMarkets: [market],
              openPositions: [],
            },
          };
        }
        if (name === 'probability-model') {
          return {
            calculateImpliedProbability: () => ({
              probUp: 0.50, probDown: 0.50, move: 0, movePct: 0,
            }),
          };
        }
        if (name === 'trend-analysis') {
          return {
            getTrendMultiplier: () => 1,
            getIndicator: () => ({ getTrend: () => ({ trend: 'NEUTRAL' }) }),
          };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getCachedPrice: () => polyData,
            getArbStatus: () => arbStatus || {
              alignedWindow: false,
              strikeMatched: false,
              arbSpread: null,
              leadLagDelta: 0.01,
            },
            getStatus: () => arbStatus || {
              alignedWindow: false,
              strikeMatched: false,
              arbSpread: null,
              leadLagDelta: 0.01,
            },
            getLeadLagDelta: () => 0.01,
          };
        }
        if (name === 'binance-price-feed') {
          return { getFeed: () => ({ getRecentVolatility: () => 0.0003 }) };
        }
        return null;
      },
    },
  };

  return { sg, market, state: sg.context.registry.get('state-manager').botState };
}

test('POLY_ARB_YES disabled by default even with juicy poly edge', () => {
  const { sg, market, state } = makeSignalGen({
    enablePolyArb: false,
    arbStatus: {
      alignedWindow: true,
      strikeMatched: true,
      arbSpread: 0.19,
      leadLagDelta: 0.02,
    },
  });
  assert.equal(sg.enablePolyArbTaker, false);
  const signals = sg._generateSignals([market], state);
  assert.equal(signals.filter((s) => s.type.startsWith('POLY_ARB')).length, 0);
});

test('POLY_ARB_YES still blocked when enabled but window/strike mismatched', () => {
  const { sg, market, state } = makeSignalGen({
    enablePolyArb: true,
    arbStatus: {
      alignedWindow: false,
      strikeMatched: false,
      arbSpread: null,
      leadLagDelta: 0.02,
    },
  });
  const signals = sg._generateSignals([market], state);
  assert.equal(signals.filter((s) => s.type.startsWith('POLY_ARB')).length, 0);
});

test('POLY_ARB_YES fires only when enabled + aligned window + matching strike', () => {
  const { sg, market, state } = makeSignalGen({
    enablePolyArb: true,
    arbStatus: {
      alignedWindow: true,
      strikeMatched: true,
      arbSpread: 0.19,
      leadLagDelta: 0.02,
    },
  });
  const signals = sg._generateSignals([market], state);
  const poly = signals.filter((s) => s.type === 'POLY_ARB_YES');
  assert.equal(poly.length, 1);
  assert.equal(poly[0].executionMode, 'taker');
});

test('ENABLE_POLY_ARB_TAKER defaults false on initialize', async () => {
  const sg = new SignalGenerator();
  await sg.initialize({
    config: {},
    registry: { get: () => null },
  });
  assert.equal(sg.enablePolyArbTaker, false);
});

test('lead-lag helpers remain available without POLY_ARB taker', () => {
  // Polymarket US WS lead-lag is independent of taker gating
  const close = activeWindowEndMs(Date.now());
  assert.equal(typeof windowsAligned(close, Date.now()), 'boolean');
  assert.equal(strikesMatch(87000, 91000), false);
  assert.equal(strikesMatch(87000, 87000), true);
});
