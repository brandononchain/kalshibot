'use strict';

/**
 * Shared DRY_RUN / backtest paper-fill model for post_only maker quotes.
 *
 * Realistic mode (default):
 *   - FIFO queue position behind displayed size at the posted level
 *   - Queue shrinks on trades at the level and on displayed-size decreases
 *     (cancels ahead; fraction configurable)
 *   - Trade-through / BBO-through fills ignore queue
 *   - Order-ack latency before a new/repriced quote is fill-eligible
 *   - Optional cancel-ack latency keeps the prior price fillable briefly
 *
 * Optimistic mode (PAPER_FILL_MODEL=optimistic): legacy immediate fills
 * at/through price with no queue or latency (pre-PR comparison baseline).
 */

const PRICE_SCALE = 10000;
const TICK = 0.01;

const DEFAULT_ORDER_ACK_LATENCY_MS = 200;
const DEFAULT_CANCEL_ACK_LATENCY_MS = 50;
const DEFAULT_CANCEL_AHEAD_FRACTION = 1.0;
/** KXBTC15M: not on Kalshi maker-fee exception list → M_maker = 0 */
const DEFAULT_MAKER_FEE_MULTIPLIER = 0;

function priceKey(price) {
  return Math.round(Number(price) * PRICE_SCALE);
}

function pricesEqual(a, b, tick = TICK) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(priceKey(a) - priceKey(b)) < 1;
}

function parseFillModel(value) {
  const v = String(value == null ? 'realistic' : value).trim().toLowerCase();
  if (v === 'optimistic' || v === 'legacy' || v === 'optimistic_legacy') return 'optimistic';
  return 'realistic';
}

/**
 * Initial queue ahead when posting/reposting at `price`.
 * - Improving the BBO by ≥1 tick → front of queue (0)
 * - Joining the BBO → behind displayed BBO size
 * - Posting away from BBO with known level size → behind that size
 * - Unknown deeper level → 0 (alone at that price; slightly optimistic)
 */
function initialQueueAhead({
  side, // 'bid' | 'ask'
  price,
  bestBid,
  bestAsk,
  bidSize = 0,
  askSize = 0,
  levelSize = null,
  tick = TICK,
} = {}) {
  const px = Number(price);
  if (!Number.isFinite(px)) return 0;
  if (Number.isFinite(levelSize) && levelSize >= 0) return Math.max(0, Math.floor(levelSize));

  if (side === 'bid') {
    if (Number.isFinite(bestBid) && px > bestBid + tick / 2) return 0; // improve
    if (Number.isFinite(bestBid) && pricesEqual(px, bestBid, tick)) {
      return Math.max(0, Math.floor(Number(bidSize) || 0));
    }
    return 0;
  }
  if (side === 'ask') {
    if (Number.isFinite(bestAsk) && px < bestAsk - tick / 2) return 0; // improve
    if (Number.isFinite(bestAsk) && pricesEqual(px, bestAsk, tick)) {
      return Math.max(0, Math.floor(Number(askSize) || 0));
    }
    return 0;
  }
  return 0;
}

/**
 * Apply a displayed-size decrease at our level to queue ahead.
 * Conservatively attributes `cancelAheadFraction` of the unexplained reduction
 * to cancels ahead of us (default 1.0 = FIFO: cancels clear queue first).
 */
function applyDisplayedSizeDecrease(queueAhead, prevSize, newSize, cancelAheadFraction = DEFAULT_CANCEL_AHEAD_FRACTION) {
  const ahead = Math.max(0, Number(queueAhead) || 0);
  const prev = Math.max(0, Number(prevSize) || 0);
  const next = Math.max(0, Number(newSize) || 0);
  if (!(next < prev)) return ahead;
  const reduction = prev - next;
  const frac = Math.max(0, Math.min(1, Number(cancelAheadFraction)));
  if (!Number.isFinite(frac)) return ahead;
  const clear = Math.floor(reduction * frac + 1e-12);
  return Math.max(0, ahead - clear);
}

/**
 * Consume a public trade against a resting maker side.
 *
 * @returns {{ queueAhead, fillQty, fillKind: 'at_price'|'through'|'none', tradeRemaining }}
 */
function consumeTradeAgainstQueue({
  queueAhead,
  remaining,
  tradePrice,
  tradeSize,
  ourPrice,
  side, // 'bid' | 'ask'
  optimistic = false,
} = {}) {
  const our = Number(ourPrice);
  const px = Number(tradePrice);
  const sz = Math.max(0, Math.floor(Number(tradeSize) || 0));
  const rem = Math.max(0, Math.floor(Number(remaining) || 0));
  let ahead = Math.max(0, Math.floor(Number(queueAhead) || 0));
  if (!(sz > 0) || !(rem > 0) || !Number.isFinite(our) || !Number.isFinite(px)) {
    return { queueAhead: ahead, fillQty: 0, fillKind: 'none', tradeRemaining: sz };
  }

  const through = side === 'bid' ? px < our - 1e-12 : px > our + 1e-12;
  const atPrice = pricesEqual(px, our);

  if (!through && !atPrice) {
    return { queueAhead: ahead, fillQty: 0, fillKind: 'none', tradeRemaining: sz };
  }

  // Trade-through: fills regardless of queue (aggressive order swept past us)
  if (through) {
    const fillQty = Math.min(rem, sz);
    return {
      queueAhead: ahead,
      fillQty,
      fillKind: 'through',
      tradeRemaining: Math.max(0, sz - fillQty),
    };
  }

  // At-price
  if (optimistic) {
    const fillQty = Math.min(rem, sz);
    return {
      queueAhead: 0,
      fillQty,
      fillKind: 'at_price',
      tradeRemaining: Math.max(0, sz - fillQty),
    };
  }

  let left = sz;
  if (ahead > 0) {
    const eat = Math.min(ahead, left);
    ahead -= eat;
    left -= eat;
  }
  if (left <= 0 || ahead > 0) {
    return { queueAhead: ahead, fillQty: 0, fillKind: 'none', tradeRemaining: left };
  }
  const fillQty = Math.min(rem, left);
  return {
    queueAhead: ahead,
    fillQty,
    fillKind: 'at_price',
    tradeRemaining: Math.max(0, left - fillQty),
  };
}

/**
 * BBO-cross fill sizing. Through-BBO always fills; touch with size respects queue
 * only in realistic mode.
 */
function consumeBboCross({
  queueAhead,
  remaining,
  ourPrice,
  crossPrice,
  crossSize = 0,
  side,
  optimistic = false,
} = {}) {
  const our = Number(ourPrice);
  const cross = Number(crossPrice);
  const rem = Math.max(0, Math.floor(Number(remaining) || 0));
  const ahead = Math.max(0, Math.floor(Number(queueAhead) || 0));
  if (!(rem > 0) || !Number.isFinite(our) || !Number.isFinite(cross)) {
    return { fillQty: 0, fillKind: 'none', queueAhead: ahead };
  }

  const through = side === 'bid' ? cross < our - 1e-12 : cross > our + 1e-12;
  const touch = pricesEqual(cross, our);
  if (!through && !touch) {
    return { fillQty: 0, fillKind: 'none', queueAhead: ahead };
  }

  if (through || optimistic) {
    // Through: full remaining (BBO moved through us). Optimistic: ignore queue.
    const avail = through
      ? rem
      : Math.min(rem, Math.max(0, Math.floor(Number(crossSize) || rem)));
    return {
      fillQty: Math.min(rem, avail),
      fillKind: through ? 'through' : 'at_price',
      queueAhead: optimistic ? 0 : ahead,
    };
  }

  // Touch at our price: need displayed size beyond queue ahead
  const shown = Math.max(0, Math.floor(Number(crossSize) || 0));
  const beyond = Math.max(0, shown - ahead);
  if (beyond <= 0) {
    return { fillQty: 0, fillKind: 'none', queueAhead: ahead };
  }
  return {
    fillQty: Math.min(rem, beyond),
    fillKind: 'at_price',
    queueAhead: ahead,
  };
}

function isLatencyEligible(eligibleAt, now, optimistic = false) {
  if (optimistic) return true;
  if (!Number.isFinite(eligibleAt)) return true;
  const t = Number.isFinite(now) ? now : Date.now();
  return t >= eligibleAt;
}

/**
 * Classify a paper fill reason into report buckets.
 */
function classifyFillReason(reason) {
  const r = String(reason || '');
  if (r.includes('flatten') || r === 'inventory_stop_loss') return 'flatten';
  if (r.includes('expiry') || r.includes('settle') || r.startsWith('inferred_expiry')) return 'expiry';
  if (r.includes('bbo_cross')) return 'bbo_cross';
  if (r.includes('trade_cross')) {
    if (r.includes('_through')) return 'trade_cross_through';
    if (r.includes('_at')) return 'trade_cross_at_price';
    return 'trade_cross_at_price'; // legacy untagged at-price / through lumped historically
  }
  return 'other';
}

function tradeCrossReason(side, fillKind) {
  const base = side === 'bid' ? 'trade_cross_bid' : 'trade_cross_ask';
  if (fillKind === 'through') return `${base}_through`;
  if (fillKind === 'at_price') return `${base}_at`;
  return base;
}

function bboCrossReason(side, fillKind, asNo = false) {
  if (side === 'ask' && asNo) {
    return fillKind === 'through' ? 'bbo_cross_ask_no_through' : 'bbo_cross_ask_no';
  }
  const base = side === 'bid' ? 'bbo_cross_bid' : 'bbo_cross_ask';
  if (fillKind === 'through') return `${base}_through`;
  return base;
}

/**
 * Snapshot helpers for quote side state used by MakerQuoter.
 */
function restSideState({
  price,
  size,
  side,
  bookQuotes,
  now,
  orderAckLatencyMs = DEFAULT_ORDER_ACK_LATENCY_MS,
  optimistic = false,
  tick = TICK,
  levelSize = null,
} = {}) {
  const bestBid = bookQuotes?.yesBid?.price;
  const bestAsk = bookQuotes?.yesAsk?.price;
  const bidSize = Number(bookQuotes?.yesBid?.quantity) || 0;
  const askSize = Number(bookQuotes?.yesAsk?.quantity) || 0;
  const queue = optimistic
    ? 0
    : initialQueueAhead({
      side,
      price,
      bestBid,
      bestAsk,
      bidSize,
      askSize,
      levelSize,
      tick,
    });
  const t = Number.isFinite(now) ? now : Date.now();
  const latency = optimistic ? 0 : Math.max(0, Number(orderAckLatencyMs) || 0);
  return {
    queueAhead: queue,
    displayedSize: side === 'bid' ? bidSize : askSize,
    restingAt: t,
    eligibleAt: t + latency,
  };
}

module.exports = {
  PRICE_SCALE,
  DEFAULT_ORDER_ACK_LATENCY_MS,
  DEFAULT_CANCEL_ACK_LATENCY_MS,
  DEFAULT_CANCEL_AHEAD_FRACTION,
  DEFAULT_MAKER_FEE_MULTIPLIER,
  priceKey,
  pricesEqual,
  parseFillModel,
  initialQueueAhead,
  applyDisplayedSizeDecrease,
  consumeTradeAgainstQueue,
  consumeBboCross,
  isLatencyEligible,
  classifyFillReason,
  tradeCrossReason,
  bboCrossReason,
  restSideState,
};
