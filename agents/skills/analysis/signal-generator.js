/**
 * SignalGenerator Skill
 *
 * Generates trading signals by composing probability model, trend analysis,
 * and cross-market price data. This is the analysis "brain" that identifies
 * trading opportunities across three strategies:
 *
 *  1. DIRECTIONAL — Binance spot divergence from Kalshi contract price
 *  2. POLY_ARB    — Polymarket fair value exceeds Kalshi ask
 *  3. DUAL_SIDE   — YES + NO ask < $1 (guaranteed profit)
 *
 * Also generates take-profit signals for open positions.
 *
 * Capabilities: generate-signals, generate-take-profit-signals
 */

const BaseSkill = require('../../core/base-skill');
const { estimateTakerFeeDollars, expectedValuePerContract, sizeContracts } = require('../../../lib/kalshi-economics');

class SignalGenerator extends BaseSkill {
  constructor() {
    super({
      name: 'signal-generator',
      description: 'Generates trading signals from market data, probability model, and trend analysis',
      domain: 'analysis',
      capabilities: ['generate-signals', 'generate-take-profit-signals'],
      dependencies: ['state-manager', 'binance-price-feed', 'polymarket-price-feed', 'probability-model', 'trend-analysis'],
    });

    // Configured in initialize()
    this.minEdge = 10.0;
    this.minDivergence = 10.0;
    this.kellyFraction = 0.25;
    this.useKelly = true;
    this.maxPositionSize = 25;
    this.tradingWindow = 4 * 60 * 1000;
    this.minContractPrice = 0.48;
    this.maxContractPrice = 0.88;
    /** Legacy POLY_ARB_* taker — off by default (mismatched 5m/15m strikes). */
    this.enablePolyArbTaker = false;
    /**
     * DIRECTIONAL_YES/NO taker path. Hard-disabled when MAKER_QUOTING=true unless
     * ENABLE_DIRECTIONAL_TAKER=true (default false) — otherwise scan-and-trade
     * emits IOC taker orders that would fire live when DRY_RUN=false.
     */
    this.enableDirectionalTaker = false;
    this.makerQuoting = true;
  }

  async initialize(context) {
    await super.initialize(context);
    const config = context.config;

    this.minEdge = config.MIN_EDGE || 10.0;
    this.minDivergence = config.MIN_DIVERGENCE || 10.0;
    this.kellyFraction = config.KELLY_FRACTION ?? 0.08;
    this.useKelly = config.USE_KELLY_SIZING !== false;
    this.maxPositionSize = config.MAX_POSITION_SIZE || 25;
    this.tradingWindow = (config.TRADING_WINDOW || 4) * 60 * 1000;
    this.minContractPrice = (config.MIN_CONTRACT_PRICE ?? 35) / 100;
    this.maxContractPrice = (config.MAX_CONTRACT_PRICE ?? 65) / 100;
    this.enablePolyArbTaker = config.ENABLE_POLY_ARB_TAKER === true
      || config.ENABLE_POLY_ARB_TAKER === 'true';
    this.makerQuoting = config.MAKER_QUOTING !== false && config.MAKER_QUOTING !== 'false';
    this.enableDirectionalTaker = config.ENABLE_DIRECTIONAL_TAKER === true
      || config.ENABLE_DIRECTIONAL_TAKER === 'true';
  }

  /** True when DIRECTIONAL_YES/NO taker emission is allowed. */
  directionalTakerAllowed() {
    if (!this.makerQuoting) return true;
    return this.enableDirectionalTaker === true;
  }

  async handleTask(task) {
    const state = this.context.registry.get('state-manager').botState;

    switch (task.action) {
      case 'generate-signals': {
        const markets = task.params?.markets || state.activeMarkets;
        const signals = this._generateSignals(markets, state);
        return { signals };
      }

      case 'generate-take-profit-signals': {
        const markets = task.params?.markets || state.activeMarkets;
        const takeProfitSignals = this._generateTakeProfitSignals(state.openPositions, markets);
        return { takeProfitSignals };
      }

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  _generateSignals(kalshiMarkets, state) {
    const signals = [];
    const now = Date.now();
    const btcPrice = state.btcPrice.binance;
    if (!btcPrice) return signals;

    const probModel = this.context.registry.get('probability-model');
    const trendSkill = this.context.registry.get('trend-analysis');
    const polySkill = this.context.registry.get('polymarket-price-feed');
    const binanceFeed = this.context.registry.get('binance-price-feed').getFeed();

    for (const market of kalshiMarkets) {
      const timeRemaining = market.closeTime - now;
      const totalDuration = market.closeTime - market.openTime;
      const timeSinceOpen = now - market.openTime;

      if (timeSinceOpen > this.tradingWindow || timeRemaining < 30000) continue;

      const openPrice = state.marketOpenPrices[market.ticker] || market.floorStrike;
      const referenceMeta = state.marketOpenPriceMeta?.[market.ticker];
      // Prefer official floor_strike; allow binance open only as fallback with tight timing
      const refOk = referenceMeta?.source === 'floor_strike'
        || (referenceMeta?.source === 'binance_at_market_open'
          && Math.abs(referenceMeta.timestamp - market.openTime) <= 2500);
      if (!openPrice || !refOk) continue;
      if (!Number.isFinite(market.yesAsk) || !Number.isFinite(market.noAsk)) continue;

      const yesInRange = market.yesAsk >= this.minContractPrice && market.yesAsk <= this.maxContractPrice;
      const noInRange = market.noAsk >= this.minContractPrice && market.noAsk <= this.maxContractPrice;

      // Get Polymarket cross-reference
      const poly = polySkill.getCachedPrice(market.closeTime);

      // Calculate model probability
      const prob = probModel.calculateImpliedProbability(btcPrice, openPrice, timeRemaining, totalDuration, binanceFeed);

      // Get trend data
      const trendData = trendSkill.getIndicator() ? trendSkill.getIndicator().getTrend() : {};

      // Update state model for UI
      state.updateModel({
        impliedProbUp: prob.probUp,
        impliedProbDown: prob.probDown,
        spotMove: prob.move,
        spotMovePct: prob.movePct,
        timeRemaining: timeRemaining / 1000,
        volatility: prob.sigma,
        trend: trendData.trend || 'NEUTRAL',
        trendStrength: trendData.strength || 0,
        trendROC: trendData.roc || 0,
        trendWarmup: trendData.warmup || false,
      });

      // All entry economics use Kalshi's executable ask and a fee estimate.
      const feeRate = this.context.config.KALSHI_TAKER_FEE_RATE ?? 0.07;
      const feeMultiplier = market.feeMultiplier ?? 1;
      const emitDirectional = (side, probability, ask, askCents, _trendMultiplier, trendLabel) => {
        if (!Number.isFinite(ask) || ask <= 0 || ask >= 1) return;
        const fee = estimateTakerFeeDollars(ask, 1, feeRate, feeMultiplier);
        const netEv = expectedValuePerContract(probability, ask, fee);
        const adjustedEdge = netEv * 100;
        const inRange = ask >= this.minContractPrice && ask <= this.maxContractPrice;
        if (adjustedEdge < this.minDivergence || !inRange) return;
        const contracts = this.useKelly
          ? sizeContracts(probability, ask, state.balance.available, this.maxPositionSize, feeRate, feeMultiplier, this.kellyFraction)
          : Math.floor(Math.min(state.balance.available, this.maxPositionSize) / (ask + fee));
        if (contracts < 1) return;
        signals.push({
          type: side === 'yes' ? 'DIRECTIONAL_YES' : 'DIRECTIONAL_NO', ticker: market.ticker, side,
          priceCents: askCents || Math.round(ask * 100), priceDecimal: ask,
          edge: adjustedEdge, expectedValue: netEv, estimatedEntryFee: estimateTakerFeeDollars(ask, contracts, feeRate, feeMultiplier),
          contracts, modelProb: probability,
          reason: `Net EV ${(netEv * 100).toFixed(2)}¢/contract | model ${(probability * 100).toFixed(1)}% vs executable ask ${(ask * 100).toFixed(1)}% | 1H: ${trendLabel}`,
          closeTime: market.closeTime, executionMode: 'taker',
        });
      };
      const trendMultYes = trendSkill.getTrendMultiplier('yes');
      const trendMultNo = trendSkill.getTrendMultiplier('no');
      const currentTrend = trendData.trend || 'NEUTRAL';
      // Hard-disable DIRECTIONAL_* taker when maker quoting owns the book
      // unless ENABLE_DIRECTIONAL_TAKER=true (default false).
      if (this.directionalTakerAllowed()) {
        emitDirectional('yes', prob.probUp, market.yesAsk, market.yesAskCents, trendMultYes, currentTrend);
        emitDirectional('no', prob.probDown, market.noAsk, market.noAskCents, trendMultNo, currentTrend);
      }

      // Legacy POLY_ARB_* taker — disabled by default. Even when enabled, require
      // aligned expiry window AND verified matching strike (never raw 5m vs 15m mids).
      // Polymarket US WS lead-lag remains active for MakerQuoter via getArbStatus.
      if (
        this.enablePolyArbTaker
        && poly
        && Number.isFinite(poly.upSell)
        && Date.now() - (poly.fetchedAt || poly.updatedAt || 0) <= 5000
      ) {
        const kalshiMid = Number.isFinite(market.yesBid) && Number.isFinite(market.yesAsk)
          ? (market.yesBid + market.yesAsk) / 2
          : null;
        const kalshiStrike = market.floorStrike || openPrice;
        const arb = polySkill.getArbStatus?.(market.closeTime, kalshiMid, kalshiStrike)
          || polySkill.getStatus?.(market.closeTime, kalshiMid, kalshiStrike)
          || null;
        if (arb?.alignedWindow && arb?.strikeMatched) {
          const ask = market.yesAsk;
          const fee = estimateTakerFeeDollars(ask, 1, feeRate, feeMultiplier);
          const netEv = expectedValuePerContract(poly.upSell, ask, fee);
          const spreadVsKalshi = Number.isFinite(arb.arbSpread)
            ? arb.arbSpread
            : ((poly.upMid ?? poly.upSell) - (kalshiMid ?? ask));
          if (netEv * 100 >= this.minEdge * 1.5 && ask >= this.minContractPrice && ask <= this.maxContractPrice) {
            const contracts = this.useKelly
              ? sizeContracts(poly.upSell, ask, state.balance.available, this.maxPositionSize, feeRate, feeMultiplier, this.kellyFraction)
              : Math.floor(Math.min(state.balance.available, this.maxPositionSize) / (ask + fee));
            if (contracts > 0) signals.push({
              type: 'POLY_ARB_YES', ticker: market.ticker, side: 'yes',
              priceCents: market.yesAskCents || Math.round(ask * 100), priceDecimal: ask,
              edge: netEv * 100, expectedValue: netEv,
              estimatedEntryFee: estimateTakerFeeDollars(ask, contracts, feeRate, feeMultiplier),
              contracts, modelProb: poly.upSell,
              polySpread: spreadVsKalshi,
              reason: `PolyUS bid ${(poly.upSell * 100).toFixed(1)}% vs Kalshi ask ${(ask * 100).toFixed(1)}%; fee-adj EV ${(netEv * 100).toFixed(2)}¢ | mid-spread ${(spreadVsKalshi * 100).toFixed(1)}¢ | strike-matched`,
              closeTime: market.closeTime, executionMode: 'taker',
              source: poly.source || 'polymarket_us',
            });
          }
        }
      }

      // Dual-side entry is disabled until the venue supports paired atomic execution.

    }

    signals.sort((a, b) => b.edge - a.edge);
    return signals;
  }

  _generateTakeProfitSignals(openPositions, kalshiMarkets) {
    const signals = [];

    for (const pos of openPositions) {
      const market = kalshiMarkets.find(m => m.ticker === pos.ticker);
      if (!market) continue;
      if (pos.exitOrderId || pos.status === 'exit_pending') continue;

      const now = Date.now();
      const timeRemaining = pos.closeTime - now;
      if (timeRemaining < 30000) continue;

      const currentValue = pos.side === 'yes' ? market.yesBid : market.noBid;
      const entryPrice = pos.priceDecimal;
      const remaining = pos.remainingContracts
        ?? ((pos.filledContracts || pos.contracts) - (pos.exitedContracts || 0));
      if (!currentValue || currentValue <= 0 || remaining <= 0) continue;

      const profitPct = ((currentValue - entryPrice) / entryPrice) * 100;
      const maxGain = 1 - entryPrice;
      const gainFraction = (currentValue - entryPrice) / maxGain;

      if (profitPct > 15 || gainFraction > 0.5) {
        signals.push({
          type: 'TAKE_PROFIT', orderId: pos.orderId, ticker: pos.ticker,
          side: pos.side, sellPriceCents: Math.round(currentValue * 100),
          sellPriceDecimal: currentValue,
          contracts: remaining,
          profitPct,
          reason: `Take profit: bought@${(entryPrice * 100).toFixed(0)}c sell@${(currentValue * 100).toFixed(0)}c (+${profitPct.toFixed(1)}%)`,
        });
      }
    }

    return signals;
  }
}

module.exports = SignalGenerator;
