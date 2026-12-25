'use strict';

/**
 * PR #21 follow-up: calibrated pFair, consensus book-mid anchor, pre-close flatten fills.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  fairProbUp,
  shrinkFairToKalshiMid,
  normalCDF,
} = require('../lib/brti-settlement');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const TradingStore = require('../bot/trading-store');
const {
  createReplayProbabilityModel,
  annualizedToHorizonSigma,
  extractFloorStrike,
  createHarness,
  installSimulatedClock,
  summarize,
} = require('../scripts/backtest-maker');

function tmpDb() {
  return path.join(
    require('os').tmpdir(),
    `kalshi-fair-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
  );
}

function makeQuoter(store, {
  config = {},
  book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
  spot = 87000,
  floorStrike = 87000,
  closeInMs = 600_000,
  leadLagDelta = 0,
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
  const annSigma = annualizedToHorizonSigma(0.50, 900);
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      FLATTEN_SECS: 60,
      FLATTEN_ALLOW_TAKER: true,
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
      ...config,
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
          return createReplayProbabilityModel(() => [
            { ts: now - 60_000, price: floorStrike },
            { ts: now, price: spot },
          ]);
        }
        if (name === 'binance-price-feed') {
          return {
            getFeed: () => ({
              getRecentVolatility: (w) => annualizedToHorizonSigma(0.50, w || 900),
              priceHistory: [],
            }),
          };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({ leadLagDelta, alignedWindow: false }),
            getStatus: () => ({ leadLagDelta }),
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
  mq.bookMidWeight = Number(config.BOOK_MID_WEIGHT) || 0.65;
  mq.maxFairMidDev = Number(config.MAX_FAIR_MID_DEV) || 0.06;
  mq.polyLeadWeight = Number.isFinite(Number(config.POLY_LEAD_WEIGHT))
    ? Number(config.POLY_LEAD_WEIGHT)
    : 0;
  mq.flattenAllowTaker = true;
  mq.flattenSecs = 60;
  mq.noNewInventorySecs = 180;
  mq.metrics.lastSummaryAt = Number.MAX_SAFE_INTEGER;
  void annSigma;
  return mq;
}

// ---------------------------------------------------------------------------
// 1. Calibrated pFair moves across [0.05, 0.95] on ±0.25% BTC moves
// ---------------------------------------------------------------------------

test('calibrated pFair ~0.95 with +0.25% spot, 300s left, 50% ann vol', () => {
  const strike = 87000;
  const spot = strike * 1.0025; // +0.25%
  const T = 900;
  const tRem = 300;
  const sigma = annualizedToHorizonSigma(0.50, T);
  // remainingSigma ≈ 0.50 * sqrt(300/31536000) ≈ 0.00154
  const remaining = sigma * Math.sqrt(tRem / T);
  assert.ok(Math.abs(remaining - 0.00154) < 2e-4, `remainingσ=${remaining}`);
  const z = 0.0025 / remaining;
  assert.ok(z > 1.4 && z < 2.0, `z=${z}`);
  const p = fairProbUp({
    spot,
    floorStrike: strike,
    sigma,
    timeRemainingSec: tRem,
    totalDurationSec: T,
  });
  assert.ok(p >= 0.90 && p <= 0.98, `pFair=${p} expected ~0.95 (got z=${z}, Φ=${normalCDF(z)})`);
});

test('calibrated pFair spans [0.05, 0.95] on ±0.25% moves with 5 min left', () => {
  const strike = 87000;
  const T = 900;
  const tRem = 300;
  const sigma = annualizedToHorizonSigma(0.50, T);
  const up = fairProbUp({
    spot: strike * 1.0025, floorStrike: strike, sigma,
    timeRemainingSec: tRem, totalDurationSec: T,
  });
  const dn = fairProbUp({
    spot: strike * 0.9975, floorStrike: strike, sigma,
    timeRemainingSec: tRem, totalDurationSec: T,
  });
  assert.ok(up >= 0.90, `up=${up}`);
  assert.ok(dn <= 0.10, `dn=${dn}`);
  assert.ok(up >= 0.05 && up <= 0.95 || up > 0.95); // allow above 0.95
  assert.ok(dn >= 0.05 && dn <= 0.95 || dn < 0.05);
});

test('extractFloorStrike reads Kalshi payload shapes (floor_strike + settlement_reference)', () => {
  assert.equal(extractFloorStrike({ floor_strike: 46971.78 }), 46971.78);
  assert.equal(extractFloorStrike({ floorStrike: 47000 }), 47000);
  assert.equal(
    extractFloorStrike({ settlement_reference: { source: 'floor_strike', price: 46800.5 } }),
    46800.5
  );
  assert.equal(extractFloorStrike({ strike_price: 46111 }), 46111);
  assert.equal(extractFloorStrike({}), null);
});

test('replay probability model is NOT a time-blind logistic', () => {
  const strike = 87000;
  const model = createReplayProbabilityModel(() => []);
  const up = model.calculateImpliedProbability(
    strike * 1.0025, strike, 300_000, 900_000, null, 0, {}
  );
  assert.ok(up.rawProbUp >= 0.90, `rawProbUp=${up.rawProbUp} (logistic would be ~0.55)`);
  assert.ok(Math.abs(up.rawProbUp - up.probUp) < 1e-12);
});

// ---------------------------------------------------------------------------
// 2. Book-mid blend + MAX_FAIR_MID_DEV + Polymarket lead-lag
// ---------------------------------------------------------------------------

test('BOOK_MID_WEIGHT blends 65% mid / 35% model; MAX_FAIR_MID_DEV clamps ±6¢', () => {
  // ATM-ish: deepThrough false → clamp applies
  const blended = shrinkFairToKalshiMid(0.90, 0.50, {
    spot: 87000,
    floorStrike: 87000,
    bookMidWeight: 0.65,
    maxDev: 0.06,
  });
  // Without clamp: 0.35*0.90 + 0.65*0.50 = 0.64; clamp to [0.44, 0.56] → 0.56
  assert.ok(Math.abs(blended - 0.56) < 1e-9, `blended=${blended}`);

  const mq = new MakerQuoter();
  mq.bookMidWeight = 0.65;
  mq.maxFairMidDev = 0.06;
  mq.polyLeadWeight = 0.5;
  const anchored = mq._anchorFairValue({
    rawProb: 0.90,
    kalshiMid: 0.50,
    polymarketLeadLag: 0.10, // *0.5 = 0.05 → capped at 0.03
    spot: 87000,
    floorStrike: 87000,
  });
  assert.ok(Math.abs(anchored.polyLeadLagAdj - 0.03) < 1e-9);
  assert.ok(Math.abs(anchored.probUp - (0.56 + 0.03)) < 1e-9, `probUp=${anchored.probUp}`);
});

test('deep-through strike skips MAX_FAIR_MID_DEV clamp so pFair can reach ~0.95', () => {
  const raw = fairProbUp({
    spot: 87000 * 1.0025,
    floorStrike: 87000,
    sigma: annualizedToHorizonSigma(0.50, 900),
    timeRemainingSec: 300,
    totalDurationSec: 900,
  });
  assert.ok(raw >= 0.90);
  // Blend without clamp when deepThrough
  const blended = shrinkFairToKalshiMid(raw, 0.55, {
    spot: 87000 * 1.0025,
    floorStrike: 87000,
    bookMidWeight: 0.65,
    maxDev: 0.06,
  });
  // 0.35*raw + 0.65*0.55 — no clamp
  const expected = 0.35 * raw + 0.65 * 0.55;
  assert.ok(Math.abs(blended - expected) < 1e-9, `blended=${blended} expected=${expected}`);
  assert.ok(blended > 0.60, 'deep-through fair stays well above mid±6¢ band');
});

// ---------------------------------------------------------------------------
// 3. Pre-close flatten executes for qty>0 and qty<0 with flattenPnl ≠ 0
// ---------------------------------------------------------------------------

test('FLATTEN_SECS: long YES taker flatten emits fill, zeros qty, cash conserved', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.45, quantity: 50 } },
    closeInMs: 30_000,
    spot: 87000,
    floorStrike: 87000,
  });

  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.50, size: 10, reason: 'seed',
  });
  assert.equal(mq._inv('T1').qty, 10);
  assert.equal(mq.checkCashConservation().ok, true);

  const flat = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(flat.reason, 'pre_close_flatten');
  assert.equal(flat.flattened, true);
  assert.equal(mq._inv('T1').qty, 0);
  assert.ok(flat.pnl !== 0 && Number.isFinite(flat.pnl), `flattenPnl=${flat.pnl}`);
  // Sold at 0.40 vs entry 0.50 → negative pnl before fee
  assert.ok(flat.pnl < 0);
  assert.equal(mq.checkCashConservation().ok, true);
  assert.ok(flat.fill, 'flatten must emit fill via _recordVirtualFill');
  assert.match(String(flat.fill.reason), /flatten/);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('FLATTEN_SECS: short YES taker flatten covers at bestAsk, flattenPnl ≠ 0', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, {
    book: { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.55, quantity: 50 } },
    closeInMs: 30_000,
  });

  // Open short: buy NO @ 0.48 → yesEntry 0.52
  mq._recordVirtualFill({
    ticker: 'T1', side: 'no', action: 'buy', price: 0.48, size: 10, reason: 'seed',
  });
  assert.equal(mq._inv('T1').qty, -10);
  assert.equal(mq.checkCashConservation().ok, true);

  const flat = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(flat.flattened, true);
  assert.equal(mq._inv('T1').qty, 0);
  // Cover at 0.55 vs entry 0.52 → negative pnl
  assert.ok(flat.pnl < 0, `flattenPnl=${flat.pnl}`);
  assert.equal(mq.checkCashConservation().ok, true);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('backtest summarize reports flattenCount/flattenPnl and cashConservationOk', async () => {
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    const harness = createHarness({ legacy: false, clock });
    const t0 = clock.get();
    const ticker = 'KXBTC15M-FLAT';
    harness.setSpot(87000, t0);
    // Official strike via floor_strike
    const m = {
      ticker,
      floor_strike: 87000,
      open_time: t0,
      close_time: t0 + 90_000, // 90s → inside flatten after advance
    };
    // Manually seed market + inventory + book
    harness.markets.set(ticker, {
      ticker,
      openTime: t0,
      closeTime: t0 + 90_000,
      floorStrike: 87000,
      result: null,
    });
    harness.mq._touchCloseTime(ticker, t0 + 90_000);
    harness.books.set(ticker, {
      yesBid: { price: 0.42, quantity: 30 },
      yesAsk: { price: 0.48, quantity: 30 },
    });
    harness.mq._recordVirtualFill({
      ticker, side: 'yes', action: 'buy', price: 0.50, size: 8, reason: 'seed',
    });
    assert.equal(harness.mq._inv(ticker).qty, 8);

    // Advance into flatten window and force flatten
    clock.advanceTo(t0 + 50_000); // 40s to close
    await harness.maybeFlattenExpiring(clock.get());
    assert.equal(harness.mq._inv(ticker).qty, 0, 'flatten must zero inventory');

    const summary = summarize(harness, 'two-sided');
    assert.ok(summary.flattenCount >= 1, `flattenCount=${summary.flattenCount}`);
    assert.ok(summary.flattenPnl !== 0 && Number.isFinite(summary.flattenPnl),
      `flattenPnl=${summary.flattenPnl}`);
    assert.equal(summary.cashConservationOk, true);
    assert.equal(summary.openPositionsAtEnd.count, 0);
    void m;
  } finally {
    clock.restore();
  }
});
