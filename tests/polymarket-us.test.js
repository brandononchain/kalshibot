'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  activeWindowStartMs,
  formatWindowSlugSuffix,
  eventSlugForWindow,
  marketSlugForWindow,
  activeMarketSlug,
  parseBboPayload,
  nextRolloverMs,
  WINDOW_SEC,
} = require('../lib/polymarket-us');

test('UTC 5-minute window slug uses YYYY-MM-DD-HHMMz', () => {
  // 2026-03-24 14:37:12 UTC → window start 14:35
  const ts = Date.UTC(2026, 2, 24, 14, 37, 12);
  const start = activeWindowStartMs(ts);
  assert.equal(start, Date.UTC(2026, 2, 24, 14, 35, 0));
  assert.equal(formatWindowSlugSuffix(start), '2026-03-24-1435z');
  assert.equal(eventSlugForWindow(start), 'btc-updown-5m-2026-03-24-1435z');
  assert.equal(marketSlugForWindow(start), 'cpc-btc-updown-5m-2026-03-24-1435z');
  assert.equal(activeMarketSlug(ts), 'cpc-btc-updown-5m-2026-03-24-1435z');
});

test('window floors exactly on 5-minute boundaries', () => {
  const exact = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(activeWindowStartMs(exact), exact);
  assert.equal(activeWindowStartMs(exact + 299999), exact);
  assert.equal(activeWindowStartMs(exact + 300000), exact + WINDOW_SEC * 1000);
});

test('nextRolloverMs lands on the following window', () => {
  const ts = Date.UTC(2026, 2, 24, 14, 37, 12);
  assert.equal(nextRolloverMs(ts), Date.UTC(2026, 2, 24, 14, 40, 0));
});

test('parseBboPayload reads explicit up/down bid-ask fields', () => {
  const quotes = parseBboPayload({
    slug: 'cpc-btc-updown-5m-2026-03-24-1435z',
    up_bid: 0.52,
    up_ask: 0.54,
    down_bid: 0.46,
    down_ask: 0.48,
  });
  assert.equal(quotes.upBid, 0.52);
  assert.equal(quotes.upAsk, 0.54);
  assert.equal(quotes.upMid, 0.53);
  assert.equal(quotes.downMid, 0.47);
  assert.equal(quotes.slug, 'cpc-btc-updown-5m-2026-03-24-1435z');
});

test('parseBboPayload handles nested bbo and marketSides', () => {
  const fromNested = parseBboPayload({
    bbo: { yes_bid: 0.61, yes_ask: 0.63 },
  }, 'cpc-btc-updown-5m-test');
  assert.equal(fromNested.upBid, 0.61);
  assert.ok(Math.abs(fromNested.downBid - (1 - 0.63)) < 1e-9);

  const fromSides = parseBboPayload({
    marketSides: [
      { description: 'Up', price: 0.55, long: true },
      { description: 'Down', price: 0.45, long: false },
    ],
  });
  assert.equal(fromSides.upMid, 0.55);
  assert.equal(fromSides.downMid, 0.45);
});

test('parseBboPayload returns null for empty payloads', () => {
  assert.equal(parseBboPayload(null), null);
  assert.equal(parseBboPayload({}), null);
});
