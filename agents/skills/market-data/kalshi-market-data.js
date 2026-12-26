/**
 * KalshiMarketData Skill — V2 *_dollars / position_fp + WebSocket streaming.
 */

const BaseSkill = require('../../core/base-skill');
const KalshiClient = require('../../../bot/kalshi');
const KalshiWebSocket = require('../../../bot/kalshi-ws');
const { normalizeMarket } = require('../../../lib/kalshi-v2');
const { BrtiWindow } = require('../../../lib/brti-settlement');

class KalshiMarketData extends BaseSkill {
  constructor() {
    super({
      name: 'kalshi-market-data',
      description: 'Kalshi V2 market data, orders, WS orderbook/fills, BRTI window',
      domain: 'market-data',
      capabilities: [
        'fetch-balance', 'discover-markets', 'refresh-markets', 'fetch-market',
        'reconcile-positions', 'place-order', 'get-order', 'cancel-order', 'sell-position',
        'get-quotes', 'get-brti-window',
      ],
      dependencies: ['state-manager', 'binance-price-feed'],
    });

    this.client = null;
    this.ws = null;
    this.seriesTicker = null;
    this.slotDuration = 900;
    this.binanceFeed = null;
    this._marketCache = { data: [], ts: 0 };
    this.brtiWindow = new BrtiWindow(180);
    this._brtiTimer = null;
    this.restFallback = true;
  }

  async initialize(context) {
    await super.initialize(context);
    const stateManager = context.registry.get('state-manager');
    this.client = new KalshiClient(context.config, stateManager.botState);
    this.seriesTicker = context.config.SERIES_TICKER || 'KXBTC15M';
    this.slotDuration = context.config.SLOT_DURATION || 900;
    this.binanceFeed = context.registry.get('binance-price-feed').getFeed();
    this.ws = new KalshiWebSocket(this.client, {
      wsUrl: context.config.KALSHI_WS_URL,
      subscribeTrades: true,
    });
  }

  async start() {
    await super.start();
    this.ws.on('orderbook', (evt) => this._onOrderbook(evt));
    this.ws.on('fill', (fill) => {
      const orderExecutor = this.context.registry.get('order-executor');
      if (orderExecutor?.orderManager) {
        orderExecutor.orderManager.handleFillEvent(fill);
      }
      this.emit?.('fill', fill);
    });
    this.ws.on('fallback', () => {
      this.restFallback = true;
    });
    this.ws.on('connected', () => {
      this.restFallback = false;
    });
    this.ws.start([]);

    // Poll BRTI via CF passthrough when available; also seed from Coinbase/Binance spot
    this._brtiTimer = setInterval(() => this._pollBrtiProxy(), 1000);
  }

  async _pollBrtiProxy() {
    const state = this.context.registry.get('state-manager').botState;
    // Prefer live Coinbase if present, else Binance — BRTI proxy for modeling when CF feed unavailable
    const coinbase = this.context.registry.get('coinbase-price-feed');
    const spot = coinbase?.getFeed?.()?.getPrice?.()
      || state.btcPrice?.coinbase
      || state.btcPrice?.binance;
    if (Number.isFinite(spot) && spot > 0) {
      this.brtiWindow.push(Date.now(), spot);
    }
    try {
      const brti = await this.client.fetchBrti();
      if (brti?.value) this.brtiWindow.push(brti.ts || Date.now(), brti.value);
    } catch (_) { /* optional entitlement */ }
  }

  _onOrderbook(evt) {
    const state = this.context.registry.get('state-manager').botState;
    const market = state.activeMarkets.find((m) => m.ticker === evt.ticker);
    if (!market || !evt.quotes) return;
    const q = evt.quotes;
    if (q.yesBid) {
      market.yesBid = q.yesBid.price;
      market.yesBidCents = Math.round(q.yesBid.price * 100);
      market.yesBidSize = q.yesBid.quantity;
    }
    if (q.yesAsk) {
      market.yesAsk = q.yesAsk.price;
      market.yesAskCents = Math.round(q.yesAsk.price * 100);
      market.yesAskSize = q.yesAsk.quantity;
    }
    if (q.noBid) {
      market.noBid = q.noBid.price;
      market.noBidCents = Math.round(q.noBid.price * 100);
    }
    if (q.noAsk) {
      market.noAsk = q.noAsk.price;
      market.noAskCents = Math.round(q.noAsk.price * 100);
    }
    market.lastBookUpdate = Date.now();
    this.restFallback = false;

    // Virtual fill / reprice is owned by MasterAgent's orderbook hook via
    // MakerQuoter.handleBookEvent (reprice-before-fill, no coalesce lag).
    // Only fall back here when the master hook is not wired yet.
    const maker = this.context.registry.get('maker-quoter');
    if (maker && !maker._bookEventOwnedByMaster && maker.onBookUpdate) {
      try { maker.onBookUpdate({ ticker: evt.ticker, quotes: q }); } catch (_) { /* ignore */ }
    }
  }

  async handleTask(task) {
    const state = this.context.registry.get('state-manager').botState;

    switch (task.action) {
      case 'fetch-balance':
        return { balance: await this.client.fetchBalance() };

      case 'discover-markets':
        return await this._discoverMarkets(state);

      case 'refresh-markets':
        return await this._refreshMarkets(state);

      case 'fetch-market': {
        const market = await this.client.fetchMarket(task.params?.ticker);
        return { market };
      }

      case 'reconcile-positions':
        return await this._reconcilePositions(state);

      case 'place-order':
        return { order: await this.client.placeOrder(task.params?.orderData) };

      case 'get-order':
        return { order: await this.client.getOrder(task.params?.orderId) };

      case 'cancel-order': {
        await this.client.cancelOrder(task.params?.orderId, {
          marketTicker: task.params?.marketTicker,
        });
        return { cancelled: true };
      }

      case 'sell-position': {
        const { ticker, side, count, priceCents } = task.params || {};
        return { order: await this.client.sellPosition(ticker, side, count, priceCents) };
      }

      case 'get-quotes':
        return { quotes: this.ws.getQuotes(task.params?.ticker) };

      case 'get-brti-window':
        return { window: this.brtiWindow };

      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  _processMarketRaw(m, state, now) {
    const normalized = normalizeMarket(m);
    if (!normalized || !normalized.closeTime || normalized.closeTime <= now) return null;

    const ticker = normalized.ticker;
    // Prefer official floor_strike as open reference
    if (normalized.floorStrike && Number.isFinite(normalized.floorStrike)) {
      state.marketOpenPrices[ticker] = normalized.floorStrike;
      state.marketOpenPriceMeta ||= {};
      state.marketOpenPriceMeta[ticker] = {
        source: 'floor_strike',
        timestamp: normalized.openTime || now,
        floorStrike: normalized.floorStrike,
      };
    } else if (!state.marketOpenPrices[ticker]) {
      const reference = this.binanceFeed?.getPriceAt(normalized.openTime, 2500);
      if (reference) {
        state.marketOpenPrices[ticker] = reference.price;
        state.marketOpenPriceMeta ||= {};
        state.marketOpenPriceMeta[ticker] = {
          source: 'binance_at_market_open',
          timestamp: reference.timestamp,
        };
      }
    }

    return {
      ...normalized,
      feeMultiplier: Number.isFinite(normalized.feeMultiplier) ? normalized.feeMultiplier : 1,
      minutesUntilClose: Math.floor((normalized.closeTime - now) / 60000),
      secondsUntilClose: Math.floor((normalized.closeTime - now) / 1000),
      title: normalized.title || m.title,
    };
  }

  async _discoverMarkets(state) {
    try {
      const markets = await this.client.discoverMarkets(this.seriesTicker);
      const now = Date.now();
      const processed = [];

      for (const m of markets) {
        const row = this._processMarketRaw(m, state, now);
        if (row) processed.push(row);
      }

      state.updateMarkets(processed);
      this.ws.setTickers(processed.map((m) => m.ticker));

      for (const ticker of Object.keys(state.marketOpenPrices)) {
        if (!processed.find((m) => m.ticker === ticker)) {
          delete state.marketOpenPrices[ticker];
          if (state.marketOpenPriceMeta) delete state.marketOpenPriceMeta[ticker];
        }
      }

      return { markets: processed, count: processed.length };
    } catch (err) {
      return { markets: [], count: 0, error: err.message };
    }
  }

  async _refreshMarkets(state) {
    const markets = state.activeMarkets;
    if (markets.length === 0) return { markets: [], count: 0 };

    // Prefer WS quotes when healthy; still refresh REST periodically for floor_strike/status
    const useRest = this.restFallback || this.ws.restFallback || !this.ws.isHealthy();
    let refreshed = markets;

    if (useRest) {
      const results = await Promise.allSettled(
        markets.map((m) => this.client.fetchMarket(m.ticker))
      );
      refreshed = markets.map((m, i) => {
        if (results[i].status === 'fulfilled' && results[i].value) {
          return { ...m, ...results[i].value };
        }
        return m;
      });
    } else {
      // Light REST refresh every ~15s via discovery; keep WS prices
      refreshed = markets.map((m) => ({ ...m }));
    }

    state.updateMarkets(refreshed);
    this._marketCache = { data: refreshed, ts: Date.now() };

    if (state.openPositions.length > 0) {
      let unrealized = 0;
      for (const pos of state.openPositions) {
        const market = refreshed.find((m) => m.ticker === pos.ticker);
        if (!market) continue;
        const currentBid = pos.side === 'yes' ? (market.yesBid || 0) : (market.noBid || 0);
        unrealized += (currentBid - pos.priceDecimal) * (pos.remainingContracts || pos.filledContracts || pos.contracts);
      }
      state.updateUnrealizedPnL(unrealized);
    }

    return { markets: refreshed, count: refreshed.length, source: useRest ? 'rest' : 'ws' };
  }

  async _reconcilePositions(state) {
    try {
      const beforePrune = state.openPositions.length;
      state.openPositions = state.openPositions.filter((p) => {
        if ((p.filledContracts || 0) === 0 && p.type !== 'RECONCILED') return false;
        return true;
      });
      const pruned = beforePrune - state.openPositions.length;

      // Cancel exchange-side stale bot orders instead of only clearing local state
      const orderExecutor = this.context.registry.get('order-executor');
      if (orderExecutor) {
        await orderExecutor.cancelStaleOpenOrders(this);
      } else {
        state.pendingOrders = [];
      }

      const kalshiPositions = await this.client.fetchPositions(this.seriesTicker);
      const localPositions = state.openPositions;

      const kalshiMap = new Map();
      for (const kp of kalshiPositions) {
        if (!kp.side || !(kp.contracts > 0)) continue;
        kalshiMap.set(`${kp.ticker}:${kp.side}`, kp);
      }

      const localMap = new Map();
      for (const lp of localPositions) {
        const key = `${lp.ticker}:${lp.side}`;
        const existing = localMap.get(key);
        if (existing) {
          existing.contracts += (lp.remainingContracts || lp.filledContracts || lp.contracts);
          existing.positions.push(lp);
        } else {
          localMap.set(key, {
            contracts: lp.remainingContracts || lp.filledContracts || lp.contracts,
            positions: [lp],
          });
        }
      }

      let added = 0;
      let removed = 0;

      for (const [key, kp] of kalshiMap) {
        if (!localMap.has(key)) {
          const pos = {
            orderId: `reconciled-${kp.ticker}-${kp.side}-${Date.now()}`,
            clientOrderId: 'reconciled',
            ticker: kp.ticker,
            type: 'RECONCILED',
            side: kp.side,
            contracts: kp.contracts,
            filledContracts: kp.contracts,
            remainingContracts: kp.contracts,
            priceCents: 0,
            priceDecimal: 0,
            totalCost: 0,
            edge: 0,
            modelProb: 0,
            reason: 'Reconciled from Kalshi portfolio',
            entryTime: Date.now(),
            closeTime: 0,
            status: 'executed',
            isDualSide: false,
          };
          state.openPositions.push(pos);
          if (this.context.tradingStore) this.context.tradingStore.savePosition(pos);
          added++;
        }
      }

      const tickersToRemove = [];
      for (const [key, lp] of localMap) {
        if (!kalshiMap.has(key)) {
          for (const pos of lp.positions) {
            if (pos.dryRun) continue;
            tickersToRemove.push(pos.orderId);
          }
          removed += lp.positions.filter((p) => !p.dryRun).length;
        }
      }
      if (tickersToRemove.length > 0) {
        state.openPositions = state.openPositions.filter((p) => !tickersToRemove.includes(p.orderId));
      }

      // Restore from SQLite on empty local after restart
      if (this.context.tradingStore && state.openPositions.length === 0) {
        for (const row of this.context.tradingStore.listOpenPositions()) {
          state.openPositions.push({
            orderId: row.order_id || row.id,
            ticker: row.ticker,
            side: row.side,
            type: 'RESTORED',
            contracts: row.contracts,
            filledContracts: row.filled_contracts,
            remainingContracts: row.remaining_contracts ?? row.filled_contracts,
            priceDecimal: row.price_dollars,
            totalCost: row.total_cost,
            entryTime: row.entry_time,
            closeTime: row.close_time,
            status: row.status || 'open',
            exitOrderId: row.exit_order_id,
          });
        }
      }

      if (added > 0 || removed > 0 || pruned > 0) state.saveNow();
      return { added, removed, pruned, total: state.openPositions.length };
    } catch (err) {
      return { error: err.message, added: 0, removed: 0 };
    }
  }

  getClient() { return this.client; }
  getMarketCache() { return this._marketCache; }
  getWs() { return this.ws; }
  getBrtiWindow() { return this.brtiWindow; }

  async stop() {
    if (this._brtiTimer) clearInterval(this._brtiTimer);
    if (this.ws) this.ws.stop();
    await super.stop();
  }
}

module.exports = KalshiMarketData;
