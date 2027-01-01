'use strict';

/**
 * Exchange-truth cash-flow P&L for Kalshi binary markets.
 *
 * Settlement `yes_total_cost` / `no_total_cost` include EVERY contract bought
 * in the market (including ones sold before close). Revenue only covers
 * contracts held at settlement. Using revenue − total_cost therefore double-
 * counts round-trips (e.g. 25/25 flat → bogus −$24.50 instead of ~+$0.50).
 *
 * Correct per-market P&L:
 *   sum(fill cash flows) + settlement_revenue − settlement_fees
 *
 * Fill cash flow (dollars):
 *   buy  → −(price × count) − fee
 *   sell → +(price × count) − fee
 * Price is the outcome-side premium paid/received (YES or NO dollars).
 */

const {
  parseFixedPointMoney,
  parseFixedPointCount,
  pickMoneyField,
  toMs,
} = require('./kalshi-v2');
const { riskDayKey, nextRiskDayStartMs } = require('./daily-loss-guard');

function fillTs(fill) {
  if (!fill) return null;
  if (Number.isFinite(fill.createdMs)) return fill.createdMs;
  if (Number.isFinite(fill.ts_ms)) return fill.ts_ms;
  if (Number.isFinite(fill.ts) && fill.ts > 1e11) return fill.ts;
  if (Number.isFinite(fill.ts)) return fill.ts * 1000;
  return toMs(fill.created_time ?? fill.createdTime ?? fill.timestamp);
}

function normalizeFill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ticker = raw.ticker || raw.market_ticker || null;
  if (!ticker) return null;
  const side = String(raw.outcome_side || raw.side || raw.purchased_side || 'yes').toLowerCase();
  const action = String(raw.action || '').toLowerCase();
  const count = parseFixedPointCount(raw.count_fp ?? raw.count) || 0;
  if (!(count > 0)) return null;

  let yesPx = parseFixedPointMoney(raw.yes_price_dollars);
  if (yesPx === null && raw.yes_price != null) {
    const c = Number(raw.yes_price);
    if (Number.isFinite(c)) yesPx = c > 1 ? c / 100 : c;
  }
  let noPx = parseFixedPointMoney(raw.no_price_dollars);
  if (noPx === null && raw.no_price != null) {
    const c = Number(raw.no_price);
    if (Number.isFinite(c)) noPx = c > 1 ? c / 100 : c;
  }
  if (noPx === null && yesPx !== null) noPx = 1 - yesPx;
  if (yesPx === null && noPx !== null) yesPx = 1 - noPx;

  const outcomeSide = side === 'no' ? 'no' : 'yes';
  const price = outcomeSide === 'no' ? noPx : yesPx;
  if (!Number.isFinite(price)) return null;

  let act = action;
  if (act !== 'buy' && act !== 'sell') {
    // Infer from book_side when action missing: bid → buy yes / sell no
    const book = String(raw.book_side || '').toLowerCase();
    if (book === 'bid') act = outcomeSide === 'yes' ? 'buy' : 'sell';
    else if (book === 'ask') act = outcomeSide === 'yes' ? 'sell' : 'buy';
    else act = 'buy';
  }

  let fee = parseFixedPointMoney(raw.fee_cost);
  if (fee === null) fee = pickMoneyField(raw, 'fee_cost_dollars', 'fee_cost_cents') ?? 0;

  const createdMs = fillTs(raw);
  const notional = price * count;
  const cashFlow = (act === 'sell' ? notional : -notional) - fee;

  return {
    ticker,
    side: outcomeSide,
    action: act,
    count,
    price,
    yesPrice: yesPx,
    noPrice: noPx,
    fee,
    cashFlow,
    createdMs,
    fillId: raw.fill_id || raw.fillId || raw.trade_id || raw.tradeId || null,
    orderId: raw.order_id || raw.orderId || null,
    isTaker: Boolean(raw.is_taker ?? raw.isTaker),
  };
}

/**
 * Settlement cash contribution: payout (revenue) − settlement fees.
 * Do NOT subtract yes_total_cost/no_total_cost (those are lifetime turnover).
 */
function settlementCashIn(settlement) {
  if (!settlement) return 0;
  const revenue = Number(settlement.revenue) || 0;
  const fees = Number(settlement.fees) || 0;
  return revenue - fees;
}

/**
 * Per-market cash-flow P&L from fills + optional settlement row.
 */
function marketCashFlowPnL({ fills = [], settlement = null } = {}) {
  let fillCash = 0;
  let fillFees = 0;
  let buyNotional = 0;
  let sellNotional = 0;
  for (const raw of fills) {
    const f = raw.cashFlow != null ? raw : normalizeFill(raw);
    if (!f) continue;
    fillCash += f.cashFlow;
    fillFees += f.fee || 0;
    const notion = (f.price || 0) * (f.count || 0);
    if (f.action === 'buy') buyNotional += notion;
    else sellNotional += notion;
  }
  const settleCash = settlementCashIn(settlement);
  const pnl = fillCash + settleCash;
  return {
    pnl,
    fillCash,
    settleCash,
    fillFees,
    settlementFees: Number(settlement?.fees) || 0,
    buyNotional,
    sellNotional,
    fillCount: fills.length,
    revenue: Number(settlement?.revenue) || 0,
    // Legacy bogus formula kept for comparison/tests
    legacyTurnoverPnl: settlement
      ? (Number(settlement.revenue) || 0)
        - (Number(settlement.cost) || 0)
        - (Number(settlement.fees) || 0)
      : null,
  };
}

/**
 * Group fills + settlements by ticker and compute per-market + total PnL.
 * Optionally filter by [startMs, endMs).
 */
function dayCashFlowByMarket({
  fills = [],
  settlements = [],
  startMs = null,
  endMs = null,
} = {}) {
  const inWindow = (ms) => {
    if (!Number.isFinite(ms)) return true; // keep undated (settlements often dated)
    if (Number.isFinite(startMs) && ms < startMs) return false;
    if (Number.isFinite(endMs) && ms >= endMs) return false;
    return true;
  };

  const fillsByTicker = new Map();
  for (const raw of fills) {
    const f = raw.cashFlow != null ? raw : normalizeFill(raw);
    if (!f) continue;
    if (!inWindow(f.createdMs)) continue;
    if (!fillsByTicker.has(f.ticker)) fillsByTicker.set(f.ticker, []);
    fillsByTicker.get(f.ticker).push(f);
  }

  const settleByTicker = new Map();
  for (const s of settlements) {
    if (!s?.ticker) continue;
    const at = Number.isFinite(s.settledAt) ? s.settledAt : null;
    // Settlements: include if settled in window OR undated but we have fills for ticker
    if (at != null && !inWindow(at)) continue;
    settleByTicker.set(s.ticker, s);
  }

  const tickers = new Set([...fillsByTicker.keys(), ...settleByTicker.keys()]);
  const markets = [];
  let total = 0;
  for (const ticker of [...tickers].sort()) {
    const m = marketCashFlowPnL({
      fills: fillsByTicker.get(ticker) || [],
      settlement: settleByTicker.get(ticker) || null,
    });
    // Skip markets with no fills and no settlement cash (untouched)
    if ((fillsByTicker.get(ticker) || []).length === 0
      && Math.abs(m.settleCash) < 1e-12
      && Math.abs(m.revenue) < 1e-12) {
      continue;
    }
    const tickerFills = fillsByTicker.get(ticker) || [];
    markets.push({
      ticker,
      ...m,
      fills: tickerFills,
      settlement: settleByTicker.get(ticker) || null,
    });
    total += m.pnl;
  }
  return { markets, totalPnl: total };
}

/**
 * Equity = cash balance + open inventory marked at cost (preferred) or bid.
 */
function computeEquity({
  balanceTotal = 0,
  openPositions = [],
  mark = 'cost', // 'cost' | 'bid'
  bidsByTicker = {},
} = {}) {
  let positionValue = 0;
  for (const p of openPositions || []) {
    if (p?.dryRun) continue;
    const qty = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
    if (!(qty > 0)) continue;
    const side = String(p.side || 'yes').toLowerCase();
    if (mark === 'bid') {
      const bid = Number(bidsByTicker[p.ticker]);
      if (Number.isFinite(bid)) {
        // Long YES marked at yes bid; long NO marked at no bid ≈ 1 - yesAsk, caller supplies
        positionValue += side === 'no' ? bid * qty : bid * qty;
        continue;
      }
    }
    const cost = Number(p.totalCost);
    if (Number.isFinite(cost) && cost > 0) {
      positionValue += cost;
      continue;
    }
    const px = Number(p.priceDecimal) || 0.5;
    positionValue += px * qty;
  }
  const cash = Number(balanceTotal) || 0;
  return {
    equity: cash + positionValue,
    cash,
    positionValue,
  };
}

function dayBoundsMs(dayKey, timeZone = 'America/Chicago') {
  // Find a UTC ms that falls on dayKey, then expand to [start, nextStart)
  let probe = Date.parse(`${dayKey}T12:00:00Z`);
  if (!Number.isFinite(probe)) probe = Date.now();
  // Walk backward to first ms of day
  let lo = probe - 36 * 3600 * 1000;
  let hi = probe + 36 * 3600 * 1000;
  while (riskDayKey(lo, timeZone) !== dayKey && hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (riskDayKey(mid, timeZone) < dayKey || (riskDayKey(mid, timeZone) !== dayKey && mid < probe)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  // Binary search start
  let start = probe;
  let a = probe - 48 * 3600 * 1000;
  let b = probe;
  while (b - a > 250) {
    const mid = Math.floor((a + b) / 2);
    if (riskDayKey(mid, timeZone) === dayKey) b = mid;
    else a = mid;
  }
  start = b;
  while (riskDayKey(start - 1, timeZone) === dayKey) start -= 1;
  const end = nextRiskDayStartMs(start, timeZone);
  return { startMs: start, endMs: end };
}

/**
 * Reconstruct start-of-day equity from Kalshi cash + day's fill/settlement cash flows.
 *
 * cash_now = cash_midnight + Σ(fill CF) + Σ(settlement revenue − fees) + deposits
 * so cash_midnight = cash_now − dayCashFlow − deposits.
 *
 * Do NOT use equity_now − dayCashFlow: dayCashFlow already includes buys for still-open
 * inventory, while equity_now adds that inventory back at cost — double-counting.
 *
 * When midnight was flat, startEquity ≈ cash_midnight.
 */
function reconstructStartOfDayEquity({
  equityNow = null,
  cashNow = null,
  openPositionValue = null,
  fills = [],
  settlements = [],
  dayKey,
  timeZone = 'America/Chicago',
  netDeposits = 0,
  startOpenValue = 0,
} = {}) {
  const { startMs, endMs } = dayBoundsMs(dayKey, timeZone);
  const { totalPnl, markets } = dayCashFlowByMarket({
    fills,
    settlements,
    startMs,
    endMs,
  });
  const deposits = Number(netDeposits) || 0;
  let startEquity;
  let cashMidnight = null;
  if (Number.isFinite(Number(cashNow))) {
    cashMidnight = Number(cashNow) - totalPnl - deposits;
    startEquity = cashMidnight + (Number(startOpenValue) || 0);
  } else {
    const openVal = Number.isFinite(Number(openPositionValue))
      ? Number(openPositionValue)
      : 0;
    // equity_now = cash_midnight + dayCashFlow + openVal (+ deposits already in cash)
    startEquity = (Number(equityNow) || 0) - totalPnl - openVal - deposits
      + (Number(startOpenValue) || 0);
    cashMidnight = startEquity - (Number(startOpenValue) || 0);
  }
  const equity = Number.isFinite(Number(equityNow))
    ? Number(equityNow)
    : (Number(cashNow) || 0) + (Number(openPositionValue) || 0);
  const equityDayPnl = equity - startEquity - deposits;
  return {
    startEquity,
    cashMidnight,
    dayCashFlowPnl: totalPnl,
    equityDayPnl,
    equityNow: equity,
    markets,
    startMs,
    endMs,
  };
}

/**
 * Settled / closed-market P&L for repair display: cash-flow per ticker.
 * Open inventory (fills, no settlement, net contracts remain) reports
 * positionCost but pnl=0 at cost mark so day totals match equity Δ.
 */
function dayEquityAwareMarketPnL({
  fills = [],
  settlements = [],
  startMs = null,
  endMs = null,
} = {}) {
  const base = dayCashFlowByMarket({ fills, settlements, startMs, endMs });
  const markets = base.markets.map((m) => {
    const settled = Boolean(m.settlement);
    if (settled) return { ...m, openCost: 0, equityPnl: m.pnl };
    // Infer residual inventory cost: −fillCash when no payout yet ≈ capital tied up
    // Round-trips that fully closed without a settlement row still have correct pnl.
    const netContracts = (m.fills || []).reduce((n, f) => {
      const c = Number(f.count) || 0;
      return n + (f.action === 'buy' ? c : -c);
    }, 0);
    // Without per-fill list on result, use buy−sell notionals
    const residualNotional = Math.max(0, (m.buyNotional || 0) - (m.sellNotional || 0));
    const fullyClosed = Math.abs(residualNotional) < 1e-9
      || Math.abs((m.buyNotional || 0) - (m.sellNotional || 0)) < 0.005;
    if (fullyClosed || Math.abs(netContracts) < 1e-9) {
      return { ...m, openCost: 0, equityPnl: m.pnl };
    }
    // Still open: cash-flow is −cost; equity mark-at-cost PnL is 0
    return {
      ...m,
      openCost: residualNotional,
      equityPnl: m.pnl + residualNotional, // ≈ 0 at cost (−fees if any on open buys)
    };
  });
  const totalEquityPnl = markets.reduce((s, m) => s + m.equityPnl, 0);
  const totalCashFlowPnl = markets.reduce((s, m) => s + m.pnl, 0);
  return { markets, totalEquityPnl, totalCashFlowPnl };
}

function equityDailyPnL({
  equityNow,
  startOfDayEquity,
  netDeposits = 0,
} = {}) {
  const now = Number(equityNow) || 0;
  const start = Number(startOfDayEquity) || 0;
  const dep = Number(netDeposits) || 0;
  return now - start - dep;
}

module.exports = {
  normalizeFill,
  settlementCashIn,
  marketCashFlowPnL,
  dayCashFlowByMarket,
  dayEquityAwareMarketPnL,
  computeEquity,
  dayBoundsMs,
  reconstructStartOfDayEquity,
  equityDailyPnL,
  fillTs,
};
