#!/usr/bin/env node
'use strict';

/**
 * One-time repair for live run #4 settlement units bug.
 *
 * Symptom: Kalshi `revenue: 800` (cents) was booked as +$800 into settlements /
 * risk_daily, disabling the daily stop. Also missed downtime settlements.
 *
 * Usage:
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01
 *   node scripts/repair-settlements-risk-daily.js --db data/bot.db --day 2027-01-01 --live
 *
 * Without --live: deletes suspect settle-* rows and recomputes risk_daily for
 * the Chicago day from remaining settlements (settled_at in that day).
 * With --live: also re-pulls GET /portfolio/settlements (needs Kalshi env) and
 * re-books traded markets with dollar-normalized fields.
 *
 * Sources:
 *   https://docs.kalshi.com/api-reference/portfolio/get-settlements
 *   https://docs.kalshi.com/changelog  (revenue is cents; prefer revenue_dollars)
 */

const fs = require('fs');
const path = require('path');
const TradingStore = require('../bot/trading-store');
const { riskDayKey } = require('../lib/daily-loss-guard');
const { normalizeSettlement } = require('../lib/kalshi-v2');

function parseArgs(argv) {
  const out = {
    db: path.join(__dirname, '..', 'data', 'bot.db'),
    day: '2027-01-01',
    tz: process.env.DAILY_RISK_TZ || 'America/Chicago',
    live: false,
    dryRun: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--day') out.day = argv[++i];
    else if (a === '--tz') out.tz = argv[++i];
    else if (a === '--live') out.live = true;
    else if (a === '--dry-run') out.dryRun = true;
  }
  return out;
}

function isSuspectSettlement(row) {
  const id = String(row.order_id || '');
  if (!id.startsWith('settle-')) return false;
  const filled = Number(row.filled) || 0;
  const pnl = Number(row.pnl) || 0;
  // Cents-as-dollars typically yields |pnl| ≫ contracts (e.g. 800 vs 8)
  return Math.abs(pnl) > Math.max(25, filled * 2 + 1);
}

function recomputeRiskDaily(store, day, { dryRun = false } = {}) {
  const rows = store.listSettlements().filter((r) => {
    const at = Number(r.settled_at) || 0;
    return riskDayKey(at || Date.now(), store._repairTz || 'America/Chicago') === day
      || (!at && String(r.order_id).includes(day));
  });
  // Prefer settled_at day key; fall back to including all settle rows when at missing
  let realized = 0;
  for (const r of store.listSettlements()) {
    const at = Number(r.settled_at) || 0;
    const rowDay = at ? riskDayKey(at, store._repairTz || 'America/Chicago') : null;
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
  return { realized, rows: rows.length, next };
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
  const suspect = all.filter(isSuspectSettlement);
  console.log(`Found ${suspect.length} suspect settle row(s) of ${all.length} total`);
  for (const r of suspect) {
    console.log(
      `  DELETE ${r.order_id} ticker=${r.ticker} pnl=${r.pnl} filled=${r.filled}`
    );
    if (!opts.dryRun) store.deleteSettlement(r.order_id);
  }

  // Also clear legacy per-result ids for the day so re-book can use settle-{ticker}
  for (const r of store.listSettlements()) {
    const id = String(r.order_id || '');
    if (/^settle-.+-(yes|no)$/.test(id) && isSuspectSettlement(r)) {
      console.log(`  DELETE legacy ${id}`);
      if (!opts.dryRun) store.deleteSettlement(id);
    }
  }

  if (opts.live) {
    const KalshiClient = require('../bot/kalshi');
    const client = new KalshiClient({
      KALSHI_API_KEY: process.env.KALSHI_API_KEY,
      KALSHI_PRIVATE_KEY_PATH: process.env.KALSHI_PRIVATE_KEY_PATH,
      LIVE_REST_WRITE_RATE_PER_SEC: 4,
      LIVE_REST_WRITE_BURST: 6,
    });
    const { settlements } = await client.fetchSettlements({ limit: 200 });
    for (const row of settlements || []) {
      const n = row.traded != null ? row : normalizeSettlement(row);
      if (!n?.traded || !n.result) continue;
      const settleId = `settle-${n.ticker}`;
      if (store.getSettlement(settleId)) continue;
      const day = riskDayKey(n.settledAt || Date.now(), opts.tz);
      if (opts.day && day !== opts.day) continue;
      console.log(
        `  BOOK ${settleId} day=${day} pnl=${n.pnl} revenue=${n.revenue} cost=${n.cost}`
      );
      if (!opts.dryRun) {
        store.recordSettlement({
          orderId: settleId,
          ticker: n.ticker,
          side: (n.signedQty || 0) >= 0 ? 'yes' : 'no',
          filled: Math.max(n.yesCount, n.noCount, Math.abs(n.signedQty) || 1),
          won: ((n.signedQty || 0) >= 0 ? 'yes' : 'no') === n.result,
          pnl: n.pnl,
          payout: n.revenue,
          cost: n.cost,
          result: n.result,
          settledAt: n.settledAt || Date.now(),
        });
      }
    }
  }

  const recomputed = recomputeRiskDaily(store, opts.day, { dryRun: opts.dryRun });
  console.log(
    `${opts.dryRun ? 'DRY ' : ''}risk_daily[${opts.day}] realized_pnl=${recomputed.next.realized_pnl}`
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
  parseArgs,
};
