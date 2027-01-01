#!/usr/bin/env node
'use strict';

/**
 * Synthetic capture approximating the Jan 1 2027 CT morning window.
 * One snapshot per market, then contiguous orderbook_delta ticks (≤1s) so
 * STALE_BOOK_GAP / snapshot invalidation do not false-trigger. Used when
 * real data/captures are unavailable.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SLOT_MS = 15 * 60 * 1000;
const START = Date.parse('2027-01-01T12:25:00.000Z');
const LEVEL_SIZE = 40;

function marketMeta(ticker, openMs, closeMs, floorStrike) {
  return {
    type: 'market_metadata',
    received_at_ms: openMs,
    source_ts_ms: openMs,
    payload: {
      ticker,
      open_time: new Date(openMs).toISOString(),
      close_time: new Date(closeMs).toISOString(),
      floor_strike: floorStrike,
    },
  };
}

function settlement(ticker, closeMs, settleYes) {
  return {
    type: 'market_settlement',
    received_at_ms: closeMs + 2000,
    source_ts_ms: closeMs + 2000,
    payload: { ticker, result: settleYes ? 'yes' : 'no' },
  };
}

function spot(ts, price) {
  return {
    type: 'coinbase_ticker',
    received_at_ms: ts,
    source_ts_ms: ts,
    payload: { price },
  };
}

function snapshot(ticker, ts, sid, seq, yesBid, yesAsk) {
  // Single-level books so BBO moves are not masked by leftover depth.
  const noBid = 1 - Number(yesAsk);
  return {
    type: 'kalshi_ws',
    received_at_ms: ts,
    source_ts_ms: ts,
    payload: {
      type: 'orderbook_snapshot',
      sid,
      seq,
      msg: {
        market_ticker: ticker,
        yes_dollars_fp: [
          [Number(yesBid).toFixed(4), String(LEVEL_SIZE)],
        ],
        no_dollars_fp: [
          [noBid.toFixed(4), String(LEVEL_SIZE)],
        ],
      },
    },
  };
}

function deltaMsg(ticker, ts, sid, seq, side, price, sizeDelta) {
  return {
    type: 'kalshi_ws',
    received_at_ms: ts,
    source_ts_ms: ts,
    payload: {
      type: 'orderbook_delta',
      sid,
      seq,
      msg: {
        market_ticker: ticker,
        side,
        price_dollars: Number(price).toFixed(4),
        delta_fp: String(sizeDelta),
        ts_ms: ts,
      },
    },
  };
}

function trade(ticker, ts, sid, seq, yesPrice, count = 12) {
  return {
    type: 'kalshi_ws',
    received_at_ms: ts,
    source_ts_ms: ts,
    payload: {
      type: 'trade',
      sid,
      seq,
      msg: {
        market_ticker: ticker,
        yes_price_dollars: Number(yesPrice).toFixed(4),
        count_fp: Number(count).toFixed(2),
        taker_side: 'yes',
      },
    },
  };
}

/**
 * Emit deltas that move YES bid/ask from (oldBid, oldAsk) → (newBid, newAsk).
 * Returns { rows, seq }.
 */
function moveBook(ticker, ts, sid, seq, oldBid, oldAsk, newBid, newAsk) {
  const rows = [];
  let s = seq;
  const ob = Number(oldBid).toFixed(4);
  const nb = Number(newBid).toFixed(4);
  const oldNo = (1 - Number(oldAsk)).toFixed(4);
  const newNo = (1 - Number(newAsk)).toFixed(4);

  if (ob !== nb) {
    rows.push(deltaMsg(ticker, ts, sid, s++, 'yes', ob, -LEVEL_SIZE));
    rows.push(deltaMsg(ticker, ts + 1, sid, s++, 'yes', nb, LEVEL_SIZE));
  }
  if (oldNo !== newNo) {
    rows.push(deltaMsg(ticker, ts + 2, sid, s++, 'no', oldNo, -LEVEL_SIZE));
    rows.push(deltaMsg(ticker, ts + 3, sid, s++, 'no', newNo, LEVEL_SIZE));
  }
  return { rows, seq: s };
}

function buildSlot({
  index, openOffsetMin, strike, openSpot, settleYes, startBid = 0.48, startAsk = 0.52,
}) {
  const openMs = START + openOffsetMin * 60_000;
  const closeMs = openMs + SLOT_MS;
  const ticker = `KXBTC15M-SYN${String(index).padStart(2, '0')}`;
  const sid = 1000 + index;
  const rows = [];
  rows.push(marketMeta(ticker, openMs, closeMs, strike));
  rows.push(spot(openMs, openSpot));

  let seq = 1;
  let bid = startBid;
  let ask = startAsk;
  rows.push(snapshot(ticker, openMs + 500, sid, seq++, bid, ask));

  // Adverse inventory move starts well before flattenSecs (90s) / exit urgency
  // so INVENTORY_STOP_LOSS_CENTS can fire and differentiate thresholds.
  const adverseStart = SLOT_MS - 300_000; // T-5m
  for (let t = 1_500; t < SLOT_MS - 1_500; t += 1_000) {
    const inAdverse = t >= adverseStart;
    let nextBid;
    let nextAsk;
    let wobble = 0;
    if (!inAdverse) {
      wobble = ((Math.sin(t / 20000) + 1) / 2) * 0.04 - 0.02;
      nextBid = Math.max(0.20, Math.min(0.70, startBid + wobble));
      nextAsk = Math.min(0.75, nextBid + 0.02);
    } else {
      // Long YES inventory loses when book pins to NO (settleYes=false);
      // short YES loses when book pins to YES.
      const pinBid = settleYes ? 0.90 : 0.05;
      const pinAsk = settleYes ? 0.92 : 0.07;
      const frac = (t - adverseStart) / (SLOT_MS - adverseStart - 2_000);
      const f = Math.min(1, Math.max(0, frac));
      // Ease-in so 10¢ / 15¢ / 20¢ thresholds trip at different times
      const eased = f * f;
      nextBid = startBid + (pinBid - startBid) * eased;
      nextAsk = startAsk + (pinAsk - startAsk) * eased;
      wobble = settleYes ? 0.002 * eased : -0.002 * eased;
    }
    // Quantize to cents so deltas actually change levels
    nextBid = Math.round(nextBid * 100) / 100;
    nextAsk = Math.round(nextAsk * 100) / 100;
    if (nextAsk <= nextBid) nextAsk = Math.min(0.99, nextBid + 0.01);

    const ts = openMs + t;
    rows.push(spot(ts, openSpot * (1 + wobble * 0.0004)));
    if (nextBid !== bid || nextAsk !== ask) {
      const moved = moveBook(ticker, ts, sid, seq, bid, ask, nextBid, nextAsk);
      rows.push(...moved.rows);
      seq = moved.seq;
      bid = nextBid;
      ask = nextAsk;
    } else {
      // Heartbeat size bump so seq advances and book age stays fresh
      rows.push(deltaMsg(ticker, ts, sid, seq++, 'yes', bid, 1));
      rows.push(deltaMsg(ticker, ts + 1, sid, seq++, 'yes', bid, -1));
    }

    // Prints at/through the touch so resting maker bids/asks can fill.
    // Loop starts at 1500 step 1000 — use <1000 so we still hit every ~12s.
    if (!inAdverse && t % 12_000 < 1000) {
      rows.push(trade(ticker, ts + 40, sid, seq++, bid, 15));
      rows.push(trade(ticker, ts + 60, sid, seq++, ask, 15));
    }
  }

  rows.push(settlement(ticker, closeMs, settleYes));
  return rows;
}

function main() {
  const outDir = process.argv[2] || path.join(__dirname, '..', 'data', 'captures');
  fs.mkdirSync(outDir, { recursive: true });

  const slots = [
    { index: 1, openOffsetMin: 0, strike: 100000, openSpot: 100020, settleYes: false },
    { index: 2, openOffsetMin: 20, strike: 100050, openSpot: 100040, settleYes: false },
    { index: 3, openOffsetMin: 40, strike: 99980, openSpot: 100010, settleYes: true },
    { index: 4, openOffsetMin: 55, strike: 100100, openSpot: 100080, settleYes: false },
    { index: 5, openOffsetMin: 75, strike: 100050, openSpot: 100060, settleYes: false },
    { index: 6, openOffsetMin: 95, strike: 99900, openSpot: 99950, settleYes: true },
    { index: 7, openOffsetMin: 115, strike: 100200, openSpot: 100150, settleYes: false },
    { index: 8, openOffsetMin: 140, strike: 100000, openSpot: 100030, settleYes: false },
  ];

  const rows = [];
  for (const s of slots) rows.push(...buildSlot(s));
  rows.sort((a, b) => (a.received_at_ms || 0) - (b.received_at_ms || 0));

  const name = 'kalshi-KXBTC15M-synthetic-jan1-stale-baseline.jsonl.gz';
  const outPath = path.join(outDir, name);
  fs.writeFileSync(outPath, zlib.gzipSync(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`));
  console.log(JSON.stringify({
    outPath,
    rows: rows.length,
    slots: slots.length,
    start: new Date(START).toISOString(),
    end: new Date(START + (140 + 15) * 60_000).toISOString(),
  }, null, 2));
}

main();
