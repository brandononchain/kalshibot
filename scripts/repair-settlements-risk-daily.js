#!/usr/bin/env node
'use strict';

/**
 * Repair settlements + risk_daily using exchange-truth accounting.
 *
 * Day total prefers balance/equity delta when start equity is known:
 *   dayPnL = endEquity − startEquity
 * SOD sources (never overwrite persisted): persisted → START_EQUITY /
 * REPAIR_START_EQUITY → fill reconstruction (last resort, loud log).
 *
 * Per-market PnL uses fill cash flows with purchased_side / bot_orders hints
 * (maker_ask vs maker_no_bid) plus YES+NO auto-net credits ($1/pair) and
 * settlement revenue − fees. Do NOT use revenue − yes/no_total_cost.
 *
 * Usage:
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01 --dry-run
 *   START_EQUITY=123.06 node scripts/repair-settlements-risk-daily.js \
 *     --db data/bot.db --day 2027-01-01 --live --end-equity 124.26 --dry-run
 *   ... --apply
 *
 * Sources:
 *   https://docs.kalshi.com/api-reference/portfolio/get-settlements
 *   https://docs.kalshi.com/api-reference/portfolio/get-fills
 *   https://docs.kalshi.com/websockets/user-fills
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
  buildOrderHintMap,
  resolveStartEquity,
  readEnvStartEquity,
  equityDailyPnL,
  computeEquity,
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
    startEquity: null,
    endEquity: null,
    endBalance: null,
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
    else if (a === '--start-equity') out.startEquity = Number(argv[++i]);
    else if (a === '--end-equity') out.endEquity = Number(argv[++i]);
    else if (a === '--end-balance') out.endBalance = Number(argv[++i]);
    else if (a === '--daily-loss-limit') out.dailyLossLimit = Number(argv[++i]);
  }
  return out;
}

function isSuspectSettlement(row) {
  const id = String(row.order_id || '');
  if (!id.startsWith('settle-')) return false;
  const filled = Number(row.filled) || 0;
  const pnl = Number(row.pnl) || 0;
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
    // Preserve existing SOD unless explicitly provided
    start_equity: startEquity != null ? startEquity : (existing.start_equity ?? null),
    display_realized_pnl: existing.display_realized_pnl ?? 0,
  };
  if (!dryRun) store.saveDailyRisk(next);
  return { realized, markets: markets.length, next };
}

/** @deprecated settlements-only rebuild — kept for old tests */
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
  orderHintsByOrderId = null,
  startEquity = null,
  endEquity = null,
  persistedStartEquity = null,
  envStartEquity = null,
} = {}) {
  const { startMs, endMs } = dayBoundsMs(day, tz);
  const hintMap = orderHintsByOrderId || buildOrderHintMap();
  const normFills = fills.map((f) => {
    if (f.cashFlow != null && f.intentSource) return f;
    const hint = hintMap.get(String(f.order_id || f.orderId || ''));
    return normalizeFill(f, hint);
  }).filter(Boolean);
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
    orderHintsByOrderId: hintMap,
  });
  const raw = dayCashFlowByMarket({
    fills: normFills,
    settlements: normSettles,
    startMs,
    endMs,
    orderHintsByOrderId: hintMap,
  });

  const sod = resolveStartEquity({
    persistedStartEquity,
    envStartEquity: startEquity ?? envStartEquity ?? readEnvStartEquity(),
    equityNow: endEquity,
    cashNow: endEquity,
    fills: normFills,
    settlements: normSettles,
    dayKey: day,
    timeZone: tz,
    orderHintsByOrderId: hintMap,
  });

  let balanceDayPnl = null;
  if (Number.isFinite(Number(endEquity)) && Number.isFinite(Number(sod.startEquity))) {
    balanceDayPnl = equityDailyPnL({
      equityNow: Number(endEquity),
      startOfDayEquity: Number(sod.startEquity),
    });
  }

  return {
    startMs,
    endMs,
    markets: equityAware.markets,
    totalEquityPnl: equityAware.totalEquityPnl,
    totalCashFlowPnl: equityAware.totalCashFlowPnl,
    rawTotalPnl: raw.totalPnl,
    ambiguousFills: equityAware.ambiguousFills || raw.ambiguousFills || 0,
    startEquity: sod.startEquity,
    sodSource: sod.source,
    balanceDayPnl,
    // Prefer balance delta for the day total when SOD+end are known
    dayTotal: balanceDayPnl != null ? balanceDayPnl : equityAware.totalEquityPnl,
  };
}

function printDryRun(report, day) {
  console.log(`\n=== dry-run repair day=${day} sodSource=${report.sodSource} ===`);
  for (const m of report.markets) {
    const legacy = m.legacyTurnoverPnl;
    console.log(
      `  ${m.ticker}`
      + ` pnl=${m.equityPnl.toFixed(4)}`
      + ` cashFlow=${m.pnl.toFixed(4)}`
      + ` fillCash=${m.fillCash.toFixed(4)}`
      + ` netting=${(m.nettingCash || 0).toFixed(4)}`
      + ` settleCash=${m.settleCash.toFixed(4)}`
      + (m.ambiguousCount ? ` ambiguousFills=${m.ambiguousCount}` : '')
      + (legacy != null ? ` legacyTurnover=${Number(legacy).toFixed(4)}` : '')
    );
  }
  console.log(
    `DAY TOTAL dayTotal=${Number(report.dayTotal).toFixed(4)}`
    + (report.balanceDayPnl != null
      ? ` balanceDelta=${report.balanceDayPnl.toFixed(4)}`
      : '')
    + ` fillEquityPnl=${Number(report.totalEquityPnl).toFixed(4)}`
    + ` startEquity=${Number(report.startEquity).toFixed(4)}`
    + ` sodSource=${report.sodSource}`
    + (report.ambiguousFills ? ` ambiguousFills=${report.ambiguousFills}` : '')
  );
}

async function loadExchangeData(opts) {
  let fills = [];
  let settlements = [];
  let liveBalance = null;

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
    const [fr, sr, bal] = await Promise.all([
      client.fetchFills({ limit: 200 }),
      client.fetchSettlements({ limit: 200 }),
      client.fetchBalance().catch(() => null),
    ]);
    fills = fills.concat(fr.fills || []);
    settlements = settlements.concat(sr.settlements || []);
    if (bal && Number.isFinite(Number(bal.total))) liveBalance = Number(bal.total);
  }

  return { fills, settlements, liveBalance };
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

  const { fills, settlements, liveBalance } = await loadExchangeData(opts);
  if (!fills.length && !settlements.length && !opts.live && !opts.fillsJson
    && opts.endEquity == null && opts.endBalance == null) {
    console.error(
      'No fills/settlements/end equity. Pass --live, --fills-json, or --end-equity.'
    );
    process.exit(1);
  }

  const existing = store.getDailyRisk(opts.day);
  const hintMap = buildOrderHintMap(store.listAllOrders?.() || []);
  const openPos = store.listOpenPositions?.() || [];
  const endBalance = opts.endBalance ?? liveBalance;
  let endEquity = opts.endEquity;
  if (endEquity == null && Number.isFinite(endBalance)) {
    endEquity = computeEquity({
      balanceTotal: endBalance,
      openPositions: openPos.map((p) => ({
        ticker: p.ticker,
        side: p.side,
        remainingContracts: p.remaining_contracts ?? p.filled_contracts,
        totalCost: p.total_cost,
        priceDecimal: p.price_dollars,
      })),
      mark: 'cost',
    }).equity;
  }

  const report = computeDayRepair({
    fills,
    settlements,
    day: opts.day,
    tz: opts.tz,
    orderHintsByOrderId: hintMap,
    startEquity: opts.startEquity,
    endEquity,
    persistedStartEquity: existing.start_equity,
    envStartEquity: readEnvStartEquity(),
  });
  printDryRun(report, opts.day);

  if (opts.dryRun && !opts.apply) {
    console.log('\n(dry-run only — pass --apply to write settlements + risk_daily)');
    return;
  }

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
      `  BOOK ${settleId} pnl=${m.equityPnl.toFixed(4)} cashFlow=${m.pnl.toFixed(4)}`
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

  // Persist SOD only if missing (never overwrite)
  let startEquity = existing.start_equity;
  if (startEquity == null && Number.isFinite(Number(report.startEquity))
    && report.sodSource !== 'fill_reconstruct') {
    startEquity = report.startEquity;
  } else if (startEquity == null && Number.isFinite(opts.startEquity)) {
    startEquity = opts.startEquity;
  } else if (startEquity == null && Number.isFinite(readEnvStartEquity())) {
    startEquity = readEnvStartEquity();
  }

  const dayTotal = report.dayTotal;
  const recomputed = recomputeRiskDailyFromMarkets(store, opts.day, {
    markets: report.markets,
    totalEquityPnl: dayTotal,
    dryRun: false,
    dailyLossLimit: opts.dailyLossLimit,
    startEquity,
  });
  console.log(
    `risk_daily[${opts.day}] realized_pnl=${recomputed.next.realized_pnl}`
    + (startEquity != null ? ` start_equity=${startEquity}` : '')
    + ` sodSource=${report.sodSource}`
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
