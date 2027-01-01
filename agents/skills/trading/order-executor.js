/**
 * OrderExecutor Skill — V2 order placement with DRY_RUN / LIVE_TRADING_ACK gates.
 */

const BaseSkill = require('../../core/base-skill');
const OrderManager = require('../../../bot/order-manager');
const { buildCreateOrderV2, extractFillCount } = require('../../../lib/kalshi-v2');
const { liveExposureUsd } = require('../../../lib/live-maker-safety');

class OrderExecutor extends BaseSkill {
  constructor() {
    super({
      name: 'order-executor',
      description: 'Places V2 orders on Kalshi and manages order lifecycle',
      domain: 'trading',
      capabilities: ['execute-signals', 'place-order', 'cancel-order', 'check-order-status', 'cancel-stale-open-orders'],
      dependencies: ['state-manager', 'kalshi-market-data', 'analytics-recorder', 'risk-manager'],
    });

    this.orderManager = null;
    this.maxPositionSize = 15;
    this.dryRun = true;
    this.liveAck = false;
    this.tradingStore = null;
    /** @type {number|null} */
    this.maxContractsPerOrder = null;
    /** @type {number|null} */
    this.maxTotalExposureUsd = null;
  }

  async initialize(context) {
    await super.initialize(context);

    const stateManager = context.registry.get('state-manager');
    const kalshiSkill = context.registry.get('kalshi-market-data');
    const analyticsSkill = context.registry.get('analytics-recorder');

    this.orderManager = new OrderManager(
      kalshiSkill.getClient(),
      stateManager.botState,
      analyticsSkill.getDB(),
      context.config,
      context.tradingStore
    );

    this.maxPositionSize = context.config.MAX_POSITION_SIZE || 15;
    this.dryRun = context.config.DRY_RUN !== false;
    this.liveAck = context.config.LIVE_TRADING_ACK === true
      || context.config.LIVE_TRADING_ACK === 'true'
      || process.env.LIVE_TRADING_ACK === 'true';
    this.tradingStore = context.tradingStore || null;

    const maxCpo = Number(context.config.MAX_CONTRACTS_PER_ORDER);
    this.maxContractsPerOrder = Number.isFinite(maxCpo) && maxCpo > 0
      ? Math.floor(maxCpo)
      : null;
    const maxExp = Number(context.config.MAX_TOTAL_EXPOSURE_USD);
    this.maxTotalExposureUsd = Number.isFinite(maxExp) && maxExp > 0
      ? maxExp
      : null;

    if (!this.dryRun && !this.liveAck) {
      console.warn('[OrderExecutor] LIVE mode requested without LIVE_TRADING_ACK — forcing DRY_RUN');
      this.dryRun = true;
    }

    // Refuse live mode unless hard pilot caps are explicitly set.
    if (!this.dryRun && this.liveAck) {
      if (this.maxContractsPerOrder == null || this.maxTotalExposureUsd == null) {
        console.error(
          '[OrderExecutor] LIVE mode refused: set MAX_CONTRACTS_PER_ORDER and '
          + 'MAX_TOTAL_EXPOSURE_USD before enabling live trading — forcing DRY_RUN'
        );
        this.dryRun = true;
      }
    }

    console.log(
      `[OrderExecutor] Mode: ${this.dryRun ? 'DRY_RUN (paper)' : 'LIVE'} | ACK=${this.liveAck}`
      + ` | maxContractsPerOrder=${this.maxContractsPerOrder ?? 'unset'}`
      + ` | maxTotalExposureUsd=${this.maxTotalExposureUsd ?? 'unset'}`
    );
  }

  canSubmitLive() {
    return !this.dryRun && this.liveAck
      && this.maxContractsPerOrder != null
      && this.maxTotalExposureUsd != null;
  }

  /**
   * Gross cost-basis exposure across open positions + resting BUY notional
   * (worst case if all resting buys fill). Sells do not add exposure.
   */
  _grossExposureUsd(state, additionalBuyNotional = 0) {
    return liveExposureUsd({
      openPositions: state?.openPositions || [],
      pendingOrders: state?.pendingOrders || [],
      additionalBuyNotional,
    }).total;
  }

  /**
   * Hard caps before any live order. Returns null if ok, else { blocked, reason }.
   * @param {{ action?: string, outcomeSide?: string, ticker?: string, currentPositionContracts?: number, increasesPosition?: boolean }} [opts]
   */
  enforceLiveOrderCaps({
    count,
    priceDecimal,
    state,
    additionalCost = null,
    action = 'buy',
    outcomeSide = 'yes',
    ticker = null,
    currentPositionContracts = null,
    increasesPosition = null,
    /** Resting + in-flight same-direction qty (must count against MAX_POSITION_SIZE) */
    restingSameDirection = 0,
  } = {}) {
    const {
      effectiveMaxPositionSize,
      orderIncreasesAbsPosition,
    } = require('../../../lib/live-position-cap');
    const contracts = Number(count);
    if (this.maxContractsPerOrder != null) {
      if (!Number.isFinite(contracts) || contracts <= 0) {
        return { blocked: true, reason: 'invalid_contract_count' };
      }
      if (contracts > this.maxContractsPerOrder) {
        return {
          blocked: true,
          reason: 'max_contracts_per_order',
          max: this.maxContractsPerOrder,
          requested: contracts,
        };
      }
    }

    // Absolute per-ticker |net| cap (YES/NO netted). Prefer tighter of
    // MAX_POSITION_SIZE and MAX_NET_INVENTORY when both are configured.
    const maxPos = effectiveMaxPositionSize({
      MAX_POSITION_SIZE: this.maxPositionSize,
      MAX_NET_INVENTORY: this.context?.config?.MAX_NET_INVENTORY,
    });
    if (
      Number.isFinite(maxPos)
      && maxPos > 0
      && Number.isFinite(currentPositionContracts)
    ) {
      const resting = Math.max(0, Number(restingSameDirection) || 0);
      const increases = increasesPosition == null
        ? orderIncreasesAbsPosition({
          currentPositionContracts,
          action,
          outcomeSide,
          count: contracts,
        })
        : Boolean(increasesPosition);
      if (increases) {
        // |pos| + resting same-dir + new order must stay ≤ max
        const afterAbs = Math.abs(Number(currentPositionContracts)) + resting + contracts;
        if (afterAbs > maxPos + 1e-9) {
          return {
            blocked: true,
            reason: 'max_position_size',
            max: maxPos,
            current: currentPositionContracts,
            restingSameDirection: resting,
            requested: contracts,
            ticker,
          };
        }
      } else {
        // Covering / reducing: still block flipping past max in the other direction
        const qty = Number(currentPositionContracts) || 0;
        const act = String(action || 'buy').toLowerCase();
        const side = String(outcomeSide || 'yes').toLowerCase();
        let delta = 0;
        if (act === 'buy' && side === 'yes') delta = contracts;
        else if (act === 'buy' && side === 'no') delta = -contracts;
        else if (act === 'sell' && side === 'yes') delta = -contracts;
        else if (act === 'sell' && side === 'no') delta = contracts;
        const next = qty + delta;
        if (Math.abs(next) > maxPos + 1e-9) {
          return {
            blocked: true,
            reason: 'max_position_size',
            max: maxPos,
            current: currentPositionContracts,
            requested: contracts,
            ticker,
          };
        }
      }
    }

    if (this.maxTotalExposureUsd != null && state) {
      const px = Number(priceDecimal) || 0;
      const isBuy = String(action || 'buy').toLowerCase() !== 'sell';
      const add = isBuy
        ? (Number.isFinite(additionalCost)
          ? additionalCost
          : px * (Number.isFinite(contracts) ? contracts : 0))
        : 0;
      const gross = this._grossExposureUsd(state, add);
      if (gross > this.maxTotalExposureUsd + 1e-9) {
        return {
          blocked: true,
          reason: 'max_total_exposure_usd',
          max: this.maxTotalExposureUsd,
          gross,
        };
      }
    }
    return null;
  }

  async start() {
    await super.start();
    // Wire maker fill callback so live inventory tracks WS/REST fills
    const maker = this.context?.registry?.get?.('maker-quoter');
    if (maker?.onLiveMakerFill) {
      this.orderManager.onMakerFill = (evt) => maker.onLiveMakerFill(evt);
    }
    this.orderManager.start();
  }

  async handleTask(task) {
    const state = this.context.registry.get('state-manager').botState;
    const kalshiSkill = this.context.registry.get('kalshi-market-data');
    const analyticsSkill = this.context.registry.get('analytics-recorder');
    const riskSkill = this.context.registry.get('risk-manager');

    switch (task.action) {
      case 'execute-signals': {
        const signals = task.params?.approvedSignals || [];
        const results = [];
        let executedCount = 0;
        const maxPerScan = 2;
        let lastTicker = null;

        for (const signal of signals) {
          if (executedCount >= maxPerScan) break;

          const riskCheck = await riskSkill.execute({
            action: 'check-risk',
            params: { signal },
          });

          if (!riskCheck.success || !riskCheck.approved) {
            results.push({
              signal: signal.ticker,
              status: 'blocked',
              reason: riskCheck.reason || 'risk_check_failed',
            });
            continue;
          }

          if (lastTicker === signal.ticker) await sleep(100);

          const result = await this._executeSignal(signal, state, kalshiSkill, analyticsSkill);
          results.push(result);
          if (result.status === 'executed' || result.status === 'dry_run') executedCount++;
          lastTicker = signal.ticker;
        }

        return { executedSignals: results, totalExecuted: executedCount };
      }

      case 'place-order': {
        // Defense in depth: refuse new live orders when primary daily stop is tripped.
        const gate = riskSkill?.isTradingAllowed?.();
        if (gate && !gate.allowed) {
          return {
            blocked: true,
            reason: gate.reason || 'risk_halted',
            shouldFlatten: gate.shouldFlatten,
          };
        }
        if (!this.canSubmitLive()) {
          return { order: this._paperOrder(task.params?.orderData), dryRun: true };
        }
        const orderData = task.params?.orderData || {};
        const count = Number(
          orderData.count
          ?? orderData.count_fp
          ?? orderData.contracts
        );
        const priceDecimal = Number(
          orderData.yes_price_dollars
          ?? orderData.no_price_dollars
          ?? orderData.price
          ?? orderData.priceDecimal
        );
        const cap = this.enforceLiveOrderCaps({ count, priceDecimal, state });
        if (cap?.blocked) {
          return { blocked: true, ...cap };
        }
        const order = await kalshiSkill.getClient().placeOrder(orderData);
        return { order };
      }

      case 'cancel-order': {
        const orderId = task.params?.orderId;
        const marketTicker = task.params?.marketTicker;
        if (!this.canSubmitLive()) {
          return { cancelled: true, dryRun: true };
        }
        await kalshiSkill.getClient().cancelOrder(orderId, { marketTicker });
        return { cancelled: true };
      }

      case 'check-order-status': {
        const order = await kalshiSkill.getClient().getOrder(task.params?.orderId);
        return { order };
      }

      case 'cancel-stale-open-orders': {
        return this.cancelStaleOpenOrders(kalshiSkill);
      }

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  _paperOrder(orderData) {
    const id = `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      order_id: id,
      orderId: id,
      status: 'resting',
      fill_count: 0,
      fill_count_fp: '0.00',
      fillCount: 0,
      remaining_count_fp: String(orderData?.count || '0'),
      client_order_id: orderData?.client_order_id || id,
      ticker: orderData?.ticker,
      post_only: orderData?.post_only,
    };
  }

  async cancelStaleOpenOrders(kalshiSkill) {
    // Legacy: cancel all bot-owned resting. Prefer reconcileOpenOrders on startup.
    return this.reconcileOpenOrders(kalshiSkill, { cancelAllBotOwned: true });
  }

  /**
   * Reconcile exchange resting orders on startup:
   *  - cancel orphaned maker quotes (will be re-placed by quoter)
   *  - adopt bot-/sell- working orders into pendingOrders so exposure caps count them
   */
  async reconcileOpenOrders(kalshiSkill, { cancelAllBotOwned = false } = {}) {
    const client = kalshiSkill.getClient();
    let open = [];
    try {
      open = await client.fetchOpenOrders({ limit: 200 });
    } catch (err) {
      return { cancelled: 0, adopted: 0, error: err.message };
    }

    const series = this.context.config.SERIES_TICKER || 'KXBTC15M';
    const state = this.context.registry.get('state-manager').botState;
    const botOwned = open.filter((o) => {
      const ticker = o.ticker || '';
      const cid = String(o.clientOrderId || '');
      return ticker.startsWith(series) && (
        cid.startsWith('bot-') || cid.startsWith('maker-') || cid.startsWith('sell-')
      );
    });

    let cancelled = 0;
    let adopted = 0;
    const adoptedPending = [];

    for (const order of botOwned) {
      const cid = String(order.clientOrderId || '');
      // Flatten/IOC exit orders are not resting quotes — leave them alone
      const isFlatten = /maker-(dailystop|preclose|flatten)-/.test(cid);
      const isMakerQuote = cid.startsWith('maker-') && !isFlatten;
      const shouldCancel = cancelAllBotOwned || isMakerQuote;
      if (shouldCancel) {
        try {
          if (this.canSubmitLive()) {
            await client.cancelOrder(order.orderId, { marketTicker: order.ticker });
          }
          cancelled += 1;
        } catch (err) {
          console.error(`[OrderExecutor] Failed cancel ${order.orderId}: ${err.message}`);
        }
        continue;
      }

      const remaining = Number(order.remainingCount ?? order.remaining_count) || 0;
      const fillCount = Number(order.fillCount ?? order.fill_count) || 0;
      const contracts = remaining > 0 ? remaining : (Number(order.count) || fillCount || 0);
      const priceDecimal = Number(order.yesPrice ?? order.priceDecimal) || 0;
      const reservedCost = priceDecimal * contracts;
      adoptedPending.push({
        orderId: order.orderId,
        clientOrderId: order.clientOrderId,
        ticker: order.ticker,
        signalType: 'RECONCILED_ORDER',
        side: order.outcomeSide || order.side || 'yes',
        contracts,
        fillCount,
        priceCents: Math.round(priceDecimal * 100),
        priceDecimal,
        reservedCost,
        edge: 0,
        modelProb: 0,
        reason: 'reconciled_open_order',
        placedAt: Date.now(),
        closeTime: 0,
        orderStatus: order.status || 'resting',
        postOnly: Boolean(order.postOnly),
        dryRun: !this.canSubmitLive(),
      });
      adopted += 1;
    }

    // Replace pending with adopted working orders (clears stale ghosts).
    state.pendingOrders = adoptedPending;
    for (const p of adoptedPending) {
      if (this.tradingStore) this.tradingStore.saveOrder(p);
    }

    console.log(
      `[OrderExecutor] Reconciled open orders: cancelled=${cancelled} adopted=${adopted} `
      + `scanned=${open.length} live=${this.canSubmitLive()}`
    );
    return { cancelled, adopted, scanned: open.length, pending: adoptedPending.length };
  }

  async _executeSignal(signal, state, kalshiSkill, analyticsSkill) {
    const cost = signal.priceDecimal * signal.contracts;
    const signalId = analyticsSkill.logSignalDirect(signal, true);

    const market = state.activeMarkets.find((m) => m.ticker === signal.ticker);
    if (market) {
      analyticsSkill.logMarketSnapshotDirect(market, state.btcPrice.binance, 'pre_execution');
    }

    try {
      const clientOrderId = `bot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const postOnly = signal.executionMode === 'maker' || signal.postOnly === true;
      const orderData = buildCreateOrderV2({
        ticker: signal.ticker,
        outcomeSide: signal.side,
        action: 'buy',
        priceDecimal: signal.priceDecimal,
        count: signal.contracts,
        clientOrderId,
        postOnly,
        timeInForce: postOnly ? 'good_till_canceled' : (signal.timeInForce || 'immediate_or_cancel'),
        selfTradePreventionType: 'taker_at_cross',
      });

      state.updateIntent({
        status: 'executing',
        message: `${this.dryRun ? '[DRY] ' : ''}Executing ${signal.type}...`,
        action: `BUY ${signal.side.toUpperCase()} ${signal.ticker} x${signal.contracts} @ ${(signal.priceDecimal * 100).toFixed(1)}c`,
      });

      console.log(
        `[OrderExecutor] ${this.dryRun ? 'DRY ' : ''}Executing: ${signal.type} ${signal.ticker} ${signal.side} ` +
        `x${signal.contracts} @ ${(signal.priceDecimal * 100).toFixed(1)}c | Edge: ${signal.edge.toFixed(1)}% | post_only=${postOnly}`
      );

      // Defense in depth: primary daily-loss / halt gate (also checked in risk skill).
      const risk = this.context?.registry?.get?.('risk-manager');
      const gate = risk?.isTradingAllowed?.();
      if (gate && !gate.allowed) {
        return {
          signal: signal.ticker,
          status: 'blocked',
          reason: gate.reason || 'risk_halted',
          shouldFlatten: gate.shouldFlatten,
        };
      }

      const cap = this.enforceLiveOrderCaps({
        count: signal.contracts,
        priceDecimal: signal.priceDecimal,
        state,
        additionalCost: cost,
      });
      // Enforce caps whenever configured — not only in live mode.
      if (cap?.blocked) {
        return {
          signal: signal.ticker,
          status: 'blocked',
          reason: cap.reason,
          ...cap,
        };
      }

      let order;
      if (!this.canSubmitLive()) {
        order = this._paperOrder(orderData);
        // Simulate immediate fill for dry-run taker; resting for maker
        if (!postOnly) {
          order.status = 'executed';
          order.fillCount = signal.contracts;
          order.fill_count = signal.contracts;
          order.fill_count_fp = String(signal.contracts);
        }
      } else {
        order = await kalshiSkill.getClient().placeOrder(orderData);
      }

      const fillCount = extractFillCount(order);
      console.log(`[OrderExecutor] Order ${order.orderId || order.order_id}: ${order.status} | Filled: ${fillCount}/${signal.contracts}`);

      analyticsSkill.logOrderDirect({
        order_id: order.orderId || order.order_id,
        client_order_id: clientOrderId,
        ticker: signal.ticker,
        side: signal.side,
        action: 'buy',
        price_cents: signal.priceCents || Math.round(signal.priceDecimal * 100),
        count: signal.contracts,
        status: order.status,
        fill_count: fillCount,
        taker_fill_cost: order.takerFillCostCents || 0,
        taker_fees: order.takerFeesCents || 0,
        close_time: signal.closeTime,
      }, signalId);

      const pendingOrder = {
        orderId: order.orderId || order.order_id,
        clientOrderId,
        ticker: signal.ticker,
        signalType: signal.type,
        side: signal.side,
        contracts: signal.contracts,
        fillCount,
        priceCents: signal.priceCents || Math.round(signal.priceDecimal * 100),
        priceDecimal: signal.priceDecimal,
        reservedCost: cost,
        edge: signal.edge,
        modelProb: signal.modelProb,
        reason: signal.reason,
        placedAt: Date.now(),
        closeTime: signal.closeTime,
        orderStatus: order.status,
        isDualSide: signal.isDualSide || false,
        postOnly,
        dryRun: !this.canSubmitLive(),
      };

      this.orderManager.addPendingOrder(pendingOrder);
      if (this.tradingStore) this.tradingStore.saveOrder(pendingOrder);

      state.balance.available -= cost;
      if (state.balance.available < 0) state.balance.available = 0;

      state.stats.volumeTraded += cost;
      state.stats.totalEdge += signal.edge;
      state.stats.avgEdge = state.stats.totalEdge / (state.stats.totalTrades + state.openPositions.length || 1);

      state.logTrade({
        type: 'TRADE',
        action: 'BUY',
        side: signal.side,
        ticker: signal.ticker,
        contracts: signal.contracts,
        price: signal.priceCents,
        edge: signal.edge,
        signalType: signal.type,
        reason: signal.reason,
        dryRun: !this.canSubmitLive(),
      });

      state.emitStats();

      if (this.canSubmitLive()) {
        await kalshiSkill.getClient().fetchBalance();
      }

      return {
        signal: signal.ticker,
        status: this.canSubmitLive() ? 'executed' : 'dry_run',
        orderId: pendingOrder.orderId,
      };
    } catch (err) {
      const detail = err.response
        ? `${err.response.status} - ${JSON.stringify(err.response.data)}`
        : err.message;
      return { signal: signal.ticker, status: 'error', error: detail };
    }
  }

  async stop() {
    if (this.orderManager) this.orderManager.stop();
    await super.stop();
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = OrderExecutor;
