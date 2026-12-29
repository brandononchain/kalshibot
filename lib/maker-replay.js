'use strict';

const {
  priceKey,
  consumeTradeAgainstQueue,
} = require('./paper-fill-sim');

function kalshiMid(quotes) {
  if (!quotes) return null;
  const yb = quotes.yesBid?.price ?? quotes.yesBid;
  const ya = quotes.yesAsk?.price ?? quotes.yesAsk;
  const nb = typeof yb === 'object' ? yb?.price : yb;
  const na = typeof ya === 'object' ? ya?.price : ya;
  if (Number.isFinite(nb) && Number.isFinite(na) && na >= nb) {
    return (nb + na) / 2;
  }
  if (Number.isFinite(nb)) return nb;
  if (Number.isFinite(na)) return na;
  return null;
}

function brierScore(predictions) {
  if (!Array.isArray(predictions) || predictions.length === 0) return null;
  let sum = 0;
  let n = 0;
  for (const row of predictions) {
    const p = Number(row.p ?? row.prob ?? row.prediction);
    const y = row.y ?? row.outcome;
    const outcome = y === true || y === 1 || y === 'yes' ? 1 : y === false || y === 0 || y === 'no' ? 0 : null;
    if (!Number.isFinite(p) || outcome === null) continue;
    sum += (p - outcome) ** 2;
    n += 1;
  }
  return n === 0 ? null : sum / n;
}

function markoutVsMid(fill, midSeries, markoutMs = 5000) {
  if (!fill || !Array.isArray(midSeries) || midSeries.length === 0) return null;
  const targetTs = fill.ts + markoutMs;
  let midLater = null;
  for (const point of midSeries) {
    if (point.ts >= targetTs) {
      midLater = point.mid;
      break;
    }
  }
  if (midLater === null) {
    const last = midSeries[midSeries.length - 1];
    if (last.ts < targetTs) return null;
    midLater = last.mid;
  }
  const midAtFill = fill.midAtFill;
  if (!Number.isFinite(midAtFill) || !Number.isFinite(midLater)) return null;
  const side = fill.outcomeSide || fill.side;
  const signed = side === 'no' ? -1 : 1;
  return {
    markoutMs,
    midAtFill,
    midLater,
    adverse: signed * (midAtFill - midLater),
    fillPrice: fill.price,
  };
}

/**
 * Queue-aware post-only resting order simulator (offline).
 */
class MakerReplay {
  constructor() {
    this.reset();
  }

  reset() {
    /** priceKey -> total size at level on YES book side (bid levels on yes, etc.) */
    this.levelSize = new Map();
    this.orders = [];
    this.fills = [];
    this.midSeries = [];
  }

  recordMid(ts, quotesOrMid) {
    const mid = typeof quotesOrMid === 'number'
      ? quotesOrMid
      : kalshiMid(quotesOrMid);
    if (!Number.isFinite(mid)) return;
    this.midSeries.push({ ts: Number(ts), mid });
  }

  /**
   * @param {{ id, outcomeSide: 'yes'|'no', bookSide: 'bid'|'ask', price, count, ts, levelSize? }}
   */
  placeRestingOrder(order) {
    const key = this._levelKey(order.outcomeSide, order.bookSide, order.price);
    const queueAhead = order.levelSize !== undefined
      ? Number(order.levelSize)
      : (this.levelSize.get(key) || 0);
    if (order.levelSize === undefined) {
      this.levelSize.set(key, queueAhead + Number(order.count));
    }
    const resting = {
      id: order.id,
      outcomeSide: order.outcomeSide,
      bookSide: order.bookSide,
      price: Number(order.price),
      remaining: Number(order.count),
      queueAhead,
      ts: Number(order.ts),
    };
    this.orders.push(resting);
    return resting;
  }

  _levelKey(outcomeSide, bookSide, price) {
    return `${outcomeSide}:${bookSide}:${priceKey(price)}`;
  }

  /**
   * Book level size update (snapshot/delta). Reduction clears queue ahead first.
   */
  onLevelSize({ outcomeSide, bookSide, price, newSize, ts }) {
    const key = this._levelKey(outcomeSide, bookSide, price);
    const prev = this.levelSize.get(key) || 0;
    const next = Math.max(0, Number(newSize));
    if (next < prev) {
      let reduction = prev - next;
      for (const order of this.orders) {
        if (order.remaining <= 0) continue;
        if (this._levelKey(order.outcomeSide, order.bookSide, order.price) !== key) continue;
        const consumeAhead = Math.min(order.queueAhead, reduction);
        order.queueAhead -= consumeAhead;
        reduction -= consumeAhead;
      }
    }
    this.levelSize.set(key, next);
  }

  /**
   * Aggressive trade at a price level (YES-book semantics).
   * @param {{ outcomeSide, bookSide, price, count, ts }}
   */
  onTrade({ outcomeSide, bookSide, price, count, ts }) {
    const key = this._levelKey(outcomeSide, bookSide, price);
    let remaining = Number(count);
    if (!(remaining > 0)) return;

    for (const order of this.orders) {
      if (remaining <= 0) break;
      if (order.remaining <= 0) continue;
      if (this._levelKey(order.outcomeSide, order.bookSide, order.price) !== key) continue;

      const result = consumeTradeAgainstQueue({
        queueAhead: order.queueAhead,
        remaining: order.remaining,
        tradePrice: price,
        tradeSize: remaining,
        ourPrice: order.price,
        side: order.bookSide,
      });
      order.queueAhead = result.queueAhead;
      remaining = result.tradeRemaining;
      if (!(result.fillQty > 0)) continue;

      order.remaining -= result.fillQty;
      const midAtFill = this._midAt(ts);
      const fill = {
        orderId: order.id,
        outcomeSide: order.outcomeSide,
        bookSide: order.bookSide,
        price: order.price,
        count: result.fillQty,
        ts: Number(ts),
        midAtFill,
        fillKind: result.fillKind,
      };
      fill.markout = markoutVsMid(fill, this.midSeries, 5000);
      this.fills.push(fill);
    }

    const level = this.levelSize.get(key) || 0;
    this.levelSize.set(key, Math.max(0, level - Number(count)));
  }

  _midAt(ts) {
    let last = null;
    for (const point of this.midSeries) {
      if (point.ts <= ts) last = point.mid;
      else break;
    }
    return last;
  }

  getFills() {
    return this.fills.slice();
  }
}

function chronologicalSplit(events, trainRatio = 0.7) {
  const sorted = [...events].sort((a, b) => (a.ts ?? a.time ?? 0) - (b.ts ?? b.time ?? 0));
  const splitAt = Math.floor(sorted.length * trainRatio);
  return { train: sorted.slice(0, splitAt), holdout: sorted.slice(splitAt) };
}

function summarizeSplit(rows) {
  const brier = brierScore(rows);
  const markouts = rows
    .map((r) => r.markout ?? (r.fill && markoutVsMid(r.fill, r.midSeries || [])))
    .filter(Boolean);
  const adverse = markouts.map((m) => m.adverse).filter(Number.isFinite);
  const meanAdverse = adverse.length
    ? adverse.reduce((s, v) => s + v, 0) / adverse.length
    : null;
  return {
    count: rows.length,
    brier,
    markoutCount: markouts.length,
    meanAdverseMarkout5s: meanAdverse,
  };
}

/**
 * Chronological train/holdout evaluation for labeled prediction or fill events.
 * Each event: { ts, p?, y?, markout?, fill?, midSeries? }
 */
function evaluateTrainHoldout(events, { trainRatio = 0.7 } = {}) {
  const { train, holdout } = chronologicalSplit(events, trainRatio);
  return {
    trainRatio,
    train: summarizeSplit(train),
    holdout: summarizeSplit(holdout),
    totalEvents: events.length,
  };
}

module.exports = {
  MakerReplay,
  kalshiMid,
  brierScore,
  markoutVsMid,
  evaluateTrainHoldout,
  chronologicalSplit,
};