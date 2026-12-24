/**
 * MakerQuoter — post_only Avellaneda-Stoikov quoting with toxic-flow cancel.
 * In DRY_RUN, paper quotes + virtual fills are persisted to SQLite.
 */

const BaseSkill = require('../../core/base-skill');
const { quotePrices } = require('../../../lib/avellaneda-stoikov');
const { ToxicFlowGuard } = require('../../../lib/toxic-flow');
const { buildCreateOrderV2 } = require('../../../lib/kalshi-v2');
const { effectiveTau } = require('../../../lib/brti-settlement');

class MakerQuoter extends BaseSkill {
  constructor() {
    super({
      name: 'maker-quoter',
      description: 'Passive post_only AS quoting with Coinbase jump cancel',
      domain: 'trading',
      capabilities: ['quote-market', 'cancel-quotes', 'toxic-check', 'paper-status'],
      dependencies: [
        'state-manager', 'kalshi-market-data', 'probability-model',
        'risk-manager', 'order-executor',
      ],
    });

    this.gamma = 0.1;
    this.delta = 0.02;
    this.toxic = new ToxicFlowGuard({ sigmaThreshold: 2.5 });
    this.activeQuotes = new Map(); // ticker -> quote state
    this.enabled = true;
    this.tradingStore = null;
    this.dryRun = true;

    this.metrics = {
      quoteCycles: 0,
      quotesPlaced: 0,
      virtualFills: 0,
      simulatedPnL: 0,
      lastSummaryAt: 0,
      lastChangeAt: 0,
    };
  }

  async initialize(context) {
    await super.initialize(context);
    this.gamma = context.config.AS_GAMMA ?? 0.1;
    this.delta = context.config.AS_DELTA ?? 0.02;
    this.enabled = context.config.MAKER_QUOTING !== false;
    this.toxic = new ToxicFlowGuard({
      sigmaThreshold: context.config.TOXIC_SIGMA_THRESHOLD ?? 2.5,
    });
    this.tradingStore = context.tradingStore || null;
    const orderExecutor = context.registry.get('order-executor');
    this.dryRun = !orderExecutor?.canSubmitLive?.();
  }

  async handleTask(task) {
    switch (task.action) {
      case 'quote-market':
        return this.quoteMarket(task.params || {});
      case 'cancel-quotes':
        return this.cancelQuotes(task.params?.ticker);
      case 'toxic-check':
        return this.toxicCheck();
      case 'refresh-quotes':
        return this.refreshAll();
      case 'paper-status':
        return this.getPaperStatus();
      case 'on-book':
        return this.onBookUpdate(task.params || {});
      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  onCoinbaseTick({ price, ts }) {
    this.toxic.updateSpot(ts || Date.now(), price);
  }

  getPaperStatus() {
    const active = [...this.activeQuotes.entries()].map(([ticker, q]) => ({
      ticker,
      bid: q.bid,
      ask: q.ask,
      bidSize: q.bidSize,
      askSize: q.askSize,
      pFair: q.pFair,
      inventory: q.inventory,
      updatedAt: q.updatedAt,
      mode: 'DRY_RUN',
    }));
    const storeStats = this.tradingStore?.paperFillStats?.('DRY_RUN') || { fills: 0, pnl: 0 };
    return {
      mode: this.dryRun ? 'DRY_RUN' : 'LIVE',
      activeQuotes: active,
      quoteCycles: this.metrics.quoteCycles,
      quotesPlaced: this.metrics.quotesPlaced,
      virtualFills: this.metrics.virtualFills || storeStats.fills,
      simulatedPnL: this.metrics.simulatedPnL || storeStats.pnl,
    };
  }

  toxicCheck() {
    const binance = this.context.registry.get('binance-price-feed')?.getFeed();
    const sigma = binance?.getRecentVolatility?.(30) || 0.0003;
    const should = this.toxic.shouldCancel({ sigma });
    return { shouldCancel: should, jump: this.toxic.lastJump(), sigma };
  }

  async refreshAll() {
    if (!this.enabled) return { quoted: 0 };
    this.metrics.quoteCycles += 1;

    const check = this.toxicCheck();
    if (check.shouldCancel) {
      await this.cancelQuotes();
      this._maybeSummaryLog('toxic_cancel');
      return { quoted: 0, cancelled: true, reason: 'toxic_flow', jump: check.jump };
    }

    const risk = this.context.registry.get('risk-manager');
    const gate = risk.isTradingAllowed();
    if (!gate.allowed) {
      await this.cancelQuotes();
      return { quoted: 0, cancelled: true, reason: gate.reason };
    }

    const breakers = await risk.execute({ action: 'check-circuit-breakers' });
    if (breakers.success === false || breakers.ok === false) {
      await this.cancelQuotes();
      return { quoted: 0, cancelled: true, reason: breakers.reason || 'circuit_breaker' };
    }

    const state = this.context.registry.get('state-manager').botState;
    let quoted = 0;
    for (const market of state.activeMarkets) {
      const result = await this.quoteMarket({ ticker: market.ticker });
      if (result.quoted) quoted++;
    }
    this._maybeSummaryLog('refresh');
    return { quoted, quoteCycles: this.metrics.quoteCycles };
  }

  /**
   * Event-driven book update: check virtual fills against resting paper quotes.
   */
  onBookUpdate({ ticker, quotes }) {
    if (!this.dryRun || !ticker || !quotes) return { fills: 0 };
    const q = this.activeQuotes.get(ticker);
    if (!q) return { fills: 0 };

    const fills = [];
    const yesAsk = quotes.yesAsk?.price;
    const yesBid = quotes.yesBid?.price;
    const askSize = quotes.yesAsk?.quantity || 0;
    const bidSize = quotes.yesBid?.quantity || 0;

    // Post-only virtual fill: market ask trades through our bid
    if (Number.isFinite(yesAsk) && Number.isFinite(q.bid) && yesAsk <= q.bid && q.bidRemaining > 0) {
      // Queue realism: require the crossing size to eat ahead-of-us depth first
      const ahead = Math.max(0, (q.bidQueue || 0));
      const available = Math.max(0, askSize - ahead * 0.1);
      const fillSize = Math.min(q.bidRemaining, Math.max(1, Math.floor(available || q.bidSize || 1)));
      if (fillSize > 0 && (yesAsk < q.bid || available >= 1)) {
        const fill = this._recordVirtualFill({
          ticker,
          side: 'yes',
          action: 'buy',
          price: q.bid,
          size: fillSize,
          reason: 'bbo_cross_bid',
          quoteId: q.id,
        });
        fills.push(fill);
        q.bidRemaining -= fillSize;
        if (q.bidRemaining <= 0) q.bidOrderId = null;
      }
    }

    // Market bid trades through our ask
    if (Number.isFinite(yesBid) && Number.isFinite(q.ask) && yesBid >= q.ask && q.askRemaining > 0) {
      const ahead = Math.max(0, (q.askQueue || 0));
      const available = Math.max(0, bidSize - ahead * 0.1);
      const fillSize = Math.min(q.askRemaining, Math.max(1, Math.floor(available || q.askSize || 1)));
      if (fillSize > 0 && (yesBid > q.ask || available >= 1)) {
        const fill = this._recordVirtualFill({
          ticker,
          side: 'yes',
          action: 'sell',
          price: q.ask,
          size: fillSize,
          reason: 'bbo_cross_ask',
          quoteId: q.id,
        });
        fills.push(fill);
        q.askRemaining -= fillSize;
        if (q.askRemaining <= 0) q.askOrderId = null;
      }
    }

    if (q.bidRemaining <= 0 && q.askRemaining <= 0) {
      this.activeQuotes.delete(ticker);
      if (this.tradingStore) this.tradingStore.removePaperQuote(q.id);
    } else if (fills.length && this.tradingStore) {
      this.tradingStore.savePaperQuote({
        ...q,
        bidSize: q.bidRemaining,
        askSize: q.askRemaining,
        status: 'resting',
        mode: 'DRY_RUN',
      });
    }

    if (fills.length) this._maybeSummaryLog('virtual_fill', true);
    return { fills: fills.length, details: fills };
  }

  onTrade({ ticker, price, count, side }) {
    if (!this.dryRun || !ticker) return { fills: 0 };
    const q = this.activeQuotes.get(ticker);
    if (!q) return { fills: 0 };
    const px = Number(price);
    const sz = Math.max(1, Number(count) || 1);
    if (!Number.isFinite(px)) return { fills: 0 };

    // Trade print crosses our resting post-only quote
    if (q.bidRemaining > 0 && px <= q.bid) {
      const fillSize = Math.min(q.bidRemaining, sz);
      this._recordVirtualFill({
        ticker, side: 'yes', action: 'buy', price: q.bid, size: fillSize,
        reason: 'trade_cross_bid', quoteId: q.id,
      });
      q.bidRemaining -= fillSize;
    }
    if (q.askRemaining > 0 && px >= q.ask) {
      const fillSize = Math.min(q.askRemaining, sz);
      this._recordVirtualFill({
        ticker, side: 'yes', action: 'sell', price: q.ask, size: fillSize,
        reason: 'trade_cross_ask', quoteId: q.id,
      });
      q.askRemaining -= fillSize;
    }
    return { fills: 1 };
  }

  _recordVirtualFill({ ticker, side, action, price, size, reason, quoteId }) {
    // Rough mark-to-mid PnL vs fair at fill time
    const q = this.activeQuotes.get(ticker);
    const fair = q?.pFair ?? price;
    const pnl = action === 'buy'
      ? (fair - price) * size
      : (price - fair) * size;

    this.metrics.virtualFills += 1;
    this.metrics.simulatedPnL += pnl;
    this.metrics.lastChangeAt = Date.now();

    const fill = {
      mode: 'DRY_RUN',
      ticker,
      side,
      action,
      price,
      size,
      pnl,
      quoteId,
      reason,
      filledAt: Date.now(),
    };
    if (this.tradingStore) this.tradingStore.recordPaperFill(fill);

    const state = this.context.registry.get('state-manager')?.botState;
    if (state?.logTrade) {
      state.logTrade({
        type: 'PAPER_FILL',
        ticker,
        side,
        action,
        price: Math.round(price * 100),
        contracts: size,
        pnl,
        reason,
        dryRun: true,
      });
    }
    return fill;
  }

  _maybeSummaryLog(reason, force = false) {
    const now = Date.now();
    if (!force && now - this.metrics.lastSummaryAt < 30000) return;
    if (!force && now - this.metrics.lastChangeAt > 60000 && this.metrics.lastSummaryAt > 0) return;
    this.metrics.lastSummaryAt = now;
    const status = this.getPaperStatus();
    console.log(
      `[MakerQuoter] DRY_RUN summary (${reason}): cycles=${status.quoteCycles} ` +
      `active=${status.activeQuotes.length} fills=${status.virtualFills} ` +
      `pnl=$${Number(status.simulatedPnL).toFixed(4)}`
    );
  }

  _inventory(ticker, state) {
    let q = 0;
    for (const p of state.openPositions) {
      if (p.ticker !== ticker) continue;
      const c = p.remainingContracts || p.filledContracts || p.contracts || 0;
      q += p.side === 'yes' ? c : -c;
    }
    return q;
  }

  async quoteMarket({ ticker }) {
    if (!this.enabled || !ticker) return { quoted: false };
    // Refresh dryRun flag from executor
    const orderExecutor = this.context.registry.get('order-executor');
    this.dryRun = !orderExecutor?.canSubmitLive?.();

    const state = this.context.registry.get('state-manager').botState;
    const market = state.activeMarkets.find((m) => m.ticker === ticker);
    if (!market) return { quoted: false, reason: 'no_market' };

    const now = Date.now();
    const timeRemainingMs = market.closeTime - now;
    if (timeRemainingMs < 45000) {
      await this.cancelQuotes(ticker);
      return { quoted: false, reason: 'too_close_to_expiry' };
    }

    const floorStrike = state.marketOpenPrices[ticker] || market.floorStrike;
    const spot = state.btcPrice.coinbase || state.btcPrice.binance;
    if (!floorStrike || !spot) return { quoted: false, reason: 'missing_spot_or_strike' };

    const kalshi = this.context.registry.get('kalshi-market-data');
    const observed = timeRemainingMs <= 60000
      ? kalshi.getBrtiWindow().count(market.closeTime, 60)
      : 0;

    const probModel = this.context.registry.get('probability-model');
    const fair = probModel.calculateImpliedProbability(
      spot,
      floorStrike,
      timeRemainingMs,
      market.closeTime - market.openTime,
      this.context.registry.get('binance-price-feed').getFeed(),
      observed
    );

    const inventory = this._inventory(ticker, state);
    const tau = effectiveTau(timeRemainingMs / 1000, { observedPrints: observed }) / 900;
    const sigmaP = Math.max(0.02, Math.min(0.5, fair.remainingSigma * 10 || 0.05));

    const quotes = quotePrices({
      pFair: fair.probUp,
      inventory,
      gamma: this.gamma,
      sigmaP,
      tau: Math.max(tau, 0.01),
      delta: this.delta,
      tick: market.priceLevelStructure === 'tapered_deci_cent' ? 0.01 : 0.01,
    });

    // Skip churn if paper quote already at same ticks
    const existing = this.activeQuotes.get(ticker);
    if (existing && this.dryRun
      && Math.abs(existing.bid - quotes.bid) < 1e-9
      && Math.abs(existing.ask - quotes.ask) < 1e-9
      && existing.bidRemaining > 0 && existing.askRemaining > 0) {
      return { quoted: true, unchanged: true, dryRun: true, quotes };
    }

    await this.cancelQuotes(ticker);

    const size = Math.max(1, Math.floor((this.context.config.MAX_POSITION_SIZE || 15) / Math.max(quotes.bid, 0.1)));
    const client = kalshi.getClient();

    const bidIntent = buildCreateOrderV2({
      ticker,
      outcomeSide: 'yes',
      action: 'buy',
      priceDecimal: quotes.bid,
      count: size,
      clientOrderId: `maker-bid-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    });
    const askIntent = buildCreateOrderV2({
      ticker,
      outcomeSide: 'yes',
      action: 'sell',
      priceDecimal: quotes.ask,
      count: size,
      clientOrderId: `maker-ask-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    });

    let bidOrder = null;
    let askOrder = null;
    try {
      if (orderExecutor.canSubmitLive()) {
        bidOrder = await client.placeOrder(bidIntent);
        askOrder = await client.placeOrder(askIntent);
      } else {
        bidOrder = { orderId: `dry-${bidIntent.client_order_id}`, status: 'resting' };
        askOrder = { orderId: `dry-${askIntent.client_order_id}`, status: 'resting' };
      }

      const bookQuotes = kalshi.getWs?.()?.getQuotes?.(ticker);
      const quoteId = `paper-${ticker}`;
      const quoteState = {
        id: quoteId,
        ticker,
        bidOrderId: bidOrder.orderId || bidOrder.order_id,
        askOrderId: askOrder.orderId || askOrder.order_id,
        bid: quotes.bid,
        ask: quotes.ask,
        bidSize: size,
        askSize: size,
        bidRemaining: size,
        askRemaining: size,
        bidQueue: bookQuotes?.yesBid?.quantity || 0,
        askQueue: bookQuotes?.yesAsk?.quantity || 0,
        pFair: fair.probUp,
        inventory,
        updatedAt: Date.now(),
        quoteCycle: this.metrics.quoteCycles,
        mode: 'DRY_RUN',
        status: 'resting',
      };
      this.activeQuotes.set(ticker, quoteState);
      this.metrics.quotesPlaced += 1;
      this.metrics.lastChangeAt = Date.now();

      if (this.dryRun && this.tradingStore) {
        this.tradingStore.savePaperQuote(quoteState);
        this.tradingStore.saveOrder({
          orderId: quoteState.bidOrderId,
          clientOrderId: bidIntent.client_order_id,
          ticker,
          side: 'yes',
          action: 'buy',
          priceDecimal: quotes.bid,
          contracts: size,
          status: 'resting',
          postOnly: true,
          mode: 'DRY_RUN',
          signalType: 'maker_bid',
          closeTime: market.closeTime,
        });
        this.tradingStore.saveOrder({
          orderId: quoteState.askOrderId,
          clientOrderId: askIntent.client_order_id,
          ticker,
          side: 'yes',
          action: 'sell',
          priceDecimal: quotes.ask,
          contracts: size,
          status: 'resting',
          postOnly: true,
          mode: 'DRY_RUN',
          signalType: 'maker_ask',
          closeTime: market.closeTime,
        });
      }

      this._maybeSummaryLog('quote');
      return {
        quoted: true,
        dryRun: this.dryRun,
        quotes,
        fair: fair.probUp,
        inventory,
      };
    } catch (err) {
      await this.cancelQuotes(ticker);
      return { quoted: false, error: err.message };
    }
  }

  async cancelQuotes(ticker) {
    const orderExecutor = this.context.registry.get('order-executor');
    const client = this.context.registry.get('kalshi-market-data').getClient();
    const tickers = ticker ? [ticker] : [...this.activeQuotes.keys()];
    let cancelled = 0;

    for (const t of tickers) {
      const q = this.activeQuotes.get(t);
      if (!q) continue;
      for (const orderId of [q.bidOrderId, q.askOrderId].filter(Boolean)) {
        try {
          if (orderExecutor.canSubmitLive() && !String(orderId).startsWith('dry-')) {
            await client.cancelOrder(orderId, { marketTicker: t });
          }
          cancelled++;
        } catch (_) { /* ignore */ }
      }
      if (this.tradingStore && q.id) this.tradingStore.removePaperQuote(q.id);
      this.activeQuotes.delete(t);
    }
    if (cancelled) this.metrics.lastChangeAt = Date.now();
    return { cancelled };
  }
}

module.exports = MakerQuoter;
