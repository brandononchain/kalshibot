'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
  leanDerivedQuote,
  bboKey,
  pruneCaptureDir,
  openCaptureWriteStream,
  openCaptureReadStream,
  readCaptureLines,
  captureStem,
  isGzipPath,
} = require('../lib/capture-io');
const { normalizeSnapshot, executableQuotes, bboQuotes } = require('../lib/kalshi-orderbook');

test('leanDerivedQuote never dumps full depth — only BBO + top-N + aggregate', () => {
  const book = normalizeSnapshot({
    msg: {
      market_ticker: 'M',
      yes_dollars_fp: [
        ['0.50', '10'], ['0.49', '9'], ['0.48', '8'], ['0.47', '7'],
        ['0.46', '6'], ['0.45', '5'], ['0.44', '4'],
      ],
      no_dollars_fp: [['0.48', '5'], ['0.47', '4'], ['0.46', '3']],
    },
  });
  const full = executableQuotes(book);
  assert.ok(full.depth.yesBids.length >= 7);
  const lean = leanDerivedQuote(full, { topN: 3, aggregateTop: 5 });
  assert.equal(lean.top.yesBids.length, 3);
  assert.equal(lean.yesBid.price, 0.5);
  assert.ok(lean.aggregate);
  assert.ok(!('depth' in lean));
  assert.equal(lean.top.yesBids.length, 3);
  assert.ok(full.depth.yesBids.length > lean.top.yesBids.length);
  // Lean payload must omit the full depth object
  assert.equal(JSON.stringify(lean).includes('"depth"'), false);
});

test('bboKey changes only when BBO changes', () => {
  const a = { yesBid: { price: 0.4, quantity: 1 }, yesAsk: { price: 0.5, quantity: 2 } };
  const b = { yesBid: { price: 0.4, quantity: 1 }, yesAsk: { price: 0.5, quantity: 2 } };
  const c = { yesBid: { price: 0.41, quantity: 1 }, yesAsk: { price: 0.5, quantity: 2 } };
  assert.equal(bboKey(a), bboKey(b));
  assert.notEqual(bboKey(a), bboKey(c));
});

test('bboQuotes avoids allocating full depth arrays', () => {
  const book = normalizeSnapshot({
    msg: {
      market_ticker: 'M',
      yes_dollars_fp: [['0.42', '12'], ['0.40', '4']],
      no_dollars_fp: [['0.55', '9']],
    },
  });
  const bbo = bboQuotes(book);
  assert.equal(bbo.yesBid.price, 0.42);
  assert.equal(bbo.yesAsk.price, 0.45);
  assert.equal(bbo.depth, undefined);
});

test('pruneCaptureDir removes oldest files when over CAPTURE_MAX_DIR_MB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-cap-'));
  try {
    const older = path.join(dir, 'kalshi-old.jsonl');
    const newer = path.join(dir, 'kalshi-new.jsonl');
    fs.writeFileSync(older, 'x'.repeat(2 * 1024 * 1024));
    fs.writeFileSync(newer, 'y'.repeat(2 * 1024 * 1024));
    const oldTime = Date.now() - 60_000;
    fs.utimesSync(older, new Date(oldTime), new Date(oldTime));
    // Cap at ~3 MB → should prune the older 2MB file
    const result = pruneCaptureDir(dir, 3);
    assert.ok(result.pruned.some((p) => p.endsWith('kalshi-old.jsonl')));
    assert.ok(fs.existsSync(newer));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gzip capture round-trip is readable by capture-io helpers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalshi-gz-'));
  const filePath = path.join(dir, 'sample.jsonl.gz');
  try {
    const { stream, fileStream } = openCaptureWriteStream(filePath, { gzip: true });
    stream.write(`${JSON.stringify({ type: 'ping', n: 1 })}\n`);
    stream.write(`${JSON.stringify({ type: 'ping', n: 2 })}\n`);
    await new Promise((resolve, reject) => {
      stream.end(() => {
        // Wait for underlying file stream to finish
        if (fileStream) fileStream.on('finish', resolve);
        else resolve();
      });
      stream.on('error', reject);
    });
    assert.ok(isGzipPath(filePath));
    assert.equal(captureStem(filePath), path.join(dir, 'sample'));

    const rows = [];
    await readCaptureLines(filePath, async (line) => {
      rows.push(JSON.parse(line));
    });
    assert.deepEqual(rows.map((r) => r.n), [1, 2]);

    // Also verify raw gunzip works
    const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8').trim().split('\n');
    assert.equal(raw.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
