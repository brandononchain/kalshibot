'use strict';

/**
 * Train/Holdout ablation defaults (PR #21 + PR #22):
 * POLY_LEAD_WEIGHT=0, TOXIC_POLY_DELTA=0.08, TWO_SIDED_FLAT_QUOTING decoupling,
 * poly slug-rollover reset, INVENTORY_STOP_LOSS_CENTS=0 (Train/Holdout-profitable default).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const PolymarketFeed = require('../bot/polymarket');
const { ToxicFlowGuard } = require('../lib/toxic-flow');
const {
  createHarness,
  installSimulatedClock,
  parseArgs,
  summarize,
} = require('../scripts/backtest-maker');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-abl-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(store, { config = {}, leadLagDelta = 0.12 } = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const spot = 87000;
  const book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } };
  const markets = [{
    ticker: 'T1',
    closeTime: now + 600_000,
    openTime: now - 300_000,
    floorStrike: spot,
    yesBid: book.yesBid.price,
    yesAsk: book.yesAsk.price,
    priceLevelStructure: 'tapered_deci_cent',
  }];
  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      FLATTEN_SECS: 90,
      BASE_HALF_SPREAD: 0.025,
      MAX_HALF_SPREAD: 0.06,
      TOXIC_MOMENTUM_BPS: 6,
      TOXIC_POLY_DELTA: 0.08,
      POLY_LEAD_WEIGHT: 0,
      INVENTORY_STOP_LOSS_CENTS: 0,
      TWO_SIDED_FLAT_QUOTING: true,
      LEGACY_LONG_ONLY: false,
      PAPER_SUMMARY_LOG_MS: 1e12,
      KALSHI_TAKER_FEE_RATE: 0.07,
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
              marketOpenPrices: { T1: spot },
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
            getArbStatus: () => ({ leadLagDelta }),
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
  const cfg = mq.context.config;
  mq.legacyLongOnly = cfg.LEGACY_LONG_ONLY === true;
  mq.twoSidedFlatQuoting = cfg.TWO_SIDED_FLAT_QUOTING !== false
    && cfg.TWO_SIDED_FLAT_QUOTING !== 'false';
  mq.polyLeadWeight = Number.isFinite(Number(cfg.POLY_LEAD_WEIGHT))
    ? Number(cfg.POLY_LEAD_WEIGHT)
    : 0;
  mq.toxicPolyDelta = Number.isFinite(Number(cfg.TOXIC_POLY_DELTA))
    ? Number(cfg.TOXIC_POLY_DELTA)
    : 0.08;
  mq.toxicMomentumBps = Number.isFinite(Number(cfg.TOXIC_MOMENTUM_BPS))
    ? Number(cfg.TOXIC_MOMENTUM_BPS)
    : 6;
  mq.inventoryStopLossCents = Number.isFinite(Number(cfg.INVENTORY_STOP_LOSS_CENTS))
    ? Number(cfg.INVENTORY_STOP_LOSS_CENTS)
    : 0;
  mq.baseHalfSpread = 0.025;
  mq.delta = 0.025;
  mq.maxHalfSpread = 0.06;
  mq.flattenSecs = 90;
  mq.noNewInventorySecs = 180;
  mq.metrics.lastSummaryAt = Number.MAX_SAFE_INTEGER;
  return mq;
}

// ---------------------------------------------------------------------------
// (a) POLY_LEAD_WEIGHT=0 default — probUp unchanged; leadLag still passed to shield
// ---------------------------------------------------------------------------

test('DEFAULT_POLY_LEAD_WEIGHT is 0', () => {
  assert.equal(MakerQuoter.DEFAULT_POLY_LEAD_WEIGHT, 0);
  const mq = new MakerQuoter();
  assert.equal(mq.polyLeadWeight, 0);
});

test('POLY_LEAD_WEIGHT=0 keeps anchored probUp unchanged while shield sees leadLag', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, { leadLagDelta: 0.12 });

  assert.equal(mq.polyLeadWeight, 0);
  const anchored = mq._anchorFairValue({
    rawProb: 0.50,
    kalshiMid: 0.50,
    polymarketLeadLag: 0.12,
  });
  assert.equal(anchored.polyLeadLagAdj, 0);
  assert.ok(Math.abs(anchored.probUp - 0.50) < 1e-9);

  // Flat spot so only poly Δmid triggers shield (threshold 0.08)
  const t = Date.now();
  mq.toxic.updateSpot(t - 3000, 87000);
  mq.toxic.updateSpot(t - 2000, 87000);
  mq.toxic.updateSpot(t - 1000, 87000);
  mq.toxic.updateSpot(t, 87000);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  assert.equal(result.shield?.suppressAsk, true, 'shield still uses leadLagDelta');
  assert.ok(Math.abs(result.shield?.leadLagDelta - 0.12) < 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// (b) TOXIC_POLY_DELTA=0.08 default; 0 disables only poly leg
// ---------------------------------------------------------------------------

test('DEFAULT_TOXIC_POLY_DELTA is 0.08', () => {
  assert.equal(MakerQuoter.DEFAULT_TOXIC_POLY_DELTA, 0.08);
  const mq = new MakerQuoter();
  assert.equal(mq.toxicPolyDelta, 0.08);
});

test('TOXIC_POLY_DELTA=0 disables only Polymarket shield leg', () => {
  const guard = new ToxicFlowGuard({ momentumLookbackMs: 4000 });
  const t0 = 1_000_000;
  guard.updateSpot(t0, 100_000);
  guard.updateSpot(t0 + 1000, 100_000);
  guard.updateSpot(t0 + 2000, 99_900);
  guard.updateSpot(t0 + 3000, 99_850);

  const polyDisabledHugeDelta = guard.directionalShield({
    toxicMomentumBps: 100,
    toxicPolyDelta: 0,
    leadLagDelta: 0.50,
    lookbackMs: 4000,
    nowTs: t0 + 3000,
  });
  assert.equal(polyDisabledHugeDelta.direction, null);

  const spotStillActive = guard.directionalShield({
    toxicMomentumBps: 6,
    toxicPolyDelta: 0,
    leadLagDelta: 0.50,
    lookbackMs: 4000,
    nowTs: t0 + 3000,
  });
  assert.equal(spotStillActive.direction, 'down');
  assert.equal(spotStillActive.suppressBid, true);

  const defaultThresh = guard.directionalShield({
    toxicMomentumBps: 100,
    toxicPolyDelta: 0.08,
    leadLagDelta: 0.10,
    lookbackMs: 4000,
    nowTs: t0 + 3000,
  });
  assert.equal(defaultThresh.direction, 'up');
});

test('initialize accepts TOXIC_POLY_DELTA=0 via Number.isFinite', async () => {
  const mq = new MakerQuoter();
  await mq.initialize({
    config: {
      TOXIC_POLY_DELTA: 0,
      POLY_LEAD_WEIGHT: 0,
      INVENTORY_STOP_LOSS_CENTS: 0,
      TWO_SIDED_FLAT_QUOTING: true,
    },
    registry: { get: () => null },
    tradingStore: null,
  });
  assert.equal(mq.toxicPolyDelta, 0);
  assert.equal(mq.polyLeadWeight, 0);
  assert.equal(mq.inventoryStopLossCents, 0);
  assert.equal(mq.twoSidedFlatQuoting, true);
});

// ---------------------------------------------------------------------------
// (c) Slug-rollover reset — live feed + backtest harness
// ---------------------------------------------------------------------------

test('live PolymarketFeed clears mid history on 5m slug rollover', () => {
  const state = { updateConnection() {}, polymarketCache: {} };
  const feed = new PolymarketFeed(state, { POLYMARKET_POLL_MS: 5000 });
  feed.running = true;
  feed._transport = 'ws';
  const t0 = Date.now() - 5000;

  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-a',
    upBid: 0.40, upAsk: 0.42, upMid: 0.41,
  }, 'ws', t0);
  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-a',
    upBid: 0.44, upAsk: 0.46, upMid: 0.45,
  }, 'ws', t0 + 3000);

  const before = feed.getLeadLagDelta(3000, t0 + 3000);
  assert.ok(Math.abs(before - 0.04) < 1e-9, `before=${before}`);

  // Rollover: new slug mid ~0.90 would otherwise look like a ~45¢ jump
  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-b',
    upBid: 0.89, upAsk: 0.91, upMid: 0.90,
  }, 'ws', t0 + 4000);

  assert.equal(feed._polySlugResets, 1);
  assert.equal(feed._midHistory.length, 1);
  assert.equal(feed.getLeadLagDelta(3000, t0 + 4000), 0);
  assert.equal(feed.getStatus().polySlugResets, 1);
});

test('backtest setPolyMid clears history and leadLagDelta on slug rollover', () => {
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    const harness = createHarness({ legacy: false, clock });
    const t0 = clock.get();
    harness.setPolyMid(0.40, t0, 'slug-a');
    clock.advanceTo(t0 + 4000);
    harness.setPolyMid(0.48, t0 + 4000, 'slug-a');
    const statusA = harness.mq.context.registry.get('polymarket-price-feed').getStatus();
    assert.ok(Math.abs(statusA.leadLagDelta - 0.08) < 1e-9, `Δ=${statusA.leadLagDelta}`);

    clock.advanceTo(t0 + 5000);
    harness.setPolyMid(0.90, t0 + 5000, 'slug-b');
    assert.equal(harness.polySlugResets, 1);
    assert.equal(harness.polyMids.length, 1);
    const statusB = harness.mq.context.registry.get('polymarket-price-feed').getStatus();
    assert.equal(statusB.leadLagDelta, 0);

    const summary = summarize(harness, 'two-sided');
    assert.equal(summary.polySlugResets, 1);
    assert.equal(summary.toxicPolyDelta, 0.08);
    assert.equal(summary.twoSidedFlatQuoting, true);
    assert.ok(Number.isFinite(summary.settlementPnl));
  } finally {
    clock.restore();
  }
});

// ---------------------------------------------------------------------------
// (d) TWO_SIDED_FLAT_QUOTING=false — no flat NO-bid; shield stays active
// ---------------------------------------------------------------------------

test('TWO_SIDED_FLAT_QUOTING=false disables flat NO-bid but keeps shield', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, {
    config: { TWO_SIDED_FLAT_QUOTING: false },
    leadLagDelta: 0.12,
  });

  assert.equal(mq.twoSidedFlatQuoting, false);
  assert.equal(mq.legacyLongOnly, false);
  assert.equal(mq._longOnlyFlat(), true);

  const t = Date.now();
  mq.toxic.updateSpot(t - 3000, 87000);
  mq.toxic.updateSpot(t - 2000, 87000);
  mq.toxic.updateSpot(t - 1000, 87000);
  mq.toxic.updateSpot(t, 87000);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  // Upward poly shield suppresses ask (NO bid) — and flat YES-only would also
  // omit ask; either way ask is null. Bid may also be suppressed by shield.
  assert.equal(result.shield?.suppressAsk, true, 'shield still active without --legacy');
  assert.equal(mq.activeQuotes.get('T1').ask, null);
  assert.equal(mq.activeQuotes.get('T1').askIsNoBid, false);

  // With shield quiet, flat YES-only still posts bid only
  const mq2 = makeQuoter(store, {
    config: { TWO_SIDED_FLAT_QUOTING: false, TOXIC_POLY_DELTA: 0, TOXIC_MOMENTUM_BPS: 0 },
    leadLagDelta: 0,
  });
  const quiet = await mq2.quoteMarket({ ticker: 'T1' });
  assert.equal(quiet.quoted, true);
  const q2 = mq2.activeQuotes.get('T1');
  assert.ok(q2.bid != null && q2.bidRemaining > 0, 'YES bid when flat');
  assert.equal(q2.askRemaining, 0, 'no resting NO bid when TWO_SIDED_FLAT_QUOTING=false');
  assert.equal(q2.askIsNoBid, false);
  assert.equal(quiet.shield?.suppressAsk, false);
  assert.equal(quiet.shield?.suppressBid, false);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// (e) INVENTORY_STOP_LOSS_CENTS default 0 (disabled; still configurable)
// ---------------------------------------------------------------------------

test('DEFAULT_INVENTORY_STOP_LOSS_CENTS is 0', () => {
  assert.equal(MakerQuoter.DEFAULT_INVENTORY_STOP_LOSS_CENTS, 0);
  const mq = new MakerQuoter();
  assert.equal(mq.inventoryStopLossCents, 0);
});

test('backtest harness defaults: stop-loss 0, poly lead 0, toxic 0.08, two-sided', () => {
  const harness = createHarness({ legacy: false });
  assert.equal(harness.mq.inventoryStopLossCents, 0);
  assert.equal(harness.mq.polyLeadWeight, 0);
  assert.equal(harness.mq.toxicPolyDelta, 0.08);
  assert.equal(harness.mq.twoSidedFlatQuoting, true);
  assert.equal(harness.mq.context.config.POLY_LEAD_WEIGHT, 0);
  assert.equal(harness.mq.context.config.TOXIC_POLY_DELTA, 0.08);
});

test('INVENTORY_STOP_LOSS_CENTS=0 still disables via initialize', async () => {
  const mq = new MakerQuoter();
  await mq.initialize({
    config: { INVENTORY_STOP_LOSS_CENTS: 0 },
    registry: { get: () => null },
    tradingStore: null,
  });
  assert.equal(mq.inventoryStopLossCents, 0);
});

test('parseArgs accepts --poly-shield-threshold --two-sided --yes-only', () => {
  const tmp = path.join(os.tmpdir(), `bt-abl-args-${Date.now()}.jsonl`);
  fs.writeFileSync(tmp, '{}\n');
  try {
    const a = parseArgs([tmp, '--poly-shield-threshold', '0.08', '--two-sided', '--json']);
    assert.equal(a.polyShieldThreshold, 0.08);
    assert.equal(a.twoSidedFlatQuoting, true);
    const b = parseArgs([tmp, '--yes-only', '--stop-loss-cents', '0']);
    assert.equal(b.twoSidedFlatQuoting, false);
    assert.equal(b.stopLossCents, 0);
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
  }
});
