/**
 * MakerQuoter — post_only Avellaneda-Stoikov quoting with toxic-flow cancel.
 * In DRY_RUN, paper quotes + virtual fills are persisted to SQLite with:
 *   - resting quote persistence across cycles (no remainingSize reset)
 *   - strict inventory / MAX_POSITION_SIZE / MAX_NET_INVENTORY enforcement
 *   - average-cost realized + mark-to-mid unrealized PnL
 */

const BaseSkill = require('../../core/base-skill');
const { quotePrices, clampPostOnlyQuotes } = require('../../../lib/avellaneda-stoikov');
const { ToxicFlowGuard } = require('../../../lib/toxic-flow');
const { buildCreateOrderV2 } = require('../../../lib/kalshi-v2');
const { effectiveTau } = require('../../../lib/brti-settlement');
const { estimateTakerFeeDollars } = require('../../../lib/kalshi-economics');

const TICK = 0.01;
const DEFAULT_SUMMARY_LOG_MS = 30000;
const DEFAULT_FILL_COOLDOWN_MS = 2000;
const DEFAULT_FILL_LOG_MS = 5000;
const DEFAULT_TOXIC_CANCEL_COOLDOWN_MS = 2000;
const DEFAULT_NO_NEW_INVENTORY_SECS = 180;
const DEFAULT_FLATTEN_SECS = 60;

function roundTick(px, tick = TICK) {
  return Math.round(Number(px) / tick) * tick;
}

function ticksEqual(a, b, tick = TICK) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(roundTick(a, tick) - roundTick(b, tick)) < tick / 2;
}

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
    this.inventory = new Map(); // ticker -> { qty, avgEntry, realizedPnL, cash, closeTime }
    this.enabled = true;
    this.tradingStore = null;
    this.dryRun = true;
    this.paperCash = 300;
    this.summaryLogMs = DEFAULT_SUMMARY_LOG_MS;
    this.fillCooldownMs = DEFAULT_FILL_COOLDOWN_MS;
    this.fillLogMs = DEFAULT_FILL_LOG_MS;
    this.toxicCancelCooldownMs = DEFAULT_TOXIC_CANCEL_COOLDOWN_MS;
    this.noNewInventorySecs = DEFAULT_NO_NEW_INVENTORY_SECS;
    this.flattenSecs = DEFAULT_FLATTEN_SECS;
    this.flattenAllowTaker = true;
    /** @type {number} Markets settled via expiry reconciler this process */
    this.settledMarkets = 0;
    /** @type {number} Global toxic-cancel cooldown until (ms epoch) */
    this._toxicCooldownUntil = 0;
    /** @type {Map<string, number>} Per-ticker toxic-cancel cooldown */
    this._toxicCooldownByTicker = new Map();

    this.metrics = {
      quoteCycles: 0,
      quotesPlaced: 0,
      virtualFills: 0,
      realizedPnL: 0,
      lastSummaryAt: 0,
      lastChangeAt: 0,
      lastFillLogAt: 0,
      pendingFillLogs: 0,
    };
    /**
     * Monotonic book/trade event counter. Resting paper quotes record the
     * generation at placement and may only fill on a *subsequent* event —
     * never on the same tick they were posted/repriced (no immediate self-fill).
     */
    this._marketEventGeneration = 0;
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
    this.summaryLogMs = Math.max(
      1000,
      Number(context.config.PAPER_SUMMARY_LOG_MS) || DEFAULT_SUMMARY_LOG_MS
    );
    this.fillCooldownMs = Math.max(
      0,
      Number(context.config.PAPER_FILL_COOLDOWN_MS) || DEFAULT_FILL_COOLDOWN_MS
    );
    this.fillLogMs = Math.max(
      1000,
      Number(context.config.PAPER_FILL_LOG_MS) || DEFAULT_FILL_LOG_MS
    );
    this.toxicCancelCooldownMs = Math.max(
      0,
      Number(context.config.TOXIC_CANCEL_COOLDOWN_MS) || DEFAULT_TOXIC_CANCEL_COOLDOWN_MS
    );
    this.noNewInventorySecs = Math.max(
      0,
      Number(context.config.NO_NEW_INVENTORY_SECS) || DEFAULT_NO_NEW_INVENTORY_SECS
    );
    this.flattenSecs = Math.max(
      0,
      Number(context.config.FLATTEN_SECS) || DEFAULT_FLATTEN_SECS
    );
    this.flattenAllowTaker = context.config.FLATTEN_ALLOW_TAKER !== false
      && context.config.FLATTEN_ALLOW_TAKER !== 'false';
    const startCash = Number(context.config.PAPER_STARTING_CASH);
    this.paperCash = Number.isFinite(startCash) ? startCash : 300;
  }

  async handleTask(task) {
    switch (task.action) {
      case 'quote-market':
        return this.quoteMarket(task.params || {});
      case 'cancel-quotes':
        return this.cancelQuotes(task.params?.ticker);
      case 'toxic-check':
        return this.toxicCheck();
      case 'toxic-cancel':
        return this.handleToxicCancel(task.params || {});
      case 'refresh-quotes':
        return this.refreshAll();
      case 'paper-status':
        return this.getPaperStatus();
      case 'on-book':
        return this.onBookUpdate(task.params || {});
      case 'mark-to-mid':
        return this.markToMid(task.params || {});
      case 'settle-paper':
        return this.settlePaper(task.params || {});
      case 'reconcile-paper-settlements':
        return this.reconcilePaperSettlements(task.params || {});
      default:
        throw new Error(`Unknown action: ${task.action}`);
    }
  }

  onCoinbaseTick({ price, ts }) {
    this.toxic.updateSpot(ts || Date.now(), price);
  }

  _inv(ticker) {
    let row = this.inventory.get(ticker);
    if (!row) {
      row = { qty: 0, avgEntry: 0, realizedPnL: 0, cash: 0, closeTime: null };
      this.inventory.set(ticker, row);
    }
    return row;
  }

  /**
   * Persist Kalshi closeTime on inventory / quote state for expiry settlement.
   */
  _touchCloseTime(ticker, closeTime) {
    const ct = Number(closeTime);
    if (!ticker || !Number.isFinite(ct) || ct <= 0) return;
    const inv = this._inv(ticker);
    inv.closeTime = ct;
    const q = this.activeQuotes.get(ticker);
    if (q) q.closeTime = ct;
  }

  /**
   * Global inventory for caps — counts only non-expired markets so positions
   * waiting on Kalshi `finalized` never block the next 15m window.
   */
  _netInventoryContracts({ includeExpired = false, now = Date.now() } = {}) {
    let net = 0;
    for (const row of this.inventory.values()) {
      if (!(row.qty > 0)) continue;
      if (!includeExpired && Number.isFinite(row.closeTime) && row.closeTime <= now) continue;
      net += row.qty;
    }
    return net;
  }

  _expiredPendingCount(now = Date.now()) {
    let n = 0;
    for (const row of this.inventory.values()) {
      if (row.qty > 0 && Number.isFinite(row.closeTime) && row.closeTime <= now) n += 1;
    }
    return n;
  }

  _maxContractsForPrice(price) {
    const maxPos = Number(this.context?.config?.MAX_POSITION_SIZE) || 15;
    const px = Math.max(Number(price) || TICK, TICK);
    // Cap contracts by dollar notional AND by a hard contract ceiling of maxPos
    // so a 12¢ bid cannot open 125 contracts on a $15 pilot limit.
    const byNotional = Math.max(1, Math.floor(maxPos / px));
    const byContracts = Math.max(1, Math.floor(maxPos));
    return Math.min(byNotional, byContracts);
  }

  _buyRoom(ticker, price) {
    const inv = this._inv(ticker);
    const maxPos = this._maxContractsForPrice(price);
    const perMarketRoom = Math.max(0, maxPos - inv.qty);
    const maxNet = Number(this.context?.config?.MAX_NET_INVENTORY) || 45;
    const netRoom = Math.max(0, maxNet - this._netInventoryContracts());
    return Math.min(perMarketRoom, netRoom);
  }

  _sellRoom(ticker) {
    const inv = this._inv(ticker);
    // Long-only paper inventory: cannot sell more than we hold
    return Math.max(0, inv.qty);
  }

  _markMid(ticker) {
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const q = kalshi?.getWs?.()?.getQuotes?.(ticker);
    const bid = q?.yesBid?.price;
    const ask = q?.yesAsk?.price;
    if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
    if (Number.isFinite(bid)) return bid;
    if (Number.isFinite(ask)) return ask;
    const resting = this.activeQuotes.get(ticker);
    if (resting?.pFair != null) return resting.pFair;
    const inv = this.inventory.get(ticker);
    return inv?.avgEntry || null;
  }

  _unrealizedPnL(ticker, midOverride = null) {
    const inv = this.inventory.get(ticker);
    if (!inv || inv.qty === 0) return 0;
    const mid = Number.isFinite(midOverride) ? midOverride : this._markMid(ticker);
    if (!Number.isFinite(mid)) return 0;
    return (mid - inv.avgEntry) * inv.qty;
  }

  _totalRealized() {
    let total = this.metrics.realizedPnL;
    // Prefer per-ticker sum if inventory map is authoritative
    let fromInv = 0;
    for (const row of this.inventory.values()) fromInv += row.realizedPnL;
    if (this.inventory.size) total = fromInv;
    return total;
  }

  _totalUnrealized() {
    let u = 0;
    for (const ticker of this.inventory.keys()) u += this._unrealizedPnL(ticker);
    return u;
  }

  getPaperStatus() {
    const now = Date.now();
    const active = [...this.activeQuotes.entries()].map(([ticker, q]) => ({
      ticker,
      bid: q.bid,
      ask: q.ask,
      bidSize: q.bidSize,
      askSize: q.askSize,
      bidRemaining: q.bidRemaining,
      askRemaining: q.askRemaining,
      pFair: q.pFair,
      inventory: this._inv(ticker).qty,
      closeTime: q.closeTime ?? this._inv(ticker).closeTime ?? null,
      updatedAt: q.updatedAt,
      mode: 'DRY_RUN',
    }));
    const realizedPnL = this._totalRealized();
    const unrealizedPnL = this._totalUnrealized();
    const storeStats = this.tradingStore?.paperFillStats?.('DRY_RUN') || { fills: 0, pnl: 0 };
    return {
      mode: this.dryRun ? 'DRY_RUN' : 'LIVE',
      activeQuotes: active,
      quoteCycles: this.metrics.quoteCycles,
      quotesPlaced: this.metrics.quotesPlaced,
      virtualFills: this.metrics.virtualFills || storeStats.fills,
      netInventory: this._netInventoryContracts({ now }),
      expiredPendingSettlement: this._expiredPendingCount(now),
      settledMarkets: this.settledMarkets,
      inventory: Object.fromEntries(
        [...this.inventory.entries()].map(([t, r]) => [t, {
          qty: r.qty,
          avgEntry: r.avgEntry,
          realizedPnL: r.realizedPnL,
          closeTime: r.closeTime ?? null,
          expired: Number.isFinite(r.closeTime) && r.closeTime <= now && r.qty > 0,
        }])
      ),
      paperCash: this.paperCash,
      realizedPnL,
      unrealizedPnL,
      totalPnL: realizedPnL + unrealizedPnL,
      // Back-compat alias (was phantom fair-value PnL)
      simulatedPnL: realizedPnL + unrealizedPnL,
    };
  }

  toxicCheck() {
    const binance = this.context.registry.get('binance-price-feed')?.getFeed();
    const sigma = binance?.getRecentVolatility?.(30) || 0.0003;
    const should = this.toxic.shouldCancel({ sigma });
    return { shouldCancel: should, jump: this.toxic.lastJump(), sigma };
  }

  isToxicCooldownActive(ticker = null, now = Date.now()) {
    if (now < this._toxicCooldownUntil) return true;
    if (ticker && (this._toxicCooldownByTicker.get(ticker) || 0) > now) return true;
    return false;
  }

  /**
   * Cancel on toxic jump with per-incident cooldown.
   * Suppresses duplicate cancels/logs while cooldown is active and quotes
   * are already flat. Logs only when quotes are actually cancelled or the
   * cooldown transitions clear → active.
   */
  async handleToxicCancel({ ticker = null } = {}) {
    const check = this.toxicCheck();
    if (!check.shouldCancel) {
      return { cancelled: false, shouldLog: false, reason: null, jump: check.jump };
    }

    const now = Date.now();
    const inCooldown = this.isToxicCooldownActive(ticker, now);
    const hadQuotes = ticker
      ? this.activeQuotes.has(ticker)
      : this.activeQuotes.size > 0;

    // Duplicate cancel during cooldown with nothing resting — full no-op
    if (inCooldown && !hadQuotes) {
      return {
        cancelled: false,
        suppressed: true,
        shouldLog: false,
        reason: 'toxic_flow',
        jump: check.jump,
        cooldownUntil: ticker
          ? (this._toxicCooldownByTicker.get(ticker) || this._toxicCooldownUntil)
          : this._toxicCooldownUntil,
      };
    }

    // Arm cooldown synchronously so concurrent toxic checks collapse into one incident
    const wasClear = !inCooldown;
    const until = now + this.toxicCancelCooldownMs;
    if (ticker) {
      this._toxicCooldownByTicker.set(ticker, until);
    } else {
      this._toxicCooldownUntil = until;
      this._toxicCooldownByTicker.clear();
    }

    let cancelledCount = 0;
    if (hadQuotes) {
      const result = await this.cancelQuotes(ticker);
      cancelledCount = result.cancelled || 0;
    }

    // Log once per incident: actual cancel, or clear→active transition
    const shouldLog = wasClear || cancelledCount > 0;
    if (shouldLog) this._maybeSummaryLog('toxic_cancel');

    return {
      cancelled: cancelledCount > 0 || wasClear,
      shouldLog,
      reason: 'toxic_flow',
      jump: check.jump,
      cooldownUntil: until,
      quotesCancelled: cancelledCount,
    };
  }

  async refreshAll() {
    if (!this.enabled) return { quoted: 0 };
    this.metrics.quoteCycles += 1;

    const now = Date.now();
    if (this.isToxicCooldownActive(null, now)) {
      return {
        quoted: 0,
        cancelled: true,
        reason: 'toxic_flow',
        cooldown: true,
        shouldLog: false,
        jump: this.toxic.lastJump(),
      };
    }

    const check = this.toxicCheck();
    if (check.shouldCancel) {
      const toxic = await this.handleToxicCancel();
      return {
        quoted: 0,
        cancelled: true,
        reason: 'toxic_flow',
        jump: check.jump,
        shouldLog: toxic.shouldLog,
        cooldownUntil: toxic.cooldownUntil,
      };
    }

    const risk = this.context.registry.get('risk-manager');
    const gate = risk.isTradingAllowed();
    if (!gate.allowed) {
      await this.cancelQuotes();
      return { quoted: 0, cancelled: true, reason: gate.reason, shouldLog: true };
    }

    const breakers = await risk.execute({ action: 'check-circuit-breakers' });
    if (breakers.success === false || breakers.ok === false) {
      await this.cancelQuotes();
      return { quoted: 0, cancelled: true, reason: breakers.reason || 'circuit_breaker' };
    }

    const state = this.context.registry.get('state-manager').botState;

    // Track closeTimes + settle/cancel expired paper positions every quote cycle
    for (const market of state.activeMarkets || []) {
      if (market?.ticker && market.closeTime) this._touchCloseTime(market.ticker, market.closeTime);
    }
    let paperSettle = null;
    if (this.dryRun) {
      paperSettle = await this.reconcilePaperSettlements({ now });
    }

    const activeTickers = new Set((state.activeMarkets || []).map((m) => m.ticker));
    for (const ticker of [...this.activeQuotes.keys()]) {
      const closeTime = this.activeQuotes.get(ticker)?.closeTime
        ?? this.inventory.get(ticker)?.closeTime;
      if (!activeTickers.has(ticker) || (Number.isFinite(closeTime) && closeTime <= now)) {
        await this.cancelQuotes(ticker);
      }
    }

    let quoted = 0;
    for (const market of state.activeMarkets) {
      const result = await this.quoteMarket({ ticker: market.ticker });
      if (result.quoted) quoted++;
    }
    this._maybeSummaryLog('refresh');
    return {
      quoted,
      quoteCycles: this.metrics.quoteCycles,
      paperSettle,
    };
  }

  /**
   * Advance market-event generation. Resting quotes placed at generation G
   * can only fill on events with generation > G.
   */
  _nextMarketEvent() {
    this._marketEventGeneration += 1;
    return this._marketEventGeneration;
  }

  _sideFillEligible(quote, side, eventGen) {
    if (!quote) return false;
    const restedAt = side === 'bid' ? quote.bidRestGeneration : quote.askRestGeneration;
    if (!Number.isFinite(restedAt)) return true; // legacy fixtures without generation
    return eventGen > restedAt;
  }

  _clampFillPrice(price) {
    const px = Number(price);
    if (!Number.isFinite(px)) return null;
    return Math.max(0.01, Math.min(0.99, roundTick(px, TICK)));
  }

  /**
   * Event-driven book update: check virtual fills against resting paper quotes.
   * Post-only: bid fills when live ask crosses <= bid; ask fills when live bid >= ask.
   * Never fills on the same market-event generation the quote was (re)posted.
   */
  onBookUpdate({ ticker, quotes }) {
    if (!this.dryRun || !ticker || !quotes) return { fills: 0 };
    const eventGen = this._nextMarketEvent();
    const q = this.activeQuotes.get(ticker);
    if (!q) return { fills: 0 };

    const fills = [];
    const yesAsk = quotes.yesAsk?.price;
    const yesBid = quotes.yesBid?.price;
    const askSize = Number(quotes.yesAsk?.quantity) || 0;
    const bidSize = Number(quotes.yesBid?.quantity) || 0;

    // Resting bid: fill when live best ask crosses through our bid (subsequent event only)
    if (
      this._sideFillEligible(q, 'bid', eventGen)
      && Number.isFinite(yesAsk) && Number.isFinite(q.bid) && yesAsk <= q.bid && q.bidRemaining > 0
    ) {
      const ahead = Math.max(0, q.bidQueue || 0);
      const available = Math.max(0, askSize - ahead * 0.1);
      const fillPx = this._clampFillPrice(q.bid);
      const room = this._buyRoom(ticker, fillPx);
      const fillSize = Math.min(q.bidRemaining, room, Math.max(0, Math.floor(available || 0)));
      if (fillPx != null && fillSize > 0 && (yesAsk < q.bid || available >= 1)) {
        const fill = this._recordVirtualFill({
          ticker,
          side: 'yes',
          action: 'buy',
          price: fillPx,
          size: fillSize,
          reason: 'bbo_cross_bid',
          quoteId: q.id,
          markMid: Number.isFinite(yesBid) && Number.isFinite(yesAsk)
            ? (yesBid + yesAsk) / 2
            : yesAsk,
        });
        if (fill) {
          fills.push(fill);
          q.bidRemaining -= fillSize;
          if (q.bidRemaining <= 0) {
            q.bidOrderId = null;
            q.bidCooldownUntil = Date.now() + this.fillCooldownMs;
          }
        }
      }
    }

    // Resting ask: fill when live best bid crosses through our ask (subsequent event only)
    if (
      this._sideFillEligible(q, 'ask', eventGen)
      && Number.isFinite(yesBid) && Number.isFinite(q.ask) && yesBid >= q.ask && q.askRemaining > 0
    ) {
      const ahead = Math.max(0, q.askQueue || 0);
      const available = Math.max(0, bidSize - ahead * 0.1);
      const fillPx = this._clampFillPrice(q.ask);
      const room = this._sellRoom(ticker);
      const fillSize = Math.min(q.askRemaining, room, Math.max(0, Math.floor(available || 0)));
      if (fillPx != null && fillSize > 0 && (yesBid > q.ask || available >= 1)) {
        const fill = this._recordVirtualFill({
          ticker,
          side: 'yes',
          action: 'sell',
          price: fillPx,
          size: fillSize,
          reason: 'bbo_cross_ask',
          quoteId: q.id,
          markMid: Number.isFinite(yesBid) && Number.isFinite(yesAsk)
            ? (yesBid + yesAsk) / 2
            : yesBid,
        });
        if (fill) {
          fills.push(fill);
          q.askRemaining -= fillSize;
          if (q.askRemaining <= 0) {
            q.askOrderId = null;
            q.askCooldownUntil = Date.now() + this.fillCooldownMs;
          }
        }
      }
    }

    this._persistQuoteAfterFill(q, fills.length);
    if (fills.length) this._maybeSummaryLog('virtual_fill');
    return { fills: fills.length, details: fills };
  }

  onTrade({ ticker, price, count, side }) {
    if (!this.dryRun || !ticker) return { fills: 0 };
    const eventGen = this._nextMarketEvent();
    const q = this.activeQuotes.get(ticker);
    if (!q) return { fills: 0 };
    const px = Number(price);
    const sz = Math.max(0, Math.floor(Number(count) || 0));
    if (!Number.isFinite(px) || sz <= 0) return { fills: 0 };

    const fills = [];
    if (this._sideFillEligible(q, 'bid', eventGen) && q.bidRemaining > 0 && px <= q.bid) {
      const fillPx = this._clampFillPrice(q.bid);
      const room = this._buyRoom(ticker, fillPx);
      const fillSize = Math.min(q.bidRemaining, room, sz);
      if (fillPx != null && fillSize > 0) {
        const fill = this._recordVirtualFill({
          ticker, side: 'yes', action: 'buy', price: fillPx, size: fillSize,
          reason: 'trade_cross_bid', quoteId: q.id, markMid: px,
        });
        if (fill) {
          fills.push(fill);
          q.bidRemaining -= fillSize;
          if (q.bidRemaining <= 0) {
            q.bidOrderId = null;
            q.bidCooldownUntil = Date.now() + this.fillCooldownMs;
          }
        }
      }
    }
    if (this._sideFillEligible(q, 'ask', eventGen) && q.askRemaining > 0 && px >= q.ask) {
      const fillPx = this._clampFillPrice(q.ask);
      const room = this._sellRoom(ticker);
      const fillSize = Math.min(q.askRemaining, room, sz);
      if (fillPx != null && fillSize > 0) {
        const fill = this._recordVirtualFill({
          ticker, side: 'yes', action: 'sell', price: fillPx, size: fillSize,
          reason: 'trade_cross_ask', quoteId: q.id, markMid: px,
        });
        if (fill) {
          fills.push(fill);
          q.askRemaining -= fillSize;
          if (q.askRemaining <= 0) {
            q.askOrderId = null;
            q.askCooldownUntil = Date.now() + this.fillCooldownMs;
          }
        }
      }
    }

    this._persistQuoteAfterFill(q, fills.length);
    if (fills.length) this._maybeSummaryLog('virtual_fill');
    return { fills: fills.length, details: fills };
  }

  _persistQuoteAfterFill(q, fillCount) {
    if (!q) return;
    if (q.bidRemaining <= 0 && q.askRemaining <= 0
      && (q.bidCooldownUntil || 0) <= Date.now()
      && (q.askCooldownUntil || 0) <= Date.now()) {
      // Keep the slot so quoteMarket can respect cooldowns / prices;
      // only delete when both sides are idle with no pending cooldown intent.
    }
    if (fillCount && this.tradingStore) {
      this.tradingStore.savePaperQuote({
        ...q,
        bidSize: q.bidRemaining,
        askSize: q.askRemaining,
        inventory: this._inv(q.ticker).qty,
        status: 'resting',
        mode: 'DRY_RUN',
      });
    }
  }

  /**
   * Apply average-cost inventory accounting. Returns fill record or null if rejected.
   */
  _recordVirtualFill({ ticker, side, action, price, size, reason, quoteId, markMid }) {
    const qty = Math.floor(Number(size) || 0);
    const px = Number(price);
    if (!Number.isFinite(px) || qty <= 0) return null;

    const inv = this._inv(ticker);
    let realizedDelta = 0;

    if (action === 'buy') {
      const room = this._buyRoom(ticker, px);
      const fillQty = Math.min(qty, room);
      if (fillQty <= 0) return null;
      const cost = fillQty * px;
      if (cost > this.paperCash + 1e-9) {
        const affordable = Math.floor(this.paperCash / Math.max(px, TICK));
        if (affordable <= 0) return null;
        return this._recordVirtualFill({
          ticker, side, action, price: px, size: Math.min(fillQty, affordable),
          reason, quoteId, markMid,
        });
      }
      const newQty = inv.qty + fillQty;
      inv.avgEntry = newQty > 0
        ? ((inv.avgEntry * inv.qty) + (px * fillQty)) / newQty
        : 0;
      inv.qty = newQty;
      this.paperCash -= cost;
      inv.cash -= cost;

      const fill = this._emitFill({
        ticker, side, action, price: px, size: fillQty, pnl: 0,
        realizedDelta: 0, quoteId, reason, markMid,
      });
      return fill;
    }

    if (action === 'sell') {
      const room = this._sellRoom(ticker);
      const fillQty = Math.min(qty, room);
      if (fillQty <= 0) return null;
      realizedDelta = (px - inv.avgEntry) * fillQty;
      inv.qty -= fillQty;
      if (inv.qty <= 0) {
        inv.qty = 0;
        inv.avgEntry = 0;
      }
      inv.realizedPnL += realizedDelta;
      this.metrics.realizedPnL += realizedDelta;
      this.paperCash += fillQty * px;
      inv.cash += fillQty * px;

      return this._emitFill({
        ticker, side, action, price: px, size: fillQty, pnl: realizedDelta,
        realizedDelta, quoteId, reason, markMid,
      });
    }

    return null;
  }

  _emitFill({ ticker, side, action, price, size, pnl, realizedDelta, quoteId, reason, markMid }) {
    this.metrics.virtualFills += 1;
    this.metrics.lastChangeAt = Date.now();
    this.metrics.pendingFillLogs += 1;

    const fill = {
      mode: 'DRY_RUN',
      ticker,
      side,
      action,
      price,
      size,
      pnl: realizedDelta ?? pnl ?? 0,
      quoteId,
      reason,
      markMid: markMid ?? null,
      inventoryAfter: this._inv(ticker).qty,
      filledAt: Date.now(),
    };
    if (this.tradingStore) this.tradingStore.recordPaperFill(fill);

    // Rate-limit individual fill chatter; fold counts into summary
    const now = Date.now();
    if (now - this.metrics.lastFillLogAt >= this.fillLogMs) {
      const n = this.metrics.pendingFillLogs;
      this.metrics.pendingFillLogs = 0;
      this.metrics.lastFillLogAt = now;
      const state = this.context.registry.get('state-manager')?.botState;
      if (state?.logTrade) {
        state.logTrade({
          type: 'PAPER_FILL',
          ticker,
          side,
          action,
          price: Math.round(price * 100),
          contracts: size,
          pnl: fill.pnl,
          reason,
          batch: n,
          dryRun: true,
        });
      }
    }
    return fill;
  }

  /**
   * Mark open inventory to a provided mid (or live mid) without realizing PnL.
   */
  markToMid({ ticker, mid } = {}) {
    const tickers = ticker ? [ticker] : [...this.inventory.keys()];
    const marks = {};
    let unrealizedPnL = 0;
    for (const t of tickers) {
      const m = Number.isFinite(mid) ? mid : this._markMid(t);
      const unrealized = this._unrealizedPnL(t, m);
      unrealizedPnL += unrealized;
      marks[t] = {
        mid: m,
        qty: this._inv(t).qty,
        unrealized,
      };
    }
    return { marks, unrealizedPnL };
  }

  /**
   * Settle paper inventory at expiry (0 or 1) against Kalshi result / BRTI outcome.
   */
  settlePaper({ ticker, settlementPrice, result = null }) {
    const settle = Number(settlementPrice);
    if (!ticker || !Number.isFinite(settle)) {
      return { settled: false, reason: 'bad_args' };
    }
    const inv = this._inv(ticker);
    if (inv.qty === 0) {
      this.activeQuotes.delete(ticker);
      if (this.tradingStore) {
        const qid = `paper-${ticker}`;
        try { this.tradingStore.removePaperQuote(qid); } catch (_) { /* ignore */ }
      }
      return { settled: true, pnl: 0, qty: 0 };
    }
    const pnl = (settle - inv.avgEntry) * inv.qty;
    inv.realizedPnL += pnl;
    this.metrics.realizedPnL += pnl;
    this.paperCash += settle * inv.qty;
    const qty = inv.qty;
    inv.qty = 0;
    inv.avgEntry = 0;
    this.activeQuotes.delete(ticker);
    if (this.tradingStore) {
      try { this.tradingStore.removePaperQuote(`paper-${ticker}`); } catch (_) { /* ignore */ }
    }
    const resultSide = result === 'yes' || result === 'no'
      ? result
      : (settle >= 0.5 ? 'yes' : 'no');
    const reason = resultSide === 'yes' ? 'expiry_settlement_yes' : 'expiry_settlement_no';
    if (this.tradingStore) {
      this.tradingStore.recordPaperFill({
        mode: 'DRY_RUN',
        ticker,
        side: 'yes',
        action: 'settle',
        price: settle,
        size: qty,
        pnl,
        reason,
        filledAt: Date.now(),
      });
    }
    this.settledMarkets += 1;
    this.metrics.lastChangeAt = Date.now();
    this._maybeSummaryLog('settlement');
    return { settled: true, pnl, qty, settlementPrice: settle, result: resultSide, reason };
  }

  /**
   * DRY_RUN reconciler: settle expired paper positions via Kalshi V2 market
   * status/result, clear stale quotes, and free the global inventory cap.
   */
  async reconcilePaperSettlements({ now = Date.now() } = {}) {
    if (!this.dryRun) return { checked: 0, settled: 0, pending: 0 };

    const state = this.context?.registry?.get?.('state-manager')?.botState;
    for (const market of state?.activeMarkets || []) {
      if (market?.ticker && market.closeTime) this._touchCloseTime(market.ticker, market.closeTime);
    }

    // Cancel quotes on expired markets immediately (do not wait for finalized)
    for (const [ticker, q] of [...this.activeQuotes.entries()]) {
      const closeTime = q.closeTime ?? this.inventory.get(ticker)?.closeTime;
      if (Number.isFinite(closeTime) && closeTime <= now) {
        await this.cancelQuotes(ticker);
      }
    }

    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const client = kalshi?.getClient?.();
    const results = [];
    let settled = 0;

    for (const [ticker, inv] of [...this.inventory.entries()]) {
      if (!(inv.qty > 0)) continue;
      const closeTime = inv.closeTime;
      const expired = Number.isFinite(closeTime) && closeTime <= now;
      if (!expired) continue;

      if (!client?.fetchMarket) {
        results.push({ ticker, settled: false, reason: 'no_client' });
        continue;
      }

      try {
        const market = await client.fetchMarket(ticker);
        const status = String(market?.status || '').toLowerCase();
        const result = String(market?.result || '').toLowerCase();
        const done = result === 'yes' || result === 'no'
          || status === 'finalized'
          || status === 'settled';
        if (!done || (result !== 'yes' && result !== 'no')) {
          results.push({
            ticker,
            settled: false,
            reason: 'not_settled_yet',
            status: market?.status ?? null,
            result: market?.result ?? null,
          });
          continue;
        }
        const settlementPrice = result === 'yes' ? 1 : 0;
        const out = this.settlePaper({ ticker, settlementPrice, result });
        if (out.settled && out.qty > 0) settled += 1;
        results.push({ ticker, ...out });
      } catch (err) {
        results.push({ ticker, settled: false, reason: err.message });
      }
    }

    return {
      checked: results.length,
      settled,
      pending: this._expiredPendingCount(now),
      results,
    };
  }

  /**
   * DRY_RUN pre-close flatten: taker exit at bestBid minus estimated fee.
   */
  async _flattenPaperInventory(ticker, { bestBid, reason = 'pre_close_flatten' } = {}) {
    const inv = this._inv(ticker);
    if (!(inv.qty > 0)) {
      await this.cancelQuotes(ticker);
      return { flattened: true, qty: 0, reason: 'already_flat' };
    }
    const px = Number(bestBid);
    if (!Number.isFinite(px) || px < 0.01) {
      return { flattened: false, qty: inv.qty, reason: 'no_bid' };
    }
    const qty = inv.qty;
    const feeRate = this.context?.config?.KALSHI_TAKER_FEE_RATE ?? 0.07;
    const fee = estimateTakerFeeDollars(px, qty, feeRate, 1);
    const feeSafe = Number.isFinite(fee) ? fee : 0;
    const realizedDelta = (px - inv.avgEntry) * qty - feeSafe;
    inv.realizedPnL += realizedDelta;
    this.metrics.realizedPnL += realizedDelta;
    this.paperCash += qty * px - feeSafe;
    inv.cash += qty * px - feeSafe;
    inv.qty = 0;
    inv.avgEntry = 0;
    this.metrics.virtualFills += 1;
    this.metrics.lastChangeAt = Date.now();
    await this.cancelQuotes(ticker);
    if (this.tradingStore) {
      this.tradingStore.recordPaperFill({
        mode: 'DRY_RUN',
        ticker,
        side: 'yes',
        action: 'sell',
        price: px,
        size: qty,
        pnl: realizedDelta,
        reason,
        filledAt: Date.now(),
      });
    }
    this._maybeSummaryLog('pre_close_flatten');
    return {
      flattened: true,
      qty,
      price: px,
      fee: feeSafe,
      pnl: realizedDelta,
      reason,
    };
  }

  /**
   * Periodic summary only — never bypass the minimum interval.
   */
  _maybeSummaryLog(reason) {
    const now = Date.now();
    if (now - this.metrics.lastSummaryAt < this.summaryLogMs) return;
    // Skip quiet periods after the first summary unless something changed recently
    if (
      this.metrics.lastSummaryAt > 0
      && now - this.metrics.lastChangeAt > this.summaryLogMs * 2
      && reason === 'refresh'
    ) {
      return;
    }
    this.metrics.lastSummaryAt = now;
    const status = this.getPaperStatus();
    const pending = this.metrics.pendingFillLogs;
    this.metrics.pendingFillLogs = 0;
    console.log(
      `[MakerQuoter] DRY_RUN summary (${reason}): cycles=${status.quoteCycles} ` +
      `active=${status.activeQuotes.length} fills=${status.virtualFills}` +
      (pending ? ` (+${pending} since last log)` : '') +
      ` inv=${status.netInventory}` +
      ` realized=$${Number(status.realizedPnL).toFixed(4)}` +
      ` unrealized=$${Number(status.unrealizedPnL).toFixed(4)}` +
      ` total=$${Number(status.totalPnL).toFixed(4)}`
    );
  }

  _liveInventory(ticker, state) {
    // Prefer paper inventory in DRY_RUN; fall back to open positions for LIVE
    if (this.dryRun) return this._inv(ticker).qty;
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
    const now = Date.now();
    if (this.isToxicCooldownActive(ticker, now)) {
      return { quoted: false, reason: 'toxic_cooldown' };
    }

    const orderExecutor = this.context.registry.get('order-executor');
    this.dryRun = !orderExecutor?.canSubmitLive?.();

    const state = this.context.registry.get('state-manager').botState;
    const market = state.activeMarkets.find((m) => m.ticker === ticker);
    if (!market) return { quoted: false, reason: 'no_market' };

    this._touchCloseTime(ticker, market.closeTime);

    const timeRemainingMs = market.closeTime - now;
    const secondsUntilClose = timeRemainingMs / 1000;
    const noNewSecs = this.noNewInventorySecs;
    const flattenSecs = this.flattenSecs;

    const kalshi = this.context.registry.get('kalshi-market-data');
    const bookQuotes = kalshi.getWs?.()?.getQuotes?.(ticker);
    const bestBid = bookQuotes?.yesBid?.price ?? market.yesBid;
    const bestAsk = bookQuotes?.yesAsk?.price ?? market.yesAsk;
    const inventory = this._liveInventory(ticker, state);

    // Flatten window: actively exit remaining inventory (DRY_RUN taker at bestBid)
    if (secondsUntilClose <= flattenSecs) {
      if (inventory > 0) {
        if (this.dryRun && this.flattenAllowTaker) {
          const flat = await this._flattenPaperInventory(ticker, { bestBid });
          return {
            quoted: false,
            reason: 'pre_close_flatten',
            ...flat,
          };
        }
        // Live / taker-disabled: fall through to aggressive ask-only unwind below
      } else {
        await this.cancelQuotes(ticker);
        return { quoted: false, reason: 'pre_close_flat' };
      }
    }

    // No-new-inventory window: stop YES bids; ask-only when holding
    if (secondsUntilClose <= noNewSecs && inventory <= 0) {
      await this.cancelQuotes(ticker);
      return { quoted: false, reason: 'pre_close_no_inventory' };
    }

    const askOnly = secondsUntilClose <= noNewSecs && inventory > 0;

    const floorStrike = state.marketOpenPrices[ticker] || market.floorStrike;
    const spot = state.btcPrice?.coinbase || state.btcPrice?.binance;
    if (!floorStrike || !spot) return { quoted: false, reason: 'missing_spot_or_strike' };

    const kalshiMid = Number.isFinite(bestBid) && Number.isFinite(bestAsk)
      ? (bestBid + bestAsk) / 2
      : (Number.isFinite(bestBid) ? bestBid : (Number.isFinite(bestAsk) ? bestAsk : null));

    const polySkill = this.context.registry.get('polymarket-price-feed');
    const polyStatus = polySkill?.getArbStatus?.(market.closeTime, kalshiMid, floorStrike)
      || polySkill?.getStatus?.()
      || null;
    const polymarketLeadLag = Number.isFinite(polyStatus?.leadLagDelta)
      ? polyStatus.leadLagDelta
      : null;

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
      observed,
      { kalshiMid, polymarketLeadLag }
    );

    const tau = effectiveTau(timeRemainingMs / 1000, { observedPrints: observed }) / 900;
    const sigmaP = Math.max(0.02, Math.min(0.5, fair.remainingSigma * 10 || 0.05));
    const tick = market.priceLevelStructure === 'tapered_deci_cent' ? 0.01 : 0.01;

    const rawQuotes = quotePrices({
      pFair: fair.probUp,
      inventory,
      // Boost inventory skew in the pre-close ask-only window
      gamma: askOnly ? this.gamma * (1 + Math.min(3, (noNewSecs - secondsUntilClose) / Math.max(1, noNewSecs))) : this.gamma,
      sigmaP,
      tau: Math.max(tau, askOnly ? 0.05 : 0.01),
      delta: this.delta,
      tick,
    });

    if (askOnly) {
      // Progressively tighten ask toward bestBid + tick (still post_only)
      const span = Math.max(1, noNewSecs - flattenSecs);
      const urgency = Math.min(1, Math.max(0, (noNewSecs - secondsUntilClose) / span));
      const floorAsk = Number.isFinite(bestBid) ? bestBid + tick : tick;
      if (Number.isFinite(rawQuotes.ask)) {
        rawQuotes.ask = roundTick(rawQuotes.ask * (1 - urgency) + floorAsk * urgency, tick);
      } else {
        rawQuotes.ask = roundTick(floorAsk, tick);
      }
      rawQuotes.bid = null;
    }

    // Strict post_only: never cross the live Kalshi BBO (live + DRY_RUN)
    const clamped = clampPostOnlyQuotes({
      bid: askOnly ? null : rawQuotes.bid,
      ask: rawQuotes.ask,
      bestBid,
      bestAsk,
      tick,
    });
    if (clamped.bid == null && clamped.ask == null) {
      await this.cancelQuotes(ticker);
      return {
        quoted: false,
        reason: clamped.reason || 'post_only_reject',
        bestBid,
        bestAsk,
        fair: fair.probUp,
      };
    }

    const quotes = {
      ...rawQuotes,
      bid: clamped.bid,
      ask: clamped.ask,
      bidRejected: clamped.bidRejected,
      askRejected: clamped.askRejected,
      postOnlyReason: clamped.reason,
    };

    const existing = this.activeQuotes.get(ticker);
    // Entering ask-only: clear any resting bid before treating quotes as unchanged
    if (this.dryRun && existing && askOnly && (existing.bid != null || existing.bidRemaining > 0)) {
      existing.bid = null;
      existing.bidRemaining = 0;
      existing.bidSize = 0;
      existing.bidOrderId = null;
      existing.askOnly = true;
      existing.closeTime = market.closeTime;
      if (this.tradingStore) this.tradingStore.savePaperQuote({ ...existing, mode: 'DRY_RUN' });
    }
    const bidUnchanged = existing
      && ((quotes.bid == null && existing.bid == null)
        || (quotes.bid != null && ticksEqual(existing.bid, quotes.bid, tick)));
    const askUnchanged = existing
      && ((quotes.ask == null && existing.ask == null)
        || (quotes.ask != null && ticksEqual(existing.ask, quotes.ask, tick)));

    // Persist resting quotes across cycles when target prices haven't moved a tick
    if (this.dryRun && existing && bidUnchanged && askUnchanged) {
      existing.pFair = fair.probUp;
      existing.inventory = inventory;
      existing.closeTime = market.closeTime;
      existing.askOnly = Boolean(askOnly);
      existing.quoteCycle = this.metrics.quoteCycles;
      // Replenish a fully-filled side only after cooldown + inventory room
      if (quotes.bid != null && !askOnly) this._maybeReplenishSide(existing, 'bid', quotes.bid, tick);
      if (quotes.ask != null) this._maybeReplenishSide(existing, 'ask', quotes.ask, tick);
      return { quoted: true, unchanged: true, dryRun: true, quotes, askOnly: Boolean(askOnly) };
    }

    // Price moved ≥1 tick on at least one side — cancel/repost only moved sides in paper
    if (this.dryRun && existing) {
      let changed = false;
      if (!bidUnchanged) {
        if (quotes.bid == null) {
          existing.bidRemaining = 0;
          existing.bidSize = 0;
          existing.bidOrderId = null;
          existing.bid = null;
        } else {
          this._repostSide(existing, 'bid', quotes.bid, bookQuotes);
        }
        changed = true;
      }
      if (!askUnchanged) {
        if (quotes.ask == null) {
          existing.askRemaining = 0;
          existing.askSize = 0;
          existing.askOrderId = null;
          existing.ask = null;
        } else {
          this._repostSide(existing, 'ask', quotes.ask, bookQuotes);
        }
        changed = true;
      }
      existing.pFair = fair.probUp;
      existing.inventory = inventory;
      existing.closeTime = market.closeTime;
      existing.askOnly = Boolean(askOnly);
      existing.updatedAt = Date.now();
      existing.quoteCycle = this.metrics.quoteCycles;
      if (changed) {
        this.metrics.quotesPlaced += 1;
        this.metrics.lastChangeAt = Date.now();
        if (this.tradingStore) this.tradingStore.savePaperQuote({ ...existing, mode: 'DRY_RUN' });
      }
      this._maybeSummaryLog('quote_amend');
      return {
        quoted: true,
        amended: true,
        dryRun: true,
        quotes,
        fair: fair.probUp,
        inventory,
        askOnly: Boolean(askOnly),
      };
    }

    // Fresh quote (LIVE always cancels+replaces; paper first rest)
    if (!this.dryRun) await this.cancelQuotes(ticker);

    const liveBid = quotes.bid;
    const liveAsk = quotes.ask;
    const bidSize = liveBid != null
      ? Math.min(
        this._maxContractsForPrice(liveBid),
        this._buyRoom(ticker, liveBid) || this._maxContractsForPrice(liveBid)
      )
      : 0;
    const askSize = liveAsk != null
      ? Math.min(
        this._maxContractsForPrice(liveAsk),
        Math.max(1, this._sellRoom(ticker))
      )
      : 0;
    // For initial paper ask with zero inventory, rest size 0 (no phantom short)
    const paperAskSize = this.dryRun
      ? (liveAsk != null ? this._sellRoom(ticker) : 0)
      : askSize;
    const paperBidSize = this.dryRun
      ? (liveBid != null
        ? Math.min(this._maxContractsForPrice(liveBid), Math.max(0, this._buyRoom(ticker, liveBid)))
        : 0)
      : bidSize;

    if (this.dryRun && paperBidSize <= 0 && paperAskSize <= 0) {
      return { quoted: false, reason: 'no_inventory_room' };
    }
    if (!this.dryRun && bidSize <= 0 && askSize <= 0) {
      return { quoted: false, reason: 'post_only_no_size' };
    }

    const client = kalshi.getClient();
    const size = this.dryRun ? Math.max(paperBidSize, paperAskSize, 1) : Math.max(1, bidSize, askSize);
    const restGen = this._marketEventGeneration;

    const bidIntent = liveBid != null ? buildCreateOrderV2({
      ticker,
      outcomeSide: 'yes',
      action: 'buy',
      priceDecimal: liveBid,
      count: this.dryRun ? Math.max(1, paperBidSize) : Math.max(1, bidSize || size),
      clientOrderId: `maker-bid-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    }) : null;
    const askIntent = liveAsk != null ? buildCreateOrderV2({
      ticker,
      outcomeSide: 'yes',
      action: 'sell',
      priceDecimal: liveAsk,
      count: this.dryRun ? Math.max(1, paperAskSize || 1) : Math.max(1, askSize || size),
      clientOrderId: `maker-ask-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    }) : null;

    let bidOrder = null;
    let askOrder = null;
    try {
      if (orderExecutor.canSubmitLive()) {
        if (bidIntent && bidSize > 0) bidOrder = await client.placeOrder(bidIntent);
        if (askIntent && askSize > 0) askOrder = await client.placeOrder(askIntent);
      } else {
        bidOrder = paperBidSize > 0 && bidIntent
          ? { orderId: `dry-${bidIntent.client_order_id}`, status: 'resting' }
          : { orderId: null, status: 'skipped' };
        askOrder = paperAskSize > 0 && askIntent
          ? { orderId: `dry-${askIntent.client_order_id}`, status: 'resting' }
          : { orderId: null, status: 'skipped' };
      }

      const quoteId = `paper-${ticker}`;
      const quoteState = {
        id: quoteId,
        ticker,
        closeTime: market.closeTime,
        bidOrderId: bidOrder?.orderId || bidOrder?.order_id || null,
        askOrderId: askOrder?.orderId || askOrder?.order_id || null,
        bid: liveBid,
        ask: liveAsk,
        bidSize: this.dryRun ? paperBidSize : (bidSize || 0),
        askSize: this.dryRun ? paperAskSize : (askSize || 0),
        bidRemaining: this.dryRun ? paperBidSize : (bidSize || 0),
        askRemaining: this.dryRun ? paperAskSize : (askSize || 0),
        bidQueue: bookQuotes?.yesBid?.quantity || 0,
        askQueue: bookQuotes?.yesAsk?.quantity || 0,
        bidRestingAt: paperBidSize > 0 || bidSize > 0 ? Date.now() : null,
        askRestingAt: paperAskSize > 0 || askSize > 0 ? Date.now() : null,
        bidRestGeneration: restGen,
        askRestGeneration: restGen,
        bidCooldownUntil: 0,
        askCooldownUntil: 0,
        pFair: fair.probUp,
        inventory,
        updatedAt: Date.now(),
        quoteCycle: this.metrics.quoteCycles,
        mode: 'DRY_RUN',
        status: 'resting',
        askOnly: Boolean(askOnly),
      };
      this.activeQuotes.set(ticker, quoteState);
      this.metrics.quotesPlaced += 1;
      this.metrics.lastChangeAt = Date.now();

      if (this.dryRun && this.tradingStore) {
        this.tradingStore.savePaperQuote(quoteState);
        if (quoteState.bidOrderId && bidIntent) {
          this.tradingStore.saveOrder({
            orderId: quoteState.bidOrderId,
            clientOrderId: bidIntent.client_order_id,
            ticker,
            side: 'yes',
            action: 'buy',
            priceDecimal: liveBid,
            contracts: paperBidSize,
            status: 'resting',
            postOnly: true,
            mode: 'DRY_RUN',
            signalType: 'maker_bid',
            closeTime: market.closeTime,
          });
        }
        if (quoteState.askOrderId && askIntent) {
          this.tradingStore.saveOrder({
            orderId: quoteState.askOrderId,
            clientOrderId: askIntent.client_order_id,
            ticker,
            side: 'yes',
            action: 'sell',
            priceDecimal: liveAsk,
            contracts: paperAskSize,
            status: 'resting',
            postOnly: true,
            mode: 'DRY_RUN',
            signalType: 'maker_ask',
            closeTime: market.closeTime,
          });
        }
      }

      this._maybeSummaryLog('quote');
      return {
        quoted: true,
        dryRun: this.dryRun,
        quotes,
        fair: fair.probUp,
        inventory,
        askOnly: Boolean(askOnly),
      };
    } catch (err) {
      await this.cancelQuotes(ticker);
      return { quoted: false, error: err.message };
    }
  }

  _maybeReplenishSide(quote, side, price, tick) {
    const isBid = side === 'bid';
    const remainingKey = isBid ? 'bidRemaining' : 'askRemaining';
    const cooldownKey = isBid ? 'bidCooldownUntil' : 'askCooldownUntil';
    if (quote[remainingKey] > 0) return false;
    if ((quote[cooldownKey] || 0) > Date.now()) return false;
    if (!Number.isFinite(price)) return false;
    const room = isBid ? this._buyRoom(quote.ticker, price) : this._sellRoom(quote.ticker);
    if (room <= 0) return false;
    this._repostSide(quote, side, price, null);
    return true;
  }

  _repostSide(quote, side, price, bookQuotes) {
    const isBid = side === 'bid';
    if (!Number.isFinite(price)) return;
    const room = isBid
      ? this._buyRoom(quote.ticker, price)
      : this._sellRoom(quote.ticker);
    const size = Math.min(this._maxContractsForPrice(price), room);
    const restGen = this._marketEventGeneration;
    if (isBid) {
      quote.bid = price;
      quote.bidSize = size;
      quote.bidRemaining = size;
      quote.bidQueue = bookQuotes?.yesBid?.quantity || quote.bidQueue || 0;
      quote.bidRestingAt = size > 0 ? Date.now() : null;
      quote.bidRestGeneration = restGen;
      quote.bidCooldownUntil = 0;
      quote.bidOrderId = size > 0 ? `dry-maker-bid-${Date.now()}` : null;
    } else {
      quote.ask = price;
      quote.askSize = size;
      quote.askRemaining = size;
      quote.askQueue = bookQuotes?.yesAsk?.quantity || quote.askQueue || 0;
      quote.askRestingAt = size > 0 ? Date.now() : null;
      quote.askRestGeneration = restGen;
      quote.askCooldownUntil = 0;
      quote.askOrderId = size > 0 ? `dry-maker-ask-${Date.now()}` : null;
    }
  }

  async cancelQuotes(ticker) {
    const orderExecutor = this.context.registry.get('order-executor');
    const client = this.context.registry.get('kalshi-market-data').getClient();
    const tickers = ticker ? [ticker] : [...this.activeQuotes.keys()];
    let cancelled = 0;

    // No-op when there is nothing resting (avoids duplicate cancel spam)
    if (tickers.length === 0) return { cancelled: 0, noop: true };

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
module.exports.ticksEqual = ticksEqual;
module.exports.roundTick = roundTick;
module.exports.clampPostOnlyQuotes = clampPostOnlyQuotes;
