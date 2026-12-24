/**
 * Order Lifecycle Manager — V2 fill_count_fp aware, SQLite persisted.
 */

const { extractFillCount } = require('../lib/kalshi-v2');

class OrderManager {
  constructor(kalshi, state, db, config = {}, tradingStore = null) {
    this.kalshi = kalshi;
    this.state = state;
    this.db = db;
    this.tradingStore = tradingStore;
    this.pollIntervalMs = config.ORDER_POLL_INTERVAL || 5000;
    this.staleTimeoutMs = config.ORDER_STALE_TIMEOUT || 30000;
    this._interval = null;
    this._polling = false;
  }

  start() {
    this._interval = setInterval(() => this.poll(), this.pollIntervalMs);
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
  }

  addPendingOrder(orderInfo) {
    this.state.addPendingOrder(orderInfo);
    if (this.tradingStore) this.tradingStore.saveOrder(orderInfo);

    if (orderInfo.fillCount > 0) {
      this._processFill(orderInfo, orderInfo.fillCount, 'placement');
    }
  }

  /** Apply a WebSocket fill event to pending / exit orders. */
  handleFillEvent(fill) {
    const orderId = fill.order_id || fill.orderId;
    if (!orderId) return;
    const pending = this.state.pendingOrders.find((o) => o.orderId === orderId);
    if (!pending) return;
    const fillCount = extractFillCount({
      fill_count_fp: fill.fill_count_fp ?? fill.count_fp ?? fill.count,
      fill_count: fill.fill_count,
    }) || (pending.fillCount || 0) + Number(fill.count || fill.count_fp || 0);
    if (fillCount > (pending.fillCount || 0)) {
      this._processFill(pending, fillCount, 'ws');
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
    const kalshiOrder = await this.kalshi.getOrder(pendingOrder.orderId);
    if (!kalshiOrder) return;

    const currentFills = extractFillCount(kalshiOrder);
    const prevFills = pendingOrder.fillCount || 0;
    const status = kalshiOrder.status;

    if (currentFills > prevFills) {
      this._processFill(pendingOrder, currentFills, 'poll');
    }

    if (status === 'executed' || status === 'canceled' || status === 'cancelled') {
      this._finalizePendingOrder(pendingOrder, kalshiOrder);
      return;
    }

    const age = Date.now() - pendingOrder.placedAt;
    if (status === 'resting' && currentFills === 0 && age > this.staleTimeoutMs) {
      await this._cancelStaleOrder(pendingOrder);
      return;
    }

    pendingOrder.fillCount = currentFills;
    if (this.tradingStore) this.tradingStore.saveOrder(pendingOrder);
  }

  _processFill(pendingOrder, currentFills, source) {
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
          // Fully exited — close handled by position manager when status settles
          parent.status = 'exit_filled';
        } else {
          parent.status = 'partial_exit';
        }
        this.state.emit('position:updated', parent);
        if (this.tradingStore) this.tradingStore.savePosition(parent);
      }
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
        `[OrderMgr] Promoted to position: ${pendingOrder.ticker} ${pendingOrder.side} ` +
        `x${currentFills} @ ${pendingOrder.priceCents}c (source: ${source})`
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

      if (this.db) {
        this.db.updateOrder(pendingOrder.orderId, 'canceled', 0, 0, 0);
      }

      this.state.removePendingOrder(pendingOrder.orderId);
      this.state.balance.available += pendingOrder.reservedCost || 0;
      if (this.tradingStore) {
        this.tradingStore.saveOrder({ ...pendingOrder, status: 'canceled', fillCount: 0 });
      }
    } catch (err) {
      console.error(`[OrderMgr] Cancel error for ${pendingOrder.orderId}: ${err.message}`);
    }
  }
}

module.exports = OrderManager;
