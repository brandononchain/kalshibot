'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createInterface } = require('readline');

function isGzipPath(filePath) {
  return /\.gz$/i.test(filePath) || /\.jsonl\.gz$/i.test(filePath);
}

function captureStem(filePath) {
  return String(filePath).replace(/\.jsonl\.gz$/i, '').replace(/\.jsonl$/i, '').replace(/\.gz$/i, '');
}

/**
 * Open a capture file as a utf8 readable stream (auto-gunzip when needed).
 */
function openCaptureReadStream(filePath) {
  const raw = fs.createReadStream(filePath);
  if (isGzipPath(filePath)) {
    return raw.pipe(zlib.createGunzip());
  }
  return raw;
}

/**
 * Create a write stream that optionally gzip-compresses line-oriented output.
 */
function openCaptureWriteStream(filePath, { gzip = false } = {}) {
  const out = fs.createWriteStream(filePath, { flags: 'wx' });
  if (!gzip) return { stream: out, gzip: false, path: filePath };
  const gzipStream = zlib.createGzip({ level: 6 });
  gzipStream.pipe(out);
  return { stream: gzipStream, fileStream: out, gzip: true, path: filePath };
}

async function readCaptureLines(filePath, onLine) {
  const input = openCaptureReadStream(filePath);
  const rl = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of rl) {
    lineNumber += 1;
    if (!line.trim()) continue;
    await onLine(line, lineNumber);
  }
  return lineNumber;
}

/**
 * Sum sizes of completed capture files in a directory and prune oldest when
 * the total exceeds maxDirMb.
 */
function pruneCaptureDir(outputDir, maxDirMb, { keepPath = null } = {}) {
  const maxBytes = Math.max(0, Number(maxDirMb) || 0) * 1024 * 1024;
  if (!(maxBytes > 0)) return { pruned: [], totalBytes: 0 };

  let entries = [];
  try {
    entries = fs.readdirSync(outputDir)
      .map((name) => {
        const full = path.join(outputDir, name);
        let stat;
        try { stat = fs.statSync(full); } catch (_) { return null; }
        if (!stat.isFile()) return null;
        if (!/\.jsonl(\.gz)?$/i.test(name)) return null;
        return { full, name, size: stat.size, mtime: stat.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => a.mtime - b.mtime);
  } catch (_) {
    return { pruned: [], totalBytes: 0 };
  }

  let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const pruned = [];
  for (const entry of entries) {
    if (totalBytes <= maxBytes) break;
    if (keepPath && path.resolve(entry.full) === path.resolve(keepPath)) continue;
    try {
      fs.unlinkSync(entry.full);
      totalBytes -= entry.size;
      pruned.push(entry.full);
    } catch (_) { /* ignore */ }
  }
  return { pruned, totalBytes };
}

/**
 * Lean derived quote: BBO + top-N levels + optional aggregate imbalance.
 * Never dumps full L2 depth (raw kalshi_ws rows already allow reconstruction).
 */
function leanDerivedQuote(quotes, { topN = 3, aggregateTop = 5 } = {}) {
  if (!quotes) return null;
  const slice = (levels, n) => (Array.isArray(levels) ? levels.slice(0, n) : []);
  const depth = quotes.depth || {};
  const yesBids = slice(depth.yesBids, Math.max(topN, aggregateTop));
  const yesAsks = slice(depth.yesAsks, Math.max(topN, aggregateTop));
  const sumQty = (levels, n) => slice(levels, n).reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  const bidDepth = sumQty(depth.yesBids, aggregateTop);
  const askDepth = sumQty(depth.yesAsks, aggregateTop);
  const imbalance = (bidDepth + askDepth) > 0
    ? (bidDepth - askDepth) / (bidDepth + askDepth)
    : 0;

  return {
    yesBid: quotes.yesBid || null,
    yesAsk: quotes.yesAsk || null,
    noBid: quotes.noBid || null,
    noAsk: quotes.noAsk || null,
    top: {
      yesBids: slice(depth.yesBids, topN),
      yesAsks: slice(depth.yesAsks, topN),
      noBids: slice(depth.noBids, topN),
      noAsks: slice(depth.noAsks, topN),
    },
    aggregate: {
      top_n: aggregateTop,
      yes_bid_qty: bidDepth,
      yes_ask_qty: askDepth,
      imbalance,
    },
  };
}

function bboKey(quotes) {
  if (!quotes) return '';
  const f = (q) => (q ? `${q.price}:${q.quantity}` : '');
  return [f(quotes.yesBid), f(quotes.yesAsk), f(quotes.noBid), f(quotes.noAsk)].join('|');
}

module.exports = {
  isGzipPath,
  captureStem,
  openCaptureReadStream,
  openCaptureWriteStream,
  readCaptureLines,
  pruneCaptureDir,
  leanDerivedQuote,
  bboKey,
};
