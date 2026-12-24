'use strict';

/**
 * Kalshi Trade API WS v2 wire-message builders.
 *
 * Live servers reject object-shaped channel entries. Channels must be string
 * names with market_tickers at the top level of params.
 */

function buildSubscribeMessage({ id, channels, marketTickers }) {
  const channelNames = (channels || [])
    .map((c) => (typeof c === 'string' ? c : c?.name))
    .filter(Boolean);
  const params = { channels: channelNames };
  const tickers = (marketTickers || []).filter(Boolean);
  if (tickers.length) params.market_tickers = tickers;
  return { id, cmd: 'subscribe', params };
}

function buildUnsubscribeMessage({ id, channels, marketTickers }) {
  const channelNames = (channels || [])
    .map((c) => (typeof c === 'string' ? c : c?.name))
    .filter(Boolean);
  const params = { channels: channelNames };
  const tickers = (marketTickers || []).filter(Boolean);
  if (tickers.length) params.market_tickers = tickers;
  return { id, cmd: 'unsubscribe', params };
}

function buildUpdateSubscriptionMessage({ id, sids, marketTickers, action }) {
  return {
    id,
    cmd: 'update_subscription',
    params: {
      sids: Array.isArray(sids) ? sids : [sids],
      market_tickers: (marketTickers || []).filter(Boolean),
      action,
    },
  };
}

module.exports = {
  buildSubscribeMessage,
  buildUnsubscribeMessage,
  buildUpdateSubscriptionMessage,
};
