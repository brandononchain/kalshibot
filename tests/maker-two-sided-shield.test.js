'use strict';

/**
 * PR #21 — two-sided flat quoting, signed inventory, toxic-flow shield,
 * anti-panic exit guard, and gzipped capture replay.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const TradingStore = require('../bot/trading-store');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const { ToxicFlowGuard } = require('../lib/toxic-flow');

function tmpDb() {
  return path.join(os.tmpdir(), `kalshi-2s-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

function makeQuoter(store, {
  config = {},
  book = { yesBid: { price: 0.48, quantity: 40 }, yesAsk: { price: 0.52, quantity: 40 } },
  spot = 87000,
  leadLagDelta = 0,
  activeMarkets = null,
  vol = 0.0003,
} = {}) {
  const mq = new MakerQuoter();
  const now = Date.now();
  const markets = activeMarkets || [{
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
      FLATTEN_SECS: 60,
      FLATTEN_ALLOW_TAKER: true,
      BASE_HALF_SPREAD: 0.025,
      MAX_HALF_SPREAD: 0.06,
      TOXIC_MOMENTUM_BPS: 6,
      TOXIC_POLY_DELTA: 0.03,
      EXIT_PROTECT_SECS: 20,
      EXIT_PROTECT_MIN_EDGE: 0.01,
      STOP_LOSS_CENTS: 0.08,
      POST_FILL_COOLDOWN_MS: 2500,
      PAPER_SUMMARY_LOG_MS: 60_000,
      KALSHI_TAKER_FEE_RATE: 0.07,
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
              marketOpenPrices: Object.fromEntries(
                markets.map((m) => [m.ticker, m.floorStrike || spot])
              ),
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
              probUp: 0.50,
              remainingSigma: 0.01,
            }),
          };
        }
        if (name === 'binance-price-feed') {
          return { getFeed: () => ({ getRecentVolatility: () => vol, priceHistory: [] }) };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({ leadLagDelta, alignedWindow: false, arbSpread: null }),
            getStatus: () => ({ leadLagDelta, alignedWindow: false, arbSpread: null }),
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
  mq.paperCash = 300;
  mq.noNewInventorySecs = Number(config.NO_NEW_INVENTORY_SECS) || 180;
  mq.flattenSecs = Number(config.FLATTEN_SECS) || 60;
  mq.flattenAllowTaker = config.FLATTEN_ALLOW_TAKER !== false;
  mq.legacyLongOnly = config.LEGACY_LONG_ONLY === true;
  mq.baseHalfSpread = Number(config.BASE_HALF_SPREAD) || 0.025;
  mq.delta = mq.baseHalfSpread;
  mq.maxHalfSpread = Number(config.MAX_HALF_SPREAD) || 0.06;
  mq.toxicMomentumBps = Number(config.TOXIC_MOMENTUM_BPS) || 6;
  mq.toxicPolyDelta = Number(config.TOXIC_POLY_DELTA) || 0.03;
  mq.exitProtectSecs = Number(config.EXIT_PROTECT_SECS) || 20;
  mq.exitProtectMinEdge = Number(config.EXIT_PROTECT_MIN_EDGE) || 0.01;
  mq.stopLossCents = Number(config.STOP_LOSS_CENTS) || 0.08;
  mq.fillCooldownMs = Number(config.POST_FILL_COOLDOWN_MS) || 2500;
  return mq;
}

// ---------------------------------------------------------------------------
// 1. Two-sided flat quoting + signed inventory + settlement
// ---------------------------------------------------------------------------

test('two-sided flat quoting rests YES bid and NO bid (ask) when inventory=0', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  const q = mq.activeQuotes.get('T1');
  assert.ok(q.bid != null && q.bidRemaining > 0, 'YES bid rests when flat');
  assert.ok(q.ask != null && q.askRemaining > 0, 'ask / NO bid rests when flat');
  assert.ok(q.bid < q.ask, 'strict bid < ask');
  assert.equal(mq._inv('T1').qty, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('legacyLongOnly keeps askSize=0 when flat', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, { config: { LEGACY_LONG_ONLY: true } });

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  const q = mq.activeQuotes.get('T1');
  assert.ok(q.bid != null && q.bidRemaining > 0);
  assert.equal(q.askRemaining, 0, 'legacy does not rest ask when flat');

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('signed inventory: buy NO opens short; buy YES closes with (avgEntry - yesPx)', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  // Open short via buy NO at 0.47 (= YES ask 0.53)
  const open = mq._recordVirtualFill({
    ticker: 'T1', side: 'no', action: 'buy', price: 0.47, size: 10, reason: 'seed',
  });
  assert.ok(open);
  assert.equal(mq._inv('T1').qty, -10);
  assert.ok(Math.abs(mq._inv('T1').avgEntry - 0.53) < 1e-9);
  const cashAfterOpen = mq.paperCash;
  assert.ok(Math.abs(cashAfterOpen - (300 - 10 * 0.47)) < 1e-9);

  // Cover 4 contracts by buying YES at 0.50 → realize (0.53 - 0.50) * 4
  const cover = mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.50, size: 4, reason: 'cover',
  });
  assert.ok(cover);
  assert.equal(mq._inv('T1').qty, -6);
  assert.ok(Math.abs(cover.pnl - 4 * (0.53 - 0.50)) < 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('signed inventory: long YES sell realizes (yesPx - avgEntry)', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.40, size: 8, reason: 'seed',
  });
  const sell = mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'sell', price: 0.45, size: 8, reason: 'exit',
  });
  assert.equal(mq._inv('T1').qty, 0);
  assert.ok(Math.abs(sell.pnl - 8 * (0.45 - 0.40)) < 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('signed expiry settlement: long YES and short YES for yes/no outcomes', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  // Long YES @ 0.40, settle YES → +0.60/contract
  mq._recordVirtualFill({
    ticker: 'LONG', side: 'yes', action: 'buy', price: 0.40, size: 5, reason: 'seed',
  });
  const longYes = mq.settlePaper({ ticker: 'LONG', settlementPrice: 1, result: 'yes' });
  assert.ok(Math.abs(longYes.pnl - 5 * (1 - 0.40)) < 1e-9);

  mq._recordVirtualFill({
    ticker: 'LONG2', side: 'yes', action: 'buy', price: 0.40, size: 5, reason: 'seed',
  });
  const longNo = mq.settlePaper({ ticker: 'LONG2', settlementPrice: 0, result: 'no' });
  assert.ok(Math.abs(longNo.pnl - 5 * (0 - 0.40)) < 1e-9);

  // Short YES @ 0.55 (bought NO @ 0.45), settle NO → +0.55/contract
  const cashBefore = mq.paperCash;
  mq._recordVirtualFill({
    ticker: 'SHORT', side: 'no', action: 'buy', price: 0.45, size: 5, reason: 'seed',
  });
  assert.equal(mq._inv('SHORT').qty, -5);
  assert.ok(Math.abs(mq._inv('SHORT').avgEntry - 0.55) < 1e-9);
  const shortNo = mq.settlePaper({ ticker: 'SHORT', settlementPrice: 0, result: 'no' });
  assert.ok(Math.abs(shortNo.pnl - 5 * (0.55 - 0)) < 1e-9);
  // Cash: paid 5*0.45, received 5*1 on NO settlement
  assert.ok(Math.abs(mq.paperCash - (cashBefore - 5 * 0.45 + 5 * 1)) < 1e-9);

  mq._recordVirtualFill({
    ticker: 'SHORT2', side: 'no', action: 'buy', price: 0.45, size: 5, reason: 'seed',
  });
  const cashBeforeYes = mq.paperCash;
  const shortYes = mq.settlePaper({ ticker: 'SHORT2', settlementPrice: 1, result: 'yes' });
  assert.ok(Math.abs(shortYes.pnl - 5 * (0.55 - 1)) < 1e-9);
  // NO pays $0 when YES wins
  assert.ok(Math.abs(mq.paperCash - cashBeforeYes) < 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('pre-close: short inventory is bid-only; flatten covers at bestAsk', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const now = Date.now();
  const ticker = 'T1';
  const mq = makeQuoter(store, {
    activeMarkets: [{
      ticker,
      closeTime: now + 120_000,
      openTime: now - 780_000,
      floorStrike: 87000,
      yesBid: 0.40,
      yesAsk: 0.45,
      priceLevelStructure: 'tapered_deci_cent',
    }],
    book: { yesBid: { price: 0.40, quantity: 50 }, yesAsk: { price: 0.45, quantity: 50 } },
  });

  mq._recordVirtualFill({
    ticker, side: 'no', action: 'buy', price: 0.55, size: 8, reason: 'seed',
  });
  assert.equal(mq._inv(ticker).qty, -8);

  const quoted = await mq.quoteMarket({ ticker });
  assert.equal(quoted.quoted, true);
  assert.equal(quoted.bidOnly, true);
  assert.equal(mq.activeQuotes.get(ticker).ask, null);
  assert.ok(mq.activeQuotes.get(ticker).bid != null);

  // Flatten window
  mq.context.registry.get('state-manager').botState.activeMarkets[0].closeTime = now + 40_000;
  const flat = await mq.quoteMarket({ ticker });
  assert.equal(flat.reason, 'pre_close_flatten');
  assert.equal(mq._inv(ticker).qty, 0);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 2. Directional toxic-flow shield
// ---------------------------------------------------------------------------

test('ToxicFlowGuard.spotReturnBps and directionalShield', () => {
  const guard = new ToxicFlowGuard({ momentumLookbackMs: 4000 });
  const t0 = 1_000_000;
  guard.updateSpot(t0, 100_000);
  guard.updateSpot(t0 + 1000, 100_000);
  guard.updateSpot(t0 + 2000, 99_900); // ~-10 bps over 2s from peak path
  guard.updateSpot(t0 + 3000, 99_850);

  const bps = guard.spotReturnBps(4000, t0 + 3000);
  assert.ok(bps < -6, `expected downward bps, got ${bps}`);

  const down = guard.directionalShield({
    toxicMomentumBps: 6,
    toxicPolyDelta: 0.03,
    leadLagDelta: 0,
    lookbackMs: 4000,
    nowTs: t0 + 3000,
  });
  assert.equal(down.direction, 'down');
  assert.equal(down.suppressBid, true);
  assert.equal(down.suppressAsk, false);

  const upPoly = guard.directionalShield({
    toxicMomentumBps: 100, // ignore spot
    toxicPolyDelta: 0.03,
    leadLagDelta: 0.05,
    lookbackMs: 4000,
    nowTs: t0 + 3000,
  });
  assert.equal(upPoly.direction, 'up');
  assert.equal(upPoly.suppressAsk, true);
  assert.equal(upPoly.suppressBid, false);
});

test('quoteMarket suppresses YES bid on downward toxic flow', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, { leadLagDelta: -0.05 });

  // Seed mild spot history so shield uses poly delta primarily
  const t = Date.now();
  mq.toxic.updateSpot(t - 3000, 87000);
  mq.toxic.updateSpot(t - 2000, 87000);
  mq.toxic.updateSpot(t - 1000, 87000);
  mq.toxic.updateSpot(t, 87000);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  assert.equal(result.shield?.suppressBid, true);
  assert.equal(mq.activeQuotes.get('T1').bid, null);
  assert.ok(mq.activeQuotes.get('T1').ask != null, 'ask stays active on downflow');

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('quoteMarket suppresses YES ask / NO bid on upward toxic flow', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store, { leadLagDelta: 0.05 });

  const t = Date.now();
  mq.toxic.updateSpot(t - 3000, 87000);
  mq.toxic.updateSpot(t - 2000, 87000);
  mq.toxic.updateSpot(t - 1000, 87000);
  mq.toxic.updateSpot(t, 87000);

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  assert.equal(result.shield?.suppressAsk, true);
  assert.equal(mq.activeQuotes.get('T1').ask, null);
  assert.ok(mq.activeQuotes.get('T1').bid != null, 'bid stays active on upflow');

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 3. Anti-panic-dump exit guard
// ---------------------------------------------------------------------------

test('exit protect floors ask at avgEntry+0.01 within 20s unless stop-loss', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);

  // Force pFair low so AS would slash ask below entry; exit protect should floor it.
  const mq = makeQuoter(store);
  mq.context.registry.get = ((orig) => (name) => {
    if (name === 'probability-model') {
      return {
        calculateImpliedProbability: () => ({
          probUp: 0.48, // mild adverse, not past 8¢ stop from 0.53
          remainingSigma: 0.01,
        }),
      };
    }
    return orig(name);
  })(mq.context.registry.get.bind(mq.context.registry));

  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.53, size: 10, reason: 'seed',
  });
  mq._inv('T1').openedAt = Date.now() - 2000; // 2s ago — inside EXIT_PROTECT_SECS

  // Boost inventory skew aggressively so raw ask would dump
  mq.gamma = 5;
  mq.baseHalfSpread = 0.01;
  mq.delta = 0.01;

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  const q = mq.activeQuotes.get('T1');
  assert.ok(q.ask != null);
  assert.ok(
    q.ask >= 0.53 + 0.01 - 1e-9,
    `ask ${q.ask} must be >= avgEntry+edge (0.54); protect=${result.quotes?.exitProtect}`
  );

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('exit protect yields to hard stop-loss when pFair moves 8¢ against entry', async () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  mq.context.registry.get = ((orig) => (name) => {
    if (name === 'probability-model') {
      return {
        calculateImpliedProbability: () => ({
          probUp: 0.40, // 13¢ adverse vs 0.53 entry
          remainingSigma: 0.01,
        }),
      };
    }
    return orig(name);
  })(mq.context.registry.get.bind(mq.context.registry));

  mq._recordVirtualFill({
    ticker: 'T1', side: 'yes', action: 'buy', price: 0.53, size: 10, reason: 'seed',
  });
  mq._inv('T1').openedAt = Date.now() - 1000;
  mq.gamma = 5;
  mq.baseHalfSpread = 0.01;

  const result = await mq.quoteMarket({ ticker: 'T1' });
  assert.equal(result.quoted, true);
  // Stop-loss path: exit protect must NOT force floor at 0.54
  assert.equal(result.quotes?.exitProtect, null);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

test('_applyExitProtect caps short exit bid at avgEntry-edge', () => {
  const dbPath = tmpDb();
  const store = new TradingStore(dbPath);
  const mq = makeQuoter(store);

  const out = mq._applyExitProtect({
    bid: 0.60,
    ask: 0.70,
    inventory: -10,
    avgEntry: 0.55,
    openedAt: Date.now() - 1000,
    pFair: 0.56, // not past stop
    secondsUntilClose: 500,
    tick: 0.01,
  });
  assert.equal(out.protectedSide, 'bid');
  assert.ok(out.bid <= 0.54 + 1e-9);

  store.close();
  try { fs.unlinkSync(dbPath); } catch (_) { /* ignore */ }
});

// ---------------------------------------------------------------------------
// 4. Gzipped capture replay script
// ---------------------------------------------------------------------------

test('backtest-maker.js runs on synthetic .jsonl.gz fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-bt-'));
  const gzPath = path.join(dir, 'fixture.jsonl.gz');
  // Historical ISO window — exercises simulated clock + ISO close_time parsing
  const openIso = '2026-12-22T12:00:00.000Z';
  const closeIso = '2026-12-22T12:15:00.000Z';
  const openTime = Date.parse(openIso);
  const closeTime = Date.parse(closeIso);
  const ticker = 'KXBTC15M-FIXTURE';

  const rows = [
    {
      type: 'market_metadata',
      received_at_ms: openTime,
      source_ts_ms: openTime,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: openIso,
        close_time: closeIso,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: openTime + 10,
      source_ts_ms: openTime + 10,
      payload: { price: 87000 },
    },
    {
      type: 'binance_book_ticker',
      received_at_ms: openTime + 20,
      source_ts_ms: openTime + 20,
      payload: { bid: 86999, ask: 87001 },
    },
    {
      type: 'polymarket_us_quotes',
      received_at_ms: openTime + 30,
      source_ts_ms: openTime + 30,
      payload: { yes_bid: 0.48, yes_ask: 0.52, mid: 0.50 },
    },
    {
      type: 'kalshi_ws',
      received_at_ms: openTime + 100,
      source_ts_ms: openTime + 100,
      payload: {
        type: 'orderbook_snapshot',
        sid: 1,
        seq: 1,
        msg: {
          market_ticker: ticker,
          yes_dollars_fp: [['0.4800', '20'], ['0.4700', '10']],
          no_dollars_fp: [['0.5200', '20'], ['0.5300', '10']],
        },
      },
    },
    {
      type: 'kalshi_ws',
      received_at_ms: openTime + 200,
      source_ts_ms: openTime + 200,
      payload: {
        type: 'trade',
        sid: 2,
        seq: 1,
        msg: {
          market_ticker: ticker,
          yes_price: 48,
          yes_price_dollars: '0.48',
          count: 5,
          taker_side: 'yes',
        },
      },
    },
    {
      type: 'market_settlement',
      received_at_ms: closeTime + 1000,
      source_ts_ms: closeTime + 1000,
      payload: { ticker, result: 'yes' },
    },
  ];

  const gz = zlib.gzipSync(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  fs.writeFileSync(gzPath, gz);

  const script = path.join(__dirname, '..', 'scripts', 'backtest-maker.js');
  const run = spawnSync(process.execPath, [script, gzPath], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /markets=/i);
  assert.match(run.stdout, /fills=/i);
  assert.match(run.stdout, /totalNet=/i);

  const legacy = spawnSync(process.execPath, [script, gzPath, '--legacy'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(legacy.status, 0, `legacy stderr=${legacy.stderr}`);
  assert.match(legacy.stdout, /legacy/i);

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
});
