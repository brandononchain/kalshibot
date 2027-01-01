#!/usr/bin/env node

/**
 * Kalshibot Server — Agentic Architecture (modernized)
 *
 * Defaults: DRY_RUN=true, bind 127.0.0.1, dashboard auth on control routes.
 */

require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { MasterAgent } = require('./agents');
const { createDashboardAuth } = require('./lib/dashboard-auth');

const PORT = process.env.PORT || 3333;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

const dryRunEnv = process.env.DRY_RUN;
const DRY_RUN = dryRunEnv === undefined ? true : dryRunEnv !== 'false';
const LIVE_TRADING_ACK = process.env.LIVE_TRADING_ACK === 'true';

const config = {
  KALSHI_API_KEY: process.env.KALSHI_API_KEY,
  KALSHI_PRIVATE_KEY_PATH: process.env.KALSHI_PRIVATE_KEY_PATH || './kalshi_private_key.pem',
  KALSHI_API_BASE: process.env.KALSHI_API_BASE || 'https://api.elections.kalshi.com',
  KALSHI_WS_URL: process.env.KALSHI_WS_URL || 'wss://api.elections.kalshi.com/trade-api/ws/v2',

  POLYMARKET_US_GATEWAY: process.env.POLYMARKET_US_GATEWAY || 'https://gateway.polymarket.us',
  POLYMARKET_US_WS_URL: process.env.POLYMARKET_US_WS_URL || 'wss://api.polymarket.us/v1/ws/markets',
  POLYMARKET_US_KEY_ID: process.env.POLYMARKET_US_KEY_ID || '',
  POLYMARKET_US_SECRET_KEY: process.env.POLYMARKET_US_SECRET_KEY || '',
  POLYMARKET_POLL_MS: parseInt(process.env.POLYMARKET_POLL_MS, 10) || 5000,
  // Legacy international endpoints kept only for optional tooling — trading uses US gateway
  POLYMARKET_GAMMA_API: process.env.POLYMARKET_GAMMA_API || 'https://gamma-api.polymarket.com',
  POLYMARKET_CLOB_API: process.env.POLYMARKET_CLOB_API || 'https://clob.polymarket.com',
  PAPER_SUMMARY_LOG_MS: parseInt(process.env.PAPER_SUMMARY_LOG_MS, 10) || 30000,
  PAPER_FILL_COOLDOWN_MS: parseInt(process.env.PAPER_FILL_COOLDOWN_MS, 10) || 2500,
  POST_FILL_COOLDOWN_MS: parseInt(process.env.POST_FILL_COOLDOWN_MS, 10)
    || parseInt(process.env.PAPER_FILL_COOLDOWN_MS, 10)
    || 2500,
  PAPER_FILL_LOG_MS: parseInt(process.env.PAPER_FILL_LOG_MS, 10) || 5000,
  PAPER_STARTING_CASH: parseFloat(process.env.PAPER_STARTING_CASH) || 300,
  // Paper fill realism (shared live DRY_RUN + backtest-maker)
  PAPER_FILL_MODEL: process.env.PAPER_FILL_MODEL || 'realistic',
  ORDER_ACK_LATENCY_MS: (() => {
    const v = parseInt(process.env.ORDER_ACK_LATENCY_MS, 10);
    return Number.isFinite(v) ? v : 200;
  })(),
  CANCEL_ACK_LATENCY_MS: (() => {
    const v = parseInt(process.env.CANCEL_ACK_LATENCY_MS, 10);
    return Number.isFinite(v) ? v : 50;
  })(),
  // Pro-rata cancels by default (`prorata`); set 0..1 for a fixed fraction.
  CANCEL_AHEAD_FRACTION: process.env.CANCEL_AHEAD_FRACTION || 'prorata',
  // KXBTC15M is NOT on Kalshi's maker-fee exception list → default M=0
  // (PDF maker M default 0; fee-schedule exceptions omit KXBTC15M; fee_type=quadratic).
  KALSHI_MAKER_FEE_MULTIPLIER: (() => {
    const v = parseFloat(process.env.KALSHI_MAKER_FEE_MULTIPLIER);
    return Number.isFinite(v) ? v : 0;
  })(),

  // Pre-close inventory risk (15m KXBTC15M defaults)
  NO_NEW_INVENTORY_SECS: parseInt(
    process.env.NEW_ENTRY_CUTOFF_SEC || process.env.NO_NEW_INVENTORY_SECS, 10
  ) || 180,
  NEW_ENTRY_CUTOFF_SEC: parseInt(
    process.env.NEW_ENTRY_CUTOFF_SEC || process.env.NO_NEW_INVENTORY_SECS, 10
  ) || 180,
  FLATTEN_SECS: parseInt(
    process.env.PRE_CLOSE_FLATTEN_SEC || process.env.FLATTEN_SECS, 10
  ) || 90,
  PRE_CLOSE_FLATTEN_SEC: parseInt(
    process.env.PRE_CLOSE_FLATTEN_SEC || process.env.FLATTEN_SECS, 10
  ) || 90,
  FLATTEN_ALLOW_TAKER: process.env.FLATTEN_ALLOW_TAKER !== 'false',
  INVENTORY_STOP_LOSS_CENTS: (() => {
    const v = parseFloat(process.env.INVENTORY_STOP_LOSS_CENTS);
    return Number.isFinite(v) ? v : 0;
  })(),
  STOP_LOSS_COOLDOWN_MS: parseInt(process.env.STOP_LOSS_COOLDOWN_MS, 10) || 30000,
  STALE_BOOK_GAP_MS: (() => {
    const v = parseInt(process.env.STALE_BOOK_GAP_MS, 10);
    return Number.isFinite(v) ? v : 2000;
  })(),
  // Inventory skew (cents/contract) — additive with AS_GAMMA; 0 → pure AS_GAMMA
  INVENTORY_SKEW_CENTS_PER_CONTRACT: (() => {
    const v = parseFloat(process.env.INVENTORY_SKEW_CENTS_PER_CONTRACT);
    return Number.isFinite(v) ? v : 0;
  })(),
  MAX_INVENTORY_SKEW_CENTS: (() => {
    const v = parseFloat(process.env.MAX_INVENTORY_SKEW_CENTS);
    return Number.isFinite(v) ? v : 5;
  })(),
  EXIT_URGENCY_START_SEC: (() => {
    const v = parseInt(process.env.EXIT_URGENCY_START_SEC, 10);
    return Number.isFinite(v) ? v : 180;
  })(),
  // 0 = disabled. Proposed wind-down: 300 (ramp opening size from 5m→flatten).
  INVENTORY_RAMP_DOWN_SEC: (() => {
    const v = parseInt(
      process.env.INVENTORY_RAMP_DOWN_SEC || process.env.INVENTORY_DECAY_START_SEC,
      10
    );
    return Number.isFinite(v) ? Math.max(0, v) : 0;
  })(),
  MAX_QUOTE_BOOK_SPREAD: (() => {
    const v = parseFloat(process.env.MAX_QUOTE_BOOK_SPREAD);
    return Number.isFinite(v) ? v : 0.25;
  })(),

  // BTC-momentum adverse-selection filter (default OFF)
  MOMENTUM_FILTER: process.env.MOMENTUM_FILTER === 'true',
  MOMENTUM_FILTER_BPS: (() => {
    const v = parseFloat(process.env.MOMENTUM_FILTER_BPS);
    return Number.isFinite(v) ? Math.max(0, v) : 8;
  })(),
  MOMENTUM_FILTER_MID_DRIFT: (() => {
    const v = parseFloat(process.env.MOMENTUM_FILTER_MID_DRIFT);
    return Number.isFinite(v) ? Math.max(0, v) : 0.01;
  })(),
  MOMENTUM_FILTER_STRIKE_PCT: (() => {
    const v = parseFloat(process.env.MOMENTUM_FILTER_STRIKE_PCT);
    return Number.isFinite(v) ? Math.max(0, v) : 0.0015;
  })(),
  MOMENTUM_FILTER_WIDEN_TICKS: (() => {
    const v = parseInt(process.env.MOMENTUM_FILTER_WIDEN_TICKS, 10);
    return Number.isFinite(v) ? Math.max(0, v) : 1;
  })(),
  MOMENTUM_FILTER_MIN_SEC: (() => {
    const v = parseInt(process.env.MOMENTUM_FILTER_MIN_SEC, 10);
    return Number.isFinite(v) ? Math.max(0, v) : 45;
  })(),

  // Regime-adaptive half-spread / max inventory (default OFF)
  REGIME_ADAPTIVE: process.env.REGIME_ADAPTIVE === 'true',
  REGIME_MIN_HALF_SPREAD: (() => {
    const v = parseFloat(process.env.REGIME_MIN_HALF_SPREAD);
    return Number.isFinite(v) ? v : 0.025;
  })(),
  REGIME_MAX_HALF_SPREAD: (() => {
    const v = parseFloat(process.env.REGIME_MAX_HALF_SPREAD);
    return Number.isFinite(v) ? v : 0.035;
  })(),
  REGIME_MIN_MAX_INVENTORY: (() => {
    const v = parseInt(process.env.REGIME_MIN_MAX_INVENTORY, 10);
    return Number.isFinite(v) ? Math.max(1, v) : 5;
  })(),
  REGIME_VOL_REF_BPS: (() => {
    const v = parseFloat(process.env.REGIME_VOL_REF_BPS);
    return Number.isFinite(v) ? v : 8;
  })(),
  REGIME_MOMENTUM_REF_BPS: (() => {
    const v = parseFloat(process.env.REGIME_MOMENTUM_REF_BPS);
    return Number.isFinite(v) ? v : 10;
  })(),

  // Multi-config shadow paper (JSON file path). Requires DRY_RUN=true.
  SHADOW_CONFIGS: process.env.SHADOW_CONFIGS || '',

  // Two-sided maker + toxic shield + exit protect
  BASE_HALF_SPREAD: parseFloat(process.env.BASE_HALF_SPREAD)
    || parseFloat(process.env.AS_DELTA)
    || 0.025,
  MAX_HALF_SPREAD: parseFloat(process.env.MAX_HALF_SPREAD) || 0.06,
  TOXIC_MOMENTUM_BPS: parseFloat(process.env.TOXIC_MOMENTUM_BPS) || 6,
  TOXIC_POLY_DELTA: (() => {
    const v = parseFloat(process.env.TOXIC_POLY_DELTA);
    return Number.isFinite(v) ? v : 0.08;
  })(),
  TOXIC_MOMENTUM_MS: parseInt(process.env.TOXIC_MOMENTUM_MS, 10) || 4000,
  EXIT_PROTECT_SECS: parseInt(process.env.EXIT_PROTECT_SECS, 10) || 20,
  EXIT_PROTECT_MIN_EDGE: parseFloat(process.env.EXIT_PROTECT_MIN_EDGE) || 0.01,
  STOP_LOSS_CENTS: parseFloat(process.env.STOP_LOSS_CENTS) || 0.08,
  VOL_SCALE_REF_BPS: parseFloat(process.env.VOL_SCALE_REF_BPS) || 8,
  LEGACY_LONG_ONLY: process.env.LEGACY_LONG_ONLY === 'true',
  TWO_SIDED_FLAT_QUOTING: process.env.TWO_SIDED_FLAT_QUOTING !== 'false',

  // Consensus fair-value anchor (calibrated BS ↔ Kalshi mid ↔ Poly lead-lag)
  BOOK_MID_WEIGHT: parseFloat(process.env.BOOK_MID_WEIGHT) || 0.65,
  MAX_FAIR_MID_DEV: parseFloat(process.env.MAX_FAIR_MID_DEV) || 0.06,
  POLY_LEAD_WEIGHT: (() => {
    const v = parseFloat(process.env.POLY_LEAD_WEIGHT);
    return Number.isFinite(v) ? v : 0;
  })(),

  // Legacy POLY_ARB_* taker — off by default (use Poly WS for lead-lag only)
  ENABLE_POLY_ARB_TAKER: process.env.ENABLE_POLY_ARB_TAKER === 'true',
  // DIRECTIONAL_YES/NO taker — hard-disabled when MAKER_QUOTING=true unless true
  ENABLE_DIRECTIONAL_TAKER: process.env.ENABLE_DIRECTIONAL_TAKER === 'true',

  SERIES_TICKER: process.env.SERIES_TICKER || 'KXBTC15M',
  SLOT_DURATION: parseInt(process.env.SLOT_DURATION, 10) || 900,

  MIN_EDGE: parseFloat(process.env.MIN_EDGE) || 10.0,
  MIN_DIVERGENCE: parseFloat(process.env.MIN_DIVERGENCE) || 15.0,
  TRADING_WINDOW: parseInt(process.env.TRADING_WINDOW, 10) || 4,
  MIN_CONTRACT_PRICE: parseInt(process.env.MIN_CONTRACT_PRICE, 10) || 35,
  MAX_CONTRACT_PRICE: parseInt(process.env.MAX_CONTRACT_PRICE, 10) || 65,

  TREND_ENABLED: process.env.TREND_ENABLED !== 'false',
  TREND_FAST_PERIOD: parseInt(process.env.TREND_FAST_PERIOD, 10) || 720,
  TREND_SLOW_PERIOD: parseInt(process.env.TREND_SLOW_PERIOD, 10) || 2700,
  TREND_ROC_WINDOW: parseInt(process.env.TREND_ROC_WINDOW, 10) || 1800,
  TREND_ROC_THRESHOLD: parseFloat(process.env.TREND_ROC_THRESHOLD) || 0.02,
  TREND_BOOST: parseFloat(process.env.TREND_BOOST) || 0.25,
  TREND_PENALTY: parseFloat(process.env.TREND_PENALTY) || 0.40,

  KALSHI_TAKER_FEE_RATE: parseFloat(process.env.KALSHI_TAKER_FEE_RATE) || 0.07,

  USE_KELLY_SIZING: process.env.USE_KELLY_SIZING !== 'false',
  KELLY_FRACTION: parseFloat(process.env.KELLY_FRACTION) || 0.08,

  // $300 pilot risk profile (override for $3k scale)
  MAX_POSITION_SIZE: parseFloat(process.env.MAX_POSITION_SIZE) || 15,
  MAX_NET_INVENTORY: parseFloat(process.env.MAX_NET_INVENTORY) || 45,
  DAILY_LOSS_LIMIT: parseFloat(process.env.DAILY_LOSS_LIMIT) || 24,
  // Risk calendar day timezone (IANA). UTC default; pilot docs use America/Chicago.
  DAILY_RISK_TZ: process.env.DAILY_RISK_TZ || 'UTC',
  DAILY_STOP_FLATTEN_SLIPPAGE: (() => {
    const v = parseFloat(process.env.DAILY_STOP_FLATTEN_SLIPPAGE);
    return Number.isFinite(v) ? Math.max(0, v) : 0.03;
  })(),
  DAILY_STOP_FLATTEN_RETRIES: (() => {
    const v = parseInt(process.env.DAILY_STOP_FLATTEN_RETRIES, 10);
    return Number.isFinite(v) ? Math.max(1, v) : 3;
  })(),
  // Hard live-order caps — REQUIRED (must be set) before live trading is allowed.
  // Unset → OrderExecutor forces DRY_RUN even with LIVE_TRADING_ACK.
  MAX_CONTRACTS_PER_ORDER: (() => {
    const raw = process.env.MAX_CONTRACTS_PER_ORDER;
    if (raw === undefined || raw === '') return null;
    const v = parseInt(raw, 10);
    return Number.isFinite(v) && v > 0 ? v : null;
  })(),
  MAX_TOTAL_EXPOSURE_USD: (() => {
    const raw = process.env.MAX_TOTAL_EXPOSURE_USD;
    if (raw === undefined || raw === '') return null;
    const v = parseFloat(raw);
    return Number.isFinite(v) && v > 0 ? v : null;
  })(),
  DRAWDOWN_PCT: parseFloat(process.env.DRAWDOWN_PCT) || 0.15,
  STALE_FEED_MS: parseInt(process.env.STALE_FEED_MS, 10) || 15000,
  MAX_POSITIONS_PER_CONTRACT: parseInt(process.env.MAX_POSITIONS_PER_CONTRACT, 10) || 1,
  MAX_TOTAL_OPEN_POSITIONS: parseInt(process.env.MAX_TOTAL_OPEN_POSITIONS, 10) || 10,

  DRY_RUN,
  LIVE_TRADING_ACK,

  MAKER_QUOTING: process.env.MAKER_QUOTING !== 'false',
  // Live maker REST pacing / re-quote guards (pilot safety after #32)
  LIVE_MIN_REQUOTE_MS: (() => {
    const v = parseInt(process.env.LIVE_MIN_REQUOTE_MS, 10);
    return Number.isFinite(v) && v >= 0 ? v : 1000;
  })(),
  LIVE_POST_FILL_REQUOTE_MS: (() => {
    const v = parseInt(process.env.LIVE_POST_FILL_REQUOTE_MS, 10);
    return Number.isFinite(v) && v >= 0 ? v : 2000;
  })(),
  LIVE_REQUOTE_HYSTERESIS: (() => {
    const v = parseFloat(process.env.LIVE_REQUOTE_HYSTERESIS);
    return Number.isFinite(v) && v > 0 ? v : 0.01;
  })(),
  LIVE_REST_WRITE_RATE_PER_SEC: (() => {
    const v = parseFloat(process.env.LIVE_REST_WRITE_RATE_PER_SEC);
    return Number.isFinite(v) && v > 0 ? v : 5;
  })(),
  LIVE_REST_WRITE_BURST: (() => {
    const v = parseInt(process.env.LIVE_REST_WRITE_BURST, 10);
    return Number.isFinite(v) && v > 0 ? v : 8;
  })(),
  LIVE_429_TRIP_COUNT: (() => {
    const v = parseInt(process.env.LIVE_429_TRIP_COUNT, 10);
    return Number.isFinite(v) && v > 0 ? v : 5;
  })(),
  LIVE_429_PAUSE_MS: (() => {
    const v = parseInt(process.env.LIVE_429_PAUSE_MS, 10);
    return Number.isFinite(v) && v >= 0 ? v : 15000;
  })(),
  LIVE_TICKER_STACK_PAUSE_MS: (() => {
    const v = parseInt(process.env.LIVE_TICKER_STACK_PAUSE_MS, 10);
    return Number.isFinite(v) && v >= 0 ? v : 5000;
  })(),
  KALSHI_HTTP_WRITE_MAX_RETRIES: (() => {
    const v = parseInt(process.env.KALSHI_HTTP_WRITE_MAX_RETRIES, 10);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  })(),
  AS_GAMMA: parseFloat(process.env.AS_GAMMA) || 0.1,
  AS_DELTA: parseFloat(process.env.AS_DELTA)
    || parseFloat(process.env.BASE_HALF_SPREAD)
    || 0.025,
  TOXIC_SIGMA_THRESHOLD: parseFloat(process.env.TOXIC_SIGMA_THRESHOLD) || 2.5,
  TOXIC_CANCEL_COOLDOWN_MS: parseInt(process.env.TOXIC_CANCEL_COOLDOWN_MS, 10) || 2000,
  SIGMA_FLOOR: parseFloat(process.env.SIGMA_FLOOR) || 1e-4,

  DASHBOARD_TOKEN: process.env.DASHBOARD_TOKEN || '',
  DASHBOARD_USER: process.env.DASHBOARD_USER || '',
  DASHBOARD_PASS: process.env.DASHBOARD_PASS || '',
  SOCKET_CORS_ORIGIN: process.env.SOCKET_CORS_ORIGIN || `http://${BIND_HOST}:${PORT}`,
};

const auth = createDashboardAuth(config);

const app = express();
app.use(express.json({ limit: '64kb' }));
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: config.SOCKET_CORS_ORIGIN === '*' ? false : config.SOCKET_CORS_ORIGIN,
    methods: ['GET', 'POST'],
  },
});

app.use(express.static(path.join(__dirname, 'public')));

// Shadow paper is paper-only — refuse boot when DRY_RUN is false and SHADOW_CONFIGS is set.
if (config.SHADOW_CONFIGS && !config.DRY_RUN) {
  console.error('FATAL: SHADOW_CONFIGS requires DRY_RUN=true (no live-order shadow paths)');
  process.exit(1);
}

const agent = new MasterAgent(config);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    botRunning: agent.running,
    dryRun: config.DRY_RUN,
    liveAck: config.LIVE_TRADING_ACK,
    bindHost: BIND_HOST,
  });
});

app.get('/api/status', (req, res) => {
  const maker = agent.registry.get('maker-quoter');
  const paper = maker?.getPaperStatus?.() || null;
  const shadowMgr = agent.registry.get('shadow-paper-manager');
  const shadow = shadowMgr?.getStatus?.() || { enabled: false, configs: [] };
  const kalshi = agent.registry.get('kalshi-market-data');
  const poly = agent.registry.get('polymarket-price-feed');
  const state = agent.state;
  const active = state?.activeMarkets?.[0] || null;
  const kalshiCloseMs = active?.closeTime ?? null;
  const kalshiStrike = active?.floorStrike ?? null;
  let kalshiMid = null;
  if (active && Number.isFinite(active.yesBid) && Number.isFinite(active.yesAsk)) {
    kalshiMid = (active.yesBid + active.yesAsk) / 2;
  }
  const polymarket = poly?.getStatus?.(kalshiCloseMs, kalshiMid, kalshiStrike) || {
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
    strikeMatched: false,
    polyStrike: null,
    arbSpread: null,
  };
  const riskMgr = agent.registry.get('risk-manager');
  const makerUnreal = Number(paper?.unrealizedPnL) || 0;
  const dailyLoss = riskMgr?.getDailyLossStatus?.({ unrealizedPnL: makerUnreal }) || null;
  const riskStatus = riskMgr
    ? {
      halted: Boolean(riskMgr.halted || dailyLoss?.quotesPaused || dailyLoss?.tripped),
      haltReason: riskMgr.haltReason || dailyLoss?.reason || null,
      quotesPaused: Boolean(dailyLoss?.quotesPaused || dailyLoss?.tripped),
      shouldFlatten: Boolean(dailyLoss?.shouldFlatten || dailyLoss?.flattenRequested),
      dailyLossLimit: riskMgr.dailyLossLimit,
      dailyRiskTz: riskMgr.dailyRiskTz || config.DAILY_RISK_TZ,
      day: dailyLoss?.day || null,
      realizedPnL: dailyLoss?.realizedPnL ?? null,
      unrealizedPnL: dailyLoss?.unrealizedPnL ?? makerUnreal,
      totalPnL: dailyLoss?.totalPnL ?? null,
      pausedUntil: dailyLoss?.pausedUntil ?? null,
      tripAt: dailyLoss?.tripAt ?? dailyLoss?.lastTrip?.at ?? null,
      lastTrip: dailyLoss?.lastTrip ?? null,
      maxContractsPerOrder: config.MAX_CONTRACTS_PER_ORDER,
      maxTotalExposureUsd: config.MAX_TOTAL_EXPOSURE_USD,
    }
    : null;
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    botRunning: Boolean(agent.running),
    dryRun: config.DRY_RUN,
    liveAck: config.LIVE_TRADING_ACK,
    bindHost: BIND_HOST,
    seriesTicker: config.SERIES_TICKER,
    wsHealthy: Boolean(kalshi?.getWs?.()?.isHealthy?.()),
    polymarket,
    paper,
    shadow,
    risk: riskStatus,
    dailyLoss,
    momentumFilter: Boolean(config.MOMENTUM_FILTER),
    regimeAdaptive: Boolean(config.REGIME_ADAPTIVE),
  });
});

app.get('/api/shadow', (req, res) => {
  const shadowMgr = agent.registry.get('shadow-paper-manager');
  const shadow = shadowMgr?.getStatus?.() || { enabled: false, configs: [] };
  res.json({
    status: 'ok',
    dryRun: config.DRY_RUN,
    ...shadow,
  });
});

app.get('/api/shadow/:name', (req, res) => {
  const shadowMgr = agent.registry.get('shadow-paper-manager');
  const shadow = shadowMgr?.getStatus?.() || { enabled: false, configs: [] };
  const row = (shadow.configs || []).find(
    (c) => c.name === req.params.name || c.label === req.params.name
  );
  if (!row) {
    return res.status(404).json({ status: 'error', error: 'shadow config not found' });
  }
  res.json({ status: 'ok', dryRun: config.DRY_RUN, config: row });
});

app.post('/api/bot/start', auth.requireAuth, (req, res) => {
  if (agent.running) {
    return res.json({ status: 'already_running' });
  }
  res.json({ status: 'starting', dryRun: config.DRY_RUN });
  agent.start()
    .then(() => {
      // Only advertise running after start() succeeds (start() clears running on failure)
      io.emit('bot:status', { running: agent.running, dryRun: config.DRY_RUN });
    })
    .catch((err) => {
      console.error('[Server] Bot start failed:', err.message);
      io.emit('bot:status', { running: false, error: err.message });
    });
});

app.post('/api/bot/stop', auth.requireAuth, (req, res) => {
  if (!agent.running) {
    return res.json({ status: 'already_stopped' });
  }
  agent.stop();
  io.emit('bot:status', { running: false });
  res.json({ status: 'stopped' });
});

app.get('/api/bot/status', (req, res) => {
  res.json({ running: agent.running, dryRun: config.DRY_RUN });
});

app.get('/api/state', (req, res) => {
  if (agent && agent.state) {
    res.json(agent.state.getSnapshot());
  } else {
    res.json({ error: 'Agent not started' });
  }
});

app.post('/api/save', auth.requireAuth, (req, res) => {
  if (agent && agent.state) {
    agent.state.saveNow();
    res.json({ status: 'saved' });
  } else {
    res.json({ error: 'Agent not started' });
  }
});

app.get('/api/ml', (req, res) => {
  const mlScorer = agent.registry.get('ml-signal-scorer');
  if (mlScorer) {
    const mlPipeline = require('./lib/ml-pipeline');
    res.json(mlPipeline.describe());
  } else {
    res.json({ trained: false, note: 'ML scorer not initialized' });
  }
});

app.get('/api/skills', (req, res) => {
  res.json({
    skills: agent.registry.describeAll(),
    orchestrator: agent.orchestrator.describe(),
  });
});

app.get('/api/risk', (req, res) => {
  const risk = agent.registry.get('risk-manager');
  if (!risk || !agent.state) return res.json({ error: 'not_ready' });
  res.json(risk._getPositionLimits(agent.state));
});

io.use((socket, next) => {
  // Allow read-only UI without auth; control emits still go server→client only.
  // If DASHBOARD_TOKEN is set, require it for socket connections that send control events.
  socket.data.authorized = auth.socketAuthorized(socket.handshake);
  next();
});

io.on('connection', (socket) => {
  console.log(`[Server] UI connected: ${socket.id} auth=${socket.data.authorized}`);

  socket.emit('bot:status', { running: agent.running, dryRun: config.DRY_RUN });
  if (agent.state) {
    socket.emit('snapshot', agent.state.getSnapshot());
  }

  socket.on('bot:start', () => {
    if (!socket.data.authorized && auth.required) {
      socket.emit('error', { message: 'unauthorized' });
      return;
    }
    if (!agent.running) {
      agent.start().catch((err) => socket.emit('bot:status', { running: false, error: err.message }));
    }
  });

  socket.on('bot:stop', () => {
    if (!socket.data.authorized && auth.required) {
      socket.emit('error', { message: 'unauthorized' });
      return;
    }
    if (agent.running) agent.stop();
    io.emit('bot:status', { running: false });
  });

  const events = [
    'price:binance', 'price:redstone', 'balance', 'markets',
    'intent', 'model', 'trade',
    'order:pending', 'order:removed',
    'position:open', 'position:close', 'position:updated',
    'stats', 'connection:kalshi', 'connection:polymarket', 'connection:binance',
  ];

  const handlers = {};
  for (const event of events) {
    handlers[event] = (data) => socket.emit(event, data);
    if (agent.state) {
      agent.state.on(event, handlers[event]);
    }
  }

  socket.on('disconnect', () => {
    console.log(`[Server] UI disconnected: ${socket.id}`);
    for (const event of events) {
      try {
        if (agent.state) agent.state.removeListener(event, handlers[event]);
      } catch (_) { /* ignore */ }
    }
  });
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`\n  KALSHIBOT MISSION CONTROL (Quant Modernization)`);
  console.log(`  Dashboard:  http://${BIND_HOST}:${PORT}`);
  console.log(`  Mode: ${config.DRY_RUN ? 'DRY_RUN' : 'LIVE'} | LIVE_TRADING_ACK=${config.LIVE_TRADING_ACK}`);
  console.log(`  Risk pilot: max$${config.MAX_POSITION_SIZE}/mkt | net$${config.MAX_NET_INVENTORY} | daily-$${config.DAILY_LOSS_LIMIT} | dd${config.DRAWDOWN_PCT * 100}%`);
  console.log(`  Auth: ${auth.required ? 'REQUIRED on control routes' : 'NOT CONFIGURED (control routes return 401)'}`);
  console.log(`  Config: ${config.SERIES_TICKER} | MinEdge=${config.MIN_EDGE}% | MinDiv=${config.MIN_DIVERGENCE}%\n`);
  console.log('  Bot is IDLE. Use the dashboard toggle to start trading.\n');
});

process.on('SIGINT', () => {
  console.log('\n[Server] Shutting down...');
  if (agent.state) agent.state.saveNow();
  agent.stop();
  server.close();
  process.exit(0);
});
