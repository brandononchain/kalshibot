'use strict';

/**
 * Shared DRY_RUN / backtest paper-fill model for post_only maker quotes.
 *
 * Realistic mode (default):
 *   - FIFO queue position behind displayed size at the posted level (full depth)
 *   - Queue shrinks on trades at the level; book decreases attribute only the
 *     residual (after trade volume) to cancels (pro-rata by default)
 *   - Trade-through / BBO-through fills ignore queue
 *   - Order-ack latency before a new/repriced quote is fill-eligible
 *   - Optional cancel-ack latency keeps the prior price fillable briefly
 *
 * Optimistic mode (PAPER_FILL_MODEL=optimistic): exact PR #24 fill logic
 * (immediate at/through price, BBO fills capped by displayed opposite size,
 * no queue/latency).
 */

const PRICE_SCALE = 10000;
const TICK = 0.01;

const DEFAULT_ORDER_ACK_LATENCY_MS = 200;
const DEFAULT_CANCEL_ACK_LATENCY_MS = 50;
/** Pro-rata cancels: clear queueAhead * (cancelQty / prevSize). */
const DEFAULT_CANCEL_AHEAD_FRACTION = 'prorata';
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
 * Parse cancel-ahead policy. `'prorata'` (default) or a fixed fraction in [0, 1].
 */
function parseCancelAheadFraction(value) {
  if (value == null || value === '') return DEFAULT_CANCEL_AHEAD_FRACTION;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'prorata' || s === 'pro-rata' || s === 'pro_rata') return 'prorata';
    const n = Number(s);
    if (Number.isFinite(n)) return Math.max(0, Math.min(1, n));
    return DEFAULT_CANCEL_AHEAD_FRACTION;
  }
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, Math.min(1, n));
  return DEFAULT_CANCEL_AHEAD_FRACTION;
}

/**
 * Displayed size at `price` on the given side.
 * Prefers full depth (`quotes.depth.yesBids` / `yesAsks`); falls back to BBO
 * size only when `price` equals the BBO. Returns `null` when the level is
 * deeper than BBO and depth is unavailable (caller should not invent size).
 */
function levelSizeAtPrice(quotes, side, price, tick = TICK) {
  const px = Number(price);
  if (!quotes || !Number.isFinite(px)) return null;

  if (side === 'bid') {
    const levels = quotes.depth?.yesBids;
    if (Array.isArray(levels)) {
      const hit = levels.find((l) => pricesEqual(l?.price, px, tick));
      return hit ? Math.max(0, Math.floor(Number(hit.quantity) || 0)) : 0;
    }
    if (pricesEqual(quotes.yesBid?.price, px, tick)) {
      return Math.max(0, Math.floor(Number(quotes.yesBid?.quantity) || 0));
    }
    return null;
  }

  if (side === 'ask') {
    const levels = quotes.depth?.yesAsks;
    if (Array.isArray(levels)) {
      const hit = levels.find((l) => pricesEqual(l?.price, px, tick));
      return hit ? Math.max(0, Math.floor(Number(hit.quantity) || 0)) : 0;
    }
    if (pricesEqual(quotes.yesAsk?.price, px, tick)) {
      return Math.max(0, Math.floor(Number(quotes.yesAsk?.quantity) || 0));
    }
    return null;
  }
  return null;
}

/**
 * Initial queue ahead when posting/reposting at `price`.
 * - Improving the BBO by ≥1 tick → front of queue (0)
 * - Joining any resting level → behind displayed size at that level
 * - Explicit `levelSize` wins over book lookup
 * - Unknown deeper level (no depth) → null (caller keeps prior / skips)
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
  bookQuotes = null,
} = {}) {
  const px = Number(price);
  if (!Number.isFinite(px)) return 0;

  if (side === 'bid') {
    if (Number.isFinite(bestBid) && px > bestBid + tick / 2) return 0; // improve
  } else if (side === 'ask') {
    if (Number.isFinite(bestAsk) && px < bestAsk - tick / 2) return 0; // improve
  }

  let size = levelSize;
  if (!Number.isFinite(size) && bookQuotes) {
    size = levelSizeAtPrice(bookQuotes, side, px, tick);
  }
  if (!Number.isFinite(size)) {
    // BBO-only fallback when joining the touch
    if (side === 'bid' && Number.isFinite(bestBid) && pricesEqual(px, bestBid, tick)) {
      size = Math.max(0, Math.floor(Number(bidSize) || 0));
    } else if (side === 'ask' && Number.isFinite(bestAsk) && pricesEqual(px, bestAsk, tick)) {
      size = Math.max(0, Math.floor(Number(askSize) || 0));
    } else {
      return null;
    }
  }
  return Math.max(0, Math.floor(size));
}

/**
 * Shrink queue ahead for a cancel-only size reduction at our level.
 * Default policy is pro-rata: clear `reduction * (queueAhead / prevSize)`.
 * A numeric `cancelAheadFraction` forces a fixed fraction of the reduction
 * (1.0 = FIFO cancels clear ahead first — most fill-friendly).
 */
function applyDisplayedSizeDecrease(
  queueAhead,
  prevSize,
  newSize,
  cancelAheadFraction = DEFAULT_CANCEL_AHEAD_FRACTION
) {
  const ahead = Math.max(0, Number(queueAhead) || 0);
  const prev = Math.max(0, Number(prevSize) || 0);
  const next = Math.max(0, Number(newSize) || 0);
  if (!(next < prev)) return ahead;
  return applyCancelReduction(ahead, prev, prev - next, cancelAheadFraction);
}

function applyCancelReduction(
  queueAhead,
  prevSize,
  cancelReduction,
  cancelAheadFraction = DEFAULT_CANCEL_AHEAD_FRACTION
) {
  const ahead = Math.max(0, Number(queueAhead) || 0);
  const prev = Math.max(0, Number(prevSize) || 0);
  const reduction = Math.max(0, Math.floor(Number(cancelReduction) || 0));
  if (!(reduction > 0)) return ahead;

  const policy = parseCancelAheadFraction(cancelAheadFraction);
  let frac;
  if (policy === 'prorata') {
    frac = prev > 0 ? ahead / prev : 0;
  } else {
    frac = policy;
  }
  if (!Number.isFinite(frac) || frac <= 0) return ahead;
  const clear = Math.floor(reduction * Math.min(1, frac) + 1e-12);
  return Math.max(0, ahead - clear);
}

/**
 * After a book size change at our level, remove volume already attributed to
 * public trades so trades are never counted twice (trade print + book delta).
 *
 * @returns {{ queueAhead, displayedSize, pendingTradeVol }}
 */
function syncQueueAfterBookSize({
  queueAhead,
  prevDisplayedSize,
  newDisplayedSize,
  pendingTradeVol = 0,
  cancelAheadFraction = DEFAULT_CANCEL_AHEAD_FRACTION,
} = {}) {
  const ahead = Math.max(0, Math.floor(Number(queueAhead) || 0));
  const prev = Math.max(0, Math.floor(Number(prevDisplayedSize) || 0));
  const next = Math.max(0, Math.floor(Number(newDisplayedSize) || 0));
  let pending = Math.max(0, Math.floor(Number(pendingTradeVol) || 0));

  if (!(next < prev)) {
    return { queueAhead: ahead, displayedSize: next, pendingTradeVol: pending };
  }

  const rawDecrease = prev - next;
  const tradePart = Math.min(rawDecrease, pending);
  pending -= tradePart;
  const cancelPart = rawDecrease - tradePart;
  const newAhead = applyCancelReduction(ahead, prev, cancelPart, cancelAheadFraction);
  return { queueAhead: newAhead, displayedSize: next, pendingTradeVol: pending };
}

/**
 * Consume a public trade against a resting maker side.
 *
 * @returns {{ queueAhead, fillQty, fillKind: 'at_price'|'through'|'none', tradeRemaining, levelHit }}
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
    return { queueAhead: ahead, fillQty: 0, fillKind: 'none', tradeRemaining: sz, levelHit: 0 };
  }

  const through = side === 'bid' ? px < our - 1e-12 : px > our + 1e-12;
  const atPrice = pricesEqual(px, our);

  if (!through && !atPrice) {
    return { queueAhead: ahead, fillQty: 0, fillKind: 'none', tradeRemaining: sz, levelHit: 0 };
  }

  // Trade-through: fills regardless of queue (aggressive order swept past us)
  if (through) {
    const fillQty = Math.min(rem, sz);
    return {
      queueAhead: ahead,
      fillQty,
      fillKind: 'through',
      tradeRemaining: Math.max(0, sz - fillQty),
      levelHit: 0, // through does not print at our resting level
    };
  }

  // At-price — optimistic (PR #24): immediate fill, ignore queue
  if (optimistic) {
    const fillQty = Math.min(rem, sz);
    return {
      queueAhead: 0,
      fillQty,
      fillKind: 'at_price',
      tradeRemaining: Math.max(0, sz - fillQty),
      levelHit: sz, // entire print hits our resting level
    };
  }

  let left = sz;
  if (ahead > 0) {
    const eat = Math.min(ahead, left);
    ahead -= eat;
    left -= eat;
  }
  if (left <= 0 || ahead > 0) {
    return {
      queueAhead: ahead,
      fillQty: 0,
      fillKind: 'none',
      tradeRemaining: left,
      levelHit: sz,
    };
  }
  const fillQty = Math.min(rem, left);
  return {
    queueAhead: ahead,
    fillQty,
    fillKind: 'at_price',
    tradeRemaining: Math.max(0, left - fillQty),
    levelHit: sz,
  };
}

/**
 * BBO-cross fill sizing.
 *
 * Both modes cap by displayed opposite size (PR #24). Filling the entire
 * resting quote on a thin/empty through-book was the main reason realistic
 * paper volume exceeded optimistic.
 *
 * Optimistic: ignore queue (ahead treated as 0 for eligibility quirks only via
 * the PR #24 `ahead*0.1` term when callers pass queue; typically 0).
 * Realistic through: same opposite-size cap; realistic touch: size beyond queue.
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

  const shown = Math.max(0, Number(crossSize) || 0);

  if (optimistic) {
    // PR #24 (3702f3f): available = max(0, crossSize - ahead*0.1);
    // fill when through OR available >= 1; size capped by available.
    const available = Math.max(0, shown - ahead * 0.1);
    const fillQty = Math.min(rem, Math.max(0, Math.floor(available)));
    if (!(fillQty > 0) || !(through || available >= 1)) {
      return { fillQty: 0, fillKind: 'none', queueAhead: 0 };
    }
    return {
      fillQty,
      fillKind: through ? 'through' : 'at_price',
      queueAhead: 0,
    };
  }

  // Realistic through: same opposite-size ceiling as optimistic (never dump
  // full remaining into a 1–2 lot crossed book). Empty opposite → no BBO fill;
  // trade prints still fill via consumeTradeAgainstQueue.
  if (through) {
    const available = Math.max(0, shown - ahead * 0.1);
    const fillQty = Math.min(rem, Math.max(0, Math.floor(available)));
    if (!(fillQty > 0)) {
      return { fillQty: 0, fillKind: 'none', queueAhead: ahead };
    }
    return {
      fillQty,
      fillKind: 'through',
      queueAhead: ahead,
    };
  }

  // Touch at our price: need displayed opposite size beyond queue ahead
  const beyond = Math.max(0, Math.floor(shown) - ahead);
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

function tradeCrossReason(side, fillKind, optimistic = false) {
  const base = side === 'bid' ? 'trade_cross_bid' : 'trade_cross_ask';
  // PR #24 used untagged reasons; keep that in optimistic for parity reporting.
  if (optimistic) return base;
  if (fillKind === 'through') return `${base}_through`;
  if (fillKind === 'at_price') return `${base}_at`;
  return base;
}

function bboCrossReason(side, fillKind, asNo = false, optimistic = false) {
  if (optimistic) {
    if (side === 'ask' && asNo) return 'bbo_cross_ask_no';
    return side === 'bid' ? 'bbo_cross_bid' : 'bbo_cross_ask';
  }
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
  const resolvedLevel = Number.isFinite(levelSize)
    ? levelSize
    : levelSizeAtPrice(bookQuotes, side, price, tick);
  const queue = optimistic
    ? 0
    : initialQueueAhead({
      side,
      price,
      bestBid,
      bestAsk,
      bidSize,
      askSize,
      levelSize: resolvedLevel,
      tick,
      bookQuotes,
    });
  // Unknown deeper level without depth: treat as alone at the price (0).
  // Live/backtest paths should supply depth so this is rare.
  const queueAhead = queue == null ? 0 : queue;
  const displayed = Number.isFinite(resolvedLevel)
    ? Math.max(0, Math.floor(resolvedLevel))
    : (side === 'bid' ? bidSize : askSize);
  const t = Number.isFinite(now) ? now : Date.now();
  const latency = optimistic ? 0 : Math.max(0, Number(orderAckLatencyMs) || 0);
  return {
    queueAhead,
    displayedSize: displayed,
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
  parseCancelAheadFraction,
  levelSizeAtPrice,
  initialQueueAhead,
  applyDisplayedSizeDecrease,
  applyCancelReduction,
  syncQueueAfterBookSize,
  consumeTradeAgainstQueue,
  consumeBboCross,
  isLatencyEligible,
  classifyFillReason,
  tradeCrossReason,
  bboCrossReason,
  restSideState,
};
