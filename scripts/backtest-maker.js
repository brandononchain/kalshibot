#!/usr/bin/env node
'use strict';

/**
 * Offline MakerQuoter DRY_RUN replay over capture JSONL / .jsonl.gz.
 *
 * Usage:
 *   node scripts/backtest-maker.js <file1.jsonl.gz> [file2.jsonl.gz ...] [--legacy] [--compare] [--compare-fill-model] [--json]
 *   node scripts/backtest-maker.js --file-list <paths.txt> [--optimistic|--realistic] [--compare-fill-model]
 *
 *   --legacy              PR #20 long-only / bid-only-when-flat (LEGACY_LONG_ONLY)
 *   --compare             Run legacy vs two-sided A/B
 *   --compare-fill-model  Optimistic vs realistic paper-fill model A/B
 *   --optimistic          Legacy immediate fills (no queue/latency)
 *   --realistic           Queue-aware + latency + maker fees (default)
 *   --json                Emit machine-readable JSON summary (or A/B object)
 *   --file-list           Text file with one capture path per line
 *
 * Multiple files are stitched chronologically into ONE continuous MakerQuoter
 * session (inventory, cash, avg entry, shield state carry across chunks).
 * A simulated clock is driven from each record's timestamp so historical
 * replays do not trip wall-clock pre_close windows.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { openCaptureReadStream } = require('../lib/capture-io');
const { KalshiCaptureReplay } = require('../lib/kalshi-capture-replay');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');
const {
  estimateTakerFeeDollars,
} = require('../lib/kalshi-economics');
const { normalizeWsTrade } = require('../lib/kalshi-v2');
const {
  parseFillModel,
  parseCancelAheadFraction,
  classifyFillReason,
  DEFAULT_ORDER_ACK_LATENCY_MS,
  DEFAULT_CANCEL_ACK_LATENCY_MS,
  DEFAULT_CANCEL_AHEAD_FRACTION,
  DEFAULT_MAKER_FEE_MULTIPLIER,
} = require('../lib/paper-fill-sim');
const {
  fairProbUp,
  calibrateSigma,
  effectiveTau,
} = require('../lib/brti-settlement');

/** ~50% annualized BTC vol → horizon-scaled σ for windowSec */
function annualizedToHorizonSigma(annVol = 0.50, windowSec = 900) {
  return annVol * Math.sqrt(Math.max(1, windowSec) / 31_536_000);
}

/**
 * Replay-side probability model: real floor_strike BS fair (not logistic stub).
 * Sigma from spot-history returns (horizon-scaled) with 50% ann. fallback.
 * Sigma is memoized by (history.length, firstTs, lastTs, lastPrice, T) for
 * bit-identical outputs without O(N) recalibration every tick.
 */
function createReplayProbabilityModel(getSpotHistory) {
  let sigmaMemo = null; // { key, sigma }
  return {
    calculateImpliedProbability(
      spot,
      floorStrike,
      timeRemainingMs,
      totalDurationMs,
      _binanceFeed,
      observedBrtiPrints = 0,
      _anchors = {}
    ) {
      if (!(spot > 0 && floorStrike > 0)) {
        return { probUp: 0.5, rawProbUp: 0.5, remainingSigma: 0.01, sigma: 0.01 };
      }
      const T = Math.max(1, (Number(totalDurationMs) > 0 ? Number(totalDurationMs) : 900_000) / 1000);
      const tRem = Math.max(0, (Number(timeRemainingMs) || 0) / 1000);
      const history = typeof getSpotHistory === 'function' ? getSpotHistory() : [];
      const first = history[0];
      const last = history.length ? history[history.length - 1] : null;
      const memoKey = [
        history.length,
        first?.ts ?? 0,
        last?.ts ?? 0,
        last?.price ?? 0,
        T,
      ].join('|');
      let sigma;
      if (sigmaMemo && sigmaMemo.key === memoKey) {
        sigma = sigmaMemo.sigma;
      } else {
        const cutoff = (last?.ts ?? Date.now()) - T * 1000;
        const window = history.filter((h) => h.ts >= cutoff);
        const rets = [];
        for (let i = 1; i < window.length; i += 1) {
          const a = window[i - 1].price;
          const b = window[i].price;
          if (a > 0 && b > 0) rets.push(Math.log(b / a));
        }
        sigma = rets.length >= 10
          ? calibrateSigma(rets, 1e-4, T)
          : annualizedToHorizonSigma(0.50, T);
        if (!Number.isFinite(sigma) || sigma <= 0) {
          sigma = annualizedToHorizonSigma(0.50, T);
        }
        sigmaMemo = { key: memoKey, sigma };
      }
      const rawProbUp = fairProbUp({
        spot,
        floorStrike,
        sigma,
        timeRemainingSec: tRem,
        observedBrtiPrints: observedBrtiPrints || 0,
        totalDurationSec: T,
      });
      const tauEff = effectiveTau(tRem, { observedPrints: observedBrtiPrints || 0 });
      const remainingSigma = sigma * Math.sqrt(Math.max(1e-12, tauEff / T));
      return {
        probUp: rawProbUp,
        rawProbUp,
        remainingSigma,
        sigma,
        tauEff,
        move: (spot - floorStrike) / floorStrike,
      };
    },
  };
}

/** Extract Polymarket YES mid from capture payload shapes. */
function extractPolyMid(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const quotes = payload.quotes || {};
  const direct = Number(
    quotes.upMid ?? payload.mid ?? payload.upMid ?? quotes.mid
  );
  if (Number.isFinite(direct)) return direct;
  const bid = Number(quotes.upBid ?? payload.upBid ?? payload.yes_bid ?? quotes.yes_bid);
  const ask = Number(quotes.upAsk ?? payload.upAsk ?? payload.yes_ask ?? quotes.yes_ask);
  if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
  return null;
}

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

/**
 * Parse capture timestamps: epoch ms, epoch seconds, or ISO-8601 strings.
 */
function parseTimestamp(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: seconds vs milliseconds
    if (value > 0 && value < 1e12) return Math.round(value * 1000);
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && trimmed === String(asNum)) {
      return parseTimestamp(asNum, fallback);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function recordTs(record, fallback = null) {
  return parseTimestamp(record?.source_ts_ms, null)
    ?? parseTimestamp(record?.received_at_ms, null)
    ?? fallback;
}

/**
 * Patch Date.now() and zero-arg `new Date()` to a simulated clock.
 * Restores originals in finally via the returned restore().
 */
function installSimulatedClock(initialMs = 0) {
  let nowMs = Number.isFinite(initialMs) ? initialMs : 0;
  const RealDate = global.Date;
  const realNow = RealDate.now.bind(RealDate);

  function SimulatedDate(...args) {
    if (new.target) {
      if (args.length === 0) return new RealDate(nowMs);
      return new RealDate(...args);
    }
    // Date() as function
    if (args.length === 0) return new RealDate(nowMs).toString();
    return RealDate(...args);
  }
  SimulatedDate.now = () => nowMs;
  SimulatedDate.parse = RealDate.parse.bind(RealDate);
  SimulatedDate.UTC = RealDate.UTC.bind(RealDate);
  Object.setPrototypeOf(SimulatedDate, RealDate);
  SimulatedDate.prototype = RealDate.prototype;

  global.Date = SimulatedDate;

  return {
    set(ms) {
      if (Number.isFinite(ms)) nowMs = ms;
    },
    get() {
      return nowMs;
    },
    advanceTo(ms) {
      if (Number.isFinite(ms) && ms > nowMs) nowMs = ms;
      else if (Number.isFinite(ms) && nowMs === 0) nowMs = ms;
    },
    restore() {
      global.Date = RealDate;
    },
    realNow,
  };
}

function parseArgs(argv) {
  const inputs = [];
  let legacy = false;
  let compare = false;
  let compareFillModel = false;
  let json = false;
  let fileList = null;
  let flattenSec = null;
  let entryCutoffSec = null;
  let stopLossCents = null;
  let staleBookGapMs = null;
  let polyShieldThreshold = null;
  let twoSidedFlatQuoting = null;
  let asGamma = null;
  let skewCentsPerContract = null;
  let maxSkewCents = null;
  let exitUrgencySec = null;
  let baseHalfSpread = null;
  let maxInventory = null;
  let maxBookSpread = null;
  let inventoryRampDownSec = null;
  let fillModel = null;
  let orderAckLatencyMs = null;
  let cancelAckLatencyMs = null;
  let cancelAheadFraction = null;
  let makerFeeMultiplier = null;
  let momentumFilter = null;
  let momentumFilterBps = null;
  let momentumFilterMidDrift = null;
  let momentumFilterStrikePct = null;
  let momentumFilterWidenTicks = null;
  let momentumFilterMinSec = null;
  let regimeAdaptive = null;
  let regimeMinHalfSpread = null;
  let regimeMaxHalfSpread = null;
  let regimeMinMaxInventory = null;
  let regimeVolRefBps = null;
  let regimeMomentumRefBps = null;
  let shadowConfigs = null;
  let compareConfigs = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--legacy') legacy = true;
    else if (arg === '--compare') compare = true;
    else if (arg === '--compare-fill-model') compareFillModel = true;
    else if (arg === '--json') json = true;
    else if (arg === '--two-sided') twoSidedFlatQuoting = true;
    else if (arg === '--yes-only') twoSidedFlatQuoting = false;
    else if (arg === '--optimistic') fillModel = 'optimistic';
    else if (arg === '--realistic') fillModel = 'realistic';
    else if (arg === '--momentum-filter') momentumFilter = true;
    else if (arg === '--no-momentum-filter') momentumFilter = false;
    else if (arg === '--regime-adaptive') regimeAdaptive = true;
    else if (arg === '--no-regime-adaptive') regimeAdaptive = false;
    else if (arg === '--compare-configs') compareConfigs = true;
    else if (arg === '--file-list') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--file-list requires a path');
      fileList = path.resolve(value);
    } else if (arg === '--fill-model') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--fill-model requires realistic|optimistic');
      fillModel = parseFillModel(value);
    } else if (arg === '--order-ack-latency-ms') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--order-ack-latency-ms requires a number');
      orderAckLatencyMs = value;
    } else if (arg === '--cancel-ack-latency-ms') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--cancel-ack-latency-ms requires a number');
      cancelAckLatencyMs = value;
    } else if (arg === '--cancel-ahead-fraction') {
      const raw = argv[++i];
      if (raw == null || String(raw).startsWith('--')) {
        throw new Error('--cancel-ahead-fraction requires prorata|0..1');
      }
      cancelAheadFraction = parseCancelAheadFraction(raw);
    } else if (arg === '--maker-fee-multiplier') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--maker-fee-multiplier requires a number');
      makerFeeMultiplier = value;
    } else if (arg === '--flatten-sec') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--flatten-sec requires a number');
      flattenSec = value;
    } else if (arg === '--entry-cutoff-sec') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--entry-cutoff-sec requires a number');
      entryCutoffSec = value;
    } else if (arg === '--stop-loss-cents') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--stop-loss-cents requires a number');
      stopLossCents = value;
    } else if (arg === '--stale-book-gap-ms') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--stale-book-gap-ms requires a number');
      staleBookGapMs = value;
    } else if (arg === '--poly-shield-threshold') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--poly-shield-threshold requires a number');
      polyShieldThreshold = value;
    } else if (arg === '--as-gamma') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--as-gamma requires a number');
      asGamma = value;
    } else if (arg === '--skew-cents-per-contract') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--skew-cents-per-contract requires a number');
      skewCentsPerContract = value;
    } else if (arg === '--max-skew-cents') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--max-skew-cents requires a number');
      maxSkewCents = value;
    } else if (arg === '--exit-urgency-sec') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--exit-urgency-sec requires a number');
      exitUrgencySec = value;
    } else if (arg === '--base-half-spread' || arg === '--half-spread') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error(`${arg} requires a number (e.g. 0.035)`);
      baseHalfSpread = value;
    } else if (arg === '--inventory-ramp-down-sec') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--inventory-ramp-down-sec requires a number');
      inventoryRampDownSec = value;
    } else if (arg === '--max-inventory') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--max-inventory requires a number');
      maxInventory = value;
    } else if (arg === '--max-book-spread') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--max-book-spread requires a number');
      maxBookSpread = value;
    } else if (arg === '--momentum-filter-bps') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--momentum-filter-bps requires a number');
      momentumFilterBps = value;
    } else if (arg === '--momentum-filter-mid-drift') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--momentum-filter-mid-drift requires a number');
      momentumFilterMidDrift = value;
    } else if (arg === '--momentum-filter-strike-pct') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--momentum-filter-strike-pct requires a number');
      momentumFilterStrikePct = value;
    } else if (arg === '--momentum-filter-widen-ticks') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--momentum-filter-widen-ticks requires a number');
      momentumFilterWidenTicks = value;
    } else if (arg === '--momentum-filter-min-sec') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--momentum-filter-min-sec requires a number');
      momentumFilterMinSec = value;
    } else if (arg === '--regime-min-half-spread') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--regime-min-half-spread requires a number');
      regimeMinHalfSpread = value;
    } else if (arg === '--regime-max-half-spread') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--regime-max-half-spread requires a number');
      regimeMaxHalfSpread = value;
    } else if (arg === '--regime-min-max-inventory') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--regime-min-max-inventory requires a number');
      regimeMinMaxInventory = value;
    } else if (arg === '--regime-vol-ref-bps') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--regime-vol-ref-bps requires a number');
      regimeVolRefBps = value;
    } else if (arg === '--regime-momentum-ref-bps') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value)) throw new Error('--regime-momentum-ref-bps requires a number');
      regimeMomentumRefBps = value;
    } else if (arg === '--shadow-configs') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--shadow-configs requires a path');
      shadowConfigs = path.resolve(value);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      inputs.push(path.resolve(arg));
    }
  }
  if (fileList) {
    const text = fs.readFileSync(fileList, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      inputs.push(path.resolve(path.dirname(fileList), trimmed));
    }
  }
  if (!inputs.length) throw new Error('Provide at least one capture JSONL/.jsonl.gz file');
  return {
    help: false,
    inputs,
    legacy,
    compare,
    compareFillModel,
    json,
    flattenSec,
    entryCutoffSec,
    stopLossCents,
    staleBookGapMs,
    polyShieldThreshold,
    twoSidedFlatQuoting,
    asGamma,
    skewCentsPerContract,
    maxSkewCents,
    exitUrgencySec,
    baseHalfSpread,
    maxInventory,
    maxBookSpread,
    inventoryRampDownSec,
    fillModel,
    orderAckLatencyMs,
    cancelAckLatencyMs,
    cancelAheadFraction,
    makerFeeMultiplier,
    momentumFilter,
    momentumFilterBps,
    momentumFilterMidDrift,
    momentumFilterStrikePct,
    momentumFilterWidenTicks,
    momentumFilterMinSec,
    regimeAdaptive,
    regimeMinHalfSpread,
    regimeMaxHalfSpread,
    regimeMinMaxInventory,
    regimeVolRefBps,
    regimeMomentumRefBps,
    shadowConfigs,
    compareConfigs,
  };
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
      const row = JSON.parse(line);
      row.__source_file = filePath;
      records.push(row);
    } catch (_) { /* skip malformed */ }
  }
  return records;
}

/**
 * Load many small capture chunks into memory (unit tests / tiny fixtures only).
 * Avoids `all.push(...rows)` which blows the call stack on ~150k-line files.
 */
async function loadStitchedRecords(filePaths) {
  const all = [];
  for (const filePath of filePaths) {
    const rows = await loadRecords(filePath);
    for (const row of rows) all.push(row);
  }
  all.sort((a, b) => {
    const ta = recordTs(a, 0);
    const tb = recordTs(b, 0);
    if (ta !== tb) return ta - tb;
    return 0;
  });
  return all;
}

/**
 * Stream capture files line-by-line in given order (O(1) RAM).
 * Does not buffer parsed records — calls onRecord for each row.
 * Files should already be in chronological order (rotated chunks).
 */
async function streamRecords(filePaths, onRecord) {
  let count = 0;
  for (const filePath of filePaths) {
    const rl = readline.createInterface({
      input: openCaptureReadStream(filePath),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (_) {
        continue;
      }
      row.__source_file = filePath;
      count += 1;
      await onRecord(row, count);
    }
  }
  return count;
}

const MARKOUT_HORIZONS_MS = Object.freeze({
  m5: 5000,
  m15: 15000,
  m30: 30000,
  m60: 60000,
});
const MARKOUT_PENDING_MAX_AGE_MS = 90_000;

/**
 * On-the-fly 5s/15s/30s/60s markout tracker — O(pending fills) RAM.
 * Pending fills older than ~90s without a mid sample are dropped.
 */
class MarkoutTracker {
  constructor() {
    /** @type {object[]} */
    this.pending = [];
    this.samples5 = [];
    this.samples15 = [];
    this.samples30 = [];
    this.samples60 = [];
    /** @type {Map<string, {s5:number[], s15:number[], s30:number[], s60:number[]}>} */
    this.byFillType = new Map();
    /** Last mid per ticker (and a global fallback) for resolve-at-horizon */
    this.lastMidByTicker = new Map();
    this.lastMid = null;
  }

  _bucket(fillType) {
    const key = fillType || 'other';
    if (!this.byFillType.has(key)) {
      this.byFillType.set(key, { s5: [], s15: [], s30: [], s60: [] });
    }
    return this.byFillType.get(key);
  }

  onFill(fill) {
    if (!fill) return;
    if (fill.action === 'settle') return;
    if (String(fill.reason || '').includes('flatten')) return;
    if (fill.action !== 'buy' && fill.action !== 'sell') return;
    // Markouts are measured from book mid at fill (never trade print alone).
    const entryMid = fill.midAtFill;
    if (!Number.isFinite(entryMid) || !Number.isFinite(fill.ts)) return;
    const sign = (fill.action === 'buy' && fill.side === 'yes') ? 1
      : (fill.action === 'sell' || fill.side === 'no') ? -1
        : 1;
    this.pending.push({
      ts: fill.ts,
      ticker: fill.ticker,
      entryMid,
      sign,
      fillType: classifyFillReason(fill.reason),
      resolved5: false,
      resolved15: false,
      resolved30: false,
      resolved60: false,
    });
  }

  onMid(ticker, mid, ts) {
    if (!Number.isFinite(mid) || !Number.isFinite(ts)) return;
    if (ticker) this.lastMidByTicker.set(ticker, { mid, ts });
    this.lastMid = { mid, ts, ticker: ticker || null };
    this._resolve(ts);
  }

  _midFor(ticker) {
    if (ticker && this.lastMidByTicker.has(ticker)) {
      return this.lastMidByTicker.get(ticker).mid;
    }
    return this.lastMid?.mid ?? null;
  }

  _allResolved(p) {
    return p.resolved5 && p.resolved15 && p.resolved30 && p.resolved60;
  }

  _push(bucket, horizon, signed) {
    if (horizon === 5) {
      this.samples5.push(signed);
      bucket.s5.push(signed);
    } else if (horizon === 15) {
      this.samples15.push(signed);
      bucket.s15.push(signed);
    } else if (horizon === 30) {
      this.samples30.push(signed);
      bucket.s30.push(signed);
    } else if (horizon === 60) {
      this.samples60.push(signed);
      bucket.s60.push(signed);
    }
  }

  _resolve(nowTs) {
    const still = [];
    for (const p of this.pending) {
      const age = nowTs - p.ts;
      if (age > MARKOUT_PENDING_MAX_AGE_MS && this._allResolved(p)) continue;
      if (age > MARKOUT_PENDING_MAX_AGE_MS && !p.resolved60) {
        continue;
      }
      const mid = this._midFor(p.ticker);
      if (Number.isFinite(mid)) {
        const signed = p.sign * (mid - p.entryMid);
        const bucket = this._bucket(p.fillType);
        if (!p.resolved5 && nowTs >= p.ts + MARKOUT_HORIZONS_MS.m5) {
          this._push(bucket, 5, signed);
          p.resolved5 = true;
        }
        if (!p.resolved15 && nowTs >= p.ts + MARKOUT_HORIZONS_MS.m15) {
          this._push(bucket, 15, signed);
          p.resolved15 = true;
        }
        if (!p.resolved30 && nowTs >= p.ts + MARKOUT_HORIZONS_MS.m30) {
          this._push(bucket, 30, signed);
          p.resolved30 = true;
        }
        if (!p.resolved60 && nowTs >= p.ts + MARKOUT_HORIZONS_MS.m60) {
          this._push(bucket, 60, signed);
          p.resolved60 = true;
        }
      }
      if (!this._allResolved(p) && age <= MARKOUT_PENDING_MAX_AGE_MS) {
        still.push(p);
      }
    }
    this.pending = still;
  }

  flush(nowTs) {
    if (Number.isFinite(nowTs)) this._resolve(nowTs + MARKOUT_HORIZONS_MS.m60);
  }

  summary() {
    const byFillType = {};
    for (const [k, v] of this.byFillType.entries()) {
      byFillType[k] = {
        markout5s: median(v.s5),
        markout15s: median(v.s15),
        markout30s: median(v.s30),
        markout60s: median(v.s60),
        samples5: v.s5.length,
        samples15: v.s15.length,
        samples30: v.s30.length,
        samples60: v.s60.length,
      };
    }
    return {
      markout5s: median(this.samples5),
      markout15s: median(this.samples15),
      markout30s: median(this.samples30),
      markout60s: median(this.samples60),
      pending: this.pending.length,
      samples5: this.samples5.length,
      samples15: this.samples15.length,
      samples30: this.samples30.length,
      samples60: this.samples60.length,
      byFillType,
    };
  }
}

function bookMid(book) {
  const bid = book?.yesBid?.price;
  const ask = book?.yesAsk?.price;
  if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
  if (Number.isFinite(bid)) return bid;
  if (Number.isFinite(ask)) return ask;
  return null;
}

function createHarness({ legacy = false, clock = null, options = {} } = {}) {
  const books = new Map(); // ticker -> { yesBid, yesAsk }
  const markets = new Map(); // ticker -> metadata
  const polyMids = [];
  const spotHistory = []; // { ts, price } for horizon sigma
  const lastBookTs = new Map(); // ticker -> last book update ts
  const markouts = new MarkoutTracker();
  // Online max-drawdown — no equity curve array (O(1) RAM)
  let equityPeak = -Infinity;
  let maxDrawdown = 0;
  let spot = null;
  let spotTs = 0;
  let firstSpot = null;
  let leadLagDelta = 0;
  let lastPolySlug = null;
  let polySlugResets = 0;
  let inferredSettlements = 0;
  let staleGapCancels = 0;
  let polyLeadLagNonZeroCalls = 0;
  const shieldStats = {
    quoteCycles: 0,
    suppressBid: 0,
    suppressAsk: 0,
    suppressBoth: 0,
    suppressEither: 0,
  };

  const flattenSecs = Number.isFinite(options.flattenSec) ? options.flattenSec : 90;
  const entryCutoffSecs = Number.isFinite(options.entryCutoffSec) ? options.entryCutoffSec : 180;
  const inventoryStopLossCents = Number.isFinite(options.stopLossCents)
    ? options.stopLossCents
    : MakerQuoter.DEFAULT_INVENTORY_STOP_LOSS_CENTS;
  const staleBookGapMs = Number.isFinite(options.staleBookGapMs) ? options.staleBookGapMs : 2000;
  const toxicPolyDelta = Number.isFinite(options.polyShieldThreshold)
    ? Math.max(0, options.polyShieldThreshold)
    : 0.08;
  const twoSidedFlatQuoting = options.twoSidedFlatQuoting === false
    ? false
    : true;
  const asGamma = Number.isFinite(options.asGamma) ? options.asGamma : 0.1;
  const skewCentsPerContract = Number.isFinite(options.skewCentsPerContract)
    ? options.skewCentsPerContract
    : MakerQuoter.DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT;
  const maxSkewCents = Number.isFinite(options.maxSkewCents)
    ? options.maxSkewCents
    : MakerQuoter.DEFAULT_MAX_INVENTORY_SKEW_CENTS;
  const exitUrgencySec = Number.isFinite(options.exitUrgencySec)
    ? options.exitUrgencySec
    : MakerQuoter.DEFAULT_EXIT_URGENCY_START_SEC;
  const inventoryRampDownSec = Number.isFinite(options.inventoryRampDownSec)
    ? Math.max(0, options.inventoryRampDownSec)
    : MakerQuoter.DEFAULT_INVENTORY_RAMP_DOWN_SEC;
  const baseHalfSpread = Number.isFinite(options.baseHalfSpread)
    ? options.baseHalfSpread
    : (legacy ? 0.02 : 0.025);
  const maxInventory = Number.isFinite(options.maxInventory) ? options.maxInventory : 15;
  const maxBookSpread = Number.isFinite(options.maxBookSpread)
    ? options.maxBookSpread
    : MakerQuoter.DEFAULT_MAX_QUOTE_BOOK_SPREAD;
  const fillModel = parseFillModel(options.fillModel);
  const orderAckLatencyMs = Number.isFinite(options.orderAckLatencyMs)
    ? Math.max(0, options.orderAckLatencyMs)
    : DEFAULT_ORDER_ACK_LATENCY_MS;
  const cancelAckLatencyMs = Number.isFinite(options.cancelAckLatencyMs)
    ? Math.max(0, options.cancelAckLatencyMs)
    : DEFAULT_CANCEL_ACK_LATENCY_MS;
  const cancelAheadFraction = options.cancelAheadFraction == null
    ? DEFAULT_CANCEL_AHEAD_FRACTION
    : parseCancelAheadFraction(options.cancelAheadFraction);
  const makerFeeMultiplier = Number.isFinite(options.makerFeeMultiplier)
    ? Math.max(0, options.makerFeeMultiplier)
    : DEFAULT_MAKER_FEE_MULTIPLIER;
  const momentumFilter = options.momentumFilter === true;
  const momentumFilterBps = Number.isFinite(options.momentumFilterBps)
    ? Math.max(0, options.momentumFilterBps)
    : MakerQuoter.DEFAULT_MOMENTUM_FILTER_BPS;
  const momentumFilterMidDrift = Number.isFinite(options.momentumFilterMidDrift)
    ? Math.max(0, options.momentumFilterMidDrift)
    : 0.01;
  const momentumFilterStrikePct = Number.isFinite(options.momentumFilterStrikePct)
    ? Math.max(0, options.momentumFilterStrikePct)
    : 0.0015;
  const momentumFilterWidenTicks = Number.isFinite(options.momentumFilterWidenTicks)
    ? Math.max(0, Math.floor(options.momentumFilterWidenTicks))
    : 1;
  const momentumFilterMinSec = Number.isFinite(options.momentumFilterMinSec)
    ? Math.max(0, options.momentumFilterMinSec)
    : 45;
  const regimeAdaptive = options.regimeAdaptive === true;
  const regimeMinHalfSpread = Number.isFinite(options.regimeMinHalfSpread)
    ? options.regimeMinHalfSpread
    : MakerQuoter.DEFAULT_REGIME_MIN_HALF;
  const regimeMaxHalfSpread = Number.isFinite(options.regimeMaxHalfSpread)
    ? options.regimeMaxHalfSpread
    : MakerQuoter.DEFAULT_REGIME_MAX_HALF;
  const regimeMinMaxInventory = Number.isFinite(options.regimeMinMaxInventory)
    ? Math.max(1, Math.floor(options.regimeMinMaxInventory))
    : 5;
  const regimeVolRefBps = Number.isFinite(options.regimeVolRefBps)
    ? options.regimeVolRefBps
    : 8;
  const regimeMomentumRefBps = Number.isFinite(options.regimeMomentumRefBps)
    ? options.regimeMomentumRefBps
    : 10;

  const nowFn = () => (clock ? clock.get() : Date.now());

  const mq = new MakerQuoter();
  mq.dryRun = true;
  mq.paperCash = 300;
  mq.legacyLongOnly = Boolean(legacy);
  mq.twoSidedFlatQuoting = twoSidedFlatQuoting;
  mq.gamma = asGamma;
  mq.baseHalfSpread = baseHalfSpread;
  mq.delta = mq.baseHalfSpread;
  mq.maxHalfSpread = 0.06;
  mq.toxicMomentumBps = 6;
  mq.toxicPolyDelta = toxicPolyDelta;
  mq.exitProtectSecs = legacy ? 0 : 20;
  mq.exitProtectMinEdge = 0.01;
  mq.stopLossCents = 0.08;
  mq.inventoryStopLossCents = inventoryStopLossCents;
  mq.stopLossCooldownMs = 30_000;
  mq.fillsCooldownMs = legacy ? 2000 : 2500;
  mq.noNewInventorySecs = entryCutoffSecs;
  mq.flattenSecs = flattenSecs;
  mq.flattenAllowTaker = true;
  mq.bookMidWeight = 0.65;
  mq.maxFairMidDev = 0.06;
  mq.polyLeadWeight = 0;
  mq.inventorySkewCentsPerContract = Math.max(0, skewCentsPerContract);
  mq.maxInventorySkewCents = Math.max(0, maxSkewCents);
  mq.exitUrgencyStartSec = Math.max(0, exitUrgencySec);
  mq.inventoryRampDownSec = Math.max(0, inventoryRampDownSec);
  mq.maxQuoteBookSpread = Math.max(0, maxBookSpread);
  mq.staleBookGapMs = staleBookGapMs;
  mq.paperFillModel = fillModel;
  mq.orderAckLatencyMs = orderAckLatencyMs;
  mq.cancelAckLatencyMs = cancelAckLatencyMs;
  mq.cancelAheadFraction = cancelAheadFraction;
  mq.makerFeeMultiplier = makerFeeMultiplier;
  mq.momentumFilterEnabled = momentumFilter;
  mq.momentumFilterBps = momentumFilterBps;
  mq.momentumFilterMidDrift = momentumFilterMidDrift;
  mq.momentumFilterStrikePct = momentumFilterStrikePct;
  mq.momentumFilterWidenTicks = momentumFilterWidenTicks;
  mq.momentumFilterMinSec = momentumFilterMinSec;
  mq.regimeAdaptiveEnabled = regimeAdaptive;
  mq.regimeMinHalfSpread = regimeMinHalfSpread;
  mq.regimeMaxHalfSpread = regimeMaxHalfSpread;
  mq.regimeMinMaxInventory = regimeMinMaxInventory;
  mq.regimeVolRefBps = regimeVolRefBps;
  mq.regimeMomentumRefBps = regimeMomentumRefBps;
  mq.summaryLogMs = 1e12; // silence summary spam in replay
  // Prevent the first _maybeSummaryLog (lastSummaryAt=0) from printing to stdout
  // and corrupting --json output.
  mq.metrics.lastSummaryAt = Number.MAX_SAFE_INTEGER;
  mq.metrics.lastChangeAt = 0;

  const fillEvents = [];
  // Singleton probability model per harness (avoids recreating + sigma cache reset)
  const replayProbModel = createReplayProbabilityModel(() => spotHistory);

  mq.context = {
    config: {
      MAX_POSITION_SIZE: maxInventory,
      MAX_NET_INVENTORY: 45,
      NO_NEW_INVENTORY_SECS: entryCutoffSecs,
      NEW_ENTRY_CUTOFF_SEC: entryCutoffSecs,
      FLATTEN_SECS: flattenSecs,
      PRE_CLOSE_FLATTEN_SEC: flattenSecs,
      FLATTEN_ALLOW_TAKER: true,
      AS_GAMMA: asGamma,
      BASE_HALF_SPREAD: mq.baseHalfSpread,
      AS_DELTA: mq.baseHalfSpread,
      MAX_HALF_SPREAD: 0.06,
      TOXIC_MOMENTUM_BPS: mq.toxicMomentumBps,
      TOXIC_POLY_DELTA: mq.toxicPolyDelta,
      EXIT_PROTECT_SECS: mq.exitProtectSecs,
      EXIT_PROTECT_MIN_EDGE: 0.01,
      STOP_LOSS_CENTS: 0.08,
      INVENTORY_STOP_LOSS_CENTS: inventoryStopLossCents,
      STOP_LOSS_COOLDOWN_MS: 30_000,
      STALE_BOOK_GAP_MS: staleBookGapMs,
      INVENTORY_SKEW_CENTS_PER_CONTRACT: mq.inventorySkewCentsPerContract,
      MAX_INVENTORY_SKEW_CENTS: mq.maxInventorySkewCents,
      EXIT_URGENCY_START_SEC: mq.exitUrgencyStartSec,
      INVENTORY_RAMP_DOWN_SEC: mq.inventoryRampDownSec,
      MAX_QUOTE_BOOK_SPREAD: mq.maxQuoteBookSpread,
      POST_FILL_COOLDOWN_MS: mq.fillsCooldownMs,
      PAPER_SUMMARY_LOG_MS: 1e12,
      KALSHI_TAKER_FEE_RATE: 0.07,
      LEGACY_LONG_ONLY: legacy,
      TWO_SIDED_FLAT_QUOTING: twoSidedFlatQuoting,
      PAPER_STARTING_CASH: 300,
      BOOK_MID_WEIGHT: 0.65,
      MAX_FAIR_MID_DEV: 0.06,
      POLY_LEAD_WEIGHT: 0,
      SLOT_DURATION: 900,
      SIGMA_FLOOR: 1e-4,
      PAPER_FILL_MODEL: fillModel,
      ORDER_ACK_LATENCY_MS: orderAckLatencyMs,
      CANCEL_ACK_LATENCY_MS: cancelAckLatencyMs,
      CANCEL_AHEAD_FRACTION: cancelAheadFraction,
      KALSHI_MAKER_FEE_MULTIPLIER: makerFeeMultiplier,
      MOMENTUM_FILTER: momentumFilter,
      MOMENTUM_FILTER_BPS: momentumFilterBps,
      MOMENTUM_FILTER_MID_DRIFT: momentumFilterMidDrift,
      MOMENTUM_FILTER_STRIKE_PCT: momentumFilterStrikePct,
      MOMENTUM_FILTER_WIDEN_TICKS: momentumFilterWidenTicks,
      MOMENTUM_FILTER_MIN_SEC: momentumFilterMinSec,
      REGIME_ADAPTIVE: regimeAdaptive,
      REGIME_MIN_HALF_SPREAD: regimeMinHalfSpread,
      REGIME_MAX_HALF_SPREAD: regimeMaxHalfSpread,
      REGIME_MIN_MAX_INVENTORY: regimeMinMaxInventory,
      REGIME_VOL_REF_BPS: regimeVolRefBps,
      REGIME_MOMENTUM_REF_BPS: regimeMomentumRefBps,
    },
    registry: {
      get: (name) => {
        if (name === 'state-manager') {
          return {
            botState: {
              logTrade: () => {},
              openPositions: [],
              get activeMarkets() {
                const now = nowFn();
                return [...markets.values()]
                  .filter((m) => {
                    if (!Number.isFinite(m.closeTime)) return true;
                    // Keep market active until a bit after close so flatten/settle can run
                    return m.closeTime > now - 120_000;
                  })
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
          return replayProbModel;
        }
        if (name === 'binance-price-feed') {
          return {
            getFeed: () => ({
              // Horizon-scaled σ (~50% ann.) matching ProbabilityModel contract
              getRecentVolatility: (windowSec = 900) => annualizedToHorizonSigma(0.50, windowSec),
              // Lazy getter — avoid O(N) map() on every getFeed() call
              get priceHistory() {
                return spotHistory.map((h) => ({
                  price: h.price,
                  timestamp: h.ts,
                  ts: h.ts,
                }));
              },
            }),
          };
        }
        if (name === 'polymarket-price-feed') {
          return {
            getArbStatus: () => {
              if (Math.abs(leadLagDelta) > 1e-12) polyLeadLagNonZeroCalls += 1;
              return {
                leadLagDelta,
                alignedWindow: false,
                arbSpread: null,
              };
            },
            getStatus: () => {
              if (Math.abs(leadLagDelta) > 1e-12) polyLeadLagNonZeroCalls += 1;
              return { leadLagDelta, alignedWindow: false, arbSpread: null };
            },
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

  const origEmit = mq._emitFill.bind(mq);
  mq._emitFill = (args) => {
    const fill = origEmit(args);
    if (fill) {
      const row = {
        ...fill,
        ts: fill.filledAt || nowFn(),
        midAtFill: fill.markMid ?? null,
      };
      fillEvents.push(row);
      markouts.onFill(row);
    }
    return fill;
  };

  function recordShield(result) {
    if (!result || result.quoted !== true) return;
    shieldStats.quoteCycles += 1;
    const shield = result.shield || result.quotes?.shield;
    if (!shield) return;
    const bid = Boolean(shield.suppressBid);
    const ask = Boolean(shield.suppressAsk);
    if (bid && ask) shieldStats.suppressBoth += 1;
    if (bid) shieldStats.suppressBid += 1;
    if (ask) shieldStats.suppressAsk += 1;
    if (bid || ask) shieldStats.suppressEither += 1;
  }

  function markEquity(ts = nowFn()) {
    let unrealized = 0;
    for (const [ticker, inv] of mq.inventory.entries()) {
      if (!inv || inv.qty === 0) continue;
      const mid = bookMid(books.get(ticker));
      if (!Number.isFinite(mid) || !Number.isFinite(inv.avgEntry)) continue;
      unrealized += (mid - inv.avgEntry) * inv.qty;
    }
    const equity = mq.paperCash + unrealized;
    if (Number.isFinite(equity)) {
      equityPeak = Math.max(equityPeak, equity);
      maxDrawdown = Math.min(maxDrawdown, equity - equityPeak);
    }
    // Resolve pending markouts as time advances
    markouts._resolve(ts);
    return { ts, equity, unrealized, maxDrawdown };
  }

  /**
   * Infer settlement from last spot vs strike when close_time passed with no result.
   * Falls back to realizing mark-to-mid when spot/strike unavailable.
   */
  function inferSettle(ticker, m, ts = nowFn()) {
    const inv = mq._inv(ticker);
    if (!inv || inv.qty === 0) return null;
    if (m.result === 'yes' || m.result === 'no') return null;
    if (!(Number.isFinite(m.closeTime) && m.closeTime <= ts)) return null;

    if (Number.isFinite(spot) && Number.isFinite(m.floorStrike)) {
      const result = spot >= m.floorStrike ? 'yes' : 'no';
      const settlementPrice = result === 'yes' ? 1 : 0;
      const out = mq.settlePaper({ ticker, settlementPrice, result });
      if (out.settled && out.qty !== 0) {
        inferredSettlements += 1;
        m.result = result;
        m.inferredSettlement = { method: 'spot_vs_strike', settlementPrice, result, ts };
        fillEvents.push({
          mode: 'DRY_RUN',
          ticker,
          side: out.qty > 0 ? 'yes' : 'no',
          action: 'settle',
          price: settlementPrice,
          size: Math.abs(out.qty),
          pnl: out.pnl,
          reason: 'inferred_expiry_spot_vs_strike',
          ts,
          midAtFill: settlementPrice,
        });
        // Settlements do not feed markout tracker
        return out;
      }
      return null;
    }

    // No spot/strike: realize at last book mid (soft mark, labeled inferred).
    // Long YES: credit mid; short YES / long NO: credit (1 - mid) (sell NO).
    const mid = bookMid(books.get(ticker));
    if (!Number.isFinite(mid) || !Number.isFinite(inv.avgEntry)) return null;
    const qty = inv.qty;
    const absQ = Math.abs(qty);
    const pnl = (mid - inv.avgEntry) * qty;
    inv.realizedPnL += pnl;
    mq.metrics.realizedPnL += pnl;
    if (qty > 0) {
      mq.paperCash += mid * absQ;
      inv.cash += mid * absQ;
    } else {
      mq.paperCash += (1 - mid) * absQ;
      inv.cash += (1 - mid) * absQ;
    }
    inv.qty = 0;
    inv.avgEntry = 0;
    inv.openedAt = null;
    mq.activeQuotes.delete(ticker);
    inferredSettlements += 1;
    m.inferredSettlement = { method: 'last_mid', settlementPrice: mid, result: null, ts };
    const out = { settled: true, pnl, qty, settlementPrice: mid, reason: 'inferred_expiry_last_mid' };
    fillEvents.push({
      mode: 'DRY_RUN',
      ticker,
      side: qty > 0 ? 'yes' : 'no',
      action: 'settle',
      price: mid,
      size: absQ,
      pnl,
      reason: 'inferred_expiry_last_mid',
      ts,
      midAtFill: mid,
    });
    return out;
  }

  async function maybeFlattenExpiring(ts = nowFn()) {
    for (const [ticker, m] of markets.entries()) {
      const inv = mq._inv(ticker);
      if (!inv || inv.qty === 0) continue;
      if (!Number.isFinite(m.closeTime)) continue;
      const secs = (m.closeTime - ts) / 1000;
      if (secs > mq.flattenSecs) continue;
      const book = books.get(ticker);
      await mq._flattenPaperInventory(ticker, {
        bestBid: book?.yesBid?.price,
        bestAsk: book?.yesAsk?.price,
        reason: 'pre_close_flatten',
      });
    }
  }

  function maybeInferExpired(ts = nowFn()) {
    for (const [ticker, m] of markets.entries()) {
      inferSettle(ticker, m, ts);
    }
  }

  return {
    mq,
    books,
    markets,
    polyMids,
    fillEvents,
    markouts,
    shieldStats,
    lastBookTs,
    staleBookGapMs,
    get inferredSettlements() { return inferredSettlements; },
    get maxDrawdown() { return maxDrawdown; },
    get staleGapCancels() { return staleGapCancels; },
    get polyLeadLagNonZeroCalls() { return polyLeadLagNonZeroCalls; },
    get polySlugResets() { return polySlugResets; },
    get lastPolySlug() { return lastPolySlug; },
    bumpStaleGapCancel() { staleGapCancels += 1; },
    recordShield,
    markEquity,
    maybeFlattenExpiring,
    maybeInferExpired,
    inferSettle,
    setSpot(price, ts) {
      if (!(price > 0)) return;
      spot = price;
      spotTs = ts || nowFn();
      if (firstSpot == null) firstSpot = price;
      spotHistory.push({ ts: spotTs, price });
      // Bound history (~2h of 1Hz ticks) for O(1)-ish RAM
      const cutoff = spotTs - 7_200_000;
      while (spotHistory.length > 2 && spotHistory[0].ts < cutoff) spotHistory.shift();
      mq.onCoinbaseTick({ price, ts: spotTs });
    },
    getFirstSpot: () => firstSpot,
    setPolyMid(mid, ts, slug = null) {
      if (!Number.isFinite(mid)) return;
      const t = ts || nowFn();
      const s = slug || null;
      // 5m CPC slug rollover: clear history so Δmid never jumps ~50¢ across windows
      if (s && lastPolySlug && s !== lastPolySlug) {
        polyMids.length = 0;
        leadLagDelta = 0;
        polySlugResets += 1;
      }
      if (s) lastPolySlug = s;
      polyMids.push({ ts: t, mid, slug: s });
      while (polyMids.length > 2 && polyMids[0].ts < t - 10_000) polyMids.shift();
      if (polyMids.length < 2) {
        leadLagDelta = 0;
        return;
      }
      const earlier = polyMids.find((p) => p.ts <= t - 3000) || polyMids[0];
      leadLagDelta = mid - earlier.mid;
    },
    recordMid(ticker, book, ts) {
      const mid = bookMid(book);
      if (!Number.isFinite(mid)) return;
      markouts.onMid(ticker, mid, ts || nowFn());
    },
    getSpot: () => spot,
    getSpotTs: () => spotTs,
    nowFn,
  };
}

function openPositionsSnapshot(harness) {
  const positions = [];
  let costBasis = 0;
  for (const [ticker, inv] of harness.mq.inventory.entries()) {
    if (!inv || inv.qty === 0) continue;
    const mid = bookMid(harness.books.get(ticker));
    const unrealized = Number.isFinite(mid)
      ? (mid - inv.avgEntry) * inv.qty
      : null;
    const basis = Math.abs(inv.qty) * (
      inv.qty > 0 ? inv.avgEntry : (1 - inv.avgEntry)
    );
    costBasis += basis;
    positions.push({
      ticker,
      qty: inv.qty,
      avgEntry: inv.avgEntry,
      mid: mid ?? null,
      unrealized,
      costBasis: basis,
      closeTime: inv.closeTime ?? harness.markets.get(ticker)?.closeTime ?? null,
    });
  }
  return { count: positions.length, costBasis, positions };
}

function summarize(harness, label) {
  const { mq, fillEvents, markets, shieldStats } = harness;
  const status = mq.getPaperStatus();
  const trades = fillEvents.filter((f) => f.action === 'buy' || f.action === 'sell');
  const settlements = fillEvents.filter((f) => f.action === 'settle');
  const flattens = fillEvents.filter((f) => String(f.reason || '').includes('flatten'));
  const stopLosses = fillEvents.filter(
    (f) => String(f.reason || '') === 'inventory_stop_loss'
  );
  const inferred = fillEvents.filter((f) => String(f.reason || '').startsWith('inferred_expiry'));

  const holds = [];
  const wins = [];
  const losses = [];
  const flats = [];
  // Fees are already netted into realizedPnL / fill.pnl via _recordVirtualFill.
  // Report maker vs taker lines separately (never lump flatten taker into maker).
  let makerFees = 0;
  let takerFees = 0;
  const pnlByFillType = {
    trade_cross_at_price: { count: 0, pnl: 0, fees: 0 },
    trade_cross_through: { count: 0, pnl: 0, fees: 0 },
    bbo_cross: { count: 0, pnl: 0, fees: 0 },
    flatten: { count: 0, pnl: 0, fees: 0 },
    expiry: { count: 0, pnl: 0, fees: 0 },
    other: { count: 0, pnl: 0, fees: 0 },
  };

  for (const f of fillEvents) {
    if (f.action !== 'buy' && f.action !== 'sell' && f.action !== 'settle') continue;
    const bucket = classifyFillReason(f.reason);
    if (!pnlByFillType[bucket]) pnlByFillType[bucket] = { count: 0, pnl: 0, fees: 0 };
    pnlByFillType[bucket].count += 1;
    pnlByFillType[bucket].pnl += Number(f.pnl) || 0;
    pnlByFillType[bucket].fees += Number(f.fee) || 0;

    const fee = Number(f.fee);
    if (!(Number.isFinite(fee) && fee > 0)) continue;
    if (bucket === 'flatten') {
      takerFees += fee;
    } else if (
      bucket === 'trade_cross_at_price'
      || bucket === 'trade_cross_through'
      || bucket === 'bbo_cross'
    ) {
      makerFees += fee;
    }
  }

  // Informational fallback for unstamped flatten fees (already in PnL).
  for (const f of flattens) {
    if (Number.isFinite(f.fee) && f.fee > 0) continue;
    const est = estimateTakerFeeDollars(f.price, Math.abs(f.size), 0.07, 1);
    if (Number.isFinite(est) && est > 0) takerFees += est;
  }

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
          holds.push((f.ts - openTs) / 1000);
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

  // Final mark-to-market on remaining open inventory
  let unrealizedPnL = 0;
  for (const [ticker, inv] of mq.inventory.entries()) {
    if (!inv || inv.qty === 0) continue;
    const mid = bookMid(harness.books.get(ticker));
    if (!Number.isFinite(mid)) continue;
    unrealizedPnL += (mid - inv.avgEntry) * inv.qty;
  }
  harness.markEquity();

  const realizedPnL = status.realizedPnL;
  // Maker + taker fees are already deducted inside realizedPnL / fill.pnl —
  // do not subtract estimatedMakerFees / estimatedTakerFees again.
  const totalNetPnL = realizedPnL + unrealizedPnL;
  const openPositions = openPositionsSnapshot(harness);
  harness.markouts.flush(harness.nowFn());
  const marks = harness.markouts.summary();

  const flattenPnl = flattens.reduce((s, f) => s + (Number(f.pnl) || 0), 0);
  const stopLossPnl = stopLosses.reduce((s, f) => s + (Number(f.pnl) || 0), 0);
  const settlementPnl = settlements.reduce((s, f) => s + (Number(f.pnl) || 0), 0);
  const conservation = harness.mq.checkCashConservation();
  return {
    label,
    fillModel: mq.paperFillModel || 'realistic',
    orderAckLatencyMs: mq.orderAckLatencyMs,
    cancelAckLatencyMs: mq.cancelAckLatencyMs,
    makerFeeMultiplier: mq.makerFeeMultiplier,
    markets: markets.size,
    fills: trades.length,
    settlements: settlements.length,
    settlementPnl,
    inferredSettlements: harness.inferredSettlements || inferred.length,
    flattenCount: flattens.length,
    flattenPnl,
    stopLossCount: stopLosses.length,
    stopLossPnl,
    staleGapCancels: harness.staleGapCancels || 0,
    polyLeadLagNonZeroCalls: harness.polyLeadLagNonZeroCalls || 0,
    polySlugResets: harness.polySlugResets || 0,
    toxicPolyDelta: mq.toxicPolyDelta,
    twoSidedFlatQuoting: mq.twoSidedFlatQuoting !== false,
    polyLeadWeight: mq.polyLeadWeight,
    inventoryStopLossCents: mq.inventoryStopLossCents,
    wins: wins.length,
    losses: losses.length,
    flats: flats.length,
    medianHoldSec: median(holds),
    realizedPnL,
    unrealizedPnL,
    estimatedMakerFees: makerFees,
    estimatedTakerFees: takerFees,
    totalNetPnL,
    paperCash: status.paperCash,
    openCostBasis: status.openCostBasis,
    cashConservationOk: conservation.ok,
    cashConservationDrift: conservation.drift,
    openPositionsAtEnd: openPositions,
    maxDrawdown: harness.maxDrawdown,
    markout5s: marks.markout5s,
    markout15s: marks.markout15s,
    markout30s: marks.markout30s,
    markout60s: marks.markout60s,
    markoutByFillType: marks.byFillType || {},
    markoutSamples: {
      s5: marks.samples5,
      s15: marks.samples15,
      s30: marks.samples30,
      s60: marks.samples60,
    },
    pnlByFillType,
    netInventory: status.netInventory,
    virtualFills: status.virtualFills,
    shield: { ...shieldStats },
    momentumFilter: Boolean(mq.momentumFilterEnabled),
    regimeAdaptive: Boolean(mq.regimeAdaptiveEnabled),
    /**
     * Session totals can have realistic fills > optimistic even when the
     * per-event contract cap holds. Root cause: path divergence (inventory
     * caps, post-fill cooldown, cancel-ack ghosts, latency eligibility) —
     * not a per-event sizing bug. See docs/kalshi-paper-fill-model.md.
     */
    fillCountNote:
      'Session fill totals may diverge across models due to path dependence; '
      + 'per-event realistic contracts ≤ optimistic (BBO-through capped).',
  };
}

function printSummary(s) {
  const fmt = (n, d = 4) => (Number.isFinite(n) ? Number(n).toFixed(d) : 'n/a');
  console.log(
    `[backtest-maker] mode=${s.label}`
    + ` fillModel=${s.fillModel || 'realistic'}`
    + ` markets=${s.markets}`
    + ` fills=${s.fills}`
    + ` wins=${s.wins} losses=${s.losses} flats=${s.flats}`
    + ` medianHold=${fmt(s.medianHoldSec, 2)}s`
    + ` realized=$${fmt(s.realizedPnL)}`
    + ` unrealized=$${fmt(s.unrealizedPnL)}`
    + ` totalNet=$${fmt(s.totalNetPnL)}`
    + ` makerFees=$${fmt(s.estimatedMakerFees)}`
    + ` takerFees=$${fmt(s.estimatedTakerFees)}`
    + ` maxDD=$${fmt(s.maxDrawdown)}`
    + ` openPos=${s.openPositionsAtEnd?.count ?? 0}`
    + ` inferredSettles=${s.inferredSettlements ?? 0}`
    + ` flattens=${s.flattenCount ?? 0}`
    + ` flattenPnl=$${fmt(s.flattenPnl)}`
    + ` markout5s=${fmt(s.markout5s)}`
    + ` markout30s=${fmt(s.markout30s)}`
    + ` markout60s=${fmt(s.markout60s)}`
    + ` shieldBid=${s.shield?.suppressBid ?? 0}`
    + ` shieldAsk=${s.shield?.suppressAsk ?? 0}`
    + ` shieldBoth=${s.shield?.suppressBoth ?? 0}`
    + ` quoteCycles=${s.shield?.quoteCycles ?? 0}`
  );
  if (s.pnlByFillType) {
    const parts = Object.entries(s.pnlByFillType)
      .filter(([, v]) => v.count > 0)
      .map(([k, v]) => `${k}:${v.count}/$${fmt(v.pnl)}`);
    if (parts.length) console.log(`[backtest-maker] fillTypes ${parts.join(' ')}`);
  }
  if (s.markoutByFillType && Object.keys(s.markoutByFillType).length) {
    const parts = Object.entries(s.markoutByFillType)
      .map(([k, v]) => `${k}:5s=${fmt(v.markout5s)}/30s=${fmt(v.markout30s)}`);
    if (parts.length) console.log(`[backtest-maker] markoutsByType ${parts.join(' ')}`);
  }
}

function printCompareTable(a, b) {
  const rows = [
    ['metric', a.label, b.label, 'delta'],
    ['fillModel', a.fillModel, b.fillModel, ''],
    ['markets', a.markets, b.markets, b.markets - a.markets],
    ['fills', a.fills, b.fills, b.fills - a.fills],
    ['wins', a.wins, b.wins, b.wins - a.wins],
    ['losses', a.losses, b.losses, b.losses - a.losses],
    ['flats', a.flats, b.flats, b.flats - a.flats],
    ['realizedPnL', a.realizedPnL, b.realizedPnL, b.realizedPnL - a.realizedPnL],
    ['unrealizedPnL', a.unrealizedPnL, b.unrealizedPnL, b.unrealizedPnL - a.unrealizedPnL],
    ['totalNetPnL', a.totalNetPnL, b.totalNetPnL, b.totalNetPnL - a.totalNetPnL],
    ['estimatedMakerFees', a.estimatedMakerFees, b.estimatedMakerFees,
      b.estimatedMakerFees - a.estimatedMakerFees],
    ['maxDrawdown', a.maxDrawdown, b.maxDrawdown, b.maxDrawdown - a.maxDrawdown],
    ['markout5s', a.markout5s, b.markout5s,
      (Number(b.markout5s) || 0) - (Number(a.markout5s) || 0)],
    ['markout30s', a.markout30s, b.markout30s,
      (Number(b.markout30s) || 0) - (Number(a.markout30s) || 0)],
    ['markout60s', a.markout60s, b.markout60s,
      (Number(b.markout60s) || 0) - (Number(a.markout60s) || 0)],
    ['inferredSettlements', a.inferredSettlements, b.inferredSettlements,
      b.inferredSettlements - a.inferredSettlements],
    ['shieldBid', a.shield?.suppressBid ?? 0, b.shield?.suppressBid ?? 0,
      (b.shield?.suppressBid ?? 0) - (a.shield?.suppressBid ?? 0)],
    ['shieldAsk', a.shield?.suppressAsk ?? 0, b.shield?.suppressAsk ?? 0,
      (b.shield?.suppressAsk ?? 0) - (a.shield?.suppressAsk ?? 0)],
    ['shieldEither', a.shield?.suppressEither ?? 0, b.shield?.suppressEither ?? 0,
      (b.shield?.suppressEither ?? 0) - (a.shield?.suppressEither ?? 0)],
  ];
  console.log('[backtest-maker] A/B comparison:');
  for (const row of rows) {
    console.log(`  ${row.map((c) => (typeof c === 'number' ? Number(c).toFixed(4) : c)).join('\t')}`);
  }
}

function extractFloorStrike(payload) {
  const candidates = [
    payload?.floor_strike,
    payload?.floorStrike,
    payload?.settlement_reference?.price,
    payload?.settlementReference?.price,
    payload?.strike_price,
    payload?.strikePrice,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function upsertMarket(harness, payload, ts) {
  const ticker = payload.ticker;
  if (!ticker) return null;
  const existing = harness.markets.get(ticker) || { ticker, result: null };
  const openTime = parseTimestamp(
    payload.open_time ?? payload.openTime,
    existing.openTime ?? (ts - 300_000)
  );
  const closeTime = parseTimestamp(
    payload.close_time ?? payload.closeTime,
    existing.closeTime ?? (ts + 900_000)
  );
  existing.openTime = openTime;
  existing.closeTime = closeTime;
  const floorStrike = extractFloorStrike(payload);
  if (Number.isFinite(floorStrike)) {
    existing.floorStrike = floorStrike;
  } else if (!Number.isFinite(existing.floorStrike)) {
    // Prefer first observed spot (near open), NEVER mid-window spot (pins pFair≈0.5)
    const openRef = harness.getFirstSpot?.() ?? null;
    if (Number.isFinite(openRef) && openRef > 0) existing.floorStrike = openRef;
  }
  harness.markets.set(ticker, existing);
  harness.mq._touchCloseTime(ticker, closeTime);
  return existing;
}

async function processRecord(harness, replay, record, clock) {
  const ts = recordTs(record, clock.get());
  clock.advanceTo(ts);
  const type = record.type;
  const payload = record.payload || {};

  if (type === 'market_metadata' && payload.ticker) {
    upsertMarket(harness, payload, ts);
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
    if (!(harness.getSpot() > 0) && mid > 0) harness.setSpot(mid, ts);
  }

  if (type === 'polymarket_us_quotes') {
    const mid = extractPolyMid(payload);
    const slug = payload.slug || payload.quotes?.slug || null;
    if (Number.isFinite(mid)) harness.setPolyMid(mid, ts, slug);
  }

  harness.maybeInferExpired(ts);

  const fromSnapshot = type === 'orderbook_snapshot'
    || (type === 'kalshi_ws' && payload?.type === 'orderbook_snapshot');
  const fromGapEvent = type === 'sequence_gap';

  const outputs = replay.consume(record);

  // Cancel resting quotes on sequence/book invalidation diagnostics
  for (const out of outputs) {
    if (out.type !== 'replay_diagnostic') continue;
    const tickers = [];
    if (out.ticker) tickers.push(out.ticker);
    if (Array.isArray(out.invalidated_tickers)) {
      for (const t of out.invalidated_tickers) {
        if (t && !tickers.includes(t)) tickers.push(t);
      }
    }
    for (const t of tickers) {
      if (harness.mq.invalidateRestingQuotes(t, out.kind || 'sequence_gap')) {
        harness.bumpStaleGapCancel();
      }
    }
  }

  for (const out of outputs) {
    if (out.type !== 'replay_quote' || !out.quotes || !out.ticker) continue;
    const prevTs = harness.lastBookTs.get(out.ticker);
    const gapMs = prevTs != null ? (ts - prevTs) : 0;
    const gapStale = prevTs != null && gapMs > harness.staleBookGapMs;
    // Invalidate resting paper quotes BEFORE fill matching on snapshot / gap
    if (fromSnapshot || fromGapEvent || gapStale) {
      if (harness.mq.invalidateRestingQuotes(
        out.ticker,
        fromSnapshot ? 'orderbook_snapshot' : (fromGapEvent ? 'sequence_gap' : 'stale_book_gap')
      )) {
        harness.bumpStaleGapCancel();
      }
    }
    harness.lastBookTs.set(out.ticker, ts);
    harness.books.set(out.ticker, {
      yesBid: out.quotes.yesBid || null,
      yesAsk: out.quotes.yesAsk || null,
    });
    harness.recordMid(out.ticker, out.quotes, ts);
    if (!harness.markets.has(out.ticker)) {
      const strike = harness.getFirstSpot?.() || extractFloorStrike(payload) || null;
      upsertMarket(harness, {
        ticker: out.ticker,
        floor_strike: strike,
        open_time: ts - 300_000,
        close_time: ts + 600_000,
      }, ts);
    }
    harness.mq.onBookUpdate({ ticker: out.ticker, quotes: out.quotes });
    const quoted = await harness.mq.quoteMarket({ ticker: out.ticker });
    harness.recordShield(quoted);
    harness.markEquity(ts);
  }

  // Flatten AFTER books update so BBO is available for taker cross
  await harness.maybeFlattenExpiring(ts);

  if (type === 'kalshi_ws' && payload?.type === 'trade') {
    const msg = payload.msg || {};
    // Live captures use yes_price_dollars + count_fp; legacy fixtures use price + count.
    const trade = normalizeWsTrade(msg);
    if (trade) {
      harness.mq.onTrade(trade);
      const quoted = await harness.mq.quoteMarket({ ticker: trade.ticker });
      harness.recordShield(quoted);
      harness.markEquity(ts);
    }
  }
}

async function finalizeHarness(harness, clock) {
  const endTs = clock.get();
  await harness.maybeFlattenExpiring(endTs);
  harness.maybeInferExpired(endTs);
  for (const [ticker, m] of harness.markets.entries()) {
    if ((m.result === 'yes' || m.result === 'no') && harness.mq._inv(ticker).qty !== 0) {
      harness.mq.settlePaper({
        ticker,
        settlementPrice: m.result === 'yes' ? 1 : 0,
        result: m.result,
      });
    }
  }
  harness.markEquity(endTs);
  harness.markouts.flush(endTs);
}

/**
 * Run a backtest either from an in-memory records array (unit tests) or by
 * streaming filePaths line-by-line (production multi-file — O(1) RAM).
 *
 * @param {{ records?: object[], filePaths?: string[], legacy?: boolean, options?: object }} opts
 */
async function runBacktest({
  records = null, filePaths = null, legacy = false, options = {},
} = {}) {
  // Start at 0; first record with a timestamp sets the clock via advanceTo
  const clock = installSimulatedClock(0);
  try {
    const harness = createHarness({ legacy, clock, options });
    const replay = new KalshiCaptureReplay();
    let seen = 0;

    if (Array.isArray(records)) {
      for (const record of records) {
        await processRecord(harness, replay, record, clock);
        seen += 1;
      }
    } else if (filePaths && filePaths.length) {
      seen = await streamRecords(filePaths, async (record) => {
        await processRecord(harness, replay, record, clock);
      });
    } else {
      throw new Error('runBacktest requires records[] or filePaths[]');
    }

    if (!seen) {
      return summarize(harness, legacy ? 'legacy' : 'two-sided');
    }

    await finalizeHarness(harness, clock);
    return summarize(harness, legacy ? 'legacy' : 'two-sided');
  } finally {
    clock.restore();
  }
}

/** @deprecated Prefer runBacktest({ records, legacy }) — kept for existing tests */
async function runOnce(records, { legacy = false, options = {} } = {}) {
  return runBacktest({ records, legacy, options });
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(
      'Usage: node scripts/backtest-maker.js <file1.jsonl.gz> [file2...] '
      + '[--file-list paths.txt] [--legacy] [--compare] [--json] '
      + '[--flatten-sec N] [--entry-cutoff-sec N] [--stop-loss-cents N] '
      + '[--skew-cents-per-contract N] [--exit-urgency-sec N] ...'
    );
    process.exit(2);
  }
  if (args.help) {
    console.log(
      'Usage: node scripts/backtest-maker.js <file1.jsonl.gz> [file2...] '
      + '[--file-list paths.txt] [--legacy] [--compare] [--compare-fill-model] [--json]\n'
      + '  --flatten-sec N          PRE_CLOSE_FLATTEN_SEC (default 90)\n'
      + '  --entry-cutoff-sec N     NEW_ENTRY_CUTOFF_SEC (default 180)\n'
      + '  --stop-loss-cents N      INVENTORY_STOP_LOSS_CENTS (default 0; 0 disables)\n'
      + '  --stale-book-gap-ms N    Cancel resting quotes after book gap (default 2000; 0 disables)\n'
      + '  --poly-shield-threshold N  TOXIC_POLY_DELTA (default 0.08; 0 disables poly leg)\n'
      + '  --as-gamma N             AS_GAMMA inventory risk aversion (default 0.1)\n'
      + '  --skew-cents-per-contract N  INVENTORY_SKEW_CENTS_PER_CONTRACT (default 0; 0 → pure AS_GAMMA)\n'
      + '  --max-skew-cents N       MAX_INVENTORY_SKEW_CENTS (default 5)\n'
      + '  --exit-urgency-sec N     EXIT_URGENCY_START_SEC (default 180)\n'
      + '  --inventory-ramp-down-sec N  Shrink opening size from N→flatten (0=off)\n'
      + '  --base-half-spread N     BASE_HALF_SPREAD (default 0.025)\n'
      + '  --half-spread N          Alias for --base-half-spread (e.g. 0.035)\n'
      + '  --max-inventory N        MAX_POSITION_SIZE (default 15)\n'
      + '  --max-book-spread N      MAX_QUOTE_BOOK_SPREAD (default 0.25)\n'
      + '  --two-sided             TWO_SIDED_FLAT_QUOTING=true (default)\n'
      + '  --yes-only              TWO_SIDED_FLAT_QUOTING=false (flat YES-only; shield stays on)\n'
      + '  --realistic             PAPER_FILL_MODEL=realistic (default: queue+latency+fees)\n'
      + '  --optimistic            PAPER_FILL_MODEL=optimistic (legacy immediate fills)\n'
      + '  --fill-model MODE       realistic|optimistic\n'
      + '  --compare-fill-model    Side-by-side optimistic vs realistic (same strategy)\n'
      + '  --order-ack-latency-ms N  Default 200; 0 disables\n'
      + '  --cancel-ack-latency-ms N Default 50; prior price stays fillable briefly\n'
      + '  --cancel-ahead-fraction N  prorata (default) or fixed 0..1\n'
      + '  --maker-fee-multiplier N  Kalshi M_maker (KXBTC15M default 0)\n'
      + '  --momentum-filter         Enable BTC-momentum adverse-selection filter\n'
      + '  --momentum-filter-bps N   Spot return threshold (default 8)\n'
      + '  --momentum-filter-mid-drift N  Kalshi mid drift threshold (default 0.01)\n'
      + '  --momentum-filter-strike-pct N  Strike proximity pct (default 0.0015)\n'
      + '  --momentum-filter-widen-ticks N  Widen adverse side (default 1)\n'
      + '  --regime-adaptive         Enable regime-adaptive spread/size\n'
      + '  --regime-min-half-spread N  default 0.025\n'
      + '  --regime-max-half-spread N  default 0.035\n'
      + '  --regime-min-max-inventory N  default 5\n'
      + '  --shadow-configs PATH     JSON multi-config set (with --compare-configs)\n'
      + '  --compare-configs         Run each SHADOW_CONFIGS entry as a separate harness\n'
      + '\nRe-score captures on a server (side-by-side):\n'
      + '  node scripts/backtest-maker.js --file-list /data/captures/list.txt '
      + '--compare-fill-model --json > /tmp/fill-model-compare.json'
    );
    process.exit(0);
  }

  const btOptions = {
    flattenSec: args.flattenSec,
    entryCutoffSec: args.entryCutoffSec,
    stopLossCents: args.stopLossCents,
    staleBookGapMs: args.staleBookGapMs,
    polyShieldThreshold: args.polyShieldThreshold,
    twoSidedFlatQuoting: args.twoSidedFlatQuoting,
    asGamma: args.asGamma,
    skewCentsPerContract: args.skewCentsPerContract,
    maxSkewCents: args.maxSkewCents,
    exitUrgencySec: args.exitUrgencySec,
    inventoryRampDownSec: args.inventoryRampDownSec,
    baseHalfSpread: args.baseHalfSpread,
    maxInventory: args.maxInventory,
    maxBookSpread: args.maxBookSpread,
    fillModel: args.fillModel,
    orderAckLatencyMs: args.orderAckLatencyMs,
    cancelAckLatencyMs: args.cancelAckLatencyMs,
    cancelAheadFraction: args.cancelAheadFraction,
    makerFeeMultiplier: args.makerFeeMultiplier,
    momentumFilter: args.momentumFilter,
    momentumFilterBps: args.momentumFilterBps,
    momentumFilterMidDrift: args.momentumFilterMidDrift,
    momentumFilterStrikePct: args.momentumFilterStrikePct,
    momentumFilterWidenTicks: args.momentumFilterWidenTicks,
    momentumFilterMinSec: args.momentumFilterMinSec,
    regimeAdaptive: args.regimeAdaptive,
    regimeMinHalfSpread: args.regimeMinHalfSpread,
    regimeMaxHalfSpread: args.regimeMaxHalfSpread,
    regimeMinMaxInventory: args.regimeMinMaxInventory,
    regimeVolRefBps: args.regimeVolRefBps,
    regimeMomentumRefBps: args.regimeMomentumRefBps,
  };

  // Stream files — never load the full capture set into RAM.
  // --compare-configs: each entry in --shadow-configs JSON as its own harness.
  if (args.compareConfigs || args.shadowConfigs) {
    const { loadShadowConfigs, applyShadowOptions } = require('../lib/shadow-paper');
    const cfgPath = args.shadowConfigs
      || path.resolve(__dirname, '../configs/shadow-configs.sample.json');
    const configs = loadShadowConfigs(cfgPath);
    const rows = [];
    for (const entry of configs) {
      const opts = { ...btOptions };
      // Map shadow JSON keys onto harness options
      const o = entry.options || {};
      if (o.baseHalfSpread != null || o.halfSpread != null) {
        opts.baseHalfSpread = Number(o.baseHalfSpread ?? o.halfSpread);
      }
      if (o.maxInventory != null || o.maxPositionSize != null) {
        opts.maxInventory = Number(o.maxInventory ?? o.maxPositionSize);
      }
      if (o.entryCutoffSec != null) opts.entryCutoffSec = Number(o.entryCutoffSec);
      if (o.exitUrgencySec != null) opts.exitUrgencySec = Number(o.exitUrgencySec);
      if (o.inventoryRampDownSec != null) {
        opts.inventoryRampDownSec = Number(o.inventoryRampDownSec);
      }
      if (o.flattenSec != null) opts.flattenSec = Number(o.flattenSec);
      if (o.momentumFilter != null) {
        opts.momentumFilter = o.momentumFilter === true || o.momentumFilter === 'true';
      }
      if (o.momentumFilterBps != null) opts.momentumFilterBps = Number(o.momentumFilterBps);
      if (o.momentumFilterMidDrift != null) {
        opts.momentumFilterMidDrift = Number(o.momentumFilterMidDrift);
      }
      if (o.momentumFilterStrikePct != null) {
        opts.momentumFilterStrikePct = Number(o.momentumFilterStrikePct);
      }
      if (o.momentumFilterWidenTicks != null) {
        opts.momentumFilterWidenTicks = Number(o.momentumFilterWidenTicks);
      }
      if (o.regimeAdaptive != null) {
        opts.regimeAdaptive = o.regimeAdaptive === true || o.regimeAdaptive === 'true';
      }
      if (o.regimeMinHalfSpread != null) opts.regimeMinHalfSpread = Number(o.regimeMinHalfSpread);
      if (o.regimeMaxHalfSpread != null) opts.regimeMaxHalfSpread = Number(o.regimeMaxHalfSpread);
      if (o.regimeMinMaxInventory != null) {
        opts.regimeMinMaxInventory = Number(o.regimeMinMaxInventory);
      }
      if (o.fillModel != null) opts.fillModel = o.fillModel;
      const summary = await runBacktest({
        filePaths: args.inputs,
        legacy: args.legacy,
        options: opts,
      });
      summary.configName = entry.name;
      summary.configLabel = entry.label;
      // applyShadowOptions unused at harness level — opts already mapped; keep require live
      void applyShadowOptions;
      rows.push(summary);
      if (!args.json) printSummary(summary);
    }
    if (args.json) {
      console.log(JSON.stringify({ compareConfigs: true, configPath: cfgPath, rows }, null, 2));
    }
    return;
  }

  // --compare-fill-model: optimistic vs realistic (same two-sided strategy).
  if (args.compareFillModel) {
    const optimistic = await runBacktest({
      filePaths: args.inputs,
      legacy: args.legacy,
      options: { ...btOptions, fillModel: 'optimistic' },
    });
    optimistic.label = 'optimistic';
    const realistic = await runBacktest({
      filePaths: args.inputs,
      legacy: args.legacy,
      options: { ...btOptions, fillModel: 'realistic' },
    });
    realistic.label = 'realistic';
    if (args.json) {
      console.log(JSON.stringify({ optimistic, realistic }, null, 2));
    } else {
      printSummary(optimistic);
      printSummary(realistic);
      printCompareTable(optimistic, realistic);
    }
    return;
  }

  // --compare streams the same file list twice (legacy then two-sided).
  if (args.compare) {
    const a = await runBacktest({
      filePaths: args.inputs, legacy: true, options: btOptions,
    });
    const b = await runBacktest({
      filePaths: args.inputs, legacy: false, options: btOptions,
    });
    if (args.json) {
      console.log(JSON.stringify({ legacy: a, twoSided: b }, null, 2));
    } else {
      printSummary(a);
      printSummary(b);
      printCompareTable(a, b);
    }
    return;
  }

  const summary = await runBacktest({
    filePaths: args.inputs,
    legacy: args.legacy,
    options: btOptions,
  });
  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printSummary(summary);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  runOnce,
  runBacktest,
  loadRecords,
  loadStitchedRecords,
  streamRecords,
  MarkoutTracker,
  createHarness,
  summarize,
  processRecord,
  parseTimestamp,
  parseArgs,
  installSimulatedClock,
  recordTs,
  printSummary,
  printCompareTable,
  extractFloorStrike,
  extractPolyMid,
  createReplayProbabilityModel,
  annualizedToHorizonSigma,
  MARKOUT_HORIZONS_MS,
  MARKOUT_PENDING_MAX_AGE_MS,
};
