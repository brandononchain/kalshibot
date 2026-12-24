#!/usr/bin/env node
'use strict';

/**
 * Offline queue-aware post_only maker replay over a capture JSONL.
 * Produces a 70/30 chronological train/holdout report with 5s markouts + Brier.
 */

const path = require('path');
const readline = require('readline');
const { KalshiCaptureReplay } = require('../lib/kalshi-capture-replay');
const { MakerReplay, brierScore, evaluateTrainHoldout } = require('../lib/maker-replay');
const { fairProbUp, effectiveTau } = require('../lib/brti-settlement');
const { quotePrices } = require('../lib/avellaneda-stoikov');
const { openCaptureReadStream } = require('../lib/capture-io');

async function loadEvents(filePath) {
  const rl = readline.createInterface({
    input: openCaptureReadStream(filePath),
    crlfDelay: Infinity,
  });
  const records = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch (_) { /* skip */ }
  }
  return records;
}

async function main() {
  const input = process.argv[2];
  if (!input) {
    console.error('Usage: node scripts/simulate-maker-replay.js <capture.jsonl|.jsonl.gz>');
    process.exit(2);
  }
  const records = await loadEvents(path.resolve(input));
  const replay = new KalshiCaptureReplay();
  const maker = new MakerReplay();
  const floorByTicker = new Map();
  const spotSamples = [];
  const labeled = [];
  const settlements = new Map();

  for (const record of records) {
    if (record.type === 'market_metadata' && record.payload?.ticker) {
      if (Number.isFinite(Number(record.payload.floor_strike))) {
        floorByTicker.set(record.payload.ticker, Number(record.payload.floor_strike));
      }
    }
    if (record.type === 'market_settlement' && record.payload?.ticker) {
      settlements.set(record.payload.ticker, record.payload.result || record.payload.result);
    }
    if (record.type === 'binance_book_ticker' || record.type === 'coinbase_ticker' || record.type === 'brti_proxy_print') {
      const p = record.payload || {};
      const price = Number(p.price || ((Number(p.bid) + Number(p.ask)) / 2));
      if (price > 0) spotSamples.push({ ts: record.source_ts_ms || record.received_at_ms, price });
    }

    const outputs = replay.consume(record);
    for (const out of outputs) {
      if (out.type !== 'replay_quote' || !out.quotes) continue;
      const ts = out.source_ts_ms || out.received_at_ms || Date.now();
      maker.recordMid(ts, out.quotes);
      const floor = floorByTicker.get(out.ticker);
      const spot = spotSamples.length ? spotSamples[spotSamples.length - 1].price : null;
      if (!floor || !spot) continue;

      // Quote once per quote update (research simulation)
      const fair = fairProbUp({
        spot,
        floorStrike: floor,
        sigma: 0.0015,
        timeRemainingSec: 300,
        totalDurationSec: 900,
      });
      const q = quotePrices({
        pFair: fair, inventory: 0, gamma: 0.1, sigmaP: 0.05, tau: 0.3, delta: 0.02,
      });
      // Place bid at AS bid with queue from book
      const levelSize = out.quotes.yesBid?.quantity || 0;
      maker.placeRestingOrder({
        id: `sim-${out.ticker}-${ts}`,
        outcomeSide: 'yes',
        bookSide: 'bid',
        price: q.bid,
        count: 1,
        ts,
        levelSize,
      });
      labeled.push({
        ts,
        p: fair,
        ticker: out.ticker,
        mid: (out.quotes.yesBid?.price + out.quotes.yesAsk?.price) / 2,
      });
    }

    if (record.type === 'kalshi_ws' && record.payload?.type === 'trade') {
      const msg = record.payload.msg || {};
      const price = Number(msg.yes_price_dollars || msg.price || msg.yes_price / 100);
      const count = Number(msg.count_fp || msg.count || 0);
      if (price > 0 && count > 0) {
        maker.onTrade({
          outcomeSide: 'yes',
          bookSide: msg.taker_book_side === 'ask' ? 'bid' : 'bid',
          price,
          count,
          ts: record.source_ts_ms || record.received_at_ms,
        });
      }
    }
  }

  // Attach settlement labels for Brier when available
  for (const row of labeled) {
    const result = settlements.get(row.ticker);
    if (result === 'yes' || result === 'no') row.y = result === 'yes' ? 1 : 0;
  }

  const fills = maker.getFills();
  for (const fill of fills) {
    fill.markout = fill.markout || null;
  }

  const withOutcomes = labeled.filter((r) => r.y === 0 || r.y === 1);
  const report = {
    records: records.length,
    quotesLabeled: labeled.length,
    fills: fills.length,
    meanFillPrice: fills.length
      ? fills.reduce((s, f) => s + f.price, 0) / fills.length
      : null,
    brierVsOutcome: brierScore(withOutcomes),
    trainHoldout: evaluateTrainHoldout(
      withOutcomes.length ? withOutcomes : labeled.map((r) => ({ ...r, y: r.mid >= 0.5 ? 1 : 0 })),
      { trainRatio: 0.7 }
    ),
    markouts: fills.map((f) => f.markout).filter(Boolean),
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
