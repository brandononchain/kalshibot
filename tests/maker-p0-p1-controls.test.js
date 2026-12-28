'use strict';

/**
 * PR #22 — P0/P1 safety + strategy controls:
 *  1. DIRECTIONAL_* taker gated when MAKER_QUOTING=true
 *  2. $0.00 / wide-book rejection before quoting
 *  3. Inventory skew cents/contract shifts reservation
 *  4. STALE_BOOK_GAP_MS cancels resting quotes in live MakerQuoter
 *  5. Flatten taker fees included in paper_fills.pnl
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const SignalGenerator = require('../agents/skills/analysis/signal-generator');
const { parseDollars } = require('../lib/kalshi-v2');
const { parseArgs, createHarness } = require('../scripts/backtest-maker');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-p0-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeSignalGen({
  makerQuoting = true,
  enableDirectional = false,
} = {}) {
  const sg = new SignalGenerator();
  sg.minEdge = 10;
  sg.minDivergence = 10;
  sg.kellyFraction = 0.08;
  sg.useKelly = false;
  sg.maxPositionSize = 15;
  sg.tradingWindow = 4 * 60 * 1000;
  sg.minContractPrice = 0.35;
  sg.maxContractPrice = 0.65;
  sg.enablePolyArbTaker = false;
  sg.makerQuoting = makerQuoting;
  sg.enableDirectionalTaker = enableDirectional;

  const now = Date.now();
  const market = {
    ticker: 'KXBTC15M-DIR',
    openTime: now - 60_000,
    closeTime: now + 600_000,
    floorStrike: 87000,
    yesBid: 0.44,
    yesAsk: 0.45,
    yesAskCents: 45,
    noAsk: 0.55,
    noAskCents: 55,
  };

  sg.context = {
    config: {
      MAKER_QUOTING: makerQuoting,
      ENABLE_DIRECTIONAL_TAKER: enableDirectional,
      KALSHI_TAKER_FEE_RATE: 0.07,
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
              // Large edge vs ask so DIRECTIONAL would fire if ungated
              probUp: 0.70, probDown: 0.70, move: 100, movePct: 0.1,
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
            getCachedPrice: () => null,
            getArbStatus: () => null,
            getStatus: () => null,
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

function makeQuoter(store, {
  book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
  config = {},
  closeInMs = 600_000,
} = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const spot = 87000;
  const markets = [{
    ticker: 'T1',
    closeTime: now + closeInMs,
    openTime: now - 300_000,
    floorStrike: spot,
    yesBid: book.yesBid?.price,
    yesAsk: book.yesAsk?.price,
    priceLevelStructure: 'tapered_deci_cent',
  }];
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.inventoryStopLossCents = Number.isFinite(Number(config.INVENTORY_STOP_LOSS_CENTS))
    ? Number(config.INVENTORY_STOP_LOSS_CENTS)
    : MakerQuoter.DEFAULT_INVENTORY_STOP_LOSS_CENTS;
  mq.inventorySkewCentsPerContract = Number.isFinite(Number(config.INVENTORY_SKEW_CENTS_PER_CONTRACT))
    ? Number(config.INVENTORY_SKEW_CENTS_PER_CONTRACT)
    : MakerQuoter.DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT;
  mq.maxInventorySkewCents = Number.isFinite(Number(config.MAX_INVENTORY_SKEW_CENTS))
    ? Number(config.MAX_INVENTORY_SKEW_CENTS)
    : MakerQuoter.DEFAULT_MAX_INVENTORY_SKEW_CENTS;
  mq.maxQuoteBookSpread = Number.isFinite(Number(config.MAX_QUOTE_BOOK_SPREAD))
    ? Number(config.MAX_QUOTE_BOOK_SPREAD)
    : MakerQuoter.DEFAULT_MAX_QUOTE_BOOK_SPREAD;
  mq.staleBookGapMs = Number.isFinite(Number(config.STALE_BOOK_GAP_MS))
    ? Number(config.STALE_BOOK_GAP_MS)
    : MakerQuoter.DEFAULT_STALE_BOOK_GAP_MS;
  mq.exitUrgencyStartSec = Number.isFinite(Number(config.EXIT_URGENCY_START_SEC))
    ? Number(config.EXIT_URGENCY_START_SEC)
    : MakerQuoter.DEFAULT_EXIT_URGENCY_START_SEC;
  mq.gamma = Number(config.AS_GAMMA) || 0.1;
  mq.baseHalfSpread = 0.025;
  mq.delta = 0.025;
  mq.flattenAllowTaker = true;
  mq.twoSidedFlatQuoting = true;
  mq.tradingStore = store || null;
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
      AS_GAMMA: mq.gamma,
      AS_DELTA: 0.025,
      MAX_HALF_SPREAD: 0.06,
      INVENTORY_STOP_LOSS_CENTS: mq.inventoryStopLossCents,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: mq.inventorySkewCentsPerContract,
      MAX_INVENTORY_SKEW_CENTS: mq.maxInventorySkewCents,
      MAX_QUOTE_BOOK_SPREAD: mq.maxQuoteBookSpread,
      STALE_BOOK_GAP_MS: mq.staleBookGapMs,
      EXIT_URGENCY_START_SEC: mq.exitUrgencyStartSec,
      KALSHI_TAKER_FEE_RATE: 0.07,
      PAPER_STARTING_CASH: 300,
      POLY_LEAD_WEIGHT: 0,
      TOXIC_POLY_DELTA: 0.08,
      TWO_SIDED_FLAT_QUOTING: true,
      SLOT_DURATION: 900,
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
            getWs: () => ({
              getQuotes: () => book,
            }),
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
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({ leadLagDelta: 0 }),
            getStatus: () => ({ leadLagDelta: 0 }),
          };
        }
        if (name === 'order-executor') {
          return { canSubmitLive: () => false };
        }
        if (name === 'risk-manager') return {};
        return null;
      },
    },
  };
  return mq;
}

// ---------------------------------------------------------------------------
// 1. DIRECTIONAL taker gating
// ---------------------------------------------------------------------------

test('zero DIRECTIONAL_YES/NO when MAKER_QUOTING=true and ENABLE_DIRECTIONAL_TAKER unset', () => {
  const { sg, market, state } = makeSignalGen({ makerQuoting: true, enableDirectional: false });
  assert.equal(sg.directionalTakerAllowed(), false);
  const signals = sg._generateSignals([market], state);
  assert.equal(signals.filter((s) => s.type === 'DIRECTIONAL_YES' || s.type === 'DIRECTIONAL_NO').length, 0);
});

test('DIRECTIONAL fires only when ENABLE_DIRECTIONAL_TAKER=true under maker quoting', () => {
  const { sg, market, state } = makeSignalGen({ makerQuoting: true, enableDirectional: true });
  assert.equal(sg.directionalTakerAllowed(), true);
  const signals = sg._generateSignals([market], state);
  const directional = signals.filter((s) => s.type.startsWith('DIRECTIONAL_'));
  assert.ok(directional.length >= 1, `expected DIRECTIONAL signals, got ${signals.map((s) => s.type)}`);
  assert.equal(directional[0].executionMode, 'taker');
});

test('DIRECTIONAL allowed when MAKER_QUOTING=false even if ENABLE_DIRECTIONAL_TAKER unset', () => {
  const { sg, market, state } = makeSignalGen({ makerQuoting: false, enableDirectional: false });
  assert.equal(sg.directionalTakerAllowed(), true);
  const signals = sg._generateSignals([market], state);
  assert.ok(signals.some((s) => s.type.startsWith('DIRECTIONAL_')));
});

test('ENABLE_DIRECTIONAL_TAKER defaults false on initialize', async () => {
  const sg = new SignalGenerator();
  await sg.initialize({
    config: { MAKER_QUOTING: true },
    registry: { get: () => null },
  });
  assert.equal(sg.enableDirectionalTaker, false);
  assert.equal(sg.makerQuoting, true);
  assert.equal(sg.directionalTakerAllowed(), false);
});

// ---------------------------------------------------------------------------
// 2. Opening-book $0.00 / wide-spread rejection
// ---------------------------------------------------------------------------

test('parseDollars treats 0.0000 empty-book stub as missing', () => {
  assert.equal(parseDollars('0.0000'), null);
  assert.equal(parseDollars(0), null);
  assert.equal(parseDollars('0'), null);
  assert.equal(parseDollars('0.3700'), 0.37);
});

test('isValidQuoteBook rejects zero, crossed, and wide spreads', () => {
  assert.equal(MakerQuoter.isValidQuoteBook(0, 0), false);
  assert.equal(MakerQuoter.isValidQuoteBook(0.50, 0.50), false);
  assert.equal(MakerQuoter.isValidQuoteBook(0.60, 0.40), false);
  assert.equal(MakerQuoter.isValidQuoteBook(0.30, 0.60, 0.25), false); // spread 0.30 > 0.25
  assert.equal(MakerQuoter.isValidQuoteBook(0.48, 0.52, 0.25), true);
  assert.equal(MakerQuoter.isValidQuoteBook(null, 0.52), false);
});

test('quoteMarket produces zero quotes on $0.00 stub book until valid two-sided arrives', async () => {
  const bookRef = {
    yesBid: { price: 0, quantity: 0 },
    yesAsk: { price: 0, quantity: 0 },
  };
  const mq = makeQuoter(null, {
    book: bookRef,
    config: { INVENTORY_STOP_LOSS_CENTS: 0, MAX_QUOTE_BOOK_SPREAD: 0.25 },
  });
  // Force market row to also show zeros (fallback path)
  const state = mq.context.registry.get('state-manager').botState;
  state.activeMarkets[0].yesBid = 0;
  state.activeMarkets[0].yesAsk = 0;

  const bad = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(bad.quoted, false);
  assert.equal(bad.reason, 'invalid_book');
  assert.equal(mq.activeQuotes.has('T1'), false);

  // Real book arrives (mutate shared book ref + market row)
  bookRef.yesBid = { price: 0.49, quantity: 20 };
  bookRef.yesAsk = { price: 0.51, quantity: 20 };
  state.activeMarkets[0].yesBid = 0.49;
  state.activeMarkets[0].yesAsk = 0.51;

  const good = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(good.quoted, true);
  assert.ok(mq.activeQuotes.has('T1'));
});

test('quoteMarket rejects wide-spread books above MAX_QUOTE_BOOK_SPREAD', async () => {
  const wide = { yesBid: { price: 0.20, quantity: 10 }, yesAsk: { price: 0.80, quantity: 10 } };
  const mq = makeQuoter(null, {
    book: wide,
    config: { INVENTORY_STOP_LOSS_CENTS: 0, MAX_QUOTE_BOOK_SPREAD: 0.25 },
  });
  const state = mq.context.registry.get('state-manager').botState;
  state.activeMarkets[0].yesBid = 0.20;
  state.activeMarkets[0].yesAsk = 0.80;
  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, false);
  assert.equal(result.reason, 'invalid_book');
});

// ---------------------------------------------------------------------------
// 3. Inventory skew
// ---------------------------------------------------------------------------

test('INVENTORY_SKEW_CENTS_PER_CONTRACT shifts reservation at ±15 contracts', async () => {
  const book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } };

  const mqLong = makeQuoter(null, {
    book,
    config: {
      INVENTORY_STOP_LOSS_CENTS: 0,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: 0.2,
      MAX_INVENTORY_SKEW_CENTS: 5,
      AS_GAMMA: 0.1,
    },
  });
  mqLong._inv('T1').qty = 15;
  mqLong._inv('T1').avgEntry = 0.50;
  const longQ = await mqLong.quoteMarket({ ticker: 'T1' });
  assert.equal(longQ.quoted, true);
  // 15 × 0.2¢ = 3¢ toward selling → lower ask/bid vs flat
  assert.ok(
    longQ.quotes.inventorySkewDollars > 0.02 && longQ.quotes.inventorySkewDollars < 0.04,
    `long skew=${longQ.quotes.inventorySkewDollars}`
  );
  assert.ok(longQ.quotes.pFairSkewed < 0.50);

  const mqShort = makeQuoter(null, {
    book,
    config: {
      INVENTORY_STOP_LOSS_CENTS: 0,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: 0.2,
      MAX_INVENTORY_SKEW_CENTS: 5,
      AS_GAMMA: 0.1,
    },
  });
  mqShort._inv('T1').qty = -15;
  mqShort._inv('T1').avgEntry = 0.50;
  const shortQ = await mqShort.quoteMarket({ ticker: 'T1' });
  assert.equal(shortQ.quoted, true);
  assert.ok(
    shortQ.quotes.inventorySkewDollars < -0.02 && shortQ.quotes.inventorySkewDollars > -0.04,
    `short skew=${shortQ.quotes.inventorySkewDollars}`
  );
  assert.ok(shortQ.quotes.pFairSkewed > 0.50);

  // Long ask should be below short ask (exiting inventory)
  assert.ok(
    longQ.quotes.ask < shortQ.quotes.ask,
    `long ask ${longQ.quotes.ask} should be < short ask ${shortQ.quotes.ask}`
  );
  assert.ok(
    longQ.quotes.bid < shortQ.quotes.bid,
    `long bid ${longQ.quotes.bid} should be < short bid ${shortQ.quotes.bid}`
  );
});

test('skew-cents-per-contract 0 falls back to pure AS_GAMMA', () => {
  const mq = new MakerQuoter();
  mq.inventorySkewCentsPerContract = 0;
  assert.equal(mq._inventorySkewDollars(15), 0);
  assert.equal(mq._inventorySkewDollars(-15), 0);
});

test('max inventory skew cap binds at high inventory', () => {
  const mq = new MakerQuoter();
  mq.inventorySkewCentsPerContract = 0.2;
  mq.maxInventorySkewCents = 5;
  // 40 × 0.2 = 8¢ → capped at 5¢
  assert.ok(Math.abs(mq._inventorySkewDollars(40) - 0.05) < 1e-9);
  assert.ok(Math.abs(mq._inventorySkewDollars(-40) + 0.05) < 1e-9);
});

// ---------------------------------------------------------------------------
// 4. STALE_BOOK_GAP_MS in live MakerQuoter
// ---------------------------------------------------------------------------

test('STALE_BOOK_GAP_MS cancels resting quotes after book gap', async () => {
  const mq = makeQuoter(null, {
    config: { INVENTORY_STOP_LOSS_CENTS: 0, STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  mq.activeQuotes.set('T1', {
    id: 'q1',
    ticker: 'T1',
    bid: 0.47,
    ask: 0.53,
    bidRemaining: 5,
    askRemaining: 5,
    bidRestGeneration: 1,
    askRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;

  // Gap of 6s → must cancel before fill match
  const result = mq.onBookUpdate({
    ticker: 'T1',
    ts: t0 + 6000,
    quotes: {
      yesBid: { price: 0.80, quantity: 20 },
      yesAsk: { price: 0.82, quantity: 20 },
    },
  });
  assert.equal(result.fills, 0);
  assert.equal(mq.activeQuotes.has('T1'), false);
});

test('STALE_BOOK_GAP_MS=0 disables gap cancel', () => {
  const mq = makeQuoter(null, {
    config: { INVENTORY_STOP_LOSS_CENTS: 0, STALE_BOOK_GAP_MS: 0 },
  });
  mq.staleBookGapMs = 0;
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  mq.activeQuotes.set('T1', {
    id: 'q1',
    ticker: 'T1',
    bid: null,
    ask: 0.35,
    bidRemaining: 0,
    askRemaining: 10,
    askRestGeneration: 1,
  });
  mq._marketEventGeneration = 1;
  // Would fill ask @ 0.35 if not cancelled — gap disabled so quotes remain
  // (fill may or may not happen depending on gen; presence is the assert)
  mq.onBookUpdate({
    ticker: 'T1',
    ts: t0 + 10_000,
    quotes: {
      yesBid: { price: 0.40, quantity: 20 },
      yesAsk: { price: 0.42, quantity: 20 },
    },
  });
  // With gap disabled, quotes are NOT invalidated solely due to time gap
  // (they may still fill). Either still resting or filled — not gap-cancelled empty
  // without a fill. If filled, activeQuotes may remain with askRemaining=0.
  assert.ok(mq.activeQuotes.has('T1') || mq.metrics.virtualFills >= 1);
});

test('handleBookEvent wires stale gap into live path', async () => {
  const mq = makeQuoter(null, {
    config: { INVENTORY_STOP_LOSS_CENTS: 0, STALE_BOOK_GAP_MS: 2000 },
  });
  const t0 = Date.now();
  mq._lastBookTs.set('T1', t0);
  mq.activeQuotes.set('T1', {
    id: 'stale-q1',
    ticker: 'T1',
    bid: 0.20,
    ask: 0.80,
    bidRemaining: 5,
    askRemaining: 5,
    bidRestGeneration: 0,
    askRestGeneration: 0,
  });
  // Stale gap should clear old quotes before reprice
  await mq.handleBookEvent({
    ticker: 'T1',
    ts: t0 + 5000,
    quotes: {
      yesBid: { price: 0.48, quantity: 40 },
      yesAsk: { price: 0.52, quantity: 40 },
    },
  });
  // Stale id must be gone; fresh reprice may rest new quotes around mid
  const q = mq.activeQuotes.get('T1');
  assert.ok(!q || q.id !== 'stale-q1', 'stale quote id must be replaced after gap');
  if (q) {
    assert.notEqual(q.bid, 0.20);
    assert.notEqual(q.ask, 0.80);
  }
  assert.ok(mq._lastBookTs.get('T1') >= t0 + 5000);
});

// ---------------------------------------------------------------------------
// 5. Flatten fee in paper_fills.pnl
// ---------------------------------------------------------------------------

test('flatten taker fees are included in paper_fills.pnl (ledger == realizedPnL)', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const book = { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.45, quantity: 50 } };
  const mq = makeQuoter(store, {
    book,
    config: { INVENTORY_STOP_LOSS_CENTS: 0 },
    closeInMs: 60_000, // inside flatten window
  });
  mq.flattenSecs = 90;
  mq.noNewInventorySecs = 180;

  // Open long YES inventory with known avg entry
  mq._inv('T1').qty = 10;
  mq._inv('T1').avgEntry = 0.50;
  mq._inv('T1').cash = -5.0;
  mq._touchCloseTime('T1', Date.now() + 60_000);

  const flat = await mq._flattenPaperInventory('T1', {
    bestBid: 0.40,
    bestAsk: 0.45,
    reason: 'pre_close_flatten',
  });
  assert.equal(flat.flattened, true);
  assert.ok(flat.fee > 0, `expected taker fee, got ${flat.fee}`);

  const stats = store.paperFillStats('DRY_RUN');
  const realized = mq.metrics.realizedPnL;
  assert.ok(
    Math.abs(stats.pnl - realized) < 1e-9,
    `ledger pnl ${stats.pnl} != realizedPnL ${realized} (fee=${flat.fee})`
  );
  // fill.pnl already includes fee deduction
  assert.ok(
    Math.abs(flat.fill.pnl - flat.pnl) < 1e-9
  );
  assert.equal(flat.fill.fee, flat.fee);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// Defaults + CLI
// ---------------------------------------------------------------------------

test('profitable strategy defaults: stop-loss 0, skew 0, exit urgency 180', () => {
  assert.equal(MakerQuoter.DEFAULT_INVENTORY_STOP_LOSS_CENTS, 0);
  assert.equal(MakerQuoter.DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT, 0);
  assert.equal(MakerQuoter.DEFAULT_EXIT_URGENCY_START_SEC, 180);
  const mq = new MakerQuoter();
  assert.equal(mq.inventoryStopLossCents, 0);
  assert.equal(mq.inventorySkewCentsPerContract, 0);
  assert.equal(mq.exitUrgencyStartSec, 180);
});

test('explicit 0 config values are honored, nonzero overrides still apply', async () => {
  const zero = new MakerQuoter();
  await zero.initialize({
    config: {
      INVENTORY_STOP_LOSS_CENTS: 0,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: 0,
      EXIT_URGENCY_START_SEC: 0,
    },
    registry: { get: () => null },
    tradingStore: null,
  });
  assert.equal(zero.inventoryStopLossCents, 0);
  assert.equal(zero.inventorySkewCentsPerContract, 0);
  assert.equal(zero.exitUrgencyStartSec, 0);

  const tuned = new MakerQuoter();
  await tuned.initialize({
    config: {
      INVENTORY_STOP_LOSS_CENTS: 8,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: 0.2,
      EXIT_URGENCY_START_SEC: 240,
    },
    registry: { get: () => null },
    tradingStore: null,
  });
  assert.equal(tuned.inventoryStopLossCents, 8);
  assert.equal(tuned.inventorySkewCentsPerContract, 0.2);
  assert.equal(tuned.exitUrgencyStartSec, 240);

  const harness = createHarness({
    legacy: false,
    options: { stopLossCents: 0, skewCentsPerContract: 0, exitUrgencySec: 0 },
  });
  assert.equal(harness.mq.inventoryStopLossCents, 0);
  assert.equal(harness.mq.inventorySkewCentsPerContract, 0);
  assert.equal(harness.mq.exitUrgencyStartSec, 0);
});

test('backtest harness defaults match live strategy controls', () => {
  const harness = createHarness({ legacy: false });
  assert.equal(harness.mq.inventoryStopLossCents, 0);
  assert.equal(harness.mq.inventorySkewCentsPerContract, 0);
  assert.equal(harness.mq.maxInventorySkewCents, 5);
  assert.equal(harness.mq.exitUrgencyStartSec, 180);
  assert.equal(harness.mq.maxQuoteBookSpread, 0.25);
  assert.equal(harness.mq.polyLeadWeight, 0);
  assert.equal(harness.mq.toxicPolyDelta, 0.08);
  assert.equal(harness.mq.twoSidedFlatQuoting, true);
});

test('parseArgs accepts new strategy tuning flags', () => {
  const tmp = path.join(os.tmpdir(), `bt-p0-args-${Date.now()}.jsonl`);
  fs.writeFileSync(tmp, '{}\n');
  try {
    const a = parseArgs([
      tmp,
      '--stop-loss-cents', '8',
      '--skew-cents-per-contract', '0.2',
      '--max-skew-cents', '5',
      '--exit-urgency-sec', '240',
      '--as-gamma', '0.1',
      '--base-half-spread', '0.025',
      '--max-inventory', '15',
      '--max-book-spread', '0.25',
    ]);
    assert.equal(a.stopLossCents, 8);
    assert.equal(a.skewCentsPerContract, 0.2);
    assert.equal(a.maxSkewCents, 5);
    assert.equal(a.exitUrgencySec, 240);
    assert.equal(a.asGamma, 0.1);
    assert.equal(a.baseHalfSpread, 0.025);
    assert.equal(a.maxInventory, 15);
    assert.equal(a.maxBookSpread, 0.25);
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
});
