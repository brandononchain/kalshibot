'use strict';

/**
 * Exchange-truth cash-flow P&L for Kalshi binary markets.
 *
 * IMPORTANT — fill field semantics (Kalshi v2):
 *   outcome_side / book_side describe directional exposure only and are
 *   redundant with each other (bid≡yes, ask≡no). They do NOT distinguish
 *   "sell YES" from "buy NO". Legacy action/side are often wrong the same way
 *   (both show side=no, action=sell, book_side=ask). Prefer:
 *     1) purchased_side (WS fills) + action when consistent
 *     2) bot_orders hint (signal_type maker_ask vs maker_no_bid, client_order_id)
 *     3) explicit outcome_side/action only when purchased_side is absent and
 *        action is present — still may be wrong; log when ambiguous
 *
 * YES+NO auto-net: Kalshi credits $1 per paired contract. Include that cash.
 *
 * Daily stop / SOD: prefer persisted start_equity or START_EQUITY env over
 * fill reconstruction. Day PnL = equity_now − start_equity when SOD is known.
 *
 * Sources:
 *   https://docs.kalshi.com/api-reference/portfolio/get-fills
 *   https://docs.kalshi.com/websockets/user-fills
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

function parsePricePair(raw) {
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
  // Docs sometimes report both fields as the trade price p (not complements).
  if (noPx === null && yesPx !== null) noPx = yesPx <= 1 ? 1 - yesPx : null;
  if (yesPx === null && noPx !== null) yesPx = noPx <= 1 ? 1 - noPx : null;
  return { yesPx, noPx };
}

/**
 * Map bot_orders / client_order_id → purchased side + action.
 * maker_ask = sell YES; maker_no_bid = buy NO; maker_bid = buy YES.
 */
function orderHintFromRecord(order) {
  if (!order) return null;
  const signal = String(order.signal_type || order.signalType || '').toLowerCase();
  const client = String(order.client_order_id || order.clientOrderId || '').toLowerCase();
  const side = String(order.side || '').toLowerCase();
  const action = String(order.action || '').toLowerCase();

  if (signal === 'maker_ask' || client.includes('maker-ask') || client.includes('maker_ask')) {
    return { purchasedSide: 'yes', action: 'sell', source: 'order_hint:maker_ask' };
  }
  if (signal === 'maker_no_bid' || client.includes('maker-no') || client.includes('no_bid')
    || client.includes('maker_no')) {
    return { purchasedSide: 'no', action: 'buy', source: 'order_hint:maker_no_bid' };
  }
  if (signal === 'maker_bid' || client.includes('maker-bid') || client.includes('maker_bid')) {
    return { purchasedSide: 'yes', action: 'buy', source: 'order_hint:maker_bid' };
  }
  if ((side === 'yes' || side === 'no') && (action === 'buy' || action === 'sell')) {
    return { purchasedSide: side, action, source: 'order_hint:side_action' };
  }
  return null;
}

/**
 * Resolve purchased side + buy/sell for cash-flow sign.
 */
function resolveFillIntent(raw, orderHint = null) {
  const purchased = String(
    raw.purchased_side || raw.purchasedSide || raw.outcome_purchased_side || ''
  ).toLowerCase();
  let action = String(raw.action || '').toLowerCase();
  const legacySide = String(raw.side || '').toLowerCase();
  const outcome = String(raw.outcome_side || raw.outcomeSide || '').toLowerCase();
  const book = String(raw.book_side || raw.bookSide || '').toLowerCase();
  const hint = orderHint || orderHintFromRecord(raw.orderHint || raw.botOrder) || null;

  // 1) Explicit purchased_side (WS) — trust with action when present
  if (purchased === 'yes' || purchased === 'no') {
    if (action !== 'buy' && action !== 'sell') {
      // Infer action from book/outcome only as weak fallback
      if (hint?.action) action = hint.action;
      else action = 'buy';
    }
    return {
      purchasedSide: purchased,
      action,
      source: 'purchased_side',
      ambiguous: false,
    };
  }

  // 2) Bot order hint (maker_ask vs maker_no_bid)
  if (hint?.purchasedSide) {
    return {
      purchasedSide: hint.purchasedSide,
      action: hint.action || action || 'buy',
      source: hint.source,
      ambiguous: false,
    };
  }

  // 3) Legacy side+action when side is the traded contract side
  //    BUT: Kalshi often reports sell-YES and buy-NO both as side=no,action=sell.
  //    Detect that ambiguity: outcome/book say "no/ask" with action=sell.
  const ambiguousNoAskSell = (
    (outcome === 'no' || book === 'ask' || legacySide === 'no')
    && action === 'sell'
    && !hint
  );

  if (ambiguousNoAskSell) {
    return {
      purchasedSide: 'no',
      action: 'sell',
      source: 'ambiguous_no_ask_sell',
      ambiguous: true,
    };
  }

  if ((legacySide === 'yes' || legacySide === 'no') && (action === 'buy' || action === 'sell')) {
    return {
      purchasedSide: legacySide,
      action,
      source: 'legacy_side_action',
      ambiguous: false,
    };
  }

  // 4) outcome_side + action (action may still be wrong)
  if ((outcome === 'yes' || outcome === 'no') && (action === 'buy' || action === 'sell')) {
    // Map exposure direction back to a purchased contract when possible:
    // buy-yes / sell-no → yes exposure; buy-no / sell-yes → no exposure.
    // Without purchased_side we treat outcome as purchased side and keep action.
    return {
      purchasedSide: outcome,
      action,
      source: 'outcome_action',
      ambiguous: true,
    };
  }

  return {
    purchasedSide: outcome === 'no' || legacySide === 'no' ? 'no' : 'yes',
    action: action === 'sell' ? 'sell' : 'buy',
    source: 'fallback',
    ambiguous: true,
  };
}

function normalizeFill(raw, orderHint = null) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.cashFlow != null && raw.side && raw.action && raw.price != null) {
    return raw; // already normalized
  }
  const ticker = raw.ticker || raw.market_ticker || null;
  if (!ticker) return null;
  const count = parseFixedPointCount(raw.count_fp ?? raw.count) || 0;
  if (!(count > 0)) return null;

  const { yesPx, noPx } = parsePricePair(raw);
  const intent = resolveFillIntent(raw, orderHint);
  const purchasedSide = intent.purchasedSide === 'no' ? 'no' : 'yes';
  const act = intent.action === 'sell' ? 'sell' : 'buy';

  // Price of the purchased contract. When Kalshi sets yes_price == no_price == p,
  // both fields are the trade price for the acquired exposure.
  let price = purchasedSide === 'no' ? noPx : yesPx;
  if (!Number.isFinite(price) && Number.isFinite(yesPx) && Number.isFinite(noPx)) {
    // Equal trade-price encoding
    if (Math.abs(yesPx - noPx) < 1e-9) price = yesPx;
  }
  if (!Number.isFinite(price)) return null;

  let fee = parseFixedPointMoney(raw.fee_cost);
  if (fee === null) fee = pickMoneyField(raw, 'fee_cost_dollars', 'fee_cost_cents') ?? 0;

  const createdMs = fillTs(raw);
  const notional = price * count;
  // Buy pays premium; sell receives premium (of the purchased_side contract)
  const cashFlow = (act === 'sell' ? notional : -notional) - fee;

  return {
    ticker,
    side: purchasedSide,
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
    intentSource: intent.source,
    ambiguous: Boolean(intent.ambiguous),
  };
}

/**
 * Settlement cash contribution: payout (revenue) − settlement fees.
 * Do NOT subtract yes_total_cost/no_total_cost (lifetime turnover).
 */
function settlementCashIn(settlement) {
  if (!settlement) return 0;
  const revenue = Number(settlement.revenue) || 0;
  const fees = Number(settlement.fees) || 0;
  return revenue - fees;
}

/**
 * Kalshi auto-nets YES+NO pairs and credits $1 per pair.
 * Process fills in time order, netting after each fill.
 */
function applyYesNoNetting(fills) {
  let yesQty = 0;
  let noQty = 0;
  let nettingCash = 0;
  let pairs = 0;
  const ordered = [...fills].sort((a, b) => (a.createdMs || 0) - (b.createdMs || 0));
  for (const f of ordered) {
    const c = Number(f.count) || 0;
    if (f.side === 'yes') {
      if (f.action === 'buy') yesQty += c;
      else yesQty -= c;
    } else if (f.side === 'no') {
      if (f.action === 'buy') noQty += c;
      else noQty -= c;
    }
    // Long YES + long NO → credit $1 and clear
    if (yesQty > 0 && noQty > 0) {
      const n = Math.min(yesQty, noQty);
      nettingCash += n;
      pairs += n;
      yesQty -= n;
      noQty -= n;
    }
    // Short YES (yesQty<0) + short NO (noQty<0) → pay $1 to close shorts
    if (yesQty < 0 && noQty < 0) {
      const n = Math.min(-yesQty, -noQty);
      nettingCash -= n;
      pairs += n;
      yesQty += n;
      noQty += n;
    }
  }
  return {
    nettingCash,
    nettingPairs: pairs,
    residualYes: yesQty,
    residualNo: noQty,
  };
}

/**
 * Per-market cash-flow P&L from fills + optional settlement row + YES/NO netting.
 */
function marketCashFlowPnL({ fills = [], settlement = null, orderHintsByOrderId = null } = {}) {
  const normalized = [];
  let fillCash = 0;
  let fillFees = 0;
  let buyNotional = 0;
  let sellNotional = 0;
  let ambiguousCount = 0;
  for (const raw of fills) {
    const hint = orderHintsByOrderId && (raw.order_id || raw.orderId)
      ? orderHintsByOrderId.get(String(raw.order_id || raw.orderId))
      : (raw.orderHint || null);
    const f = raw.cashFlow != null && raw.intentSource ? raw : normalizeFill(raw, hint);
    if (!f) continue;
    normalized.push(f);
    fillCash += f.cashFlow;
    fillFees += f.fee || 0;
    const notion = (f.price || 0) * (f.count || 0);
    if (f.action === 'buy') buyNotional += notion;
    else sellNotional += notion;
    if (f.ambiguous) ambiguousCount += 1;
  }
  const net = applyYesNoNetting(normalized);
  const settleCash = settlementCashIn(settlement);
  const pnl = fillCash + net.nettingCash + settleCash;
  return {
    pnl,
    fillCash,
    nettingCash: net.nettingCash,
    nettingPairs: net.nettingPairs,
    settleCash,
    fillFees,
    settlementFees: Number(settlement?.fees) || 0,
    buyNotional,
    sellNotional,
    fillCount: normalized.length,
    ambiguousCount,
    residualYes: net.residualYes,
    residualNo: net.residualNo,
    revenue: Number(settlement?.revenue) || 0,
    legacyTurnoverPnl: settlement
      ? (Number(settlement.revenue) || 0)
        - (Number(settlement.cost) || 0)
        - (Number(settlement.fees) || 0)
      : null,
    fills: normalized,
  };
}

function dayCashFlowByMarket({
  fills = [],
  settlements = [],
  startMs = null,
  endMs = null,
  orderHintsByOrderId = null,
} = {}) {
  const inWindow = (ms) => {
    if (!Number.isFinite(ms)) return true;
    if (Number.isFinite(startMs) && ms < startMs) return false;
    if (Number.isFinite(endMs) && ms >= endMs) return false;
    return true;
  };

  const fillsByTicker = new Map();
  for (const raw of fills) {
    const hint = orderHintsByOrderId && (raw.order_id || raw.orderId)
      ? orderHintsByOrderId.get(String(raw.order_id || raw.orderId))
      : null;
    const f = raw.cashFlow != null && raw.intentSource ? raw : normalizeFill(raw, hint);
    if (!f) continue;
    if (!inWindow(f.createdMs)) continue;
    if (!fillsByTicker.has(f.ticker)) fillsByTicker.set(f.ticker, []);
    fillsByTicker.get(f.ticker).push(f);
  }

  const settleByTicker = new Map();
  for (const s of settlements) {
    if (!s?.ticker) continue;
    const at = Number.isFinite(s.settledAt) ? s.settledAt : null;
    if (at != null && !inWindow(at)) continue;
    settleByTicker.set(s.ticker, s);
  }

  const tickers = new Set([...fillsByTicker.keys(), ...settleByTicker.keys()]);
  const markets = [];
  let total = 0;
  let ambiguousFills = 0;
  for (const ticker of [...tickers].sort()) {
    const m = marketCashFlowPnL({
      fills: fillsByTicker.get(ticker) || [],
      settlement: settleByTicker.get(ticker) || null,
    });
    if ((fillsByTicker.get(ticker) || []).length === 0
      && Math.abs(m.settleCash) < 1e-12
      && Math.abs(m.revenue) < 1e-12) {
      continue;
    }
    ambiguousFills += m.ambiguousCount || 0;
    markets.push({
      ticker,
      ...m,
      settlement: settleByTicker.get(ticker) || null,
    });
    total += m.pnl;
  }
  return { markets, totalPnl: total, ambiguousFills };
}

function computeEquity({
  balanceTotal = 0,
  openPositions = [],
  mark = 'cost',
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
        positionValue += bid * qty;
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
    void side;
  }
  const cash = Number(balanceTotal) || 0;
  return {
    equity: cash + positionValue,
    cash,
    positionValue,
  };
}

function dayBoundsMs(dayKey, timeZone = 'America/Chicago') {
  let probe = Date.parse(`${dayKey}T12:00:00Z`);
  if (!Number.isFinite(probe)) probe = Date.now();
  let a = probe - 48 * 3600 * 1000;
  let b = probe;
  while (b - a > 250) {
    const mid = Math.floor((a + b) / 2);
    if (riskDayKey(mid, timeZone) === dayKey) b = mid;
    else a = mid;
  }
  let start = b;
  while (riskDayKey(start - 1, timeZone) === dayKey) start -= 1;
  const end = nextRiskDayStartMs(start, timeZone);
  return { startMs: start, endMs: end };
}

/**
 * Resolve start-of-day equity with strict priority:
 *   1) persisted snapshot
 *   2) START_EQUITY / REPAIR_START_EQUITY env (or explicit override)
 *   3) fill reconstruction (last resort — logged loudly)
 * Never invent a SOD by overwriting a persisted value (caller must not force).
 */
function resolveStartEquity({
  persistedStartEquity = null,
  envStartEquity = null,
  equityNow = null,
  cashNow = null,
  openPositionValue = null,
  fills = [],
  settlements = [],
  dayKey,
  timeZone = 'America/Chicago',
  netDeposits = 0,
  startOpenValue = 0,
  orderHintsByOrderId = null,
  log = console,
} = {}) {
  if (persistedStartEquity != null && persistedStartEquity !== ''
    && Number.isFinite(Number(persistedStartEquity))) {
    return {
      startEquity: Number(persistedStartEquity),
      source: 'persisted',
      dayCashFlowPnl: null,
      markets: null,
    };
  }

  if (envStartEquity != null && envStartEquity !== ''
    && Number.isFinite(Number(envStartEquity))) {
    return {
      startEquity: Number(envStartEquity),
      source: 'env',
      dayCashFlowPnl: null,
      markets: null,
    };
  }

  const recon = reconstructStartOfDayEquity({
    equityNow,
    cashNow,
    openPositionValue,
    fills,
    settlements,
    dayKey,
    timeZone,
    netDeposits,
    startOpenValue,
    orderHintsByOrderId,
  });
  const msg = (
    `[cash-flow-pnl] LAST-RESORT SOD reconstruction for ${dayKey}: `
    + `startEquity=${recon.startEquity.toFixed(4)} `
    + `from fill/settlement cash-flow=${recon.dayCashFlowPnl.toFixed(4)} `
    + `(ambiguousFills=${recon.ambiguousFills || 0}). `
    + 'Prefer persisting start_equity at Chicago midnight or set START_EQUITY.'
  );
  if (typeof log?.error === 'function') log.error(msg);
  else console.error(msg);

  return {
    startEquity: recon.startEquity,
    source: 'fill_reconstruct',
    dayCashFlowPnl: recon.dayCashFlowPnl,
    markets: recon.markets,
    ambiguousFills: recon.ambiguousFills,
    warning: msg,
  };
}

function readEnvStartEquity(env = process.env) {
  const sources = [env, process.env];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ['START_EQUITY', 'REPAIR_START_EQUITY']) {
      if (src[key] != null && src[key] !== '' && Number.isFinite(Number(src[key]))) {
        return Number(src[key]);
      }
    }
  }
  return null;
}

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
  orderHintsByOrderId = null,
} = {}) {
  const { startMs, endMs } = dayBoundsMs(dayKey, timeZone);
  const { totalPnl, markets, ambiguousFills } = dayCashFlowByMarket({
    fills,
    settlements,
    startMs,
    endMs,
    orderHintsByOrderId,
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
    startEquity = (Number(equityNow) || 0) - totalPnl - openVal - deposits
      + (Number(startOpenValue) || 0);
    cashMidnight = startEquity - (Number(startOpenValue) || 0);
  }
  const equity = Number.isFinite(Number(equityNow))
    ? Number(equityNow)
    : (Number(cashNow) || 0) + (Number(openPositionValue) || 0);
  return {
    startEquity,
    cashMidnight,
    dayCashFlowPnl: totalPnl,
    equityDayPnl: equity - startEquity - deposits,
    equityNow: equity,
    markets,
    ambiguousFills,
    startMs,
    endMs,
  };
}

function dayEquityAwareMarketPnL({
  fills = [],
  settlements = [],
  startMs = null,
  endMs = null,
  orderHintsByOrderId = null,
} = {}) {
  const base = dayCashFlowByMarket({
    fills, settlements, startMs, endMs, orderHintsByOrderId,
  });
  const markets = base.markets.map((m) => {
    const settled = Boolean(m.settlement);
    if (settled) return { ...m, openCost: 0, equityPnl: m.pnl };
    const residualYes = Number(m.residualYes) || 0;
    const residualNo = Number(m.residualNo) || 0;
    const residualContracts = Math.abs(residualYes) + Math.abs(residualNo);
    if (residualContracts < 1e-9) {
      return { ...m, openCost: 0, equityPnl: m.pnl };
    }
    // Approximate open cost from residual premium still locked
    const avgPx = (m.buyNotional || 0) / Math.max(1e-9, (m.fill || [])
      .filter((f) => f.action === 'buy')
      .reduce((s, f) => s + (f.count || 0), 0) || 1);
    const openCost = Math.abs(residualYes) * (avgPx || 0)
      + Math.abs(residualNo) * (avgPx || 0);
    // Prefer residual notional from unmatched buys
    const residualNotional = Math.max(0, (m.buyNotional || 0) - (m.sellNotional || 0));
    const cost = residualNotional > 0 ? residualNotional : openCost;
    return {
      ...m,
      openCost: cost,
      equityPnl: m.pnl + cost,
    };
  });
  return {
    markets,
    totalEquityPnl: markets.reduce((s, m) => s + m.equityPnl, 0),
    totalCashFlowPnl: markets.reduce((s, m) => s + m.pnl, 0),
    ambiguousFills: base.ambiguousFills,
  };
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

/** Build orderId → hint map from bot_orders rows. */
function buildOrderHintMap(orders = []) {
  const map = new Map();
  for (const o of orders || []) {
    const id = o.order_id || o.orderId;
    if (!id) continue;
    const hint = orderHintFromRecord(o);
    if (hint) map.set(String(id), hint);
  }
  return map;
}

module.exports = {
  normalizeFill,
  resolveFillIntent,
  orderHintFromRecord,
  buildOrderHintMap,
  applyYesNoNetting,
  settlementCashIn,
  marketCashFlowPnL,
  dayCashFlowByMarket,
  dayEquityAwareMarketPnL,
  computeEquity,
  dayBoundsMs,
  reconstructStartOfDayEquity,
  resolveStartEquity,
  readEnvStartEquity,
  equityDailyPnL,
  fillTs,
};
