'use strict';

/**
 * Holdout forensic fixes: inventory stop-loss, stale-quote cancel,
 * tapered_deci_cent bounds, Polymarket upMid ingestion.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const {
  tickForPrice,
  priceBounds,
  MIN_TAPERED_PRICE,
  MAX_TAPERED_PRICE,
} = MakerQuoter;
const { quotePrices, clampPostOnlyQuotes } = require('../lib/avellaneda-stoikov');
const TradingStore = require('../bot/trading-store');
const {
  createHarness,
  installSimulatedClock,
  summarize,
  extractPolyMid,
  parseArgs,
  processRecord,
} = require('../scripts/backtest-maker');
const { KalshiCaptureReplay } = require('../lib/kalshi-capture-replay');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-forensic-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(store, {
  book = { yesBid: { price: 0.40, quantity: 40 }, yesAsk: { price: 0.45, quantity: 40 } },
  spot = 87000,
  floorStrike = 87000,
  closeInMs = 400_000,
  inventoryStopLossCents = 12,
} = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const markets = [{
    ticker: 'T1',
    closeTime: now + closeInMs,
    openTime: now + closeInMs - 900_000,
    floorStrike,
    yesBid: book.yesBid.price,
    yesAsk: book.yesAsk.price,
    priceLevelStructure: 'tapered_deci_cent',
  }];
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      NEW_ENTRY_CUTOFF_SEC: 180,
      FLATTEN_SECS: 90,
      PRE_CLOSE_FLATTEN_SEC: 90,
      FLATTEN_ALLOW_TAKER: true,
      INVENTORY_STOP_LOSS_CENTS: inventoryStopLossCents,
      STOP_LOSS_COOLDOWN_MS: 30_000,
      BASE_HALF_SPREAD: 0.025,
      MAX_HALF_SPREAD: 0.06,
      BOOK_MID_WEIGHT: 0.65,
      MAX_FAIR_MID_DEV: 0.06,
      POLY_LEAD_WEIGHT: 0.5,
      EXIT_PROTECT_SECS: 20,
      EXIT_PROTECT_MIN_EDGE: 0.01,
      STOP_LOSS_CENTS: 0.08,
      PAPER_SUMMARY_LOG_MS: 1e12,
      KALSHI_TAKER_FEE_RATE: 0.07,
      SLOT_DURATION: 900,
      PAPER_STARTING_CASH: 300,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: () => {},
              openPositions: [],
              activeMarkets: markets,
              marketOpenPrices: { T1: floorStrike },
              btcPrice: { coinbase: spot, binance: spot },
              balance: { available: 300, total: 300 },
            },
          };
        }
        if (name === 'order-executor') return { canSubmitLive: () => false };
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({ getQuotes: () => book }),
            getClient: () => ({
              fetchMarket: async () => null,
              placeOrder: async () => ({ orderId: 'x' }),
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
          return { getFeed: () => ({ getRecentVolatility: () => 0.002, priceHistory: [] }) };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({ leadLagDelta: 0 }),
            getStatus: () => ({ leadLagDelta: 0 }),
          };
        }
        if (name === 'risk-manager') {
          return { isTradingAllowed: () => ({ allowed: true }), execute: async () => ({ ok: true }) };
        }
        return null;
      },
    },
  };
  mq.tradingStore = store;
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.inventoryStopLossCents = inventoryStopLossCents;
  mq.stopLossCooldownMs = 30_000;
  mq.flattenAllowTaker = true;
  mq.flattenSecs = 90;
  mq.noNewInventorySecs = 180;
  mq.metrics.lastSummaryAt = Number.MAX_SAFE_INTEGER;
  return mq;
}

// ---------------------------------------------------------------------------
// (a) Active inventory stop-loss
// ---------------------------------------------------------------------------

test('inventory stop-loss: long YES crosses at bestBid when adverse >= 12¢', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  // Entry 0.55, bestBid 0.40 → adverse 0.15 >= 0.12
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.42, quantity: 50 } },
    closeInMs: 400_000, // outside flatten window
    inventoryStopLossCents: 12,
  });
  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.55, size: 10, reason: 'seed',
  });
  assert.equal(mq._inv('T1').qty, 10);
  assert.equal(mq.checkCashConservation().ok, true);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.reason, 'inventory_stop_loss');
  assert.equal(result.flattened, true);
  assert.equal(mq._inv('T1').qty, 0);
  assert.ok(result.pnl < 0, `stopLossPnl=${result.pnl}`);
  assert.ok(result.fee > 0, 'taker fee deducted');
  assert.equal(mq.checkCashConservation().ok, true);
  assert.match(String(result.fill?.reason), /inventory_stop_loss/);
  assert.ok(mq._stopLossCooldownByTicker.get('T1') > Date.now());

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('inventory stop-loss: short YES covers at bestAsk when adverse >= 12¢', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  // Short entry YES-eq 0.48 (buy NO @ 0.52), bestAsk 0.62 → adverse 0.14
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.60, quantity: 50 }, yesAsk: { price: 0.62, quantity: 50 } },
    closeInMs: 400_000,
    inventoryStopLossCents: 12,
  });
  mq._recordVirtualFill({
    ticker: 'T1', side: 'no', action: 'buy', price: 0.52, size: 10, reason: 'seed',
  });
  assert.equal(mq._inv('T1').qty, -10);
  const avg = mq._inv('T1').avgEntry;
  assert.ok(Math.abs(avg - 0.48) < 1e-9);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.reason, 'inventory_stop_loss');
  assert.equal(mq._inv('T1').qty, 0);
  assert.ok(result.pnl < 0);
  assert.equal(mq.checkCashConservation().ok, true);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('inventory stop-loss disabled when INVENTORY_STOP_LOSS_CENTS=0', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.30, quantity: 50 }, yesAsk: { price: 0.35, quantity: 50 } },
    closeInMs: 400_000,
    inventoryStopLossCents: 0,
  });
  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.55, size: 5, reason: 'seed',
  });
  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.notEqual(result.reason, 'inventory_stop_loss');
  assert.equal(mq._inv('T1').qty, 5);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('backtest summarize reports stopLossCount / stopLossPnl', async () => {
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    const harness = createHarness({
      legacy: false,
      clock,
      options: { stopLossCents: 12, flattenSec: 90, entryCutoffSec: 180 },
    });
    const t0 = clock.get();
    const ticker = 'KXBTC15M-SL';
    harness.setSpot(87000, t0);
    harness.markets.set(ticker, {
      ticker, openTime: t0, closeTime: t0 + 600_000, floorStrike: 87000, result: null,
    });
    harness.mq._touchCloseTime(ticker, t0 + 600_000);
    harness.books.set(ticker, {
      yesBid: { price: 0.35, quantity: 30 },
      yesAsk: { price: 0.40, quantity: 30 },
    });
    harness.mq._recordVirtualFill({
      ticker, side: 'yes', action: 'buy', price: 0.55, size: 8, reason: 'seed',
    });
    clock.advanceTo(t0 + 10_000);
    const result = await harness.mq.quoteMarket({ ticker });
    assert.equal(result.reason, 'inventory_stop_loss');
    const summary = summarize(harness, 'two-sided');
    assert.ok(summary.stopLossCount >= 1, `stopLossCount=${summary.stopLossCount}`);
    assert.ok(summary.stopLossPnl !== 0 && Number.isFinite(summary.stopLossPnl));
    assert.equal(summary.cashConservationOk, true);
  } finally {
    clock.restore();
  }
});

// ---------------------------------------------------------------------------
// (b) Stale-quote cancellation on snapshot / time gap
// ---------------------------------------------------------------------------

test('stale book gap / snapshot cancels resting quotes before onBookUpdate fill', async () => {
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    const harness = createHarness({
      legacy: false,
      clock,
      options: { staleBookGapMs: 2000, stopLossCents: 0 },
    });
    const t0 = clock.get();
    const ticker = 'KXBTC15M-GAP';
    harness.setSpot(87000, t0);
    harness.markets.set(ticker, {
      ticker, openTime: t0, closeTime: t0 + 900_000, floorStrike: 87000, result: null,
    });
    harness.mq._touchCloseTime(ticker, t0 + 900_000);

    // Rest a NO bid (YES-eq ask) at 0.35
    harness.mq.activeQuotes.set(ticker, {
      id: 'q1',
      ticker,
      bid: null,
      ask: 0.35,
      bidRemaining: 0,
      askRemaining: 10,
      bidSize: 0,
      askSize: 10,
      bidRestGeneration: 1,
      askRestGeneration: 1,
      pFair: 0.50,
    });
    harness.mq._marketEventGeneration = 1;
    harness.lastBookTs.set(ticker, t0);
    harness.books.set(ticker, {
      yesBid: { price: 0.32, quantity: 20 },
      yesAsk: { price: 0.33, quantity: 20 },
    });

    // 6s gap + fresh snapshot jumping to 0.82/0.83 — must NOT fill stale ask @ 0.35
    const ts = t0 + 6000;
    clock.advanceTo(ts);
    const replay = new KalshiCaptureReplay();
    const record = {
      type: 'orderbook_snapshot',
      source_ts_ms: ts,
      received_at_ms: ts,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: t0,
        close_time: t0 + 900_000,
        yes_bids: [{ price: '0.8200', quantity: 10 }],
        yes_asks: [{ price: '0.8300', quantity: 10 }],
        // Also shape as kalshi_ws-style for replay consume of top-level snapshot
      },
    };

    // Use processRecord path: top-level orderbook_snapshot may not go through
    // KalshiCaptureReplay the same way — feed via kalshi_ws snapshot instead.
    const wsSnap = {
      type: 'kalshi_ws',
      source_ts_ms: ts,
      received_at_ms: ts,
      payload: {
        type: 'orderbook_snapshot',
        sid: 1,
        seq: 1,
        msg: {
          market_ticker: ticker,
          yes: [[82, 10]],
          no: [[17, 10]],
        },
      },
    };
    await processRecord(harness, replay, wsSnap, clock);

    // Stale ask must have been cleared — no fill at 0.35 against 0.82 book
    const bad = harness.fillEvents.filter(
      (f) => f.ticker === ticker
        && f.reason === 'bbo_cross_ask'
        && Math.abs(Number(f.price) - 0.35) < 1e-9
    );
    assert.equal(bad.length, 0, 'stale NO/ask must not fill after snapshot gap');
    assert.ok(harness.staleGapCancels >= 1, `staleGapCancels=${harness.staleGapCancels}`);
    void record;
  } finally {
    clock.restore();
  }
});

test('invalidateRestingQuotes clears activeQuotes without fill matching', () => {
  const mq = new MakerQuoter();
  mq.activeQuotes.set('T1', { id: 'x', bid: 0.40, ask: 0.50 });
  assert.equal(mq.invalidateRestingQuotes('T1'), true);
  assert.equal(mq.activeQuotes.has('T1'), false);
  assert.equal(mq.invalidateRestingQuotes('T1'), false);
});

// ---------------------------------------------------------------------------
// (c) tapered_deci_cent 0.001 / 0.999 bounds
// ---------------------------------------------------------------------------

test('tapered_deci_cent tick is 0.001 in wings and 0.01 in middle', () => {
  assert.equal(tickForPrice(0.05, 'tapered_deci_cent'), 0.001);
  assert.equal(tickForPrice(0.95, 'tapered_deci_cent'), 0.001);
  assert.equal(tickForPrice(0.50, 'tapered_deci_cent'), 0.01);
  const b = priceBounds('tapered_deci_cent');
  assert.equal(b.minPrice, MIN_TAPERED_PRICE);
  assert.equal(b.maxPrice, MAX_TAPERED_PRICE);
});

test('quotePrices / clampPostOnlyQuotes accept [0.001, 0.999]', () => {
  const q = quotePrices({
    pFair: 0.02, inventory: 0, gamma: 0.1, sigmaP: 0.05, tau: 0.5, delta: 0.01,
    tick: 0.001, minPrice: 0.001, maxPrice: 0.999,
  });
  assert.ok(q.bid >= 0.001);
  assert.ok(q.ask <= 0.999);

  const c = clampPostOnlyQuotes({
    bid: 0.005, ask: 0.015, bestBid: 0.004, bestAsk: 0.016,
    tick: 0.001, minPrice: 0.001, maxPrice: 0.999,
  });
  assert.ok(c.bid == null || c.bid >= 0.001);
  assert.ok(c.ask == null || c.ask <= 0.999);
});

test('flatten accepts tapered wing prices 0.001 and 0.999', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.001, quantity: 50 }, yesAsk: { price: 0.005, quantity: 50 } },
    closeInMs: 30_000,
    inventoryStopLossCents: 0,
  });
  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.50, size: 5, reason: 'seed',
  });
  const flat = await mq._flattenPaperInventory('T1', {
    bestBid: 0.001, bestAsk: 0.005, reason: 'pre_close_flatten',
  });
  assert.equal(flat.flattened, true);
  assert.equal(flat.price, 0.001);
  assert.equal(mq._inv('T1').qty, 0);
  assert.equal(mq.checkCashConservation().ok, true);

  // Short cover at 0.999
  mq._recordVirtualFill({
    ticker: 'T1', side: 'no', action: 'buy', price: 0.40, size: 3, reason: 'seed2',
  });
  const cover = await mq._flattenPaperInventory('T1', {
    bestBid: 0.990, bestAsk: 0.999, reason: 'pre_close_flatten',
  });
  assert.equal(cover.flattened, true);
  assert.equal(cover.price, 0.999);
  assert.equal(mq.checkCashConservation().ok, true);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('_clampFillPrice allows 0.001 and 0.999 on tapered_deci_cent', () => {
  const mq = new MakerQuoter();
  assert.equal(mq._clampFillPrice(0.001), 0.001);
  assert.equal(mq._clampFillPrice(0.999), 0.999);
  assert.equal(mq._clampFillPrice(0.0005), 0.001); // floors to min
  assert.equal(mq._clampFillPrice(1.0), 0.999);
});

// ---------------------------------------------------------------------------
// (d) Polymarket payload.quotes.upMid
// ---------------------------------------------------------------------------

test('extractPolyMid reads payload.quotes.upMid (capture shape)', () => {
  assert.equal(extractPolyMid({ quotes: { upMid: 0.61 } }), 0.61);
  assert.equal(extractPolyMid({ mid: 0.55 }), 0.55);
  assert.equal(extractPolyMid({ upMid: 0.44 }), 0.44);
  assert.equal(
    extractPolyMid({ quotes: { upBid: 0.50, upAsk: 0.54 } }),
    0.52
  );
  assert.equal(extractPolyMid({}), null);
});

test('replay setPolyMid from quotes.upMid drives non-zero lead-lag', async () => {
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    const harness = createHarness({ legacy: false, clock, options: { stopLossCents: 0 } });
    const t0 = clock.get();
    harness.setPolyMid(extractPolyMid({ quotes: { upMid: 0.50 } }), t0);
    clock.advanceTo(t0 + 4000);
    harness.setPolyMid(extractPolyMid({ quotes: { upMid: 0.58 } }), t0 + 4000);
    const status = harness.mq.context.registry.get('polymarket-price-feed').getStatus();
    assert.ok(Math.abs(status.leadLagDelta) > 1e-9, `leadLag=${status.leadLagDelta}`);
    assert.ok(harness.polyLeadLagNonZeroCalls >= 1);
  } finally {
    clock.restore();
  }
});

test('parseArgs accepts --flatten-sec --entry-cutoff-sec --stop-loss-cents', () => {
  const tmp = path.join(os.tmpdir(), `bt-args-${Date.now()}.jsonl`);
  fs.writeFileSync(tmp, '{}\n');
  try {
    const args = parseArgs([
      tmp,
      '--flatten-sec', '90',
      '--entry-cutoff-sec', '180',
      '--stop-loss-cents', '12',
      '--json',
    ]);
    assert.equal(args.flattenSec, 90);
    assert.equal(args.entryCutoffSec, 180);
    assert.equal(args.stopLossCents, 12);
    assert.equal(args.json, true);
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
});
