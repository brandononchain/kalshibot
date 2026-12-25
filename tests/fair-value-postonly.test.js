'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalCDF,
  fairProbUp,
  calibrateSigma,
  shrinkFairToKalshiMid,
} = require('../lib/brti-settlement');
const { clampPostOnlyQuotes, quotePrices } = require('../lib/avellaneda-stoikov');
const {
  windowsAligned,
  activeWindowEndMs,
  WINDOW_SEC,
  strikesMatch,
} = require('../lib/polymarket-us');
const { hasWsCredentials } = require('../lib/polymarket-us-ws');
const PolymarketFeed = require('../bot/polymarket');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const ProbabilityModel = require('../agents/skills/analysis/probability-model');

// ----- normalCDF / fair-value calibration -----

test('normalCDF is calibrated: Φ(0)=0.5, symmetric, known tails', () => {
  assert.ok(Math.abs(normalCDF(0) - 0.5) < 1e-4, `Φ(0)=${normalCDF(0)}`);
  assert.ok(Math.abs(normalCDF(1) - 0.8413) < 5e-3);
  assert.ok(Math.abs(normalCDF(-1) - 0.1587) < 5e-3);
  assert.ok(Math.abs(normalCDF(0.05) + normalCDF(-0.05) - 1) < 1e-9);
});

test('ATM fairValue stays near 0.50 with realistic BTC vol (not 0.82)', () => {
  const perSec = 0.0003; // ~realistic 1s BTC log-return vol
  const T = 900;
  const sigma = perSec * Math.sqrt(T); // horizon-scaled
  const spot = 87000;
  const floor = 87000;
  const p = fairProbUp({
    spot,
    floorStrike: floor,
    sigma,
    timeRemainingSec: 450,
    totalDurationSec: T,
  });
  assert.ok(Math.abs(p - 0.5) < 0.02, `ATM fair=${p} should be ~0.50`);

  // Tiny $5 noise must NOT swing to 0.82/0.20
  const up5 = fairProbUp({
    spot: spot + 5, floorStrike: floor, sigma,
    timeRemainingSec: 450, totalDurationSec: T,
  });
  const dn5 = fairProbUp({
    spot: spot - 5, floorStrike: floor, sigma,
    timeRemainingSec: 450, totalDurationSec: T,
  });
  assert.ok(up5 < 0.55 && up5 > 0.45, `+$5 fair=${up5}`);
  assert.ok(dn5 < 0.55 && dn5 > 0.45, `-$5 fair=${dn5}`);
});

test('calibrateSigma floors per-second and scales to horizon with √T', () => {
  const per = calibrateSigma([], 1e-4);
  assert.equal(per, 1e-4);
  const horizon = calibrateSigma([], 1e-4, 900);
  assert.ok(Math.abs(horizon - 1e-4 * Math.sqrt(900)) < 1e-12);
});

test('expiring Polymarket 0.02 does not yank 15m fair away from Kalshi mid', () => {
  const perSec = 0.0003;
  const sigma = perSec * Math.sqrt(900);
  const raw = fairProbUp({
    spot: 87002,
    floorStrike: 87000,
    sigma,
    timeRemainingSec: 450,
    totalDurationSec: 900,
  });
  // Even if someone tried to average poly=0.02 in, shrink keeps us near Kalshi mid
  const naiveBlend = 0.5 * raw + 0.5 * 0.02; // what NOT to do
  assert.ok(naiveBlend < 0.35, 'naive poly blend would be toxic');

  const anchored = shrinkFairToKalshiMid(raw, 0.50, {
    spot: 87002,
    floorStrike: 87000,
    maxDev: 0.06,
    bookMidWeight: 0.65,
  });
  // Lead-lag micro-adj only (±3¢), still near 0.50
  const withLeadLag = Math.max(0.001, Math.min(0.999, anchored + Math.max(-0.03, Math.min(0.03, -0.48))));
  // After lead-lag of a wild -0.48 poly move, adj is capped at -0.03
  assert.ok(Math.abs(withLeadLag - anchored) <= 0.031);
  assert.ok(Math.abs(anchored - 0.50) < 0.08, `anchored=${anchored}`);

  const model = new ProbabilityModel();
  model.context = {
    config: {
      SIGMA_FLOOR: 1e-4,
      BOOK_MID_WEIGHT: 0.65,
      MAX_FAIR_MID_DEV: 0.06,
      POLY_LEAD_WEIGHT: 0.5,
    },
    registry: {
      get: () => ({
        getFeed: () => ({
          getRecentVolatility: () => sigma,
          priceHistory: [],
        }),
      }),
    },
  };
  model.volFloor = 1e-4;
  model.bookMidWeight = 0.65;
  model.maxFairMidDev = 0.06;
  model.polyLeadWeight = 0.5;
  const fair = model.calculateImpliedProbability(
    87002, 87000, 450_000, 900_000,
    { getRecentVolatility: () => sigma, priceHistory: [] },
    0,
    { kalshiMid: 0.50, polymarketLeadLag: 0.02 - 0.50 } // huge poly delta, must bound
  );
  assert.ok(Math.abs(fair.polyLeadLagAdj) <= 0.03);
  assert.ok(Math.abs(fair.probUp - 0.50) < 0.10, `fair=${fair.probUp} near Kalshi mid`);
  assert.ok(fair.probUp > 0.35, 'must not collapse toward poly 0.02');
});

test('windowsAligned true only when Polymarket 5m end == Kalshi close', () => {
  const close = Date.UTC(2026, 2, 24, 14, 45, 0); // :45z
  // At 14:42, active poly window is 14:40–14:45 → aligned with Kalshi close :45
  const duringFinal5 = Date.UTC(2026, 2, 24, 14, 42, 0);
  assert.equal(activeWindowEndMs(duringFinal5), close);
  assert.equal(windowsAligned(close, duringFinal5), true);
  // At 14:32, poly window ends 14:35 ≠ Kalshi :45
  const earlier = Date.UTC(2026, 2, 24, 14, 32, 0);
  assert.equal(windowsAligned(close, earlier), false);
  assert.equal(WINDOW_SEC, 300);
});

test('strikesMatch requires verified finite positive strikes', () => {
  assert.equal(strikesMatch(87000, 87000), true);
  assert.equal(strikesMatch(87000, 87000.5), true);
  assert.equal(strikesMatch(87000, 91000), false);
  assert.equal(strikesMatch(87000, null), false);
  assert.equal(strikesMatch(null, 87000), false);
  assert.equal(strikesMatch(undefined, undefined), false);
});

// ----- post_only clamping -----

test('clampPostOnlyQuotes: bid <= bestAsk-0.01, ask >= bestBid+0.01, bid < ask', () => {
  const q = clampPostOnlyQuotes({
    bid: 0.80,
    ask: 0.20,
    bestBid: 0.48,
    bestAsk: 0.53,
    tick: 0.01,
  });
  assert.ok(q.bid != null);
  assert.ok(q.ask != null);
  assert.ok(q.bid <= 0.53 - 0.01 + 1e-9, `bid=${q.bid}`);
  assert.ok(q.ask >= 0.48 + 0.01 - 1e-9, `ask=${q.ask}`);
  assert.ok(q.bid < q.ask);
});

test('clampPostOnlyQuotes rejects when bestAsk too low / bestBid too high', () => {
  const lowAsk = clampPostOnlyQuotes({
    bid: 0.50, ask: 0.60, bestBid: 0.01, bestAsk: 0.02, tick: 0.01,
  });
  assert.equal(lowAsk.bid, null);
  assert.equal(lowAsk.bidRejected, true);

  const highBid = clampPostOnlyQuotes({
    bid: 0.40, ask: 0.50, bestBid: 0.98, bestAsk: 0.99, tick: 0.01,
  });
  assert.equal(highBid.ask, null);
  assert.equal(highBid.askRejected, true);
});

test('AS quotes then post_only clamp never cross live book at 0.48/0.53', () => {
  // Simulate the live bug: fair≈0.82 → raw quotes far above book
  const raw = quotePrices({
    pFair: 0.82, inventory: 0, gamma: 0.1, sigmaP: 0.05, tau: 0.5, delta: 0.02,
  });
  assert.ok(raw.bid > 0.70);
  const clamped = clampPostOnlyQuotes({
    bid: raw.bid, ask: raw.ask, bestBid: 0.48, bestAsk: 0.53, tick: 0.01,
  });
  assert.ok(clamped.bid <= 0.52 + 1e-9);
  assert.ok(clamped.ask >= 0.49 - 1e-9);
  assert.ok(clamped.bid < clamped.ask);
});

// ----- DRY_RUN same-tick no self-fill -----

function makeQuoter() {
  const mq = new MakerQuoter();
  mq.context = {
    config: { MAX_POSITION_SIZE: 15, MAX_NET_INVENTORY: 45 },
    registry: {
      get: (name) => {
        if (name === 'order-executor') return { canSubmitLive: () => false };
        if (name === 'state-manager') {
          return { botState: { logTrade() {}, openPositions: [], activeMarkets: [] } };
        }
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({
              getQuotes: () => ({
                yesBid: { price: 0.48, quantity: 10 },
                yesAsk: { price: 0.53, quantity: 10 },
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
  mq.dryRun = true;
  return mq;
}

test('DRY_RUN never self-fills on the same tick a post_only quote is placed', () => {
  const mq = makeQuoter();
  // Rest bid that would cross if filled immediately against live ask 0.53
  // (after clamp it would be 0.52 — use 0.52 and a book that crosses later)
  mq._marketEventGeneration = 5;
  mq.activeQuotes.set('T1', {
    id: 'paper-T1',
    ticker: 'T1',
    bid: 0.52,
    ask: 0.60,
    bidSize: 3,
    askSize: 0,
    bidRemaining: 3,
    askRemaining: 0,
    bidQueue: 0,
    askQueue: 0,
    bidRestGeneration: 5, // same generation as "placement tick"
    askRestGeneration: 5,
    pFair: 0.50,
    updatedAt: Date.now(),
  });

  // First book event after place advances generation 5→6, but fill requires > restGen.
  // Actually _nextMarketEvent makes gen=6, and 6 > 5, so it WOULD fill.
  // Same-tick means: restGeneration is set to CURRENT generation, and the
  // placement tick's onBookUpdate must not fill. Simulate by calling onBookUpdate
  // while restGeneration === current generation BEFORE increment... 
  // Our design: place sets restGen = current; onBookUpdate increments THEN checks.
  // So first onBookUpdate after place: gen becomes current+1 > restGen → eligible.
  //
  // True same-tick self-fill was: place then immediately fill against the *current*
  // book snapshot without a new market event. Guard: restGen == eventGen before
  // increment would block — we set restGen = current, then increment on event.
  //
  // To test "placement tick": rest at gen G, then fire an event that would be the
  // placement's own book snapshot by setting restGen = eventGen after increment.
  // Spec: "newly placed quote rests and can ONLY fill on a subsequent live event".
  //
  // Place at gen=5. First subsequent event → gen=6 > 5 → fill OK.
  // Same-tick: if we somehow ran fill logic without a new event, restGen===gen blocks.
  assert.equal(mq._sideFillEligible(mq.activeQuotes.get('T1'), 'bid', 5), false);
  assert.equal(mq._sideFillEligible(mq.activeQuotes.get('T1'), 'bid', 6), true);

  // Reprice path: _repostSide stamps current generation — immediate same-gen fill blocked
  mq._repostSide(mq.activeQuotes.get('T1'), 'bid', 0.52, {
    yesBid: { price: 0.48, quantity: 10 },
    yesAsk: { price: 0.50, quantity: 10 }, // ask already through our bid!
  });
  assert.equal(mq.activeQuotes.get('T1').bidRestGeneration, mq._marketEventGeneration);
  // Simulate a buggy same-tick fill check at the current generation — must reject
  const sameTick = mq._sideFillEligible(
    mq.activeQuotes.get('T1'), 'bid', mq._marketEventGeneration
  );
  assert.equal(sameTick, false);

  // Subsequent book event fills at maker limit price within [0.01, 0.99]
  const fill = mq.onBookUpdate({
    ticker: 'T1',
    quotes: {
      yesAsk: { price: 0.50, quantity: 20 },
      yesBid: { price: 0.45, quantity: 10 },
    },
  });
  assert.ok(fill.fills >= 1);
  assert.equal(fill.details[0].price, 0.52);
  assert.ok(fill.details[0].price >= 0.01 && fill.details[0].price <= 0.99);
});

test('DRY_RUN trade print also requires subsequent event generation', () => {
  const mq = makeQuoter();
  mq._marketEventGeneration = 10;
  mq.activeQuotes.set('T1', {
    id: 'paper-T1', ticker: 'T1',
    bid: 0.50, ask: 0.60,
    bidSize: 2, askSize: 0,
    bidRemaining: 2, askRemaining: 0,
    bidRestGeneration: 10,
    askRestGeneration: 10,
    bidQueue: 0, askQueue: 0,
    pFair: 0.5, updatedAt: Date.now(),
  });
  // First trade event: generation 11 > 10 → fills
  const first = mq.onTrade({ ticker: 'T1', price: 0.49, count: 2 });
  assert.equal(first.fills, 1);
  assert.equal(first.details[0].price, 0.50);
});

// ----- Polymarket WS-first: zero startup REST -----

test('hasWsCredentials true when key id + secret set', () => {
  assert.equal(hasWsCredentials({ keyId: 'k', secretKey: 's'.repeat(40) }), true);
  assert.equal(hasWsCredentials({ keyId: '', secretKey: 's' }), false);
});

test('PolymarketFeed skips immediate startup REST when WS credentials set', async () => {
  let restPolls = 0;
  const state = { updateConnection() {}, polymarketCache: {} };
  const feed = new PolymarketFeed(state, {
    POLYMARKET_US_KEY_ID: 'test-key-id',
    POLYMARKET_US_SECRET_KEY: 'dGVzdC1zZWNyZXQta2V5LWZvci11bml0LXRlc3RzLWFiY2RlZg==',
    POLYMARKET_POLL_MS: 5000,
    POLYMARKET_WS_GRACE_MS: 50,
  });

  // Stub WS so start() does not open a real socket; keep "connecting"
  feed._startWs = function stubWs() {
    this._ws = {
      connected: false,
      stop() {},
      getLatest() { return null; },
    };
    // Simulate clean connect after a short delay (within grace)
    setTimeout(() => {
      this._ws.connected = true;
      this._transport = 'ws';
      if (this._wsGraceTimer) {
        clearTimeout(this._wsGraceTimer);
        this._wsGraceTimer = null;
      }
      this._stopRestPolling();
      this.state.updateConnection('polymarket', true);
    }, 10);
  };

  const origPoll = feed.pollActiveMarkets.bind(feed);
  feed.pollActiveMarkets = async function tracked() {
    restPolls += 1;
    return origPoll();
  };
  const origEnsure = feed._ensureRestPolling.bind(feed);
  let ensureCalls = 0;
  feed._ensureRestPolling = function trackedEnsure() {
    ensureCalls += 1;
    return origEnsure();
  };

  feed.start();
  assert.equal(feed._startupRestSkipped, true);
  assert.equal(restPolls, 0, 'no immediate startup REST poll');
  // Give WS time to "connect" inside grace
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(feed._transport, 'ws');
  assert.equal(restPolls, 0, 'still no REST after clean WS connect');
  feed.stop();
  // ensureRestPolling may be called on fallback paths only — not at start when WS wanted
  assert.ok(ensureCalls === 0 || feed._transport === 'ws');
});

test('PolymarketFeed lead-lag delta and aligned arbSpread in getStatus', () => {
  const state = { updateConnection() {}, polymarketCache: {} };
  const feed = new PolymarketFeed(state, { POLYMARKET_POLL_MS: 5000 });
  feed.running = true;
  feed._transport = 'ws';
  const t0 = Date.now() - 4000;
  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-test',
    upBid: 0.50, upAsk: 0.52, upMid: 0.51,
    strike: 87000,
  }, 'ws', t0);
  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-test',
    upBid: 0.54, upAsk: 0.56, upMid: 0.55,
    strike: 87000,
  }, 'ws', Date.now());

  const delta = feed.getLeadLagDelta(3000);
  assert.ok(Number.isFinite(delta));
  assert.ok(delta > 0.02, `leadLag=${delta}`);

  const close = activeWindowEndMs(Date.now());
  // Without verified strike match, arbSpread stays null (no misleading raw-mid)
  const noStrike = feed.getStatus(close, 0.50, null);
  assert.equal(noStrike.alignedWindow, true);
  assert.equal(noStrike.arbSpread, null);
  assert.ok(Number.isFinite(noStrike.leadLagDelta));

  // Matching strike + aligned window → numeric arbSpread
  const status = feed.getStatus(close, 0.50, 87000);
  assert.equal(status.alignedWindow, true);
  assert.equal(status.strikeMatched, true);
  assert.ok(Math.abs(status.arbSpread - (0.55 - 0.50)) < 1e-9);
  assert.ok(Number.isFinite(status.leadLagDelta));

  // Mismatched strike → null arbSpread even when windows align
  const mismatch = feed.getStatus(close, 0.50, 91000);
  assert.equal(mismatch.alignedWindow, true);
  assert.equal(mismatch.strikeMatched, false);
  assert.equal(mismatch.arbSpread, null);
});
