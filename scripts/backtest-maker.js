#!/usr/bin/env node
'use strict';

/**
 * Offline MakerQuoter DRY_RUN replay over capture JSONL / .jsonl.gz.
 *
 * Usage:
 *   node scripts/backtest-maker.js <capture.jsonl|.jsonl.gz> [--legacy] [--compare]
 *
 *   --legacy   PR #20 long-only / bid-only-when-flat (LEGACY_LONG_ONLY)
 *   --compare  Run both modes and print a side-by-side A/B summary
 */

const path = require('path');
const readline = require('readline');
const { openCaptureReadStream } = require('../lib/capture-io');
const { KalshiCaptureReplay } = require('../lib/kalshi-capture-replay');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const { estimateTakerFeeDollars } = require('../lib/kalshi-economics');

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return percentile(s, 0.5);
}

function parseArgs(argv) {
  let input = null;
  let legacy = false;
  let compare = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--legacy') legacy = true;
    else if (arg === '--compare') compare = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (input) throw new Error('Provide exactly one capture file');
    else input = arg;
  }
  if (!input) throw new Error('Provide a capture JSONL/.jsonl.gz file');
  return { help: false, input: path.resolve(input), legacy, compare };
}

async function loadRecords(filePath) {
  const rl = readline.createInterface({
    input: openCaptureReadStream(filePath),
    crlfDelay: Infinity,
  });
  const records = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (_) { /* skip malformed */ }
  }
  return records;
}

function createHarness({ legacy = false } = {}) {
  const books = new Map(); // ticker -> { yesBid, yesAsk }
  const markets = new Map(); // ticker -> metadata
  const polyMids = [];
  let spot = null;
  let spotTs = 0;
  let leadLagDelta = 0;

  const mq = new MakerQuoter();
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.legacyLongOnly = Boolean(legacy);
  mq.baseHalfSpread = legacy ? 0.02 : 0.025;
  mq.delta = mq.baseHalfSpread;
  mq.maxHalfSpread = 0.06;
  mq.toxicMomentumBps = 6;
  mq.toxicPolyDelta = 0.03;
  mq.exitProtectSecs = legacy ? 0 : 20;
  mq.exitProtectMinEdge = 0.01;
  mq.stopLossCents = 0.08;
  mq.fillsCooldownMs = legacy ? 2000 : 2500;
  mq.noNewInventorySecs = 180;
  mq.flattenSecs = 60;
  mq.flattenAllowTaker = true;
  mq.summaryLogMs = 1e12; // silence summary spam in replay

  const fillEvents = [];

  mq.context = {
    config: {
      MAX_POSITION_SIZE: 15,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: 180,
      FLATTEN_SECS: 60,
      FLATTEN_ALLOW_TAKER: true,
      BASE_HALF_SPREAD: mq.baseHalfSpread,
      AS_DELTA: mq.baseHalfSpread,
      MAX_HALF_SPREAD: 0.06,
      TOXIC_MOMENTUM_BPS: mq.toxicMomentumBps,
      TOXIC_POLY_DELTA: mq.toxicPolyDelta,
      EXIT_PROTECT_SECS: mq.exitProtectSecs,
      EXIT_PROTECT_MIN_EDGE: 0.01,
      STOP_LOSS_CENTS: 0.08,
      POST_FILL_COOLDOWN_MS: mq.fillsCooldownMs,
      PAPER_SUMMARY_LOG_MS: 1e12,
      KALSHI_TAKER_FEE_RATE: 0.07,
      LEGACY_LONG_ONLY: legacy,
      PAPER_STARTING_CASH: 300,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: () => {},
              openPositions: [],
              get activeMarkets() {
                const now = spotTs || Date.now();
                return [...markets.values()]
                  .filter((m) => Number.isFinite(m.closeTime) && m.closeTime > now - 60_000)
                  .map((m) => ({
                    ticker: m.ticker,
                    closeTime: m.closeTime,
                    openTime: m.openTime,
                    floorStrike: m.floorStrike,
                    yesBid: books.get(m.ticker)?.yesBid?.price,
                    yesAsk: books.get(m.ticker)?.yesAsk?.price,
                    priceLevelStructure: 'tapered_deci_cent',
                  }));
              },
              get marketOpenPrices() {
                return Object.fromEntries(
                  [...markets.values()].map((m) => [m.ticker, m.floorStrike])
                );
              },
              btcPrice: {
                get coinbase() { return spot; },
                get binance() { return spot; },
              },
              balance: { available: 300, total: 300 },
            },
          };
        }
        if (name === 'order-executor') return { canSubmitLive: () => false };
        if (name === 'kalshi-market-data') {
          return {
            getWs: () => ({
              getQuotes: (ticker) => books.get(ticker) || null,
            }),
            getClient: () => ({
              fetchMarket: async (ticker) => {
                const m = markets.get(ticker);
                if (!m) return null;
                if (m.result === 'yes' || m.result === 'no') {
                  return { ticker, status: 'finalized', result: m.result };
                }
                return { ticker, status: 'active', result: null };
              },
              placeOrder: async () => ({ orderId: 'replay' }),
              cancelOrder: async () => ({}),
            }),
            getBrtiWindow: () => ({ count: () => 0 }),
          };
        }
        if (name === 'probability-model') {
          return {
            calculateImpliedProbability: (s, floor) => {
              // Lightweight offline fair: distance-to-strike sigmoid proxy
              const edge = (Number(s) - Number(floor)) / Math.max(Number(floor), 1);
              const p = 1 / (1 + Math.exp(-edge * 80));
              return {
                probUp: Math.max(0.02, Math.min(0.98, p)),
                remainingSigma: 0.01,
              };
            },
          };
        }
        if (name === 'binance-price-feed') {
          return {
            getFeed: () => ({
              getRecentVolatility: () => 0.0003,
              priceHistory: [],
            }),
          };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => ({
              leadLagDelta,
              alignedWindow: false,
              arbSpread: null,
            }),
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

  // Wrap fill emission to capture hold times / markouts
  const origEmit = mq._emitFill.bind(mq);
  mq._emitFill = (args) => {
    const fill = origEmit(args);
    if (fill) {
      fillEvents.push({
        ...fill,
        ts: fill.filledAt || Date.now(),
        midAtFill: fill.markMid ?? null,
      });
    }
    return fill;
  };

  return {
    mq,
    books,
    markets,
    polyMids,
    fillEvents,
    setSpot(price, ts) {
      if (!(price > 0)) return;
      spot = price;
      spotTs = ts || Date.now();
      mq.onCoinbaseTick({ price, ts: spotTs });
    },
    setPolyMid(mid, ts) {
      if (!Number.isFinite(mid)) return;
      const t = ts || Date.now();
      polyMids.push({ ts: t, mid });
      while (polyMids.length > 2 && polyMids[0].ts < t - 10_000) polyMids.shift();
      const earlier = polyMids.find((p) => p.ts <= t - 3000) || polyMids[0];
      leadLagDelta = mid - earlier.mid;
    },
    getSpot: () => spot,
    getSpotTs: () => spotTs,
  };
}

function markoutsForFills(fillEvents, midSeries) {
  const out = { m5: [], m15: [] };
  for (const fill of fillEvents) {
    if (fill.action === 'settle' || fill.action === 'sell' && fill.reason === 'pre_close_flatten') continue;
    if (fill.action !== 'buy' && fill.action !== 'sell') continue;
    const entryMid = fill.midAtFill;
    if (!Number.isFinite(entryMid)) continue;
    const yesPx = fill.side === 'no'
      ? (1 - fill.price)
      : fill.price;
    // Signed markout from maker perspective: buy YES wants mid↑; sell YES / buy NO wants mid↓
    const sign = (fill.action === 'buy' && fill.side === 'yes') ? 1
      : (fill.action === 'sell' || fill.side === 'no') ? -1
        : 1;
    for (const [key, horizonMs] of [['m5', 5000], ['m15', 15000]]) {
      const target = fill.ts + horizonMs;
      let mid = null;
      for (const sample of midSeries) {
        if (sample.ts >= target) {
          mid = sample.mid;
          break;
        }
        mid = sample.mid;
      }
      if (!Number.isFinite(mid)) continue;
      out[key].push(sign * (mid - entryMid));
    }
    // silence unused
    void yesPx;
  }
  return {
    markout5s: median(out.m5),
    markout15s: median(out.m15),
  };
}

function summarize(harness, label) {
  const { mq, fillEvents, markets } = harness;
  const status = mq.getPaperStatus();
  const trades = fillEvents.filter((f) => f.action === 'buy' || f.action === 'sell');
  const settlements = fillEvents.filter((f) => f.action === 'settle');
  const flattens = fillEvents.filter((f) => String(f.reason || '').includes('flatten'));

  // Pair entries/exits for hold time
  const holds = [];
  const wins = [];
  const losses = [];
  const flats = [];
  let realized = status.realizedPnL;
  let makerFees = 0; // post_only maker fee = $0 on KXBTC15M
  let takerFees = 0;

  for (const f of flattens) {
    const fee = estimateTakerFeeDollars(f.price, f.size, 0.07, 1);
    if (Number.isFinite(fee)) takerFees += fee;
  }

  // Approximate round-trips from sequential fills per ticker
  const byTicker = new Map();
  for (const f of [...trades, ...settlements].sort((a, b) => a.ts - b.ts)) {
    if (!byTicker.has(f.ticker)) byTicker.set(f.ticker, []);
    byTicker.get(f.ticker).push(f);
  }
  for (const fills of byTicker.values()) {
    let openTs = null;
    let openSide = null;
    for (const f of fills) {
      if (f.action === 'buy' || f.action === 'sell') {
        if (openTs == null) {
          openTs = f.ts;
          openSide = f;
        } else if (
          (openSide.action === 'buy' && openSide.side === 'yes' && f.action === 'sell')
          || (openSide.side === 'no' && f.action === 'buy' && f.side === 'yes')
          || (openSide.action === 'sell' && f.action === 'buy')
        ) {
          const hold = (f.ts - openTs) / 1000;
          holds.push(hold);
          const pnl = f.pnl || 0;
          if (pnl > 1e-9) wins.push(pnl);
          else if (pnl < -1e-9) losses.push(pnl);
          else flats.push(pnl);
          openTs = null;
          openSide = null;
        }
      } else if (f.action === 'settle' && openTs != null) {
        holds.push((f.ts - openTs) / 1000);
        const pnl = f.pnl || 0;
        if (pnl > 1e-9) wins.push(pnl);
        else if (pnl < -1e-9) losses.push(pnl);
        else flats.push(pnl);
        openTs = null;
      }
    }
  }

  // Max drawdown from cumulative realized path
  let peak = 0;
  let maxDd = 0;
  let cum = 0;
  for (const f of [...trades, ...settlements, ...flattens].sort((a, b) => a.ts - b.ts)) {
    cum += Number(f.pnl) || 0;
    peak = Math.max(peak, cum);
    maxDd = Math.min(maxDd, cum - peak);
  }

  const midSeries = [];
  for (const [ticker, book] of harness.books.entries()) {
    void ticker;
    const bid = book?.yesBid?.price;
    const ask = book?.yesAsk?.price;
    if (Number.isFinite(bid) && Number.isFinite(ask)) {
      midSeries.push({ ts: harness.getSpotTs() || Date.now(), mid: (bid + ask) / 2 });
    }
  }
  // Prefer fill markMids timeline
  const fillMids = fillEvents
    .filter((f) => Number.isFinite(f.midAtFill))
    .map((f) => ({ ts: f.ts, mid: f.midAtFill }));
  const marks = markoutsForFills(fillEvents, fillMids.length ? fillMids : midSeries);

  return {
    label,
    markets: markets.size,
    fills: trades.length,
    settlements: settlements.length,
    wins: wins.length,
    losses: losses.length,
    flats: flats.length,
    medianHoldSec: median(holds),
    realizedPnL: realized,
    paperCash: status.paperCash,
    estimatedMakerFees: makerFees,
    estimatedTakerFees: takerFees,
    maxDrawdown: maxDd,
    markout5s: marks.markout5s,
    markout15s: marks.markout15s,
    netInventory: status.netInventory,
    virtualFills: status.virtualFills,
  };
}

function printSummary(s) {
  const fmt = (n, d = 4) => (Number.isFinite(n) ? Number(n).toFixed(d) : 'n/a');
  console.log(
    `[backtest-maker] mode=${s.label}`
    + ` markets=${s.markets}`
    + ` fills=${s.fills}`
    + ` wins=${s.wins} losses=${s.losses} flats=${s.flats}`
    + ` medianHold=${fmt(s.medianHoldSec, 2)}s`
    + ` realized=$${fmt(s.realizedPnL)}`
    + ` makerFees=$${fmt(s.estimatedMakerFees)}`
    + ` takerFees=$${fmt(s.estimatedTakerFees)}`
    + ` maxDD=$${fmt(s.maxDrawdown)}`
    + ` markout5s=${fmt(s.markout5s)}`
    + ` markout15s=${fmt(s.markout15s)}`
  );
}

async function runOnce(records, { legacy = false } = {}) {
  const harness = createHarness({ legacy });
  const replay = new KalshiCaptureReplay();
  const quotedTickers = new Set();

  for (const record of records) {
    const ts = record.source_ts_ms || record.received_at_ms || Date.now();
    const type = record.type;
    const payload = record.payload || {};

    if (type === 'market_metadata' && payload.ticker) {
      harness.markets.set(payload.ticker, {
        ticker: payload.ticker,
        floorStrike: Number(payload.floor_strike) || Number(payload.floorStrike) || null,
        openTime: Number(payload.open_time) || Number(payload.openTime) || ts,
        closeTime: Number(payload.close_time) || Number(payload.closeTime) || (ts + 900_000),
        result: null,
      });
    }

    if (type === 'market_settlement' && payload.ticker) {
      const m = harness.markets.get(payload.ticker) || { ticker: payload.ticker };
      m.result = String(payload.result || '').toLowerCase();
      harness.markets.set(payload.ticker, m);
      if (m.result === 'yes' || m.result === 'no') {
        harness.mq.settlePaper({
          ticker: payload.ticker,
          settlementPrice: m.result === 'yes' ? 1 : 0,
          result: m.result,
        });
      }
    }

    if (type === 'coinbase_ticker' || type === 'brti_proxy_print') {
      const price = Number(payload.price);
      harness.setSpot(price, ts);
    }
    if (type === 'binance_book_ticker') {
      const bid = Number(payload.bid);
      const ask = Number(payload.ask);
      const mid = Number.isFinite(bid) && Number.isFinite(ask)
        ? (bid + ask) / 2
        : Number(payload.price);
      if (!(harness.getSpot() > 0)) harness.setSpot(mid, ts);
      else harness.setSpot(harness.getSpot(), ts); // keep coinbase preferred; refresh toxic clock
      // Prefer binance only as fallback
      if (!(harness.getSpot() > 0)) harness.setSpot(mid, ts);
    }

    if (type === 'polymarket_us_quotes') {
      const mid = Number(payload.mid)
        || ((Number(payload.yes_bid) + Number(payload.yes_ask)) / 2);
      harness.setPolyMid(mid, ts);
    }

    const outputs = replay.consume(record);
    for (const out of outputs) {
      if (out.type !== 'replay_quote' || !out.quotes || !out.ticker) continue;
      harness.books.set(out.ticker, {
        yesBid: out.quotes.yesBid || null,
        yesAsk: out.quotes.yesAsk || null,
      });
      if (!harness.markets.has(out.ticker)) {
        harness.markets.set(out.ticker, {
          ticker: out.ticker,
          floorStrike: harness.getSpot() || 87000,
          openTime: ts - 300_000,
          closeTime: ts + 600_000,
          result: null,
        });
      }
      // Drive fills against resting quotes, then refresh
      harness.mq.onBookUpdate({ ticker: out.ticker, quotes: out.quotes });
      if (!quotedTickers.has(out.ticker) || quotedTickers.size < 50) {
        await harness.mq.quoteMarket({ ticker: out.ticker });
        quotedTickers.add(out.ticker);
      } else {
        await harness.mq.quoteMarket({ ticker: out.ticker });
      }
    }

    if (type === 'kalshi_ws' && payload?.type === 'trade') {
      const msg = payload.msg || {};
      const ticker = msg.market_ticker || msg.ticker;
      const price = Number(msg.yes_price_dollars || msg.price || (msg.yes_price != null ? msg.yes_price / 100 : NaN));
      const count = Math.floor(Number(msg.count) || 0);
      if (ticker && Number.isFinite(price) && count > 0) {
        harness.mq.onTrade({ ticker, price, count, side: msg.taker_side || 'yes' });
        await harness.mq.quoteMarket({ ticker });
      }
    }
  }

  // Final settlement pass for anything still open with known result
  for (const [ticker, m] of harness.markets.entries()) {
    if ((m.result === 'yes' || m.result === 'no') && harness.mq._inv(ticker).qty !== 0) {
      harness.mq.settlePaper({
        ticker,
        settlementPrice: m.result === 'yes' ? 1 : 0,
        result: m.result,
      });
    }
  }

  return summarize(harness, legacy ? 'legacy' : 'two-sided');
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error('Usage: node scripts/backtest-maker.js <capture.jsonl|.jsonl.gz> [--legacy] [--compare]');
    process.exit(2);
  }
  if (args.help) {
    console.log('Usage: node scripts/backtest-maker.js <capture.jsonl|.jsonl.gz> [--legacy] [--compare]');
    process.exit(0);
  }

  const records = await loadRecords(args.input);
  if (!records.length) {
    console.error('No records loaded from', args.input);
    process.exit(1);
  }

  if (args.compare) {
    const a = await runOnce(records, { legacy: true });
    const b = await runOnce(records, { legacy: false });
    printSummary(a);
    printSummary(b);
    console.log(
      `[backtest-maker] A/B delta realized=$${(b.realizedPnL - a.realizedPnL).toFixed(4)}`
      + ` fills=${b.fills - a.fills}`
      + ` maxDD=${(b.maxDrawdown - a.maxDrawdown).toFixed(4)}`
    );
    return;
  }

  const summary = await runOnce(records, { legacy: args.legacy });
  printSummary(summary);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runOnce, loadRecords, createHarness, summarize };
