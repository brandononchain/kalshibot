/**
 * PositionManager — take-profit with exit tracking + SQLite settlement reconciliation.
 */

const BaseSkill = require('../../core/base-skill');
const { extractFillCount } = require('../../../lib/kalshi-v2');
const { estimateTakerFeeDollars } = require('../../../lib/kalshi-economics');

class PositionManager extends BaseSkill {
  constructor() {
    super({
      name: 'position-manager',
      description: 'Position lifecycle: tracked take-profit exits and settlement reconciliation',
      domain: 'trading',
      capabilities: ['take-profit', 'execute-take-profit', 'settle-position', 'reconcile-settlements'],
      dependencies: ['state-manager', 'kalshi-market-data', 'analytics-recorder', 'risk-manager'],
    });
    this.tradingStore = null;
    this._settlementInterval = null;
  }

  async initialize(context) {
    await super.initialize(context);
    this.tradingStore = context.tradingStore || null;
  }

  async start() {
    await super.start();
    this._settlementInterval = setInterval(() => this.reconcileSettlements(), 30000);
  }

  async stop() {
    if (this._settlementInterval) clearInterval(this._settlementInterval);
    await super.stop();
  }

  async handleTask(task) {
    switch (task.action) {
      case 'execute-take-profit': {
        const signals = task.params?.takeProfitSignals || [];
        const results = [];
        for (const tp of signals) {
          results.push(await this._executeTakeProfit(tp));
        }
        return { results };
      }

      case 'settle-position': {
        const orderId = task.params?.orderId;
        if (!orderId) throw new Error('orderId required');
        return await this._settlePosition(orderId);
      }

      case 'reconcile-settlements':
        return await this.reconcileSettlements();

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  async settlePositionById(orderId) {
    try {
      await this._settlePosition(orderId);
    } catch (err) {
      console.error(`[PositionManager] Settlement error for ${orderId}: ${err.message}`);
    }
  }

  async reconcileSettlements() {
    const state = this.context.registry.get('state-manager').botState;
    const due = [];

    if (this.tradingStore) {
      due.push(...this.tradingStore.positionsDueForSettlement(Date.now() + 60000));
    }

    for (const pos of state.openPositions) {
      if (pos.closeTime && pos.closeTime <= Date.now() + 60000) {
        if (!due.find((d) => (d.order_id || d.orderId) === pos.orderId)) {
          due.push(pos);
        }
      }
    }

    const results = [];
    for (const row of due) {
      const orderId = row.order_id || row.orderId;
      if (!orderId) continue;
      if (this.tradingStore?.getSettlement(orderId)) continue;
      results.push(await this._settlePosition(orderId));
    }
    return { checked: due.length, results };
  }

  async _executeTakeProfit(tp) {
    const state = this.context.registry.get('state-manager').botState;
    const kalshiSkill = this.context.registry.get('kalshi-market-data');
    const orderExecutor = this.context.registry.get('order-executor');

    const position = state.openPositions.find((p) => p.orderId === tp.orderId);
    if (!position) return { ticker: tp.ticker, status: 'skipped', reason: 'position_gone' };

    // Do not double-fire while an exit is already pending
    if (position.exitOrderId || position.status === 'exit_pending') {
      return { ticker: tp.ticker, status: 'skipped', reason: 'exit_already_pending' };
    }

    const remaining = position.remainingContracts
      ?? ((position.filledContracts || position.contracts) - (position.exitedContracts || 0));
    if (remaining <= 0) {
      return { ticker: tp.ticker, status: 'skipped', reason: 'nothing_remaining' };
    }

    const contracts = Math.min(tp.contracts || remaining, remaining);
    const clientOrderId = `sell-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      let sellOrder;
      if (orderExecutor && !orderExecutor.canSubmitLive()) {
        sellOrder = {
          orderId: `dry-${clientOrderId}`,
          status: 'executed',
          fillCount: contracts,
          fill_count: contracts,
          fill_count_fp: String(contracts),
          dryRun: true,
        };
      } else {
        sellOrder = await kalshiSkill.getClient().sellPosition(
          tp.ticker,
          tp.side,
          contracts,
          tp.sellPriceCents,
          { clientOrderId, timeInForce: 'immediate_or_cancel', reduceOnly: true }
        );
      }

      const fillCount = extractFillCount(sellOrder);
      position.exitOrderId = sellOrder.orderId || sellOrder.order_id;

      if (sellOrder.status === 'resting' || (fillCount === 0 && sellOrder.status !== 'executed')) {
        position.status = 'exit_pending';
        const pendingExit = {
          orderId: position.exitOrderId,
          clientOrderId,
          ticker: tp.ticker,
          signalType: 'TAKE_PROFIT',
          side: tp.side,
          action: 'sell',
          contracts,
          fillCount,
          priceCents: tp.sellPriceCents,
          priceDecimal: tp.sellPriceDecimal,
          reservedCost: 0,
          edge: 0,
          modelProb: 0,
          reason: tp.reason,
          placedAt: Date.now(),
          closeTime: position.closeTime,
          orderStatus: sellOrder.status,
          exitOfOrderId: position.orderId,
          dryRun: Boolean(sellOrder.dryRun),
        };
        state.addPendingOrder(pendingExit);
        if (this.tradingStore) {
          this.tradingStore.saveOrder(pendingExit);
          this.tradingStore.savePosition(position);
        }
        return { ticker: tp.ticker, status: 'pending', orderId: position.exitOrderId };
      }

      if (fillCount > 0) {
        position.exitedContracts = (position.exitedContracts || 0) + fillCount;
        position.remainingContracts = Math.max(0, remaining - fillCount);

        const feeRate = this.context.config.KALSHI_TAKER_FEE_RATE ?? 0.07;
        const exitFee = estimateTakerFeeDollars(tp.sellPriceDecimal, fillCount, feeRate, 1);
        const pnl = ((tp.sellPriceDecimal - (position.priceDecimal || 0)) * fillCount) - exitFee;

        if (position.remainingContracts <= 1e-8) {
          state.closePosition(tp.orderId, {
            won: pnl > 0,
            pnl,
            payout: tp.sellPriceDecimal * fillCount,
            cost: (position.totalCost || 0) + exitFee,
            exitType: 'TAKE_PROFIT',
            exitFee,
          });
          if (this.tradingStore) this.tradingStore.removePosition(tp.orderId);

          const risk = this.context.registry.get('risk-manager');
          if (risk) risk.recordPnL(pnl, state);
        } else {
          position.status = 'partial_exit';
          if (this.tradingStore) this.tradingStore.savePosition(position);
        }

        state.logTrade({
          type: 'TRADE',
          action: 'SELL',
          side: tp.side,
          ticker: tp.ticker,
          contracts: fillCount,
          price: tp.sellPriceCents,
          pnl,
          reason: tp.reason,
          exitFee,
        });

        return { ticker: tp.ticker, status: 'sold', pnl, fillCount, exitFee };
      }

      return { ticker: tp.ticker, status: 'pending' };
    } catch (err) {
      position.exitOrderId = null;
      position.status = 'filled';
      return { ticker: tp.ticker, status: 'error', error: err.message };
    }
  }

  async _settlePosition(orderId) {
    const state = this.context.registry.get('state-manager').botState;
    const kalshiSkill = this.context.registry.get('kalshi-market-data');
    const analyticsSkill = this.context.registry.get('analytics-recorder');

    if (this.tradingStore?.getSettlement(orderId)) {
      return { settled: true, reason: 'already_recorded' };
    }

    let position = state.openPositions.find((p) => p.orderId === orderId);
    if (!position) {
      const pending = state.pendingOrders.find((p) => p.orderId === orderId);
      if (pending) state.removePendingOrder(orderId);

      // Restore from SQLite if needed
      if (this.tradingStore) {
        const rows = this.tradingStore.listOpenPositions();
        const row = rows.find((r) => r.order_id === orderId || r.id === orderId);
        if (row) {
          position = {
            orderId: row.order_id || row.id,
            ticker: row.ticker,
            side: row.side,
            contracts: row.contracts,
            filledContracts: row.filled_contracts,
            priceDecimal: row.price_dollars,
            totalCost: row.total_cost,
            closeTime: row.close_time,
            dryRun: false,
          };
        }
      }
      if (!position) return { settled: false, reason: 'position_not_found' };
    }

    let filled = position.filledContracts || position.contracts || 0;
    let order = null;
    if (!position.dryRun) {
      try {
        order = await kalshiSkill.getClient().getOrder(orderId);
        filled = extractFillCount(order) || filled;
      } catch (_) {
        // reconciled / dry positions may lack live orders
      }
    }

    if (filled === 0) {
      state.openPositions = state.openPositions.filter((p) => p.orderId !== orderId);
      if (this.tradingStore) this.tradingStore.removePosition(orderId);
      return { settled: false, reason: 'never_filled' };
    }

    const market = await kalshiSkill.getClient().fetchMarket(position.ticker);
    if (!market || (market.result !== 'yes' && market.result !== 'no')) {
      return { settled: false, reason: 'not_settled_yet' };
    }

    const remaining = position.remainingContracts ?? filled;
    const won = position.side === market.result;
    let costDollars = position.totalCost || 0;
    if (order) {
      const costCents = (order.takerFillCostCents || order.taker_fill_cost || 0)
        + (order.takerFeesCents || order.taker_fees || 0);
      if (costCents > 0) costDollars = costCents / 100;
    }
    // Pro-rate cost if partially exited
    const settledContracts = remaining;
    const payout = won ? settledContracts * 1.0 : 0;
    const pnl = payout - (costDollars * (settledContracts / filled));

    analyticsSkill.updateOrderDirect(
      orderId,
      'settled',
      filled,
      order?.takerFillCostCents || 0,
      order?.takerFeesCents || 0
    );
    analyticsSkill.logMarketSnapshotDirect(market, state.btcPrice.binance, 'settlement');

    if (state.openPositions.find((p) => p.orderId === orderId)) {
      state.closePosition(orderId, {
        won,
        pnl,
        payout,
        cost: costDollars,
        filledContracts: settledContracts,
        exitType: 'SETTLEMENT',
        result: market.result,
      });
    }

    if (this.tradingStore) {
      this.tradingStore.recordSettlement({
        orderId,
        ticker: position.ticker,
        side: position.side,
        filled: settledContracts,
        won,
        pnl,
        payout,
        cost: costDollars,
        result: market.result,
      });
    }

    const risk = this.context.registry.get('risk-manager');
    if (risk) risk.recordPnL(pnl, state);

    state.logTrade({
      type: 'SETTLEMENT',
      action: won ? 'WIN' : 'LOSS',
      side: position.side,
      ticker: position.ticker,
      contracts: settledContracts,
      pnl,
      cost: costDollars,
      payout,
      result: market.result,
    });

    console.log(
      `[PositionManager] ${won ? 'WON' : 'LOST'}: ${position.ticker} ${position.side} x${settledContracts} | ` +
      `P&L: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`
    );

    try {
      if (!position.dryRun) await kalshiSkill.getClient().fetchBalance();
    } catch (_) { /* ignore */ }

    return { settled: true, won, pnl, payout };
  }
}

module.exports = PositionManager;
