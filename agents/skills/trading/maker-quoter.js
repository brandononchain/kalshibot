/**
 * MakerQuoter — post_only Avellaneda-Stoikov quoting with toxic-flow cancel.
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
      capabilities: ['quote-market', 'cancel-quotes', 'toxic-check'],
      dependencies: [
        'state-manager', 'kalshi-market-data', 'probability-model',
        'risk-manager', 'order-executor',
      ],
    });

    this.gamma = 0.1;
    this.delta = 0.02;
    this.toxic = new ToxicFlowGuard({ sigmaThreshold: 2.5 });
    this.activeQuotes = new Map(); // ticker -> { bidOrderId, askOrderId }
    this.enabled = true;
  }

  async initialize(context) {
    await super.initialize(context);
    this.gamma = context.config.AS_GAMMA ?? 0.1;
    this.delta = context.config.AS_DELTA ?? 0.02;
    this.enabled = context.config.MAKER_QUOTING !== false;
    this.toxic = new ToxicFlowGuard({
      sigmaThreshold: context.config.TOXIC_SIGMA_THRESHOLD ?? 2.5,
    });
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
      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  onCoinbaseTick({ price, ts }) {
    this.toxic.updateSpot(ts || Date.now(), price);
  }

  toxicCheck() {
    const binance = this.context.registry.get('binance-price-feed')?.getFeed();
    const sigma = binance?.getRecentVolatility?.(30) || 0.0003;
    const should = this.toxic.shouldCancel({ sigma });
    return { shouldCancel: should, jump: this.toxic.lastJump(), sigma };
  }

  async refreshAll() {
    if (!this.enabled) return { quoted: 0 };
    const check = this.toxicCheck();
    if (check.shouldCancel) {
      await this.cancelQuotes();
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
    return { quoted };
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

    // Cancel existing then place fresh post_only quotes
    await this.cancelQuotes(ticker);

    const orderExecutor = this.context.registry.get('order-executor');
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
      this.activeQuotes.set(ticker, {
        bidOrderId: bidOrder.orderId || bidOrder.order_id,
        askOrderId: askOrder.orderId || askOrder.order_id,
        bid: quotes.bid,
        ask: quotes.ask,
        pFair: fair.probUp,
        inventory,
        updatedAt: Date.now(),
      });
      return {
        quoted: true,
        dryRun: !orderExecutor.canSubmitLive(),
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
      this.activeQuotes.delete(t);
    }
    return { cancelled };
  }
}

module.exports = MakerQuoter;
