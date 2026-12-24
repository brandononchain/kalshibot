'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  loadEd25519PrivateKey,
  buildAuthHeaders,
  hasWsCredentials,
  PolymarketUsWs,
  WS_PATH,
  SUB_LITE,
} = require('../lib/polymarket-us-ws');
const {
  parseBboPayload,
  activeMarketSlug,
  WINDOW_SEC,
} = require('../lib/polymarket-us');
const PolymarketFeed = require('../bot/polymarket');

function makeSeedKey() {
  const seed = crypto.randomBytes(32);
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    seed,
  ]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  return { seed, seedB64: seed.toString('base64'), privateKey, publicKey };
}

function makePemKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { pem, privateKey, publicKey };
}

test('hasWsCredentials requires both key id and secret', () => {
  assert.equal(hasWsCredentials({}), false);
  assert.equal(hasWsCredentials({ keyId: 'k' }), false);
  assert.equal(hasWsCredentials({ secretKey: 's' }), false);
  assert.equal(hasWsCredentials({ keyId: 'k', secretKey: 's' }), true);
});

test('Ed25519 WS auth headers sign timestamp+GET+/v1/ws/markets (base64 seed)', () => {
  const { seedB64, publicKey } = makeSeedKey();
  const ts = 1_700_000_000_000;
  const headers = buildAuthHeaders({
    keyId: 'test-key-id',
    secretKey: seedB64,
    method: 'GET',
    path: WS_PATH,
    timestampMs: ts,
  });
  assert.equal(headers['X-PM-Access-Key'], 'test-key-id');
  assert.equal(headers['X-PM-Timestamp'], String(ts));
  assert.ok(headers['X-PM-Signature']);
  const message = Buffer.from(`${ts}GET${WS_PATH}`, 'utf8');
  const sig = Buffer.from(headers['X-PM-Signature'], 'base64');
  assert.equal(crypto.verify(null, message, publicKey, sig), true);
});

test('Ed25519 WS auth headers accept PKCS#8 PEM secrets', () => {
  const { pem, publicKey } = makePemKey();
  const key = loadEd25519PrivateKey(pem);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  const ts = 1_700_000_000_123;
  const headers = buildAuthHeaders({
    keyId: 'pem-key',
    secretKey: pem,
    timestampMs: ts,
  });
  const message = Buffer.from(`${ts}GET${WS_PATH}`, 'utf8');
  const sig = Buffer.from(headers['X-PM-Signature'], 'base64');
  assert.equal(crypto.verify(null, message, publicKey, sig), true);
});

test('parseBboPayload unwraps marketDataLite WS frames', () => {
  const quotes = parseBboPayload({
    requestId: 'mdl-1',
    subscriptionType: SUB_LITE,
    marketDataLite: {
      marketSlug: 'cpc-btc-updown-5m-2026-03-24-1435z',
      bestBid: { value: '0.54', currency: 'USD' },
      bestAsk: { value: '0.56', currency: 'USD' },
    },
  });
  assert.ok(quotes);
  assert.equal(quotes.upBid, 0.54);
  assert.equal(quotes.upAsk, 0.56);
  assert.ok(Math.abs(quotes.upMid - 0.55) < 1e-9);
  assert.equal(quotes.slug, 'cpc-btc-updown-5m-2026-03-24-1435z');
});

test('parseBboPayload reads full MARKET_DATA bids/offers book', () => {
  const quotes = parseBboPayload({
    marketData: {
      marketSlug: 'cpc-btc-updown-5m-test',
      bids: [{ px: { value: '0.555', currency: 'USD' }, qty: '1' }],
      offers: [{ px: { value: '0.560', currency: 'USD' }, qty: '2' }],
    },
  });
  assert.equal(quotes.upBid, 0.555);
  assert.equal(quotes.upAsk, 0.56);
});

test('PolymarketUsWs rolls subscription cleanly on 300s window boundary', () => {
  const { seedB64 } = makeSeedKey();
  const client = new PolymarketUsWs({ keyId: 'k', secretKey: seedB64 });
  const sent = [];
  client.connected = true;
  client._send = (obj) => {
    sent.push(obj);
    return true;
  };

  const windowA = Date.UTC(2026, 2, 24, 14, 35, 0);
  const windowB = windowA + WINDOW_SEC * 1000;
  assert.equal(activeMarketSlug(windowA), 'cpc-btc-updown-5m-2026-03-24-1435z');
  assert.equal(activeMarketSlug(windowB), 'cpc-btc-updown-5m-2026-03-24-1440z');

  client._subscribeActive(windowA);
  assert.equal(client._subscribedSlug, 'cpc-btc-updown-5m-2026-03-24-1435z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subscribe.subscriptionType, SUB_LITE);
  assert.deepEqual(sent[0].subscribe.marketSlugs, ['cpc-btc-updown-5m-2026-03-24-1435z']);

  const oldRequestId = client._requestId;
  client._rollSubscription(windowB);
  assert.equal(client._subscribedSlug, 'cpc-btc-updown-5m-2026-03-24-1440z');
  // unsubscribe old + subscribe new
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[1], { unsubscribe: { requestId: oldRequestId } });
  assert.deepEqual(sent[2].subscribe.marketSlugs, ['cpc-btc-updown-5m-2026-03-24-1440z']);
  assert.notEqual(sent[2].subscribe.requestId, oldRequestId);
});

test('PolymarketFeed.getStatus reports rest transport and BBO fields', () => {
  const state = {
    updateConnection() {},
    polymarketCache: {},
  };
  const feed = new PolymarketFeed(state, {
    POLYMARKET_POLL_MS: 5000,
    POLYMARKET_US_GATEWAY: 'https://gateway.polymarket.us',
  });
  feed.running = true;
  feed._transport = 'rest';
  feed._rateLimitHits = 2;
  feed._applyQuotes({
    slug: 'cpc-btc-updown-5m-2026-03-24-1435z',
    upBid: 0.4,
    upAsk: 0.42,
    upMid: 0.41,
  }, 'rest', 1_700_000_000_000);

  const status = feed.getStatus();
  assert.equal(status.connected, true);
  assert.equal(status.transport, 'rest');
  assert.equal(status.slug, 'cpc-btc-updown-5m-2026-03-24-1435z');
  assert.equal(status.bid, 0.4);
  assert.equal(status.ask, 0.42);
  assert.equal(status.mid, 0.41);
  assert.equal(status.updatedAt, 1_700_000_000_000);
  assert.equal(status.rateLimitHits, 2);
});

test('PolymarketFeed.getStatus is none when not running', () => {
  const feed = new PolymarketFeed({ updateConnection() {} }, {});
  const status = feed.getStatus();
  assert.equal(status.transport, 'none');
  assert.equal(status.connected, false);
  assert.equal(status.rateLimitHits, 0);
});
