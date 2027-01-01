'use strict';

function parseDollars(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  // Reject 0 / empty-book stubs: REST discovery can publish "0.0000" BBO before a
  // live WS snapshot arrives. Treating 0 as a real bid/ask lets fair mid collapse
  // and posts crossed quotes when the real ~$0.50 book lands.
  if (!Number.isFinite(n) || n <= 0 || n > 1) return null;
  return n;
}

function formatDollars(price) {
  if (!Number.isFinite(price)) throw new TypeError(`Invalid dollar price: ${price}`);
  return price.toFixed(4);
}

/**
 * Round YES-leg dollar price to the 1¢ tick Kalshi accepts on live orders.
 * Maker/passive: bids floor, asks ceil. Clamped to [0.01, 0.99].
 * Prevents 400 invalid_price on sub-cent values like 0.8460.
 *
 * @param {number} price
 * @param {'bid'|'ask'} bookSide
 * @param {{ aggressive?: boolean }} [opts] aggressive=true flips rounding so
 *   taker/IOC orders stay marketable (buy ceils / sell floors on YES price).
 */
function roundCentPrice(price, bookSide = 'bid', opts = {}) {
  const p = Number(price);
  if (!Number.isFinite(p)) return null;
  const side = String(bookSide || 'bid').toLowerCase();
  const aggressive = Boolean(opts.aggressive);
  let rounded;
  const ceil = () => Math.ceil((p - 1e-12) * 100) / 100;
  const floor = () => Math.floor((p + 1e-12) * 100) / 100;
  if (side === 'ask') {
    rounded = aggressive ? floor() : ceil();
  } else {
    rounded = aggressive ? ceil() : floor();
  }
  if (!Number.isFinite(rounded)) return null;
  return Math.min(0.99, Math.max(0.01, rounded));
}

function parseFixedPointCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function formatFixedPointCount(count) {
  if (!Number.isFinite(count)) throw new TypeError(`Invalid contract count: ${count}`);
  return count.toFixed(2);
}

function pickDollarField(raw, dollarsKey, centsKey) {
  const dollars = raw[dollarsKey];
  if (dollars !== undefined && dollars !== null && dollars !== '') {
    return parseDollars(dollars);
  }
  const cents = raw[centsKey];
  if (cents !== undefined && cents !== null && cents !== '') {
    const c = Number(cents);
    if (Number.isFinite(c)) return c / 100;
  }
  return null;
}

/**
 * Parse a fixed-point dollar string/number (portfolio money, not a 0–1 price).
 * Unlike parseDollars, allows 0 and values > 1.
 */
function parseFixedPointMoney(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Prefer explicit *_dollars fields; treat bare integer companions as cents.
 * Kalshi settlements: revenue / yes_total_cost / no_total_cost / value are cents;
 * revenue_dollars / yes_total_cost_dollars / … are fixed-point dollars.
 */
function pickMoneyField(raw, dollarsKey, centsKey) {
  if (!raw || typeof raw !== 'object') return null;
  if (dollarsKey && raw[dollarsKey] !== undefined && raw[dollarsKey] !== null && raw[dollarsKey] !== '') {
    const d = parseFixedPointMoney(raw[dollarsKey]);
    if (d !== null) return d;
  }
  if (centsKey && raw[centsKey] !== undefined && raw[centsKey] !== null && raw[centsKey] !== '') {
    const c = parseFixedPointMoney(raw[centsKey]);
    if (c !== null) return c / 100;
  }
  return null;
}

/**
 * Normalize GET /portfolio/settlements row → dollars + counts.
 *
 * IMPORTANT: yes_total_cost / no_total_cost are lifetime turnover (every buy),
 * while revenue only pays contracts held at settlement. Do NOT compute
 * pnl = revenue − cost — that double-counts round-trips. Use cash-flow
 * accounting (fills + settlementCashIn) via lib/cash-flow-pnl.js instead.
 *
 * settlementCashIn = revenue − fees (payout net of settlement fees only).
 */
function normalizeSettlement(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ticker = raw.ticker || raw.market_ticker || null;
  if (!ticker) return null;
  const result = String(raw.market_result || raw.result || '').toLowerCase();
  const yesCount = parseFixedPointCount(raw.yes_count_fp ?? raw.yes_count) || 0;
  const noCount = parseFixedPointCount(raw.no_count_fp ?? raw.no_count) || 0;
  const revenue = pickMoneyField(raw, 'revenue_dollars', 'revenue') ?? 0;
  const yesCost = pickMoneyField(raw, 'yes_total_cost_dollars', 'yes_total_cost') ?? 0;
  const noCost = pickMoneyField(raw, 'no_total_cost_dollars', 'no_total_cost') ?? 0;
  // fee_cost is documented as fixed-point dollars; fee_cost_cents is the rare companion
  let fees = parseFixedPointMoney(raw.fee_cost);
  if (fees === null) fees = pickMoneyField(raw, 'fee_cost_dollars', 'fee_cost_cents') ?? 0;
  const value = pickMoneyField(raw, 'value_dollars', 'value');
  const cost = yesCost + noCost; // turnover — informational only
  const settlementCashIn = revenue - fees;
  // Legacy bogus formula retained only for diagnostics / migration detection
  const legacyTurnoverPnl = revenue - cost - fees;
  const settledMs = toMs(raw.settled_time ?? raw.settled_ts ?? raw.settledAt);
  return {
    ticker,
    result: result === 'yes' || result === 'no' ? result : null,
    yesCount,
    noCount,
    signedQty: yesCount - noCount,
    revenue,
    yesCost,
    noCost,
    cost,
    fees,
    value,
    /** @deprecated do not use for risk — use cash-flow PnL */
    pnl: null,
    settlementCashIn,
    legacyTurnoverPnl,
    settledAt: settledMs,
    traded: yesCount > 0 || noCount > 0 || cost > 0 || Math.abs(revenue) > 0,
  };
}

function pickSizeField(raw, fpKey, legacyKey) {
  const fp = raw[fpKey];
  if (fp !== undefined && fp !== null && fp !== '') {
    return parseFixedPointCount(fp);
  }
  const leg = raw[legacyKey];
  if (leg !== undefined && leg !== null && leg !== '') {
    const n = Number(leg);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeMarket(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const yesBid = pickDollarField(raw, 'yes_bid_dollars', 'yes_bid');
  const yesAsk = pickDollarField(raw, 'yes_ask_dollars', 'yes_ask');
  const noBid = pickDollarField(raw, 'no_bid_dollars', 'no_bid');
  const noAsk = pickDollarField(raw, 'no_ask_dollars', 'no_ask');
  const lastPrice = pickDollarField(raw, 'last_price_dollars', 'last_price');

  const toCents = (p) => (p === null ? null : Math.round(p * 100));

  const floorStrike = raw.floor_strike !== undefined && raw.floor_strike !== null
    ? Number(raw.floor_strike)
    : null;

  return {
    ticker: raw.ticker || raw.market_ticker || null,
    eventTicker: raw.event_ticker || null,
    status: raw.status || null,
    result: raw.result ?? null,
    title: raw.title || null,
    yesBid,
    yesAsk,
    noBid,
    noAsk,
    lastPrice,
    yesBidCents: toCents(yesBid),
    yesAskCents: toCents(yesAsk),
    noBidCents: toCents(noBid),
    noAskCents: toCents(noAsk),
    yesBidSize: pickSizeField(raw, 'yes_bid_size_fp', 'yes_bid_size'),
    yesAskSize: pickSizeField(raw, 'yes_ask_size_fp', 'yes_ask_size'),
    noBidSize: pickSizeField(raw, 'no_bid_size_fp', 'no_bid_size'),
    noAskSize: pickSizeField(raw, 'no_ask_size_fp', 'no_ask_size'),
    floorStrike: Number.isFinite(floorStrike) ? floorStrike : null,
    openTime: toMs(raw.open_time ?? raw.openTime),
    closeTime: toMs(raw.close_time ?? raw.closeTime),
    feeMultiplier: raw.fee_multiplier !== undefined ? Number(raw.fee_multiplier) : null,
    priceLevelStructure: raw.price_level_structure ?? null,
  };
}

function deriveBookSide(outcomeSide, action) {
  const o = String(outcomeSide || '').toLowerCase();
  const a = String(action || '').toLowerCase();
  if (o === 'yes' && a === 'buy') return 'bid';
  if (o === 'yes' && a === 'sell') return 'ask';
  if (o === 'no' && a === 'buy') return 'ask';
  if (o === 'no' && a === 'sell') return 'bid';
  return null;
}

function normalizeOrder(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const fillCount = parseFixedPointCount(raw.fill_count_fp ?? raw.fill_count);
  const remainingCount = parseFixedPointCount(raw.remaining_count_fp ?? raw.remaining_count);

  let yesPrice = parseDollars(raw.yes_price_dollars);
  if (yesPrice === null && raw.yes_price !== undefined && raw.yes_price !== null) {
    const c = Number(raw.yes_price);
    if (Number.isFinite(c)) yesPrice = c / 100;
  }

  const outcomeSide = String(raw.outcome_side || raw.side || '').toLowerCase() || null;
  let bookSide = raw.book_side ? String(raw.book_side).toLowerCase() : null;
  if (!bookSide && outcomeSide && raw.action) {
    bookSide = deriveBookSide(outcomeSide, raw.action);
  }

  return {
    status: raw.status || null,
    orderId: raw.order_id || raw.orderId || null,
    clientOrderId: raw.client_order_id || raw.clientOrderId || null,
    ticker: raw.ticker || raw.market_ticker || null,
    outcomeSide: outcomeSide === 'yes' || outcomeSide === 'no' ? outcomeSide : null,
    bookSide: bookSide === 'bid' || bookSide === 'ask' ? bookSide : null,
    yesPrice,
    fillCount,
    remainingCount,
    takerFillCostCents: (() => {
      if (raw.taker_fill_cost_cents !== undefined && raw.taker_fill_cost_cents !== null) {
        return Number(raw.taker_fill_cost_cents);
      }
      if (raw.taker_fill_cost !== undefined && raw.taker_fill_cost !== null) {
        return Number(raw.taker_fill_cost);
      }
      if (raw.taker_fill_cost_dollars !== undefined && raw.taker_fill_cost_dollars !== null) {
        const d = Number(raw.taker_fill_cost_dollars);
        return Number.isFinite(d) ? Math.round(d * 100) : null;
      }
      return null;
    })(),
    takerFeesCents: (() => {
      if (raw.taker_fees_cents !== undefined && raw.taker_fees_cents !== null) {
        return Number(raw.taker_fees_cents);
      }
      if (raw.taker_fees !== undefined && raw.taker_fees !== null) {
        return Number(raw.taker_fees);
      }
      if (raw.taker_fees_dollars !== undefined && raw.taker_fees_dollars !== null) {
        const d = Number(raw.taker_fees_dollars);
        return Number.isFinite(d) ? Math.round(d * 100) : null;
      }
      return null;
    })(),
    action: raw.action ? String(raw.action).toLowerCase() : null,
    postOnly: Boolean(raw.post_only ?? raw.postOnly),
    timeInForce: raw.time_in_force || raw.timeInForce || null,
  };
}

function normalizePosition(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const ticker = raw.ticker || raw.market_ticker || null;
  const positionFp = raw.position_fp !== undefined && raw.position_fp !== null
    ? Number(raw.position_fp)
    : null;

  if (Number.isFinite(positionFp)) {
    const abs = Math.abs(positionFp);
    let side = null;
    if (positionFp > 0) side = 'yes';
    else if (positionFp < 0) side = 'no';
    return {
      ticker,
      side,
      contracts: abs,
      positionFp,
      marketExposure: Number(raw.market_exposure) || Number(raw.market_exposure_dollars) || null,
      realizedPnl: Number(raw.realized_pnl_dollars ?? raw.realized_pnl) || null,
    };
  }

  const yesTotal = Number(raw.yes_sub_total ?? raw.yes_count ?? 0);
  const noTotal = Number(raw.no_sub_total ?? raw.no_count ?? 0);
  if (Number.isFinite(yesTotal) && Number.isFinite(noTotal) && (yesTotal > 0 || noTotal > 0)) {
    const net = yesTotal - noTotal;
    if (net !== 0) {
      return {
        ticker,
        side: net > 0 ? 'yes' : 'no',
        contracts: Math.abs(net),
        positionFp: net,
        marketExposure: Number(raw.market_exposure) || null,
        realizedPnl: Number(raw.realized_pnl_dollars ?? raw.realized_pnl) || null,
      };
    }
    const legs = [];
    if (yesTotal > 0) {
      legs.push({
        ticker,
        side: 'yes',
        contracts: yesTotal,
        positionFp: yesTotal,
        marketExposure: null,
        realizedPnl: Number(raw.realized_pnl_dollars ?? raw.realized_pnl) || null,
      });
    }
    if (noTotal > 0) {
      legs.push({
        ticker,
        side: 'no',
        contracts: noTotal,
        positionFp: -noTotal,
        marketExposure: null,
        realizedPnl: Number(raw.realized_pnl_dollars ?? raw.realized_pnl) || null,
      });
    }
    return legs.length === 1 ? legs[0] : legs;
  }

  return {
    ticker,
    side: null,
    contracts: 0,
    positionFp: 0,
    marketExposure: null,
    realizedPnl: null,
  };
}

/**
 * Build Create Order V2 body for POST /portfolio/events/orders.
 * Wire shape (Kalshi docs): side bid|ask, price YES dollars string, count string,
 * time_in_force, self_trade_prevention_type. Optional post_only, client_order_id.
 */
function buildCreateOrderV2(intent) {
  if (!intent || typeof intent !== 'object') throw new TypeError('intent is required');
  const { ticker, outcomeSide, action, priceDecimal, count } = intent;
  if (!ticker) throw new TypeError('ticker is required');
  const o = String(outcomeSide || '').toLowerCase();
  const a = String(action || '').toLowerCase();
  if (!['yes', 'no'].includes(o)) throw new TypeError(`invalid outcomeSide: ${outcomeSide}`);
  if (!['buy', 'sell'].includes(a)) throw new TypeError(`invalid action: ${action}`);
  const price = parseDollars(priceDecimal);
  if (price === null) throw new TypeError(`invalid priceDecimal: ${priceDecimal}`);
  const c = parseFixedPointCount(count);
  if (c === null || c <= 0) throw new TypeError(`invalid count: ${count}`);

  const bookSide = deriveBookSide(o, a);
  // Price is always the YES-leg dollar price for both bid and ask.
  let yesPriceDollars = price;
  if (o === 'no') yesPriceDollars = 1 - price;
  // Live Kalshi rejects sub-cent prices (invalid_price). Always emit 1¢ ticks
  // unless caller explicitly opts out (paper/tests needing raw values).
  if (intent.roundToCent !== false) {
    const aggressive = intent.aggressive === true
      || intent.taker === true
      || String(intent.timeInForce || '').toLowerCase() === 'immediate_or_cancel';
    yesPriceDollars = roundCentPrice(yesPriceDollars, bookSide, { aggressive });
    if (yesPriceDollars == null) throw new TypeError(`invalid priceDecimal: ${priceDecimal}`);
  }

  const payload = {
    ticker,
    side: bookSide,
    count: formatFixedPointCount(c),
    price: formatDollars(yesPriceDollars),
    time_in_force: intent.timeInForce || 'good_till_canceled',
    self_trade_prevention_type: intent.selfTradePreventionType || 'taker_at_cross',
  };

  if (intent.clientOrderId) payload.client_order_id = intent.clientOrderId;
  if (intent.postOnly === true) payload.post_only = true;
  if (intent.postOnly === false) payload.post_only = false;
  if (intent.expirationTime) payload.expiration_time = intent.expirationTime;
  if (intent.cancelOrderOnPause !== undefined) {
    payload.cancel_order_on_pause = Boolean(intent.cancelOrderOnPause);
  }
  if (intent.reduceOnly !== undefined) payload.reduce_only = Boolean(intent.reduceOnly);

  return payload;
}

function extractFillCount(order) {
  const norm = order && order.fillCount !== undefined ? order : normalizeOrder(order);
  return norm && norm.fillCount !== null ? norm.fillCount : 0;
}

function extractRemainingCount(order) {
  const norm = order && order.remainingCount !== undefined ? order : normalizeOrder(order);
  return norm && norm.remainingCount !== null ? norm.remainingCount : 0;
}

/**
 * Normalize Kalshi WS / capture trade payloads into { ticker, price, count, side }.
 *
 * Live WS trade stream uses string fields `yes_price_dollars` + `count_fp`
 * (no `price` / `count`). Legacy fixtures and some captures still send
 * `price` + `count`. Accept both so paper-fill matching never silently
 * no-ops on NaN/0.
 */
function normalizeWsTrade(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const ticker = raw.ticker || raw.market_ticker || null;
  if (!ticker) return null;

  let price = NaN;
  if (raw.yes_price_dollars != null && raw.yes_price_dollars !== '') {
    price = Number(raw.yes_price_dollars);
  }
  if (!Number.isFinite(price) && raw.price != null && raw.price !== '') {
    price = Number(raw.price);
  }
  if (!Number.isFinite(price) && raw.yes_price != null && raw.yes_price !== '') {
    const cents = Number(raw.yes_price);
    if (Number.isFinite(cents)) price = cents / 100;
  }

  let count = NaN;
  if (raw.count_fp != null && raw.count_fp !== '') {
    count = Number(raw.count_fp);
  } else if (raw.count != null && raw.count !== '') {
    count = Number(raw.count);
  }

  if (!Number.isFinite(price) || !Number.isFinite(count) || count <= 0) return null;

  const sideRaw = String(raw.taker_side || raw.side || 'yes').toLowerCase();
  return {
    ticker,
    price,
    count: Math.floor(count),
    side: sideRaw === 'no' ? 'no' : 'yes',
  };
}

module.exports = {
  parseDollars,
  formatDollars,
  parseFixedPointMoney,
  pickMoneyField,
  roundCentPrice,
  parseFixedPointCount,
  formatFixedPointCount,
  toMs,
  normalizeMarket,
  normalizeOrder,
  normalizePosition,
  normalizeSettlement,
  normalizeWsTrade,
  buildCreateOrderV2,
  extractFillCount,
  extractRemainingCount,
};