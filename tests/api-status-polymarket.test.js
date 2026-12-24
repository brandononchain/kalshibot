'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const PolymarketPriceFeed = require('../agents/skills/market-data/polymarket-price-feed');

/**
 * Mirror GET /api/status polymarket wiring without booting the full bot server.
 */
function buildStatusHandler(agentStub) {
  return (req, res) => {
    if (req.url !== '/api/status' || req.method !== 'GET') {
      res.writeHead(404);
      res.end();
      return;
    }
    const maker = agentStub.registry.get('maker-quoter');
    const paper = maker?.getPaperStatus?.() || null;
    const kalshi = agentStub.registry.get('kalshi-market-data');
    const poly = agentStub.registry.get('polymarket-price-feed');
    const polymarket = poly?.getStatus?.() || {
      connected: false,
      transport: 'none',
      slug: null,
      bid: null,
      ask: null,
      mid: null,
      updatedAt: null,
      rateLimitHits: 0,
      leadLagDelta: null,
      alignedWindow: false,
      arbSpread: null,
    };
    const body = JSON.stringify({
      status: 'ok',
      botRunning: Boolean(agentStub.running),
      dryRun: true,
      liveAck: false,
      wsHealthy: Boolean(kalshi?.getWs?.()?.isHealthy?.()),
      polymarket,
      paper,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  };
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

async function getJson(port, pathName) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`);
  assert.equal(res.status, 200);
  return res.json();
}

test('GET /api/status returns polymarket object with transport and BBO', async () => {
  const polySkill = new PolymarketPriceFeed();
  polySkill.feed = {
    getStatus: () => ({
      connected: true,
      transport: 'ws',
      slug: 'cpc-btc-updown-5m-2026-03-24-1435z',
      bid: 0.51,
      ask: 0.53,
      mid: 0.52,
      updatedAt: 1_700_000_000_000,
      rateLimitHits: 0,
    }),
  };

  const agentStub = {
    running: true,
    registry: {
      get: (name) => {
        if (name === 'polymarket-price-feed') return polySkill;
        if (name === 'maker-quoter') return { getPaperStatus: () => ({ mode: 'DRY_RUN', activeQuotes: [] }) };
        if (name === 'kalshi-market-data') return { getWs: () => ({ isHealthy: () => true }) };
        return null;
      },
    },
  };

  const { server, port } = await listen(buildStatusHandler(agentStub));
  try {
    const body = await getJson(port, '/api/status');
    assert.equal(body.status, 'ok');
    assert.ok(body.polymarket);
    assert.equal(body.polymarket.connected, true);
    assert.equal(body.polymarket.transport, 'ws');
    assert.equal(body.polymarket.slug, 'cpc-btc-updown-5m-2026-03-24-1435z');
    assert.equal(body.polymarket.bid, 0.51);
    assert.equal(body.polymarket.ask, 0.53);
    assert.equal(body.polymarket.mid, 0.52);
    assert.equal(body.polymarket.updatedAt, 1_700_000_000_000);
    assert.equal(body.polymarket.rateLimitHits, 0);
    assert.equal(body.paper.mode, 'DRY_RUN');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /api/status defaults polymarket to none when feed missing', async () => {
  const agentStub = {
    running: false,
    registry: { get: () => null },
  };
  const { server, port } = await listen(buildStatusHandler(agentStub));
  try {
    const body = await getJson(port, '/api/status');
    assert.deepEqual(body.polymarket, {
      connected: false,
      transport: 'none',
      slug: null,
      bid: null,
      ask: null,
      mid: null,
      updatedAt: null,
      rateLimitHits: 0,
      leadLagDelta: null,
      alignedWindow: false,
      arbSpread: null,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
