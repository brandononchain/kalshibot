#!/usr/bin/env node
'use strict';

/**
 * Repair settlements + risk_daily using exchange-truth cash-flow accounting.
 *
 * Kalshi yes_total_cost / no_total_cost are lifetime turnover; revenue only pays
 * contracts held at settlement. PnL = Σ(fill cash flows) + revenue − fees.
 * Daily risk_daily.realized_pnl is set to the equity-aware day total (open
 * inventory marked at cost contributes 0, matching balance+cost − midnight).
 *
 * Usage:
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01 --dry-run
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01 --live
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01 --live --apply
 *
 * --dry-run (default): print per-market PnL + day total; do not write.
 * --apply: delete bogus/legacy settle rows for the day, rewrite settlements + risk_daily.
 * --live: fetch Kalshi fills + settlements (needs credentials).
 *
 * Sources:
 *   https://docs.kalshi.com/api-reference/portfolio/get-settlements
 *   https://docs.kalshi.com/api-reference/portfolio/get-fills
 */

const fs = require('fs');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const { riskDayKey } = require('../lib/daily-loss-guard');
const { normalizeSettlement } = require('../lib/kalshi-v2');
const {
  normalizeFill,
  dayBoundsMs,
  dayEquityAwareMarketPnL,
  dayCashFlowByMarket,
} = require('../lib/cash-flow-pnl');

function parseArgs(argv) {
  const out = {
    db: path.join(__dirname, '..', 'data', 'bot.db'),
    day: '2027-01-01',
    tz: process.env.DAILY_RISK_TZ || 'America/Chicago',
    live: false,
    dryRun: true,
    apply: false,
    fillsJson: null,
    settlementsJson: null,
    dailyLossLimit: Number(process.env.DAILY_LOSS_LIMIT) || 15,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--day') out.day = argv[++i];
    else if (a === '--tz') out.tz = argv[++i];
    else if (a === '--live') out.live = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--apply') {
      out.apply = true;
      out.dryRun = false;
    }
    else if (a === '--fills-json') out.fillsJson = argv[++i];
    else if (a === '--settlements-json') out.settlementsJson = argv[++i];
    else if (a === '--daily-loss-limit') out.dailyLossLimit = Number(argv[++i]);
  }
  return out;
}

function isSuspectSettlement(row) {
  const id = String(row.order_id || '');
  if (!id.startsWith('settle-')) return false;
  const filled = Number(row.filled) || 0;
  const pnl = Number(row.pnl) || 0;
  // Cents-as-dollars typically yields |pnl| ≫ contracts (e.g. 800 vs 8)
  // Also flag turnover-style losses (|pnl| ≈ total_cost with tiny/zero payout)
  return Math.abs(pnl) > Math.max(25, filled * 2 + 1);
}

function isDaySettleRow(row, day, tz) {
  const id = String(row.order_id || '');
  if (!id.startsWith('settle-')) return false;
  const at = Number(row.settled_at) || 0;
  if (at) return riskDayKey(at, tz) === day;
  return id.includes(day) || true;
}

function isLegacySettleId(orderId) {
  return /^settle-.+-(yes|no)$/.test(String(orderId || ''));
}

/**
 * Recompute risk_daily from equity-aware cash-flow markets (not settlements table alone).
 */
function recomputeRiskDailyFromMarkets(store, day, {
  markets = [],
  totalEquityPnl = 0,
  dryRun = false,
  dailyLossLimit = 15,
  startEquity = null,
} = {}) {
  const existing = store.getDailyRisk(day);
  const realized = totalEquityPnl;
  const next = {
    day_utc: day,
    realized_pnl: realized,
    peak_equity: existing.peak_equity || 0,
    halted: realized <= -dailyLossLimit ? 1 : (existing.halted || 0),
    halt_reason: realized <= -dailyLossLimit
      ? 'daily_loss_stop'
      : (existing.halt_reason || null),
    trip_at: existing.trip_at ?? null,
    start_equity: startEquity != null ? startEquity : (existing.start_equity ?? null),
    display_realized_pnl: existing.display_realized_pnl ?? 0,
  };
  if (!dryRun) store.saveDailyRisk(next);
  return { realized, markets: markets.length, next };
}

/** @deprecated settlements-only rebuild — kept for old tests, prefer cash-flow */
function recomputeRiskDaily(store, day, { dryRun = false, tz = 'America/Chicago' } = {}) {
  const timeZone = store._repairTz || tz;
  let realized = 0;
  for (const r of store.listSettlements()) {
    const at = Number(r.settled_at) || 0;
    const rowDay = at ? riskDayKey(at, timeZone) : null;
    if (rowDay === day) realized += Number(r.pnl) || 0;
  }
  const existing = store.getDailyRisk(day);
  const next = {
    day_utc: day,
    realized_pnl: realized,
    peak_equity: existing.peak_equity || 0,
    halted: Math.abs(realized) >= 15 ? 1 : 0,
    halt_reason: Math.abs(realized) >= 15 && realized < 0 ? 'daily_loss_stop' : null,
    trip_at: existing.trip_at ?? null,
  };
  if (!dryRun) store.saveDailyRisk(next);
  return { realized, rows: 0, next };
}

function computeDayRepair({
  fills = [],
  settlements = [],
  day,
  tz = 'America/Chicago',
} = {}) {
  const { startMs, endMs } = dayBoundsMs(day, tz);
  const normFills = fills.map((f) => (f.cashFlow != null ? f : normalizeFill(f))).filter(Boolean);
  const normSettles = settlements.map((s) => (
    s?.settlementCashIn != null || s?.traded != null
      ? s
      : normalizeSettlement(s)
  )).filter(Boolean);

  const equityAware = dayEquityAwareMarketPnL({
    fills: normFills,
    settlements: normSettles,
    startMs,
    endMs,
  });
  const raw = dayCashFlowByMarket({
    fills: normFills,
    settlements: normSettles,
    startMs,
    endMs,
  });
  return {
    startMs,
    endMs,
    markets: equityAware.markets,
    totalEquityPnl: equityAware.totalEquityPnl,
    totalCashFlowPnl: equityAware.totalCashFlowPnl,
    rawTotalPnl: raw.totalPnl,
  };
}

function printDryRun(report, day) {
  console.log(`\n=== dry-run cash-flow repair day=${day} ===`);
  for (const m of report.markets) {
    const legacy = m.legacyTurnoverPnl;
    console.log(
      `  ${m.ticker}`
      + ` equityPnL=${m.equityPnl.toFixed(4)}`
      + ` cashFlow=${m.pnl.toFixed(4)}`
      + ` fillCash=${m.fillCash.toFixed(4)}`
      + ` settleCash=${m.settleCash.toFixed(4)}`
      + ` revenue=${m.revenue.toFixed(4)}`
      + ` fees=${((m.fillFees || 0) + (m.settlementFees || 0)).toFixed(4)}`
      + (legacy != null ? ` legacyTurnover=${Number(legacy).toFixed(4)}` : '')
      + (m.openCost ? ` openCost=${m.openCost.toFixed(4)}` : '')
    );
  }
  console.log(
    `DAY TOTAL equityPnL=${report.totalEquityPnl.toFixed(4)} `
    + `cashFlow=${report.totalCashFlowPnl.toFixed(4)}`
  );
}

async function loadExchangeData(opts) {
  let fills = [];
  let settlements = [];

  if (opts.fillsJson) {
    fills = JSON.parse(fs.readFileSync(opts.fillsJson, 'utf8'));
    if (fills.fills) fills = fills.fills;
  }
  if (opts.settlementsJson) {
    settlements = JSON.parse(fs.readFileSync(opts.settlementsJson, 'utf8'));
    if (settlements.settlements) settlements = settlements.settlements;
  }

  if (opts.live) {
    const KalshiClient = require('../bot/kalshi');
    const client = new KalshiClient({
      KALSHI_API_KEY: process.env.KALSHI_API_KEY,
      KALSHI_PRIVATE_KEY_PATH: process.env.KALSHI_PRIVATE_KEY_PATH,
      LIVE_REST_WRITE_RATE_PER_SEC: 4,
      LIVE_REST_WRITE_BURST: 6,
    });
    const [fr, sr] = await Promise.all([
      client.fetchFills({ limit: 200 }),
      client.fetchSettlements({ limit: 200 }),
    ]);
    fills = fills.concat(fr.fills || []);
    settlements = settlements.concat(sr.settlements || []);
  }

  return { fills, settlements };
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!fs.existsSync(opts.db)) {
    console.error(`DB not found: ${opts.db}`);
    process.exit(1);
  }
  const store = new TradingStore(opts.db);
  store._repairTz = opts.tz;

  const all = store.listSettlements();
  const dayRows = all.filter((r) => isDaySettleRow(r, opts.day, opts.tz));
  const suspect = all.filter(isSuspectSettlement);
  const legacy = all.filter((r) => isLegacySettleId(r.order_id));

  console.log(
    `Store settle rows: ${all.length} total, ${dayRows.length} on ${opts.day}, `
    + `${suspect.length} suspect, ${legacy.length} legacy`
  );

  const { fills, settlements } = await loadExchangeData(opts);
  if (!fills.length && !settlements.length && !opts.live && !opts.fillsJson) {
    console.error(
      'No fills/settlements loaded. Pass --live and/or --fills-json / --settlements-json.'
    );
    process.exit(1);
  }

  const report = computeDayRepair({
    fills,
    settlements,
    day: opts.day,
    tz: opts.tz,
  });
  printDryRun(report, opts.day);

  if (opts.dryRun && !opts.apply) {
    console.log('\n(dry-run only — pass --apply to write settlements + risk_daily)');
    return;
  }

  // Delete all settle-* rows for the day (bogus, legacy, prior cash-flow)
  for (const r of store.listSettlements()) {
    if (!isDaySettleRow(r, opts.day, opts.tz) && !isSuspectSettlement(r)) continue;
    console.log(`  DELETE ${r.order_id} ticker=${r.ticker} pnl=${r.pnl}`);
    store.deleteSettlement(r.order_id);
  }
  for (const r of store.listSettlements()) {
    if (isLegacySettleId(r.order_id)) {
      console.log(`  DELETE legacy ${r.order_id}`);
      store.deleteSettlement(r.order_id);
    }
  }

  // Re-book one settle-{ticker} per market with cash-flow PnL
  for (const m of report.markets) {
    const s = m.settlement;
    if (!s && Math.abs(m.equityPnl) < 1e-12 && Math.abs(m.pnl) < 1e-12) continue;
    const settleId = `settle-${m.ticker}`;
    const settledAt = s?.settledAt || report.startMs + 1;
    const yesCount = Number(s?.yesCount) || 0;
    const noCount = Number(s?.noCount) || 0;
    const signed = Number.isFinite(s?.signedQty) ? s.signedQty : (yesCount - noCount);
    const side = signed >= 0 ? 'yes' : 'no';
    const result = s?.result || null;
    console.log(
      `  BOOK ${settleId} equityPnL=${m.equityPnl.toFixed(4)} cashFlow=${m.pnl.toFixed(4)}`
    );
    store.recordSettlement({
      orderId: settleId,
      ticker: m.ticker,
      side,
      filled: Math.max(yesCount, noCount, Math.abs(signed) || 1),
      won: result ? side === result : false,
      pnl: m.equityPnl,
      payout: m.revenue,
      cost: s?.cost || 0,
      result,
      settledAt,
    });
  }

  const existing = store.getDailyRisk(opts.day);
  let startEquity = existing.start_equity;
  if (startEquity == null && Number.isFinite(Number(process.env.REPAIR_START_EQUITY))) {
    startEquity = Number(process.env.REPAIR_START_EQUITY);
  }

  const recomputed = recomputeRiskDailyFromMarkets(store, opts.day, {
    markets: report.markets,
    totalEquityPnl: report.totalEquityPnl,
    dryRun: false,
    dailyLossLimit: opts.dailyLossLimit,
    startEquity,
  });
  console.log(
    `risk_daily[${opts.day}] realized_pnl=${recomputed.next.realized_pnl}`
    + (startEquity != null ? ` start_equity=${startEquity}` : '')
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  isSuspectSettlement,
  recomputeRiskDaily,
  recomputeRiskDailyFromMarkets,
  computeDayRepair,
  parseArgs,
  isLegacySettleId,
  isDaySettleRow,
};
