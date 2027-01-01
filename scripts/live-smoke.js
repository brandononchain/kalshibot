#!/usr/bin/env node
'use strict';

/**
 * Manual live plumbing smoke test (NO fill risk).
 *
 * Places ONE 1-contract post-only bid far below the market, confirms it via
 * REST open orders, cancels it, confirms it's gone.
 *
 * Requires:
 *   DRY_RUN=false LIVE_TRADING_ACK=true
 *   MAX_CONTRACTS_PER_ORDER + MAX_TOTAL_EXPOSURE_USD set
 *   Kalshi API credentials in env / config
 *
 * Usage:
 *   node scripts/live-smoke.js
 *   node scripts/live-smoke.js --ticker KXBTC15M-...
 */

const path = require('path');
const https = require('https');
const http = require('http');
const { roundCentPrice } = require('../lib/kalshi-v2');

async function main() {
  const args = process.argv.slice(2);
  const tickerArg = args.find((a) => a.startsWith('--ticker='))?.split('=')[1]
    || (args.includes('--ticker') ? args[args.indexOf('--ticker') + 1] : null);

  // Soft-load config the same way the bot does when available
  let config = {};
  try {
    // eslint-disable-next-line import/no-dynamic-require, global-require
    config = require(path.join(__dirname, '..', 'config.js'));
  } catch (_) {
    config = {};
  }

  // Always allow env overrides for credentials / ack (fallback config had none)
  config = {
    ...config,
    DRY_RUN: process.env.DRY_RUN !== undefined
      ? process.env.DRY_RUN !== 'false'
      : (config.DRY_RUN !== false),
    LIVE_TRADING_ACK: process.env.LIVE_TRADING_ACK === 'true'
      || config.LIVE_TRADING_ACK === true
      || config.LIVE_TRADING_ACK === 'true',
    MAX_CONTRACTS_PER_ORDER: Number(
      process.env.MAX_CONTRACTS_PER_ORDER ?? config.MAX_CONTRACTS_PER_ORDER
    ) || null,
    MAX_TOTAL_EXPOSURE_USD: Number(
      process.env.MAX_TOTAL_EXPOSURE_USD ?? config.MAX_TOTAL_EXPOSURE_USD
    ) || null,
    SERIES_TICKER: process.env.SERIES_TICKER || config.SERIES_TICKER || 'KXBTC15M',
    KALSHI_API_KEY: process.env.KALSHI_API_KEY || config.KALSHI_API_KEY,
    KALSHI_PRIVATE_KEY_PATH:
      process.env.KALSHI_PRIVATE_KEY_PATH || config.KALSHI_PRIVATE_KEY_PATH,
    KALSHI_API_BASE:
      process.env.KALSHI_API_BASE
      || config.KALSHI_API_BASE
      || 'https://api.elections.kalshi.com',
  };

  const dryRun = config.DRY_RUN !== false;
  const ack = config.LIVE_TRADING_ACK === true || config.LIVE_TRADING_ACK === 'true';
  const maxCpo = Number(config.MAX_CONTRACTS_PER_ORDER);
  const maxExp = Number(config.MAX_TOTAL_EXPOSURE_USD);

  if (dryRun || !ack) {
    console.error('Refusing: set DRY_RUN=false and LIVE_TRADING_ACK=true');
    process.exit(2);
  }
  if (!(maxCpo > 0) || !(maxExp > 0)) {
    console.error('Refusing: set MAX_CONTRACTS_PER_ORDER and MAX_TOTAL_EXPOSURE_USD');
    process.exit(2);
  }
  if (process.env.LIVE_KILL === '1' || process.env.LIVE_KILL === 'true') {
    console.error('Refusing: LIVE_KILL is set');
    process.exit(2);
  }
  if (!config.KALSHI_API_KEY) {
    console.error('Refusing: set KALSHI_API_KEY');
    process.exit(2);
  }

  const KalshiClient = require('../bot/kalshi');
  const { buildCreateOrderV2 } = require('../lib/kalshi-v2');

  const client = new KalshiClient(config);
  console.log('[live-smoke] Fetching balance…');
  await client.fetchBalance?.().catch((err) => {
    console.warn('[live-smoke] balance fetch failed:', err.message);
  });

  let ticker = tickerArg;
  if (!ticker) {
    const series = config.SERIES_TICKER || 'KXBTC15M';
    console.log(`[live-smoke] Discovering markets for ${series}…`);
    // Prefer public discovery — authenticated client.get historically returned
    // empty markets for this query path.
    let markets = await discoverOpenMarketsPublic(config.KALSHI_API_BASE, series);
    if (!markets.length) {
      try {
        markets = await client.discoverMarkets(series);
      } catch (err) {
        console.warn('[live-smoke] authenticated discover failed:', err.message);
      }
    }
    ticker = markets[0]?.ticker;
    if (!ticker) {
      console.error('No open market found; pass --ticker EXPLICIT');
      process.exit(1);
    }
  }

  console.log(`[live-smoke] Using ticker=${ticker}`);
  const market = await client.fetchMarket(ticker);
  const yesBid = Number(market?.yesBid);
  const yesAsk = Number(market?.yesAsk);
  if (!Number.isFinite(yesBid) || !Number.isFinite(yesAsk)) {
    console.error('Market has no usable BBO', market);
    process.exit(1);
  }

  // Far from market: at least 15¢ below bid, floored at 1¢, rounded to a cent
  const rawFar = Math.max(0.01, Math.min(yesBid - 0.15, yesBid - 0.05));
  const farBid = roundCentPrice(rawFar, 'bid');
  console.log(
    `[live-smoke] Book ${yesBid}/${yesAsk} → placing 1-lot post-only YES bid @ ${farBid.toFixed(2)}`
  );

  const intent = buildCreateOrderV2({
    ticker,
    outcomeSide: 'yes',
    action: 'buy',
    priceDecimal: farBid,
    count: 1,
    clientOrderId: `maker-smoke-${Date.now()}`,
    postOnly: true,
    timeInForce: 'good_till_canceled',
  });

  const placed = await client.placeOrder(intent);
  const orderId = placed.orderId || placed.order_id;
  if (!orderId) {
    console.error('Place failed', placed);
    process.exit(1);
  }
  console.log(`[live-smoke] Placed orderId=${orderId} status=${placed.status}`);

  // Kalshi open-orders read can lag the write path — poll up to ~3s
  const found = await pollOpenOrder(client, ticker, orderId, 3000);
  if (!found) {
    console.error('[live-smoke] FAIL: order not in open orders after place');
    process.exit(1);
  }
  console.log('[live-smoke] Confirmed resting via REST');

  await client.cancelOrder(orderId, { marketTicker: ticker });
  console.log('[live-smoke] Cancel sent');

  let gone = false;
  for (let i = 0; i < 20; i += 1) {
    await sleep(200);
    const open2 = await client.fetchOpenOrders({ ticker, limit: 50 });
    if (!open2.find((o) => o.orderId === orderId)) {
      gone = true;
      break;
    }
    try {
      const o = await client.getOrder(orderId);
      const st = String(o?.status || '').toLowerCase();
      if (st === 'canceled' || st === 'cancelled') {
        gone = true;
        break;
      }
    } catch (_) { /* ignore */ }
  }

  if (!gone) {
    console.error('[live-smoke] FAIL: order still resting after cancel');
    process.exit(1);
  }

  console.log('[live-smoke] OK — place→REST confirm→cancel→gone. Live plumbing works.');
  process.exit(0);
}

async function pollOpenOrder(client, ticker, orderId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await client.fetchOpenOrders({ ticker, limit: 50 });
    const found = open.find((o) => o.orderId === orderId);
    if (found) return found;
    await sleep(200);
  }
  return null;
}

function discoverOpenMarketsPublic(baseUrl, series) {
  const root = String(baseUrl || 'https://api.elections.kalshi.com').replace(/\/$/, '');
  const url = `${root}/trade-api/v2/markets?series_ticker=${encodeURIComponent(series)}&status=open&limit=5`;
  return new Promise((resolve) => {
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, { timeout: 8000 }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(raw);
          resolve(data.markets || []);
        } catch (_) {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error('[live-smoke] error:', err);
  process.exit(1);
});
