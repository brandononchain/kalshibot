/**
 * Order Lifecycle Manager — V2 fill_count_fp aware, SQLite persisted.
 */

const { extractFillCount } = require('../lib/kalshi-v2');
const { FillDedupe, fillKeyFromEvent } = require('../lib/live-maker-safety');

class OrderManager {
  constructor(kalshi, state, db, config = {}, tradingStore = null) {
    this.kalshi = kalshi;
    this.state = state;
    this.db = db;
    this.tradingStore = tradingStore;
    this.pollIntervalMs = config.ORDER_POLL_INTERVAL || 5000;
    this.staleTimeoutMs = config.ORDER_STALE_TIMEOUT || 30000;
    this.fillsPollIntervalMs = Number(config.FILLS_POLL_INTERVAL_MS) || 10000;
    this._interval = null;
    this._fillsInterval = null;
    this._polling = false;
    this._fillsPolling = false;
    this.fillDedupe = new FillDedupe();
    /** @type {Map<string, object[]>} fills that arrived before pending registration */
    this._earlyFills = new Map();
    /** Optional (pending, newFills, source, fillMeta) => void */
    this.onMakerFill = null;
  }

  start() {
    this._interval = setInterval(() => this.poll(), this.pollIntervalMs);
    this._fillsInterval = setInterval(
      () => this.pollPortfolioFills(),
      this.fillsPollIntervalMs
    );
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
    if (this._fillsInterval) {
      clearInterval(this._fillsInterval);
      this._fillsInterval = null;
    }
  }

  addPendingOrder(orderInfo) {
    // Replace any existing pending with same orderId (re-register safe)
    const existing = this.state.pendingOrders.find((o) => o.orderId === orderInfo.orderId);
    if (existing) {
      Object.assign(existing, orderInfo);
    } else {
      this.state.addPendingOrder(orderInfo);
    }
    if (this.tradingStore) this.tradingStore.saveOrder(orderInfo);

    if (orderInfo.fillCount > 0) {
      this._processFill(orderInfo, orderInfo.fillCount, 'placement');
    }

    // Replay WS/REST fills that arrived before registration (cancel/replace race)
    this._drainEarlyFills(orderInfo.orderId);
    if (orderInfo.clientOrderId) {
      // Drop twin cid buffer so the same fill is not applied twice
      this._earlyFills.delete(`cid:${orderInfo.clientOrderId}`);
    }
  }

  _drainEarlyFills(key, remapOrderId = null) {
    const buffered = this._earlyFills.get(key);
    if (!buffered?.length) return;
    this._earlyFills.delete(key);
    for (const fill of buffered) {
      if (remapOrderId && !fill.order_id && !fill.orderId) {
        fill.order_id = remapOrderId;
      }
      this.handleFillEvent(fill);
    }
  }

  _findPending(orderId, clientOrderId = null) {
    if (orderId) {
      const byId = this.state.pendingOrders.find((o) => o.orderId === orderId);
      if (byId) return byId;
    }
    if (clientOrderId) {
      return this.state.pendingOrders.find(
        (o) => o.clientOrderId && o.clientOrderId === clientOrderId
      ) || null;
    }
    return null;
  }

  _bufferEarlyFill(key, fill) {
    if (!key) return;
    const list = this._earlyFills.get(key) || [];
    list.push(fill);
    // Cap buffer per key
    while (list.length > 20) list.shift();
    this._earlyFills.set(key, list);
  }

  /** Apply a WebSocket fill event to pending / exit orders. */
  handleFillEvent(fill) {
    const key = fillKeyFromEvent(fill);
    const orderId = fill.order_id || fill.orderId;
    const clientOrderId = fill.client_order_id || fill.clientOrderId || null;
    if (!orderId && !clientOrderId) return { applied: false, reason: 'no_order_id' };

    let pending = this._findPending(orderId, clientOrderId);
    if (!pending) {
      // Buffer WITHOUT consuming dedupe — replay must still apply once registered
      if (orderId) this._bufferEarlyFill(orderId, fill);
      if (clientOrderId) this._bufferEarlyFill(`cid:${clientOrderId}`, fill);
      return { applied: false, reason: 'buffered_unknown_order', orderId, clientOrderId };
    }

    if (key && !this.fillDedupe.accept(key)) return { applied: false, reason: 'duplicate' };

    const delta = Number(fill.count ?? fill.count_fp ?? fill.fill_count_fp);
    let fillCount = extractFillCount({
      fill_count_fp: fill.fill_count_fp ?? fill.count_fp ?? fill.count,
      fill_count: fill.fill_count,
    });
    if (!Number.isFinite(fillCount) || fillCount <= 0) {
      fillCount = (pending.fillCount || 0) + (Number.isFinite(delta) ? delta : 0);
    }
    if (fillCount > (pending.fillCount || 0)) {
      // Claim fillcount watermark so harvest/poll cannot re-apply the same fills
      this.fillDedupe.accept(`fillcount:${pending.orderId}:${fillCount}`);
      this._processFill(pending, fillCount, 'ws', {
        tradeId: key || `fillcount:${pending.orderId}:${fillCount}`,
        price: fill.yes_price_dollars ?? fill.price ?? fill.yes_price,
        count: fillCount - (pending.fillCount || 0),
      });
      return { applied: true, orderId: pending.orderId, fillCount };
    }
    return { applied: false, reason: 'no_new_fills' };
  }

  /**
   * Apply exchange fill_count observed on cancel/getOrder before dropping pending.
   * Prevents "sell filled on Kalshi but bot_orders fill_count 0".
   */
  harvestOrderFills(orderId, kalshiOrder, source = 'cancel_harvest') {
    const pending = this._findPending(orderId);
    if (!pending) {
      // Still try buffered + synthetic event from exchange snapshot
      if (kalshiOrder) {
        const fills = extractFillCount(kalshiOrder);
        if (fills > 0) {
          this.handleFillEvent({
            order_id: orderId,
            client_order_id: kalshiOrder.clientOrderId || kalshiOrder.client_order_id,
            fill_count_fp: String(fills),
            fill_count: fills,
            count: fills,
            trade_id: `harvest:${orderId}:${fills}`,
          });
        }
      }
      this._drainEarlyFills(orderId);
      return { harvested: false, reason: 'no_pending' };
    }
    const fills = extractFillCount(kalshiOrder);
    const prev = pending.fillCount || 0;
    if (fills > prev) {
      // Dedupe vs WS/REST: one stable key per cumulative fill_count watermark
      const key = `fillcount:${orderId}:${fills}`;
      if (!this.fillDedupe.accept(key)) {
        // WS already applied this watermark — sync local counter only
        pending.fillCount = Math.max(prev, fills);
        return { harvested: false, reason: 'duplicate', fillCount: pending.fillCount };
      }
      // Also claim intermediate watermarks so a later poll cannot re-apply
      for (let n = prev + 1; n < fills; n += 1) {
        this.fillDedupe.accept(`fillcount:${orderId}:${n}`);
      }
      this._processFill(pending, fills, source, { tradeId: key });
      return { harvested: true, fillCount: fills };
    }
    return { harvested: false, fillCount: pending.fillCount || 0 };
  }

  /**
   * REST backstop: pull recent portfolio fills and apply idempotently.
   */
  async pollPortfolioFills() {
    if (this._fillsPolling || !this.kalshi?.fetchFills) return;
    this._fillsPolling = true;
    try {
      const { fills } = await this.kalshi.fetchFills({ limit: 100 });
      for (const fill of fills || []) {
        this.handleFillEvent(fill);
      }
    } catch (err) {
      console.error(`[OrderMgr] Fills poll error: ${err.message}`);
    } finally {
      this._fillsPolling = false;
    }
  }

  async poll() {
    if (this._polling) return;
    this._polling = true;

    try {
      const pending = [...this.state.pendingOrders];
      if (pending.length === 0) {
        this._polling = false;
        return;
      }

      for (const order of pending) {
        try {
          if (order.dryRun) {
            this._pollDryRun(order);
            continue;
          }
          await this._checkOrder(order);
        } catch (err) {
          console.error(`[OrderMgr] Error checking order ${order.orderId}: ${err.message}`);
        }
      }
    } catch (err) {
      console.error(`[OrderMgr] Poll error: ${err.message}`);
    } finally {
      this._polling = false;
    }
  }

  _pollDryRun(pendingOrder) {
    if (pendingOrder.postOnly) {
      const age = Date.now() - pendingOrder.placedAt;
      if (age > this.staleTimeoutMs && (pendingOrder.fillCount || 0) === 0) {
        this.state.removePendingOrder(pendingOrder.orderId);
        this.state.balance.available += pendingOrder.reservedCost || 0;
      }
      return;
    }
    // Taker dry-run already filled at placement
    if ((pendingOrder.fillCount || 0) >= pendingOrder.contracts) {
      this._finalizePendingOrder(pendingOrder, {
        status: 'executed',
        fill_count: pendingOrder.fillCount,
        fillCount: pendingOrder.fillCount,
      });
    }
  }

  async _checkOrder(pendingOrder) {
    let kalshiOrder;
    try {
      kalshiOrder = await this.kalshi.getOrder(pendingOrder.orderId);
    } catch (err) {
      const status = err?.response?.status ?? err?.status;
      if (status === 404) {
        // Gone on exchange — mark canceled and stop polling
        this._finalizePendingOrder(pendingOrder, {
          status: 'canceled',
          fill_count: pendingOrder.fillCount || 0,
          fillCount: pendingOrder.fillCount || 0,
        });
        return;
      }
      throw err;
    }
    if (!kalshiOrder) {
      this._finalizePendingOrder(pendingOrder, {
        status: 'canceled',
        fill_count: pendingOrder.fillCount || 0,
        fillCount: pendingOrder.fillCount || 0,
      });
      return;
    }

    const currentFills = extractFillCount(kalshiOrder);
    const prevFills = pendingOrder.fillCount || 0;
    const status = kalshiOrder.status;

    if (currentFills > prevFills) {
      const key = `fillcount:${pendingOrder.orderId}:${currentFills}`;
      if (this.fillDedupe.accept(key)) {
        for (let n = prevFills + 1; n < currentFills; n += 1) {
          this.fillDedupe.accept(`fillcount:${pendingOrder.orderId}:${n}`);
        }
        this._processFill(pendingOrder, currentFills, 'poll', { tradeId: key });
      } else {
        pendingOrder.fillCount = Math.max(prevFills, currentFills);
      }
    }

    if (status === 'executed' || status === 'canceled' || status === 'cancelled') {
      this._finalizePendingOrder(pendingOrder, kalshiOrder);
      return;
    }

    const age = Date.now() - pendingOrder.placedAt;
    const isMaker = String(pendingOrder.signalType || '').startsWith('maker');
    // Maker quotes are actively managed by MakerQuoter — do not auto-cancel as "stale".
    if (
      !isMaker
      && status === 'resting'
      && currentFills === 0
      && age > this.staleTimeoutMs
    ) {
      await this._cancelStaleOrder(pendingOrder);
      return;
    }

    pendingOrder.fillCount = currentFills;
    if (this.tradingStore) this.tradingStore.saveOrder(pendingOrder);
  }

  _signedDelta(pendingOrder, newFills) {
    const side = String(pendingOrder.side || 'yes').toLowerCase();
    const action = String(pendingOrder.action || 'buy').toLowerCase();
    if (action === 'buy' && side === 'yes') return newFills;
    if (action === 'buy' && side === 'no') return -newFills;
    if (action === 'sell' && side === 'yes') return -newFills;
    if (action === 'sell' && side === 'no') return newFills;
    return 0;
  }

  /**
   * Net YES/NO openPositions for a ticker into a single signed leg.
   * Kalshi nets internally; we must not keep both sides as independent holdings.
   */
  netOpenPositionsForTicker(ticker) {
    if (!this.state?.openPositions || !ticker) return null;
    const legs = this.state.openPositions.filter((p) => p.ticker === ticker && !p.dryRun);
    if (legs.length <= 1) return legs[0] || null;

    let signed = 0;
    let yesCost = 0;
    let noCost = 0;
    let closeTime = 0;
    for (const p of legs) {
      const qty = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
      const cost = Number(p.totalCost) || 0;
      if (String(p.side).toLowerCase() === 'no') {
        signed -= qty;
        noCost += cost;
      } else {
        signed += qty;
        yesCost += cost;
      }
      closeTime = Math.max(closeTime, Number(p.closeTime) || 0);
    }

    // Drop all legs for ticker; re-insert net if non-zero
    this.state.openPositions = this.state.openPositions.filter(
      (p) => p.ticker !== ticker || p.dryRun
    );
    for (const p of legs) {
      if (this.tradingStore) {
        try { this.tradingStore.removePosition(p.orderId || p.id); } catch (_) { /* ignore */ }
      }
    }

    if (Math.abs(signed) < 1e-9) return null;

    const side = signed > 0 ? 'yes' : 'no';
    const contracts = Math.abs(signed);
    const totalCost = side === 'yes' ? yesCost : noCost;
    const priceDecimal = contracts > 0 && totalCost > 0 ? totalCost / contracts : 0.5;
    const net = {
      orderId: `net-${ticker}-${side}`,
      clientOrderId: 'netted',
      ticker,
      type: 'NETTED',
      side,
      contracts,
      filledContracts: contracts,
      remainingContracts: contracts,
      exitedContracts: 0,
      priceDecimal,
      totalCost,
      entryTime: Date.now(),
      closeTime,
      status: 'filled',
      dryRun: false,
    };
    this.state.addPosition(net);
    if (this.tradingStore) this.tradingStore.savePosition(net);
    return net;
  }

  /**
   * Apply maker fill by adjusting net inventory positions (never stack YES+NO).
   */
  _applyMakerPositionDelta(pendingOrder, newFills, currentFills) {
    const ticker = pendingOrder.ticker;
    const delta = this._signedDelta(pendingOrder, newFills);
    if (!ticker || delta === 0) return;

    // Ensure we start from a netted view
    this.netOpenPositionsForTicker(ticker);
    const existing = (this.state.openPositions || []).find(
      (p) => p.ticker === ticker && !p.dryRun
    );
    let signed = 0;
    if (existing) {
      const qty = Number(existing.remainingContracts ?? existing.filledContracts ?? existing.contracts) || 0;
      signed = String(existing.side).toLowerCase() === 'no' ? -qty : qty;
    }
    const next = signed + delta;

    if (existing) {
      this.state.openPositions = this.state.openPositions.filter((p) => p !== existing);
      if (this.tradingStore) {
        try { this.tradingStore.removePosition(existing.orderId || existing.id); } catch (_) { /* ignore */ }
      }
    }

    if (Math.abs(next) < 1e-9) return;

    const side = next > 0 ? 'yes' : 'no';
    const contracts = Math.abs(next);
    // Cost basis: keep prior when same sign; else use this fill's price
    let totalCost;
    let priceDecimal = Number(pendingOrder.priceDecimal) || 0.5;
    if (existing && Math.sign(signed) === Math.sign(next) && signed !== 0) {
      const prevCost = Number(existing.totalCost) || 0;
      const addCost = priceDecimal * Math.abs(delta);
      if (Math.sign(delta) === Math.sign(signed)) {
        totalCost = prevCost + addCost;
        priceDecimal = totalCost / contracts;
      } else {
        // Reducing: pro-rate remaining cost
        const remainFrac = contracts / Math.abs(signed);
        totalCost = prevCost * remainFrac;
        priceDecimal = contracts > 0 ? totalCost / contracts : priceDecimal;
      }
    } else {
      totalCost = priceDecimal * contracts;
    }

    const position = {
      orderId: existing?.orderId || pendingOrder.orderId,
      clientOrderId: pendingOrder.clientOrderId,
      ticker,
      type: pendingOrder.signalType,
      side,
      contracts,
      filledContracts: contracts,
      remainingContracts: contracts,
      exitedContracts: 0,
      priceCents: Math.round(priceDecimal * 100),
      priceDecimal,
      totalCost,
      edge: pendingOrder.edge,
      modelProb: pendingOrder.modelProb,
      reason: pendingOrder.reason,
      entryTime: existing?.entryTime || pendingOrder.placedAt,
      closeTime: pendingOrder.closeTime,
      status: 'filled',
      isDualSide: false,
      dryRun: pendingOrder.dryRun || false,
    };
    this.state.addPosition(position);
    if (this.tradingStore) this.tradingStore.savePosition(position);
    this.state.emit?.('position:updated', position);
    void currentFills;
  }

  _processFill(pendingOrder, currentFills, source, fillMeta = null) {
    const prevFills = pendingOrder.fillCount || 0;
    const newFills = currentFills - prevFills;
    if (newFills <= 0) return;

    if (this.db) {
      this.db.logFill(
        pendingOrder.orderId,
        pendingOrder.ticker,
        pendingOrder.side,
        currentFills,
        prevFills,
        source
      );
    }

    pendingOrder.fillCount = currentFills;
    if (this.tradingStore) {
      try {
        this.tradingStore.saveOrder({
          ...pendingOrder,
          status: pendingOrder.orderStatus || pendingOrder.status || 'resting',
          fillCount: currentFills,
        });
      } catch (_) { /* ignore */ }
    }

    // Notify maker quoter for live inventory sync (maker_* signal types)
    const sig = String(pendingOrder.signalType || '');
    if (typeof this.onMakerFill === 'function' && sig.startsWith('maker')) {
      try {
        this.onMakerFill({
          pendingOrder,
          newFills,
          currentFills,
          source,
          fillMeta,
        });
      } catch (err) {
        console.error(`[OrderMgr] onMakerFill error: ${err.message}`);
      }
    }

    // Exit / take-profit orders reduce remaining quantity on the parent position
    if (pendingOrder.exitOfOrderId) {
      const parent = this.state.openPositions.find((p) => p.orderId === pendingOrder.exitOfOrderId);
      if (parent) {
        parent.exitedContracts = (parent.exitedContracts || 0) + newFills;
        parent.remainingContracts = Math.max(
          0,
          (parent.filledContracts || parent.contracts) - (parent.exitedContracts || 0)
        );
        parent.exitOrderId = pendingOrder.orderId;
        if (parent.remainingContracts <= 1e-8) {
          parent.status = 'exit_filled';
        } else {
          parent.status = 'partial_exit';
        }
        this.state.emit('position:updated', parent);
        if (this.tradingStore) this.tradingStore.savePosition(parent);
      }
      return;
    }

    // Maker: net YES/NO into one signed position (never hold both legs)
    if (sig.startsWith('maker')) {
      this._applyMakerPositionDelta(pendingOrder, newFills, currentFills);
      return;
    }

    const existingPos = this.state.openPositions.find(
      (p) => p.orderId === pendingOrder.orderId
    );

    if (existingPos) {
      existingPos.filledContracts = currentFills;
      existingPos.remainingContracts = currentFills - (existingPos.exitedContracts || 0);
      existingPos.totalCost = pendingOrder.priceDecimal * currentFills;
      this.state.emit('position:updated', existingPos);
      if (this.tradingStore) this.tradingStore.savePosition(existingPos);
    } else {
      const position = {
        orderId: pendingOrder.orderId,
        clientOrderId: pendingOrder.clientOrderId,
        ticker: pendingOrder.ticker,
        type: pendingOrder.signalType,
        side: pendingOrder.side,
        contracts: pendingOrder.contracts,
        filledContracts: currentFills,
        remainingContracts: currentFills,
        exitedContracts: 0,
        priceCents: pendingOrder.priceCents,
        priceDecimal: pendingOrder.priceDecimal,
        totalCost: pendingOrder.priceDecimal * currentFills,
        edge: pendingOrder.edge,
        modelProb: pendingOrder.modelProb,
        reason: pendingOrder.reason,
        entryTime: pendingOrder.placedAt,
        closeTime: pendingOrder.closeTime,
        status: 'filled',
        isDualSide: pendingOrder.isDualSide || false,
        dryRun: pendingOrder.dryRun || false,
      };

      this.state.addPosition(position);
      if (this.tradingStore) this.tradingStore.savePosition(position);

      console.log(
        `[OrderMgr] Promoted to position: ${pendingOrder.ticker} ${pendingOrder.side} `
        + `x${currentFills} @ ${pendingOrder.priceCents}c (source: ${source})`
      );
    }
  }

  _finalizePendingOrder(pendingOrder, kalshiOrder) {
    const fills = extractFillCount(kalshiOrder);

    if (this.db) {
      this.db.updateOrder(
        pendingOrder.orderId,
        kalshiOrder.status,
        fills,
        kalshiOrder.takerFillCostCents || kalshiOrder.taker_fill_cost || 0,
        kalshiOrder.takerFeesCents || kalshiOrder.taker_fees || 0
      );
    }

    if (fills > (pendingOrder.fillCount || 0)) {
      this._processFill(pendingOrder, fills, 'finalize');
    }

    pendingOrder.orderStatus = kalshiOrder.status;
    pendingOrder.fillCount = fills;
    if (this.tradingStore) this.tradingStore.saveOrder({
      ...pendingOrder,
      status: kalshiOrder.status,
    });

    this.state.removePendingOrder(pendingOrder.orderId);

    if (fills === 0) {
      console.log(
        `[OrderMgr] Order ${pendingOrder.orderId} closed with 0 fills (status: ${kalshiOrder.status})`
      );
      this.state.balance.available += pendingOrder.reservedCost || 0;
    }
  }

  async _cancelStaleOrder(pendingOrder) {
    try {
      console.log(
        `[OrderMgr] Cancelling stale order: ${pendingOrder.orderId} ` +
        `(${pendingOrder.ticker} ${pendingOrder.side}, age: ${((Date.now() - pendingOrder.placedAt) / 1000).toFixed(0)}s)`
      );

      await this.kalshi.cancelOrder(pendingOrder.orderId, { marketTicker: pendingOrder.ticker });

      // Harvest any fills that raced the cancel
      try {
        const o = await this.kalshi.getOrder(pendingOrder.orderId);
        this.harvestOrderFills(pendingOrder.orderId, o, 'stale_cancel_harvest');
      } catch (_) { /* ignore */ }

      if (this.db) {
        this.db.updateOrder(
          pendingOrder.orderId,
          'canceled',
          pendingOrder.fillCount || 0,
          0,
          0
        );
      }

      this.state.removePendingOrder(pendingOrder.orderId);
      this.state.balance.available += pendingOrder.reservedCost || 0;
      if (this.tradingStore) {
        this.tradingStore.saveOrder({
          ...pendingOrder,
          status: 'canceled',
          fillCount: pendingOrder.fillCount || 0,
        });
      }
    } catch (err) {
      console.error(`[OrderMgr] Cancel error for ${pendingOrder.orderId}: ${err.message}`);
    }
  }
}

module.exports = OrderManager;
