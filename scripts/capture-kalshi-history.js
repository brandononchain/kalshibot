#!/usr/bin/env node
'use strict';

// Data-only capture process. It never places, modifies, or cancels orders.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const axios = require('axios');
const KalshiClient = require('../bot/kalshi');
const { normalizeSnapshot, applyDelta, executableQuotes, hasSequenceGap } = require('../lib/kalshi-orderbook');
const { KalshiSubscriptionManager } = require('../lib/kalshi-subscriptions');
const {
  openCaptureWriteStream,
  pruneCaptureDir,
  leanDerivedQuote,
  bboKey,
} = require('../lib/capture-io');
const {
  activeMarketSlug,
  parseBboPayload,
  nextRolloverMs,
} = require('../lib/polymarket-us');
const {
  PolymarketUsWs,
  hasWsCredentials,
} = require('../lib/polymarket-us-ws');
const { withBackoff, parseRetryAfter } = require('../lib/http-backoff');
const { buildSubscribeMessage, buildUpdateSubscriptionMessage } = require('../lib/kalshi-ws-messages');

const seriesTicker = process.env.CAPTURE_SERIES_TICKER || process.env.SERIES_TICKER || 'KXBTC15M';
const binanceSymbol = (process.env.CAPTURE_BINANCE_SYMBOL || 'btcusdt').toLowerCase();
const intervalMs = Math.max(1000, Number(process.env.CAPTURE_DISCOVERY_INTERVAL_MS || 10000));
const outputDir = path.resolve(process.env.CAPTURE_OUTPUT_DIR || './data/captures');
const stopAfterMinutes = Number(process.env.CAPTURE_DURATION_MINUTES || 0);
const requestedMaxBytes = Number(process.env.CAPTURE_MAX_BYTES || 128 * 1024 * 1024);
const reserveBytes = Number(process.env.CAPTURE_DISK_RESERVE_BYTES || 64 * 1024 * 1024);
const maxQueuedBytes = Number(process.env.CAPTURE_MAX_QUEUED_BYTES || 4 * 1024 * 1024);
const captureGzip = process.env.CAPTURE_GZIP !== 'false';
const maxDirMb = Number(process.env.CAPTURE_MAX_DIR_MB || 2048);
const derivedThrottleMs = Math.max(0, Number(process.env.CAPTURE_DERIVED_THROTTLE_MS || 250));
const derivedTopN = Math.max(1, Number(process.env.CAPTURE_DERIVED_TOP_N || 3));
// US deployments: Coinbase + Binance.US by default; global Binance is opt-in
const enableBinanceUs = process.env.CAPTURE_BINANCE_US !== 'false';
const enableBinanceGlobal = process.env.CAPTURE_BINANCE_GLOBAL === 'true';
const enableCoinbase = process.env.CAPTURE_COINBASE !== 'false';
const startTime = Date.now();

if (!process.env.KALSHI_API_KEY) {
  console.error('Missing KALSHI_API_KEY. Set it locally in .env; do not paste credentials into chat or commit them.');
  process.exit(2);
}

const config = {
  KALSHI_API_KEY: process.env.KALSHI_API_KEY,
  KALSHI_PRIVATE_KEY_PATH: process.env.KALSHI_PRIVATE_KEY_PATH || './kalshi_private_key.pem',
  KALSHI_API_BASE: process.env.KALSHI_API_BASE || 'https://external-api.kalshi.com',
};
const client = new KalshiClient(config, {});
try { client.loadPrivateKey(); } catch (error) {
  console.error(error.message);
  process.exit(2);
}

fs.mkdirSync(outputDir, { recursive: true });
pruneCaptureDir(outputDir, maxDirMb);

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outputPath = path.join(
  outputDir,
  captureGzip
    ? `kalshi-${seriesTicker}-${runId}.jsonl.gz`
    : `kalshi-${seriesTicker}-${runId}.jsonl`
);
const outputHandle = openCaptureWriteStream(outputPath, { gzip: captureGzip });
const output = outputHandle.stream;
const outputFile = outputHandle.fileStream || output;

const requestedBudget = Number.isFinite(requestedMaxBytes) && requestedMaxBytes > 0
  ? requestedMaxBytes : 128 * 1024 * 1024;
const diskReserve = Number.isFinite(reserveBytes) && reserveBytes >= 0
  ? reserveBytes : 64 * 1024 * 1024;
const queueLimit = Number.isFinite(maxQueuedBytes) && maxQueuedBytes > 0
  ? maxQueuedBytes : 4 * 1024 * 1024;
let diskBudget = 0;
try {
  const stats = fs.statfsSync(outputDir);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  diskBudget = Math.max(0, Math.min(requestedBudget, freeBytes - diskReserve));
} catch (error) {
  console.error(`Unable to check capture disk space: ${error.message}`);
}
let stopping = false;
let outputFailed = false;
let outputEnded = false;
let outputBlocked = false;
let finishRequested = false;
let outputBytes = 0;
let queuedBytes = 0;
const writeQueue = [];
let stopCapture = null;
let discoveryTimer = null;
let durationTimer = null;
let retentionTimer = null;
let kalshiWs;
let binanceWs;
let binanceUsWs;
let kalshiRetryMs = 1000;
let binanceRetryMs = 1000;
let binanceUsRetryMs = 1000;
let nextCommandId = 1;
let bookSid = null;
let tradeSid = null;
let discovered = new Map();
let discoveryInFlight = false;
let pendingSettlement = new Map();
let settlementRetryAt = new Map();
let bookStates = new Map();
let lastSequences = new Map();
let binancePrices = [];
let coinbaseWs;
let coinbaseRetryMs = 1000;
let polyTimer = null;
let polyRolloverTimer = null;
let polyUsWs = null;
let polyTransport = 'none';
let polyRateLimitHits = 0;
const polyGateway = process.env.POLYMARKET_US_GATEWAY || 'https://gateway.polymarket.us';
const polyPollMs = Math.max(2000, Number(process.env.CAPTURE_POLYMARKET_POLL_MS) || 10000);
const polyWsWanted = hasWsCredentials({
  keyId: process.env.POLYMARKET_US_KEY_ID,
  secretKey: process.env.POLYMARKET_US_SECRET_KEY,
});
let polyBackoffUntil = 0;
let polyBackoffMs = 0;
let polyLastRateLimitLog = 0;
const polyHttp = axios.create({
  timeout: 5000,
  httpAgent: new http.Agent({ keepAlive: true }),
  httpsAgent: new https.Agent({ keepAlive: true }),
});
const lastDerivedEmit = new Map(); // ticker -> { key, at }

function pauseFeeds() {
  stopPolyRestPolling();
  for (const ws of [kalshiWs, binanceWs, binanceUsWs, coinbaseWs]) {
    if (ws && typeof ws.pause === 'function') ws.pause();
  }
}

function resumeFeeds() {
  if (stopping) return;
  ensurePolyRestPolling();
  for (const ws of [kalshiWs, binanceWs, binanceUsWs, coinbaseWs]) {
    if (ws && typeof ws.resume === 'function') ws.resume();
  }
}

function stopPolyRestPolling() {
  if (polyTimer) {
    clearInterval(polyTimer);
    polyTimer = null;
  }
}

function ensurePolyRestPolling() {
  if (stopping) return;
  if (polyTransport === 'ws' && polyUsWs?.connected) return;
  if (polyTimer) return;
  polyTimer = setInterval(pollPolymarketUs, polyPollMs);
}

function finishOutputIfReady() {
  if (!finishRequested || outputEnded || outputFailed || outputBlocked || writeQueue.length) return;
  outputEnded = true;
  const done = () => {
    console.log(`Capture saved: ${outputPath}`);
    pruneCaptureDir(outputDir, maxDirMb);
  };
  if (typeof output.end === 'function') {
    output.end(() => {
      if (outputFile && outputFile !== output && typeof outputFile.end === 'function') {
        // gzip already pipes; file stream ends when gzip ends
      }
      done();
    });
  } else {
    done();
  }
}

function flushOutputQueue() {
  outputBlocked = false;
  while (writeQueue.length) {
    const line = writeQueue.shift();
    queuedBytes -= Buffer.byteLength(line);
    if (!output.write(line)) {
      outputBlocked = true;
      pauseFeeds();
      return;
    }
  }
  resumeFeeds();
  finishOutputIfReady();
}

output.on('drain', flushOutputQueue);
outputFile.on('error', error => {
  outputFailed = true;
  console.error(`Capture output failed (${error.code || 'write error'}): ${error.message}`);
  if (stopCapture) stopCapture('output_error');
});
if (output !== outputFile) {
  output.on('error', error => {
    outputFailed = true;
    console.error(`Capture gzip failed: ${error.message}`);
    if (stopCapture) stopCapture('output_error');
  });
}

function writeLine(line) {
  if (outputFailed || outputEnded) return false;
  const bytes = Buffer.byteLength(line);
  if (outputBytes + bytes > diskBudget) {
    if (stopCapture) stopCapture('disk_budget_reached');
    return false;
  }
  if (outputBlocked || writeQueue.length) {
    if (queuedBytes + bytes > queueLimit) {
      if (stopCapture) stopCapture('write_queue_limit_reached');
      return false;
    }
    writeQueue.push(line);
    queuedBytes += bytes;
    outputBytes += bytes;
    return true;
  }
  outputBytes += bytes;
  if (!output.write(line)) {
    outputBlocked = true;
    pauseFeeds();
  }
  return true;
}

function writeEvent(type, payload, sourceTs = null, receivedAt = Date.now()) {
  if (outputFailed || outputEnded || (stopping && type !== 'capture_stopped')) return false;
  const record = { schema_version: 1, type, series_ticker: seriesTicker, source_ts_ms: sourceTs, received_at_ms: receivedAt, payload };
  return writeLine(`${JSON.stringify(record)}\n`);
}

function marketTickerFrom(raw) { return raw.market_ticker || raw.ticker || null; }

function maybeWriteDerivedQuote(ticker, message, receivedAt) {
  if (!bookStates.has(ticker)) return;
  const full = executableQuotes(bookStates.get(ticker));
  if (!full) return;
  const key = bboKey(full);
  const prev = lastDerivedEmit.get(ticker);
  const now = receivedAt || Date.now();
  const bboChanged = !prev || prev.key !== key;
  const throttled = prev && (now - prev.at) < derivedThrottleMs;
  if (!bboChanged && throttled) return;
  lastDerivedEmit.set(ticker, { key, at: now });
  writeEvent('derived_quote', {
    ticker,
    quotes: leanDerivedQuote(full, { topN: derivedTopN, aggregateTop: 5 }),
    book_seq: message?.seq ?? null,
  }, message?.msg?.ts_ms || null, receivedAt);
}

function logMarket(raw, receivedAt) {
  const ticker = marketTickerFrom(raw);
  if (!ticker) return;
  const openAt = Date.parse(raw.open_time || raw.openTime || '');
  let referenceAtOpen = null;
  if (Number.isFinite(openAt)) {
    let best = null;
    for (const quote of binancePrices) {
      const distance = Math.abs(quote.sourceTsMs - openAt);
      if (distance <= 2500 && (!best || distance < best.distance)) best = { ...quote, distance };
    }
    if (best) referenceAtOpen = { price: (best.bid + best.ask) / 2, source_ts_ms: best.sourceTsMs, distance_ms: best.distance };
  }
  writeEvent('market_metadata', {
    ...raw,
    floor_strike: raw.floor_strike ?? null,
    yes_bid_dollars: raw.yes_bid_dollars ?? null,
    yes_ask_dollars: raw.yes_ask_dollars ?? null,
    no_bid_dollars: raw.no_bid_dollars ?? null,
    no_ask_dollars: raw.no_ask_dollars ?? null,
    yes_bid_size_fp: raw.yes_bid_size_fp ?? null,
    yes_ask_size_fp: raw.yes_ask_size_fp ?? null,
    reference_at_open: referenceAtOpen,
    settlement_reference: Number.isFinite(Number(raw.floor_strike))
      ? { source: 'floor_strike', price: Number(raw.floor_strike) }
      : referenceAtOpen,
  }, null, receivedAt);
}

function wsUrl() {
  if (process.env.KALSHI_WS_URL) return process.env.KALSHI_WS_URL;
  if (config.KALSHI_API_BASE.includes('external-api.kalshi.com')) return 'wss://external-api-ws.kalshi.com/trade-api/ws/v2';
  if (config.KALSHI_API_BASE.includes('demo')) return 'wss://external-api-ws.demo.kalshi.co/trade-api/ws/v2';
  return `${config.KALSHI_API_BASE.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')}/trade-api/ws/v2`;
}

function sendSubscribe(ws, channels, tickers) {
  if (!ws || ws.readyState !== WebSocket.OPEN || tickers.length === 0) return;
  const id = nextCommandId++;
  ws.send(JSON.stringify(buildSubscribeMessage({ id, channels, marketTickers: tickers })));
}

function updateSubscription(ws, sid, tickers, action) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !Number.isInteger(sid) || tickers.length === 0) return;
  ws.send(JSON.stringify(buildUpdateSubscriptionMessage({
    id: nextCommandId++,
    sids: [sid],
    marketTickers: tickers,
    action,
  })));
}

const subscriptions = new KalshiSubscriptionManager({
  isOpen: ws => ws.readyState === WebSocket.OPEN,
  subscribe: (ws, channel, tickers) => sendSubscribe(ws, [channel], tickers),
  update: (ws, sid, tickers, action) => updateSubscription(ws, sid, tickers, action),
});

function connectKalshi() {
  if (stopping) return;
  const auth = client.generateAuth('GET', '/trade-api/ws/v2').headers;
  kalshiWs = new WebSocket(wsUrl(), { headers: auth, handshakeTimeout: 15000 });
  kalshiWs.on('open', () => {
    kalshiRetryMs = 1000;
    writeEvent('connection', { service: 'kalshi', status: 'connected', url: wsUrl() });
    subscriptions.setSocket(kalshiWs);
  });
  kalshiWs.on('message', raw => {
    const receivedAt = Date.now();
    let message;
    try { message = JSON.parse(raw.toString()); } catch (error) {
      writeEvent('parse_error', { service: 'kalshi', message: error.message, raw: raw.toString() }, null, receivedAt);
      return;
    }
    if (message.type === 'subscribed' && message.msg?.channel === 'orderbook_delta') bookSid = message.msg.sid;
    if (message.type === 'subscribed' && message.msg?.channel === 'trade') tradeSid = message.msg.sid;
    if (message.type === 'subscribed') subscriptions.subscribed(message.msg?.channel, message.msg?.sid);
    const ticker = message.msg?.market_ticker;
    if (message.type === 'orderbook_snapshot' && ticker) {
      bookStates.set(ticker, normalizeSnapshot(message));
      if (Number.isInteger(message.sid) && Number.isInteger(message.seq)) lastSequences.set(message.sid, message.seq);
      maybeWriteDerivedQuote(ticker, message, receivedAt);
    } else if (message.type === 'orderbook_delta' && ticker) {
      const previous = lastSequences.get(message.sid);
      if (hasSequenceGap(previous, message.seq)) {
        writeEvent('sequence_gap', { ticker, sid: message.sid, previous_seq: previous, current_seq: message.seq });
        bookStates.delete(ticker);
        if (kalshiWs.readyState === WebSocket.OPEN) {
          updateSubscription(kalshiWs, message.sid, [ticker], 'get_snapshot');
        }
      } else if (bookStates.has(ticker)) {
        try { applyDelta(bookStates.get(ticker), message); } catch (error) {
          writeEvent('book_apply_error', { ticker, error: error.message, message });
          bookStates.delete(ticker);
        }
      }
      if (Number.isInteger(message.seq)) lastSequences.set(message.sid, message.seq);
      maybeWriteDerivedQuote(ticker, message, receivedAt);
    }
    const sourceTs = Number(message.msg?.ts_ms) || (message.msg?.created_time ? Date.parse(message.msg.created_time) : null);
    writeEvent('kalshi_ws', message, Number.isFinite(sourceTs) ? sourceTs : null, receivedAt);
  });
  kalshiWs.on('error', error => writeEvent('connection_error', { service: 'kalshi', error: error.message }));
  kalshiWs.on('close', (code, reason) => {
    subscriptions.closed(kalshiWs);
    bookSid = tradeSid = null;
    lastSequences.clear();
    bookStates.clear();
    writeEvent('connection', { service: 'kalshi', status: 'disconnected', code, reason: reason.toString() });
    if (!stopping) {
      const delay = kalshiRetryMs;
      kalshiRetryMs = Math.min(kalshiRetryMs * 2, 30000);
      setTimeout(connectKalshi, delay);
    }
  });
}

function connectCoinbase() {
  if (stopping || !enableCoinbase) return;
  const url = 'wss://ws-feed.exchange.coinbase.com';
  coinbaseWs = new WebSocket(url);
  coinbaseWs.on('open', () => {
    coinbaseRetryMs = 1000;
    coinbaseWs.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['ticker'] }));
    writeEvent('connection', { service: 'coinbase', status: 'connected' });
  });
  coinbaseWs.on('message', raw => {
    const receivedAt = Date.now();
    try {
      const message = JSON.parse(raw.toString());
      if (message.type !== 'ticker') return;
      const price = Number(message.price);
      if (!(price > 0)) return;
      writeEvent('coinbase_ticker', {
        product_id: message.product_id || 'BTC-USD',
        price,
        bid: Number(message.best_bid),
        ask: Number(message.best_ask),
      }, receivedAt, receivedAt);
      writeEvent('brti_proxy_print', { source: 'coinbase', price }, receivedAt, receivedAt);
    } catch (error) {
      writeEvent('parse_error', { service: 'coinbase', error: error.message }, null, receivedAt);
    }
  });
  coinbaseWs.on('error', error => writeEvent('connection_error', { service: 'coinbase', error: error.message }));
  coinbaseWs.on('close', (code, reason) => {
    writeEvent('connection', { service: 'coinbase', status: 'disconnected', code, reason: reason.toString() });
    if (!stopping) {
      const delay = coinbaseRetryMs;
      coinbaseRetryMs = Math.min(coinbaseRetryMs * 2, 30000);
      setTimeout(connectCoinbase, delay);
    }
  });
}

function _onBinanceTicker(service, message, receivedAt) {
  const bid = Number(message.b);
  const ask = Number(message.a);
  if (!(bid > 0 && ask >= bid)) return;
  const sourceTs = Number(message.E || message.T || receivedAt);
  const quote = {
    symbol: message.s || binanceSymbol.toUpperCase(),
    bid,
    ask,
    bid_size: Number(message.B),
    ask_size: Number(message.A),
    venue: service,
  };
  binancePrices.push({ sourceTsMs: sourceTs, bid, ask });
  const oldest = receivedAt - 120000;
  binancePrices = binancePrices.filter(item => item.sourceTsMs >= oldest).slice(-5000);
  writeEvent('binance_book_ticker', quote, sourceTs, receivedAt);
}

function connectBinanceUs() {
  if (stopping || !enableBinanceUs) return;
  const url = `wss://stream.binance.us:9443/ws/${binanceSymbol}@bookTicker`;
  binanceUsWs = new WebSocket(url);
  binanceUsWs.on('open', () => {
    binanceUsRetryMs = 1000;
    writeEvent('connection', { service: 'binance_us', status: 'connected', symbol: binanceSymbol });
  });
  binanceUsWs.on('message', raw => {
    const receivedAt = Date.now();
    try {
      _onBinanceTicker('binance_us', JSON.parse(raw.toString()), receivedAt);
    } catch (error) {
      writeEvent('parse_error', { service: 'binance_us', error: error.message }, null, receivedAt);
    }
  });
  binanceUsWs.on('error', error => writeEvent('connection_error', { service: 'binance_us', error: error.message }));
  binanceUsWs.on('close', (code, reason) => {
    writeEvent('connection', { service: 'binance_us', status: 'disconnected', code, reason: reason.toString() });
    if (!stopping) {
      const delay = binanceUsRetryMs;
      binanceUsRetryMs = Math.min(binanceUsRetryMs * 2, 30000);
      setTimeout(connectBinanceUs, delay);
    }
  });
}

function connectBinanceGlobal() {
  if (stopping || !enableBinanceGlobal) return;
  const url = `wss://stream.binance.com:9443/ws/${binanceSymbol}@bookTicker`;
  binanceWs = new WebSocket(url);
  binanceWs.on('open', () => {
    binanceRetryMs = 1000;
    writeEvent('connection', { service: 'binance', status: 'connected', symbol: binanceSymbol });
  });
  binanceWs.on('message', raw => {
    const receivedAt = Date.now();
    try {
      _onBinanceTicker('binance', JSON.parse(raw.toString()), receivedAt);
    } catch (error) {
      writeEvent('parse_error', { service: 'binance', error: error.message }, null, receivedAt);
    }
  });
  binanceWs.on('error', error => writeEvent('connection_error', { service: 'binance', error: error.message }));
  binanceWs.on('close', (code, reason) => {
    writeEvent('connection', { service: 'binance', status: 'disconnected', code, reason: reason.toString() });
    if (!stopping) {
      const delay = binanceRetryMs;
      binanceRetryMs = Math.min(binanceRetryMs * 2, 30000);
      setTimeout(connectBinanceGlobal, delay);
    }
  });
}

function writePolyQuotes(quotes, transport) {
  if (!quotes) return;
  writeEvent('polymarket_us_quotes', {
    gateway: polyGateway,
    slug: quotes.slug || activeMarketSlug(),
    transport,
    count: 1,
    quotes,
  });
}

function startPolymarketUsWs() {
  if (!polyWsWanted || polyUsWs) return;
  polyUsWs = new PolymarketUsWs({
    keyId: process.env.POLYMARKET_US_KEY_ID,
    secretKey: process.env.POLYMARKET_US_SECRET_KEY,
    wsUrl: process.env.POLYMARKET_US_WS_URL,
  });
  polyUsWs.on('open', () => {
    polyTransport = 'ws';
    console.log('[capture] Polymarket US WebSocket connected (read-only markets)');
    stopPolyRestPolling();
  });
  polyUsWs.on('bbo', (quotes) => {
    polyTransport = 'ws';
    writePolyQuotes(quotes, 'ws');
  });
  polyUsWs.on('fallback', ({ reason, error }) => {
    if (polyTransport === 'ws') {
      console.warn(
        `[capture] Polymarket US WS fallback → REST (${reason}${error ? `: ${error}` : ''})`
      );
    }
    polyTransport = 'rest';
    ensurePolyRestPolling();
  });
  polyUsWs.on('close', () => {
    if (!stopping && polyTransport === 'ws') {
      polyTransport = 'rest';
      ensurePolyRestPolling();
    }
  });
  const started = polyUsWs.start();
  if (!started) {
    polyTransport = 'rest';
    ensurePolyRestPolling();
  } else {
    console.log(
      `[capture] Polymarket US WS → ${polyUsWs.wsUrl} (REST fallback poll=${polyPollMs}ms)`
    );
  }
}

async function pollPolymarketUs() {
  if (stopping) return;
  if (polyTransport === 'ws' && polyUsWs?.connected) return;
  if (Date.now() < polyBackoffUntil) return;
  const slug = activeMarketSlug();
  try {
    const resp = await withBackoff(
      async () => {
        try {
          return await polyHttp.get(`${polyGateway}/v1/markets/${encodeURIComponent(slug)}/bbo`);
        } catch (error) {
          if (error.response?.status === 429) {
            polyRateLimitHits += 1;
            const header = error.response.headers?.['retry-after']
              ?? error.response.headers?.['Retry-After'];
            const retryMs = parseRetryAfter(header);
            const base = polyBackoffMs > 0 ? polyBackoffMs * 2 : Math.max(polyPollMs, 5000);
            polyBackoffMs = Math.min(60000, retryMs != null ? Math.max(retryMs, base) : base);
            polyBackoffUntil = Date.now() + polyBackoffMs;
            const now = Date.now();
            if (now - polyLastRateLimitLog > 30000) {
              console.warn(`[capture] Polymarket US HTTP 429 — backing off ${polyBackoffMs}ms`);
              polyLastRateLimitLog = now;
              writeEvent('polymarket_us_rate_limited', {
                gateway: polyGateway,
                slug,
                backoff_ms: polyBackoffMs,
                retry_after: header || null,
                rate_limit_hits: polyRateLimitHits,
              });
            }
          }
          throw error;
        }
      },
      { maxRetries: 3, baseDelayMs: Math.max(1000, polyPollMs), maxDelayMs: 60000 }
    );
    polyBackoffMs = 0;
    polyTransport = 'rest';
    const quotes = parseBboPayload(resp.data, slug);
    writePolyQuotes(quotes, 'rest');
  } catch (error) {
    // Rate limits are handled via backoff events — do not spam capture_error
    if (error.response?.status === 429) return;
    writeEvent('capture_error', {
      stage: 'polymarket_us',
      slug,
      error: error.response?.status ? `${error.response.status}` : error.message,
    });
  }
}

function schedulePolyRollover() {
  if (polyRolloverTimer) clearTimeout(polyRolloverTimer);
  const delay = Math.max(250, nextRolloverMs() - Date.now() + 50);
  polyRolloverTimer = setTimeout(() => {
    // WS client rolls its own subscription; REST path refreshes here
    if (polyTransport !== 'ws') {
      pollPolymarketUs().finally(() => schedulePolyRollover());
    } else {
      schedulePolyRollover();
    }
  }, delay);
}

async function refreshMarkets() {
  if (discoveryInFlight || stopping) return;
  discoveryInFlight = true;
  try {
    const markets = await client.discoverMarkets(seriesTicker);
    const next = new Map(markets.filter(m => m.status === 'active' || m.status === 'open').map(m => [m.ticker, m]));
    const now = Date.now();
    for (const [ticker, market] of next) {
      if (!discovered.has(ticker)) logMarket(market, now);
    }
    for (const [ticker, market] of discovered) {
      if (!next.has(ticker)) pendingSettlement.set(ticker, market);
    }
    discovered = next;
    subscriptions.setMarkets([...next.keys()]);
    await refreshSettlements();
    writeEvent('market_universe', { tickers: [...next.keys()], count: next.size }, null, now);
  } catch (error) {
    writeEvent('capture_error', { stage: 'market_discovery', error: error.response?.data || error.message });
  } finally {
    discoveryInFlight = false;
  }
}

async function refreshSettlements() {
  const now = Date.now();
  const due = [...pendingSettlement.keys()].filter(ticker => (settlementRetryAt.get(ticker) || 0) <= now).slice(0, 5);
  for (const ticker of due) {
    settlementRetryAt.set(ticker, now + 30000);
    try {
      const market = await client.fetchMarket(ticker);
      if (!market) continue;
      if (market.result === 'yes' || market.result === 'no') {
        writeEvent('market_settlement', market, null, Date.now());
        pendingSettlement.delete(ticker);
        settlementRetryAt.delete(ticker);
      } else {
        const prior = pendingSettlement.get(ticker) || {};
        const closeAt = Number(prior.closeTime) || Date.parse(prior.close_time || '');
        if (Number.isFinite(closeAt) && now - closeAt > 7 * 86400000) {
          pendingSettlement.delete(ticker);
          settlementRetryAt.delete(ticker);
        }
      }
    } catch (error) {
      writeEvent('capture_error', { stage: 'settlement_lookup', ticker, error: error.response?.data || error.message });
    }
  }
}

function stopCaptureNow(reason = 'requested') {
  if (stopping) return;
  stopping = true;
  if (discoveryTimer) clearInterval(discoveryTimer);
  if (durationTimer) clearTimeout(durationTimer);
  if (retentionTimer) clearInterval(retentionTimer);
  if (reason !== 'requested') console.error(`Stopping capture safely: ${reason}`);
  writeEvent('capture_stopped', { elapsed_ms: Date.now() - startTime, reason });
  stopPolyRestPolling();
  if (polyRolloverTimer) clearTimeout(polyRolloverTimer);
  if (polyUsWs) {
    try { polyUsWs.stop(); } catch (_) { /* ignore */ }
    polyUsWs = null;
  }
  polyTransport = 'none';
  for (const ws of [kalshiWs, binanceWs, binanceUsWs, coinbaseWs]) {
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
  }
  finishRequested = true;
  finishOutputIfReady();
}

stopCapture = stopCaptureNow;

async function main() {
  if (diskBudget <= 0) {
    stopCapture('disk_reserve_reached');
    return;
  }
  console.log(
    `Capturing ${seriesTicker} V2 books + floor_strike + Coinbase/Binance.US` +
    `${enableBinanceGlobal ? '/Binance' : ''} + Polymarket US → ${outputPath}` +
    ` (max ${diskBudget} bytes, gzip=${captureGzip}, dirCap=${maxDirMb}MB, derivedThrottle=${derivedThrottleMs}ms)`
  );
  console.log('Data-only: this process has no order-placement or cancellation calls. Press Ctrl+C to stop.');
  process.on('SIGINT', () => stopCapture('requested'));
  process.on('SIGTERM', () => stopCapture('requested'));
  writeEvent('capture_started', {
    series_ticker: seriesTicker,
    binance_symbol: binanceSymbol,
    interval_ms: intervalMs,
    gzip: captureGzip,
    derived_throttle_ms: derivedThrottleMs,
    spot_feeds: {
      coinbase: enableCoinbase,
      binance_us: enableBinanceUs,
      binance_global: enableBinanceGlobal,
    },
  });
  if (stopping) return;
  connectKalshi();
  if (enableBinanceUs) connectBinanceUs();
  if (enableBinanceGlobal) connectBinanceGlobal();
  if (enableCoinbase) connectCoinbase();
  if (polyWsWanted) {
    startPolymarketUsWs();
  } else {
    polyTransport = 'rest';
    console.log(
      `[capture] No POLYMARKET_US_KEY_ID/SECRET — REST only (poll=${polyPollMs}ms)`
    );
  }
  await pollPolymarketUs();
  ensurePolyRestPolling();
  if (polyTransport !== 'ws') {
    console.log(`Polymarket US REST poll interval: ${polyPollMs}ms`);
  }
  schedulePolyRollover();
  retentionTimer = setInterval(() => pruneCaptureDir(outputDir, maxDirMb, { keepPath: outputPath }), 60000);
  await refreshMarkets();
  if (stopping) return;
  discoveryTimer = setInterval(refreshMarkets, intervalMs);
  durationTimer = stopAfterMinutes > 0 ? setTimeout(() => stopCapture('duration_limit_reached'), stopAfterMinutes * 60000) : null;
}
main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
