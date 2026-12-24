'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSubscribeMessage,
  buildUnsubscribeMessage,
  buildUpdateSubscriptionMessage,
} = require('../lib/kalshi-ws-messages');

test('subscribe wire JSON uses string channel names and top-level market_tickers', () => {
  const msg = buildSubscribeMessage({
    id: 1,
    channels: ['orderbook_delta', 'trade'],
    marketTickers: ['KXBTC15M-26MAR241000', 'KXBTC15M-26MAR241015'],
  });
  assert.deepEqual(msg, {
    id: 1,
    cmd: 'subscribe',
    params: {
      channels: ['orderbook_delta', 'trade'],
      market_tickers: ['KXBTC15M-26MAR241000', 'KXBTC15M-26MAR241015'],
    },
  });
  // Exact serialized wire form — no object-shaped channel entries
  assert.equal(
    JSON.stringify(msg),
    '{"id":1,"cmd":"subscribe","params":{"channels":["orderbook_delta","trade"],"market_tickers":["KXBTC15M-26MAR241000","KXBTC15M-26MAR241015"]}}'
  );
});

test('subscribe rejects object channel shapes by normalizing to names only', () => {
  const msg = buildSubscribeMessage({
    id: 2,
    channels: [{ name: 'orderbook_delta', market_tickers: ['BAD'] }, 'fill'],
    marketTickers: ['MKT-A'],
  });
  assert.deepEqual(msg.params.channels, ['orderbook_delta', 'fill']);
  assert.deepEqual(msg.params.market_tickers, ['MKT-A']);
  assert.equal(typeof msg.params.channels[0], 'string');
});

test('unsubscribe wire JSON matches Kalshi WS v2 string-channel schema', () => {
  const msg = buildUnsubscribeMessage({
    id: 3,
    channels: ['orderbook_delta'],
    marketTickers: ['MKT-A'],
  });
  assert.equal(
    JSON.stringify(msg),
    '{"id":3,"cmd":"unsubscribe","params":{"channels":["orderbook_delta"],"market_tickers":["MKT-A"]}}'
  );
});

test('update_subscription wire JSON for add/delete/get_snapshot', () => {
  const msg = buildUpdateSubscriptionMessage({
    id: 4,
    sids: [9],
    marketTickers: ['MKT-B'],
    action: 'delete_markets',
  });
  assert.equal(
    JSON.stringify(msg),
    '{"id":4,"cmd":"update_subscription","params":{"sids":[9],"market_tickers":["MKT-B"],"action":"delete_markets"}}'
  );
});

test('fill-only subscribe omits market_tickers when none provided', () => {
  const msg = buildSubscribeMessage({
    id: 7,
    channels: ['fill'],
    marketTickers: [],
  });
  assert.deepEqual(msg.params, { channels: ['fill'] });
  assert.equal(JSON.stringify(msg), '{"id":7,"cmd":"subscribe","params":{"channels":["fill"]}}');
});
