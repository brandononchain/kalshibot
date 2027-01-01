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

async function main() {
  const args = process.argv.slice(2);
  const tickerArg = args.find((a) => a.startsWith('--ticker='))?.split('=')[1]
    || args[args.indexOf('--ticker') + 1];

  // Soft-load config the same way the bot does when available
  let config = {};
  try {
    // eslint-disable-next-line import/no-dynamic-require, global-require
    config = require(path.join(__dirname, '..', 'config.js'));
  } catch (_) {
    config = {
      DRY_RUN: process.env.DRY_RUN !== 'false',
      LIVE_TRADING_ACK: process.env.LIVE_TRADING_ACK === 'true',
      MAX_CONTRACTS_PER_ORDER: Number(process.env.MAX_CONTRACTS_PER_ORDER) || null,
      MAX_TOTAL_EXPOSURE_USD: Number(process.env.MAX_TOTAL_EXPOSURE_USD) || null,
      SERIES_TICKER: process.env.SERIES_TICKER || 'KXBTC15M',
    };
  }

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

  const KalshiClient = require('../bot/kalshi');
  const { buildCreateOrderV2 } = require('../lib/kalshi-v2');

  const client = new KalshiClient(config);
  console.log('[live-smoke] Fetching balance…');
  await client.fetchBalance?.().catch(() => {});

  let ticker = tickerArg;
  if (!ticker) {
    // Discover one open market on the series
    const series = config.SERIES_TICKER || 'KXBTC15M';
    console.log(`[live-smoke] Discovering markets for ${series}…`);
    const resp = await client.get?.(
      `/trade-api/v2/markets?series_ticker=${encodeURIComponent(series)}&status=open&limit=5`
    ).catch(() => null);
    const markets = resp?.data?.markets || [];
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

  // Far from market: at least 15¢ below bid, floored at 1¢
  const farBid = Math.max(0.01, Math.min(yesBid - 0.15, yesBid - 0.05));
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

  await sleep(500);
  const open1 = await client.fetchOpenOrders({ ticker, limit: 50 });
  const found = open1.find((o) => o.orderId === orderId);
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  console.error('[live-smoke] error:', err);
  process.exit(1);
});
