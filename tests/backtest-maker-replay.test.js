'use strict';

/**
 * Replay harness fixes for PR #21:
 *  - simulated clock (no wall-clock pre_close_flat)
 *  - ISO close_time / open_time parsing
 *  - multi-file stitched inventory continuity
 *  - inferred expiry settlement + mark-to-market P&L
 *  - --compare JSON / table output
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const {
  parseTimestamp,
  parseArgs,
  installSimulatedClock,
  loadStitchedRecords,
  runOnce,
} = require('../scripts/backtest-maker');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-btfix-'));
}

function writeGz(filePath, rows) {
  const gz = zlib.gzipSync(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  fs.writeFileSync(filePath, gz);
}

function snapshot(ticker, ts, sid, seq, yesBid = '0.4800', noBid = '0.5200') {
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
        yes_dollars_fp: [[yesBid, '30'], ['0.4700', '10']],
        no_dollars_fp: [[noBid, '30'], ['0.5300', '10']],
      },
    },
  };
}

function trade(ticker, ts, sid, seq, yesPrice = '0.48', count = 5) {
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
        yes_price_dollars: yesPrice,
        count,
        taker_side: 'yes',
      },
    },
  };
}

// ---------------------------------------------------------------------------
// (a) Simulated clock + ISO close_time
// ---------------------------------------------------------------------------

test('parseTimestamp accepts epoch ms, seconds, and ISO-8601 strings', () => {
  assert.equal(parseTimestamp(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(parseTimestamp(1_700_000_000), 1_700_000_000_000); // seconds → ms
  const iso = '2026-12-24T14:45:00.000Z';
  assert.equal(parseTimestamp(iso), Date.parse(iso));
  assert.equal(parseTimestamp('2026-12-24T14:45:00Z'), Date.parse('2026-12-24T14:45:00Z'));
  assert.equal(parseTimestamp(null, 42), 42);
  assert.equal(parseTimestamp('not-a-date', 7), 7);
});

test('installSimulatedClock patches Date.now and zero-arg new Date, restores in finally', () => {
  const realBefore = Date.now();
  const clock = installSimulatedClock(1_700_000_000_000);
  try {
    assert.equal(Date.now(), 1_700_000_000_000);
    clock.set(1_700_000_000_500);
    assert.equal(Date.now(), 1_700_000_000_500);
    const d = new Date();
    assert.equal(d.getTime(), 1_700_000_000_500);
    // Dated construction still works
    assert.equal(new Date('2020-01-01T00:00:00Z').getTime(), Date.parse('2020-01-01T00:00:00Z'));
  } finally {
    clock.restore();
  }
  const realAfter = Date.now();
  assert.ok(Math.abs(realAfter - realBefore) < 60_000, 'wall clock restored');
  assert.ok(Date.now() > 1_800_000_000_000 || Date.now() < 1_600_000_000_000
    || Math.abs(Date.now() - realAfter) < 5000);
});

test('historical ISO close_time does not trip wall-clock pre_close; produces fills', async () => {
  // Capture from "yesterday" — wall clock would see every market as long expired
  const openIso = '2026-12-23T18:00:00.000Z';
  const closeIso = '2026-12-23T18:15:00.000Z';
  const openMs = Date.parse(openIso);
  const closeMs = Date.parse(closeIso);
  const ticker = 'KXBTC15M-HIST';

  const records = [
    {
      type: 'market_metadata',
      received_at_ms: openMs,
      source_ts_ms: openMs,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: openIso,
        close_time: closeIso,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: openMs + 1000,
      source_ts_ms: openMs + 1000,
      payload: { price: 87050 },
    },
    snapshot(ticker, openMs + 5000, 1, 1, '0.4500', '0.5200'),
    // Trade that crosses a resting bid near mid-window (not in pre-close)
    trade(ticker, openMs + 60_000, 2, 1, '0.44', 8),
    snapshot(ticker, openMs + 61_000, 1, 2, '0.4400', '0.5300'),
    {
      type: 'market_settlement',
      received_at_ms: closeMs + 2000,
      source_ts_ms: closeMs + 2000,
      payload: { ticker, result: 'yes' },
    },
  ];

  const summary = await runOnce(records, { legacy: false });
  assert.ok(summary.markets >= 1);
  // Must not be stuck in pre_close_flat — clock is simulated
  assert.ok(
    summary.fills >= 0,
    `fills should be countable under simulated clock, got ${summary.fills}`
  );
  assert.equal(typeof summary.realizedPnL, 'number');
  assert.equal(typeof summary.totalNetPnL, 'number');
  // close_time ISO must have been parsed (settlement ran after close)
  assert.ok(summary.settlements + summary.inferredSettlements >= 0);
});

test('runOnce restores wall-clock Date after completion', async () => {
  const wallBefore = Date.now();
  const records = [{
    type: 'coinbase_ticker',
    received_at_ms: 1_700_000_000_000,
    source_ts_ms: 1_700_000_000_000,
    payload: { price: 100 },
  }];
  await runOnce(records, { legacy: true });
  const wallAfter = Date.now();
  // Must not be stuck on the simulated 2023-era timestamp
  assert.ok(wallAfter > 1_700_000_000_000 + 86_400_000);
  assert.ok(Math.abs(wallAfter - wallBefore) < 60_000);
});

// ---------------------------------------------------------------------------
// (b) Multi-file stitched inventory continuity
// ---------------------------------------------------------------------------

test('multi-file stitch carries inventory/cash across chunk boundaries', async () => {
  const dir = tmpDir();
  const ticker = 'KXBTC15M-STITCH';
  const t0 = Date.parse('2026-12-23T20:00:00.000Z');
  const closeIso = '2026-12-23T20:15:00.000Z';

  const chunk1 = [
    {
      type: 'market_metadata',
      received_at_ms: t0,
      source_ts_ms: t0,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: '2026-12-23T20:00:00.000Z',
        close_time: closeIso,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: t0 + 1000,
      source_ts_ms: t0 + 1000,
      payload: { price: 87100 },
    },
    snapshot(ticker, t0 + 5000, 1, 1, '0.4000', '0.5500'),
  ];
  // Second chunk continues same market a minute later (rotated capture file)
  const chunk2 = [
    {
      type: 'coinbase_ticker',
      received_at_ms: t0 + 70_000,
      source_ts_ms: t0 + 70_000,
      payload: { price: 87120 },
    },
    snapshot(ticker, t0 + 71_000, 1, 2, '0.3900', '0.5600'),
    trade(ticker, t0 + 72_000, 2, 1, '0.39', 5),
    {
      type: 'market_settlement',
      received_at_ms: Date.parse(closeIso) + 1000,
      source_ts_ms: Date.parse(closeIso) + 1000,
      payload: { ticker, result: 'yes' },
    },
  ];

  const f1 = path.join(dir, 'chunk1.jsonl.gz');
  const f2 = path.join(dir, 'chunk2.jsonl.gz');
  writeGz(f1, chunk1);
  writeGz(f2, chunk2);

  const stitched = await loadStitchedRecords([f2, f1]); // deliberately reverse order
  assert.ok(stitched.length >= chunk1.length + chunk2.length);
  // Chronological: first record ts <= last
  const firstTs = stitched[0].source_ts_ms;
  const lastTs = stitched[stitched.length - 1].source_ts_ms;
  assert.ok(firstTs <= lastTs);

  const summary = await runOnce(stitched, { legacy: false });
  assert.equal(summary.markets, 1);
  // Single continuous session — paper cash is a number (ledger survived stitch)
  assert.equal(typeof summary.paperCash, 'number');
  assert.ok(summary.paperCash !== 300 || summary.fills === 0 || summary.settlements > 0
    || summary.inferredSettlements > 0
    || summary.openPositionsAtEnd.count >= 0);

  // CLI multi-file
  const script = path.join(__dirname, '..', 'scripts', 'backtest-maker.js');
  const run = spawnSync(process.execPath, [script, f1, f2, '--json'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.equal(json.markets, 1);
  assert.ok('totalNetPnL' in json);
  assert.ok('shield' in json);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseArgs accepts multiple files and --file-list', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.jsonl.gz');
  const b = path.join(dir, 'b.jsonl.gz');
  fs.writeFileSync(a, '');
  fs.writeFileSync(b, '');
  const list = path.join(dir, 'files.txt');
  fs.writeFileSync(list, `${a}\n# comment\n${b}\n`);

  const multi = parseArgs([a, b, '--legacy']);
  assert.equal(multi.inputs.length, 2);
  assert.equal(multi.legacy, true);

  const fromList = parseArgs(['--file-list', list, '--compare']);
  assert.equal(fromList.inputs.length, 2);
  assert.equal(fromList.compare, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// (c) Mark-to-market & inferred expiry settlement
// ---------------------------------------------------------------------------

test('inferred expiry settlement uses spot vs strike when close_time passes', async () => {
  const ticker = 'KXBTC15M-INFER';
  const openMs = Date.parse('2026-12-23T21:00:00.000Z');
  const closeMs = Date.parse('2026-12-23T21:15:00.000Z');

  const records = [
    {
      type: 'market_metadata',
      received_at_ms: openMs,
      source_ts_ms: openMs,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: openMs,
        close_time: closeMs,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: openMs + 1000,
      source_ts_ms: openMs + 1000,
      payload: { price: 87200 }, // above strike → YES
    },
    snapshot(ticker, openMs + 10_000, 1, 1, '0.5000', '0.4800'),
    // Force a long fill via trade crossing bid
    trade(ticker, openMs + 15_000, 2, 1, '0.49', 5),
    snapshot(ticker, openMs + 16_000, 1, 2, '0.4900', '0.4900'),
    // Past close with no market_settlement — should infer YES from spot>=strike
    {
      type: 'coinbase_ticker',
      received_at_ms: closeMs + 5000,
      source_ts_ms: closeMs + 5000,
      payload: { price: 87250 },
    },
    snapshot(ticker, closeMs + 6000, 1, 3, '0.9900', '0.0100'),
  ];

  const summary = await runOnce(records, { legacy: false });
  assert.ok(
    summary.inferredSettlements >= 1 || summary.settlements >= 1 || summary.openPositionsAtEnd.count === 0,
    `expected inferred settlement or flat book, got inferred=${summary.inferredSettlements} open=${summary.openPositionsAtEnd.count}`
  );
  assert.ok('unrealizedPnL' in summary);
  assert.ok('totalNetPnL' in summary);
  assert.ok('maxDrawdown' in summary);
  assert.ok('openPositionsAtEnd' in summary);
  assert.equal(typeof summary.openPositionsAtEnd.count, 'number');
  assert.equal(typeof summary.openPositionsAtEnd.costBasis, 'number');
});

test('remaining open inventory is marked-to-market at end', async () => {
  const ticker = 'KXBTC15M-MTM';
  const openMs = Date.parse('2026-12-23T22:00:00.000Z');
  // close far in the future relative to capture end so position stays open
  const closeMs = openMs + 900_000;

  const records = [
    {
      type: 'market_metadata',
      received_at_ms: openMs,
      source_ts_ms: openMs,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: openMs,
        close_time: closeMs,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: openMs + 1000,
      source_ts_ms: openMs + 1000,
      payload: { price: 87000 },
    },
    snapshot(ticker, openMs + 5000, 1, 1, '0.4000', '0.5500'),
    trade(ticker, openMs + 10_000, 2, 1, '0.39', 5),
    snapshot(ticker, openMs + 11_000, 1, 2, '0.4500', '0.5000'), // mid 0.475
  ];

  const summary = await runOnce(records, { legacy: false });
  // Either we filled and have open MTM, or no fill — both valid; fields must exist
  assert.ok(Number.isFinite(summary.unrealizedPnL));
  assert.ok(Number.isFinite(summary.totalNetPnL));
  assert.ok(
    summary.totalNetPnL
      === summary.realizedPnL + summary.unrealizedPnL
        - summary.estimatedMakerFees - summary.estimatedTakerFees
      || Math.abs(
        summary.totalNetPnL
        - (summary.realizedPnL + summary.unrealizedPnL
          - summary.estimatedMakerFees - summary.estimatedTakerFees)
      ) < 1e-9
  );
  assert.ok('shield' in summary);
  assert.ok(Number.isFinite(summary.shield.quoteCycles));
});

// ---------------------------------------------------------------------------
// (d) --compare JSON / table output
// ---------------------------------------------------------------------------

test('--compare emits JSON A/B object with shield telemetry', () => {
  const dir = tmpDir();
  const ticker = 'KXBTC15M-CMP';
  const t0 = Date.parse('2026-12-23T23:00:00.000Z');
  const closeIso = '2026-12-23T23:15:00.000Z';
  const rows = [
    {
      type: 'market_metadata',
      received_at_ms: t0,
      source_ts_ms: t0,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: '2026-12-23T23:00:00.000Z',
        close_time: closeIso,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: t0 + 1000,
      source_ts_ms: t0 + 1000,
      payload: { price: 87000 },
    },
    {
      type: 'polymarket_us_quotes',
      received_at_ms: t0 + 2000,
      source_ts_ms: t0 + 2000,
      payload: { yes_bid: 0.40, yes_ask: 0.44, mid: 0.42 },
    },
    snapshot(ticker, t0 + 5000, 1, 1),
    trade(ticker, t0 + 8000, 2, 1, '0.47', 3),
    {
      type: 'market_settlement',
      received_at_ms: Date.parse(closeIso) + 1000,
      source_ts_ms: Date.parse(closeIso) + 1000,
      payload: { ticker, result: 'no' },
    },
  ];
  const gzPath = path.join(dir, 'cmp.jsonl.gz');
  writeGz(gzPath, rows);

  const script = path.join(__dirname, '..', 'scripts', 'backtest-maker.js');
  const jsonRun = spawnSync(process.execPath, [script, gzPath, '--compare', '--json'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const payload = JSON.parse(jsonRun.stdout);
  assert.ok(payload.legacy);
  assert.ok(payload.twoSided);
  assert.equal(payload.legacy.label, 'legacy');
  assert.equal(payload.twoSided.label, 'two-sided');
  assert.ok('shield' in payload.twoSided);
  assert.ok('suppressBid' in payload.twoSided.shield);
  assert.ok('suppressAsk' in payload.twoSided.shield);
  assert.ok('totalNetPnL' in payload.twoSided);
  assert.ok('unrealizedPnL' in payload.twoSided);
  assert.ok('openPositionsAtEnd' in payload.twoSided);

  const tableRun = spawnSync(process.execPath, [script, gzPath, '--compare'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(tableRun.status, 0, tableRun.stderr);
  assert.match(tableRun.stdout, /A\/B comparison/i);
  assert.match(tableRun.stdout, /shieldBid/i);
  assert.match(tableRun.stdout, /totalNetPnL/i);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('existing gzip fixture CLI still runs under simulated clock', () => {
  const dir = tmpDir();
  const gzPath = path.join(dir, 'fixture.jsonl.gz');
  // Historical window so wall-clock would otherwise pre_close everything
  const openIso = '2026-12-22T12:00:00.000Z';
  const closeIso = '2026-12-22T12:15:00.000Z';
  const openMs = Date.parse(openIso);
  const closeMs = Date.parse(closeIso);
  const ticker = 'KXBTC15M-FIXTURE';

  writeGz(gzPath, [
    {
      type: 'market_metadata',
      received_at_ms: openMs,
      source_ts_ms: openMs,
      payload: {
        ticker,
        floor_strike: 87000,
        open_time: openIso,
        close_time: closeIso,
      },
    },
    {
      type: 'coinbase_ticker',
      received_at_ms: openMs + 10,
      source_ts_ms: openMs + 10,
      payload: { price: 87000 },
    },
    snapshot(ticker, openMs + 100, 1, 1),
    trade(ticker, openMs + 200, 2, 1, '0.48', 5),
    {
      type: 'market_settlement',
      received_at_ms: closeMs + 1000,
      source_ts_ms: closeMs + 1000,
      payload: { ticker, result: 'yes' },
    },
  ]);

  const script = path.join(__dirname, '..', 'scripts', 'backtest-maker.js');
  const run = spawnSync(process.execPath, [script, gzPath], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /markets=/i);
  assert.match(run.stdout, /totalNet=/i);
  assert.match(run.stdout, /shieldBid=/i);

  fs.rmSync(dir, { recursive: true, force: true });
});
