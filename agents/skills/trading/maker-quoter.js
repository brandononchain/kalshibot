/**
 * MakerQuoter — post_only Avellaneda-Stoikov quoting with toxic-flow cancel.
 * In DRY_RUN, paper quotes + virtual fills are persisted to SQLite with:
 *   - resting quote persistence across cycles (no remainingSize reset)
 *   - signed YES inventory via YES bid + NO bid (two-sided when flat)
 *   - strict inventory / MAX_POSITION_SIZE / MAX_NET_INVENTORY enforcement
 *   - average-cost realized + mark-to-mid unrealized PnL
 *   - directional toxic-flow shield + anti-panic exit guard
 */

const BaseSkill = require('../../core/base-skill');
const { quotePrices, clampPostOnlyQuotes } = require('../../../lib/avellaneda-stoikov');
const { ToxicFlowGuard } = require('../../../lib/toxic-flow');
const {
  buildCreateOrderV2,
  normalizeWsTrade,
  extractFillCount,
} = require('../../../lib/kalshi-v2');
const { effectiveTau, shrinkFairToKalshiMid } = require('../../../lib/brti-settlement');
const {
  estimateTakerFeeDollars,
  estimateMakerFeeDollars,
} = require('../../../lib/kalshi-economics');
const { executableQuotes } = require('../../../lib/kalshi-orderbook');
const {
  parseFillModel,
  parseCancelAheadFraction,
  syncQueueAfterBookSize,
  levelSizeAtPrice,
  consumeTradeAgainstQueue,
  consumeBboCross,
  isLatencyEligible,
  tradeCrossReason,
  bboCrossReason,
  restSideState,
  pricesEqual,
  DEFAULT_ORDER_ACK_LATENCY_MS,
  DEFAULT_CANCEL_ACK_LATENCY_MS,
  DEFAULT_CANCEL_AHEAD_FRACTION,
  DEFAULT_MAKER_FEE_MULTIPLIER,
} = require('../../../lib/paper-fill-sim');
const {
  BookMidTracker,
  evaluateAdverseSelection,
  applyAdverseSelectionToQuotes,
  parseEnabled: parseFeatureEnabled,
  DEFAULT_MOMENTUM_FILTER_BPS,
  DEFAULT_MID_DRIFT,
  DEFAULT_STRIKE_PCT,
  DEFAULT_WIDEN_TICKS,
  DEFAULT_MIN_SEC,
} = require('../../../lib/momentum-filter');
const {
  adaptiveQuoteParams,
  DEFAULT_MIN_HALF: DEFAULT_REGIME_MIN_HALF,
  DEFAULT_MAX_HALF: DEFAULT_REGIME_MAX_HALF,
  DEFAULT_MIN_MAX_INV: DEFAULT_REGIME_MIN_MAX_INV,
  DEFAULT_VOL_REF_BPS: DEFAULT_REGIME_VOL_REF_BPS,
  DEFAULT_MOM_REF_BPS: DEFAULT_REGIME_MOM_REF_BPS,
} = require('../../../lib/regime-adaptive');
const {
  DailyLossGuard,
  nextRiskDayStartMs,
  DEFAULT_TZ: DEFAULT_DAILY_RISK_TZ,
} = require('../../../lib/daily-loss-guard');
const {
  isLiveKillActive,
  liveExposureUsd,
  signedContractsFromPositions,
} = require('../../../lib/live-maker-safety');
const {
  DEFAULTS: LIVE_RATE_DEFAULTS,
  numConfig: liveNumConfig,
} = require('../../../lib/live-rate-limit');
const {
  effectiveMaxPositionSize,
  positionIncreasingRoom,
  restingSameDirectionQty,
} = require('../../../lib/live-position-cap');
const {
  LiveOrderSideRegistry,
  bookSideFromIntent,
} = require('../../../lib/live-order-side-registry');
const {
  ExposureHoldRegistry,
  assertWorstCaseWithinCap,
  sameSideExposureRemaining,
} = require('../../../lib/live-worst-case-cap');
const {
  isBookEventStale,
  isBookSilenceStale,
  assertFillNotBetterThanTouch,
  quoteTouchDistance,
  DEFAULT_QUOTE_TOUCH_MAX_CENTS,
} = require('../../../lib/paper-fill-guards');

const TICK = 0.01;
const DEFAULT_SUMMARY_LOG_MS = 30000;
const DEFAULT_FILL_COOLDOWN_MS = 2500;
const DEFAULT_FILL_LOG_MS = 5000;
const DEFAULT_TOXIC_CANCEL_COOLDOWN_MS = 2000;
/** Alias: NEW_ENTRY_CUTOFF_SEC — no new opening entries inside this window */
const DEFAULT_NO_NEW_INVENTORY_SECS = 180;
/** Alias: PRE_CLOSE_FLATTEN_SEC — taker flatten inside this window */
const DEFAULT_FLATTEN_SECS = 90;
const DEFAULT_BASE_HALF_SPREAD = 0.025;
const DEFAULT_MAX_HALF_SPREAD = 0.06;
const DEFAULT_TOXIC_MOMENTUM_BPS = 6;
const DEFAULT_TOXIC_POLY_DELTA = 0.08;
const DEFAULT_TOXIC_MOMENTUM_MS = 4000;
const DEFAULT_EXIT_PROTECT_SECS = 20;
const DEFAULT_EXIT_PROTECT_MIN_EDGE = 0.01;
/** Exit-protect stop (dollars): allow dump when fair moves this far against entry */
const DEFAULT_STOP_LOSS_CENTS = 0.08;
/**
 * Active inventory stop-loss in cents (e.g. 8 → $0.08/contract). 0 disables (default).
 * Distinct from STOP_LOSS_CENTS (exit-protect fair-move threshold).
 */
const DEFAULT_INVENTORY_STOP_LOSS_CENTS = 0;
const DEFAULT_STOP_LOSS_COOLDOWN_MS = 30000;
const DEFAULT_VOL_SCALE_REF_BPS = 8;
const DEFAULT_BOOK_MID_WEIGHT = 0.65;
const DEFAULT_MAX_FAIR_MID_DEV = 0.06;
const DEFAULT_POLY_LEAD_WEIGHT = 0;
const DEFAULT_MAX_POLY_LEAD_LAG = 0.03;
const DEFAULT_SLOT_DURATION_MS = 900_000;
/** Cents of reservation shift per contract of signed YES inventory (0 → pure AS_GAMMA). */
const DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT = 0;
/** Cap on absolute inventory skew in cents. */
const DEFAULT_MAX_INVENTORY_SKEW_CENTS = 5;
/** Seconds-to-close when one-sided exit urgency ramp begins. */
const DEFAULT_EXIT_URGENCY_START_SEC = 180;
/**
 * Seconds-to-close at which opening max-position begins linear ramp-down to 0
 * at flatten. 0 disables (PR #23 behaviour).
 */
const DEFAULT_INVENTORY_RAMP_DOWN_SEC = 0;
/** Reject quoting when live book spread exceeds this (dollars). */
const DEFAULT_MAX_QUOTE_BOOK_SPREAD = 0.25;
/** Cancel resting quotes after book silence of this many ms (0 disables). */
const DEFAULT_STALE_BOOK_GAP_MS = 2000;
/**
 * Cancel/reprice live quotes more than this many cents from the touch
 * (always; especially inside EXIT_URGENCY_START_SEC).
 */
const DEFAULT_QUOTE_TOUCH_MAX_CENTS_CFG = DEFAULT_QUOTE_TOUCH_MAX_CENTS;
const MIN_TAPERED_PRICE = 0.001;
const MAX_TAPERED_PRICE = 0.999;

/**
 * Require a real two-sided book before posting any quote.
 * Rejects missing/zero/$0.00 stubs, crossed books, and overly wide spreads.
 */
function isValidQuoteBook(bestBid, bestAsk, maxSpread = DEFAULT_MAX_QUOTE_BOOK_SPREAD) {
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk)) return false;
  if (!(bestBid > 0) || !(bestAsk > 0)) return false;
  if (!(bestBid < bestAsk)) return false;
  const cap = Number.isFinite(maxSpread) ? maxSpread : DEFAULT_MAX_QUOTE_BOOK_SPREAD;
  if (cap > 0 && (bestAsk - bestBid) > cap + 1e-12) return false;
  return true;
}

function roundTick(px, tick = TICK) {
  return Math.round(Number(px) / tick) * tick;
}

/** tapered_deci_cent: 0.001 wings, 0.01 in [0.10, 0.90] */
function tickForPrice(price, structure = 'tapered_deci_cent') {
  if (structure === 'tapered_deci_cent') {
    const p = Number(price);
    if (Number.isFinite(p) && (p < 0.10 || p > 0.90)) return 0.001;
    return 0.01;
  }
  return 0.01;
}

function priceBounds(structure = 'tapered_deci_cent') {
  if (structure === 'tapered_deci_cent') {
    return { minPrice: MIN_TAPERED_PRICE, maxPrice: MAX_TAPERED_PRICE };
  }
  return { minPrice: 0.01, maxPrice: 0.99 };
}

function roundMarketTick(price, structure = 'tapered_deci_cent') {
  const tick = tickForPrice(price, structure);
  return roundTick(price, tick);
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
    this.delta = DEFAULT_BASE_HALF_SPREAD;
    this.baseHalfSpread = DEFAULT_BASE_HALF_SPREAD;
    this.maxHalfSpread = DEFAULT_MAX_HALF_SPREAD;
    this.toxic = new ToxicFlowGuard({
      sigmaThreshold: 2.5,
      momentumLookbackMs: DEFAULT_TOXIC_MOMENTUM_MS,
    });
    this.activeQuotes = new Map(); // ticker -> quote state
    // qty is signed YES inventory in [-maxPosition, +maxPosition];
    // avgEntry is always YES-equivalent probability in [0.001, 0.999].
    this.inventory = new Map(); // ticker -> { qty, avgEntry, realizedPnL, cash, closeTime, openedAt }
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
    this.toxicMomentumBps = DEFAULT_TOXIC_MOMENTUM_BPS;
    this.toxicPolyDelta = DEFAULT_TOXIC_POLY_DELTA;
    this.toxicMomentumMs = DEFAULT_TOXIC_MOMENTUM_MS;
    this.exitProtectSecs = DEFAULT_EXIT_PROTECT_SECS;
    this.exitProtectMinEdge = DEFAULT_EXIT_PROTECT_MIN_EDGE;
    this.stopLossCents = DEFAULT_STOP_LOSS_CENTS;
    this.inventoryStopLossCents = DEFAULT_INVENTORY_STOP_LOSS_CENTS;
    this.stopLossCooldownMs = DEFAULT_STOP_LOSS_COOLDOWN_MS;
    this.volScaleRefBps = DEFAULT_VOL_SCALE_REF_BPS;
    this.bookMidWeight = DEFAULT_BOOK_MID_WEIGHT;
    this.maxFairMidDev = DEFAULT_MAX_FAIR_MID_DEV;
    this.polyLeadWeight = DEFAULT_POLY_LEAD_WEIGHT;
    this.maxPolyLeadLag = DEFAULT_MAX_POLY_LEAD_LAG;
    this.inventorySkewCentsPerContract = DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT;
    this.maxInventorySkewCents = DEFAULT_MAX_INVENTORY_SKEW_CENTS;
    this.exitUrgencyStartSec = DEFAULT_EXIT_URGENCY_START_SEC;
    this.inventoryRampDownSec = DEFAULT_INVENTORY_RAMP_DOWN_SEC;
    this.maxQuoteBookSpread = DEFAULT_MAX_QUOTE_BOOK_SPREAD;
    this.staleBookGapMs = DEFAULT_STALE_BOOK_GAP_MS;
    this.quoteTouchMaxCents = DEFAULT_QUOTE_TOUCH_MAX_CENTS_CFG;
    /**
     * Paper fill model: 'realistic' (queue + latency + maker fees) or
     * 'optimistic' (legacy immediate at-price fills, no queue/latency).
     */
    this.paperFillModel = 'realistic';
    this.orderAckLatencyMs = DEFAULT_ORDER_ACK_LATENCY_MS;
    this.cancelAckLatencyMs = DEFAULT_CANCEL_ACK_LATENCY_MS;
    this.cancelAheadFraction = DEFAULT_CANCEL_AHEAD_FRACTION;
    /** KXBTC15M schedule default M_maker=0; override via KALSHI_MAKER_FEE_MULTIPLIER */
    this.makerFeeMultiplier = DEFAULT_MAKER_FEE_MULTIPLIER;
    /** @type {Map<string, number>} Per-ticker last book-update ts (ms) */
    this._lastBookTs = new Map();
    /** When true, MasterAgent owns reprice→fill ordering (kalshi-md skips fill). */
    this._bookEventOwnedByMaster = false;
    /** PR #20 long-only bid-only-when-flat mode for A/B replay */
    this.legacyLongOnly = false;
    /**
     * When true (default), flat inventory posts YES bid + NO bid (short YES).
     * Decoupled from legacyLongOnly so the toxic shield can stay active with
     * YES-only flat quoting via TWO_SIDED_FLAT_QUOTING=false.
     */
    this.twoSidedFlatQuoting = true;
    /**
     * Paper ledger mode tag for TradingStore (`DRY_RUN` or `SHADOW:<name>`).
     * Never used for live order submission.
     */
    this.paperLedgerMode = 'DRY_RUN';
    this.shadowConfigName = null;
    /** BTC-momentum adverse-selection filter (default OFF). */
    this.momentumFilterEnabled = false;
    this.momentumFilterBps = DEFAULT_MOMENTUM_FILTER_BPS;
    this.momentumFilterMidDrift = DEFAULT_MID_DRIFT;
    this.momentumFilterStrikePct = DEFAULT_STRIKE_PCT;
    this.momentumFilterWidenTicks = DEFAULT_WIDEN_TICKS;
    this.momentumFilterMinSec = DEFAULT_MIN_SEC;
    this._bookMidTracker = new BookMidTracker({ lookbackMs: DEFAULT_TOXIC_MOMENTUM_MS });
    /** Regime-adaptive spread/size (default OFF). */
    this.regimeAdaptiveEnabled = false;
    this.regimeMinHalfSpread = DEFAULT_REGIME_MIN_HALF;
    this.regimeMaxHalfSpread = DEFAULT_REGIME_MAX_HALF;
    this.regimeMinMaxInventory = DEFAULT_REGIME_MIN_MAX_INV;
    this.regimeVolRefBps = DEFAULT_REGIME_VOL_REF_BPS;
    this.regimeMomentumRefBps = DEFAULT_REGIME_MOM_REF_BPS;
    /** @type {number|null} Override MAX_POSITION_SIZE for current quote cycle */
    this._adaptiveMaxInventory = null;
    /** Per-shadow daily loss guard (primary uses RiskManager.dailyGuard). */
    this._dailyGuard = null;
    this.dailyRiskTz = DEFAULT_DAILY_RISK_TZ;
    this.dailyStopFlattenSlippage = 0.03;
    this.dailyStopFlattenRetries = 3;
    /** Hard cap on contracts per resting quote / order (null = uncapped). */
    this.maxContractsPerOrder = null;
    /** @type {number} Markets settled via expiry reconciler this process */
    this.settledMarkets = 0;
    /** @type {number} Global toxic-cancel cooldown until (ms epoch) */
    this._toxicCooldownUntil = 0;
    /** @type {Map<string, number>} Per-ticker toxic-cancel cooldown */
    this._toxicCooldownByTicker = new Map();
    /** @type {Map<string, number>} Per-ticker inventory stop-loss re-entry cooldown until */
    this._stopLossCooldownByTicker = new Map();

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
    /** @type {Map<string, number>} last live reconcile ms per ticker */
    this._lastLiveReconcileAt = new Map();
    /** @type {Map<string, object>} last reconcile result */
    this._lastLiveReconcile = new Map();
    /** Block adding inventory until exchange/local agree */
    this._liveInventoryBlockedUntil = 0;
    this.liveReconcileMs = 5000;
    this.cancelAckTimeoutMs = 3000;
    this._killLatched = false;
    /** Throttle LIVE_KILL log spam (ms of last line + suppressed count) */
    this._lastKillLogAt = 0;
    this._killLogSuppressed = 0;
    this._killLogEveryMs = 5_000;
    /** After a fill: block exposure-increasing places until REST reconcile agrees */
    this._fillFreezeTickers = new Map(); // ticker -> { since, localQty }
    /** Orders that still count vs cap until GET confirms terminal + fill_count */
    this._exposureHolds = new ExposureHoldRegistry();
    /** Per-ticker single-flight for live place/cancel/reconcile */
    this._quoteInFlight = new Map();
    /** Coalesce flag: another tick arrived while in-flight */
    this._quoteCoalesce = new Map();
    /** Last successful live quote/replace ms per ticker */
    this._lastLiveQuoteAt = new Map();
    /** Per-side last quote/amend ms: ticker -> { bid, ask } */
    this._lastLiveQuoteSideAt = new Map();
    /** Last live fill ms per ticker (post-fill requote cooldown) */
    this._lastLiveFillAt = new Map();
    /** Pause quoting a ticker after resting-stack cleanup */
    this._liveTickerPausedUntil = new Map();
    /**
     * Per-ticker×side registry: resting / placing / amending / canceling.
     * Hard invariant: ≤1 live order per side including in-flight writes.
     */
    this._sideRegistry = new LiveOrderSideRegistry();
    this.liveMinRequoteMs = LIVE_RATE_DEFAULTS.LIVE_MIN_REQUOTE_MS;
    this.livePostFillRequoteMs = LIVE_RATE_DEFAULTS.LIVE_POST_FILL_REQUOTE_MS;
    this.liveRequoteHysteresis = LIVE_RATE_DEFAULTS.LIVE_REQUOTE_HYSTERESIS;
    this.liveTickerStackPauseMs = LIVE_RATE_DEFAULTS.LIVE_TICKER_STACK_PAUSE_MS;
    /** Per-ticker live flatten attempt bookkeeping (backoff / max attempts) */
    this._flattenAttempts = new Map(); // ticker -> { attempts, nextAt, exhausted, inFlight }
    this.flattenBackoffMs = 2000;
  }

  async initialize(context) {
    await super.initialize(context);
    this.gamma = context.config.AS_GAMMA ?? 0.1;
    const baseSpread = Number(context.config.BASE_HALF_SPREAD ?? context.config.AS_DELTA);
    this.baseHalfSpread = Number.isFinite(baseSpread) && baseSpread > 0
      ? baseSpread
      : DEFAULT_BASE_HALF_SPREAD;
    this.delta = this.baseHalfSpread;
    const maxSpread = Number(context.config.MAX_HALF_SPREAD);
    this.maxHalfSpread = Number.isFinite(maxSpread) && maxSpread > 0
      ? maxSpread
      : DEFAULT_MAX_HALF_SPREAD;
    this.enabled = context.config.MAKER_QUOTING !== false;
    this.toxicMomentumMs = Math.max(
      500,
      Number(context.config.TOXIC_MOMENTUM_MS) || DEFAULT_TOXIC_MOMENTUM_MS
    );
    this.toxic = new ToxicFlowGuard({
      sigmaThreshold: context.config.TOXIC_SIGMA_THRESHOLD ?? 2.5,
      momentumLookbackMs: this.toxicMomentumMs,
    });
    this.tradingStore = context.tradingStore || null;
    const orderExecutor = context.registry.get('order-executor');
    this.dryRun = !orderExecutor?.canSubmitLive?.();
    this.summaryLogMs = Math.max(
      1000,
      Number(context.config.PAPER_SUMMARY_LOG_MS) || DEFAULT_SUMMARY_LOG_MS
    );
    // Prefer POST_FILL_COOLDOWN_MS; fall back to PAPER_FILL_COOLDOWN_MS for compat
    const postFill = Number(context.config.POST_FILL_COOLDOWN_MS);
    const paperFill = Number(context.config.PAPER_FILL_COOLDOWN_MS);
    this.fillCooldownMs = Math.max(
      0,
      (Number.isFinite(postFill) ? postFill : NaN)
        || (Number.isFinite(paperFill) ? paperFill : NaN)
        || DEFAULT_FILL_COOLDOWN_MS
    );
    this.fillLogMs = Math.max(
      1000,
      Number(context.config.PAPER_FILL_LOG_MS) || DEFAULT_FILL_LOG_MS
    );
    this.toxicCancelCooldownMs = Math.max(
      0,
      Number(context.config.TOXIC_CANCEL_COOLDOWN_MS) || DEFAULT_TOXIC_CANCEL_COOLDOWN_MS
    );
    // NEW_ENTRY_CUTOFF_SEC preferred; fall back to NO_NEW_INVENTORY_SECS
    const entryCutoff = Number(
      context.config.NEW_ENTRY_CUTOFF_SEC ?? context.config.NO_NEW_INVENTORY_SECS
    );
    this.noNewInventorySecs = Math.max(
      0,
      Number.isFinite(entryCutoff) ? entryCutoff : DEFAULT_NO_NEW_INVENTORY_SECS
    );
    // PRE_CLOSE_FLATTEN_SEC preferred; fall back to FLATTEN_SECS
    const flattenSec = Number(
      context.config.PRE_CLOSE_FLATTEN_SEC ?? context.config.FLATTEN_SECS
    );
    this.flattenSecs = Math.max(
      0,
      Number.isFinite(flattenSec) ? flattenSec : DEFAULT_FLATTEN_SECS
    );
    this.flattenAllowTaker = context.config.FLATTEN_ALLOW_TAKER !== false
      && context.config.FLATTEN_ALLOW_TAKER !== 'false';
    this.toxicMomentumBps = Math.max(
      0,
      Number(context.config.TOXIC_MOMENTUM_BPS) || DEFAULT_TOXIC_MOMENTUM_BPS
    );
    const polyDeltaCfg = Number(context.config.TOXIC_POLY_DELTA);
    this.toxicPolyDelta = Number.isFinite(polyDeltaCfg)
      ? Math.max(0, polyDeltaCfg)
      : DEFAULT_TOXIC_POLY_DELTA;
    this.exitProtectSecs = Math.max(
      0,
      Number(context.config.EXIT_PROTECT_SECS) || DEFAULT_EXIT_PROTECT_SECS
    );
    this.exitProtectMinEdge = Math.max(
      0,
      Number(context.config.EXIT_PROTECT_MIN_EDGE) || DEFAULT_EXIT_PROTECT_MIN_EDGE
    );
    this.stopLossCents = Math.max(
      0,
      Number(context.config.STOP_LOSS_CENTS) || DEFAULT_STOP_LOSS_CENTS
    );
    const invStop = Number(context.config.INVENTORY_STOP_LOSS_CENTS);
    this.inventoryStopLossCents = Number.isFinite(invStop)
      ? Math.max(0, invStop)
      : DEFAULT_INVENTORY_STOP_LOSS_CENTS;
    this.stopLossCooldownMs = Math.max(
      0,
      Number(context.config.STOP_LOSS_COOLDOWN_MS) || DEFAULT_STOP_LOSS_COOLDOWN_MS
    );
    this.volScaleRefBps = Math.max(
      1,
      Number(context.config.VOL_SCALE_REF_BPS) || DEFAULT_VOL_SCALE_REF_BPS
    );
    const bookMidW = Number(context.config.BOOK_MID_WEIGHT);
    this.bookMidWeight = Number.isFinite(bookMidW) ? bookMidW : DEFAULT_BOOK_MID_WEIGHT;
    const maxFairDev = Number(context.config.MAX_FAIR_MID_DEV);
    this.maxFairMidDev = Number.isFinite(maxFairDev) ? maxFairDev : DEFAULT_MAX_FAIR_MID_DEV;
    const polyLeadW = Number(context.config.POLY_LEAD_WEIGHT);
    this.polyLeadWeight = Number.isFinite(polyLeadW) ? polyLeadW : DEFAULT_POLY_LEAD_WEIGHT;
    const skewCents = Number(context.config.INVENTORY_SKEW_CENTS_PER_CONTRACT);
    this.inventorySkewCentsPerContract = Number.isFinite(skewCents)
      ? Math.max(0, skewCents)
      : DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT;
    const maxSkew = Number(context.config.MAX_INVENTORY_SKEW_CENTS);
    this.maxInventorySkewCents = Number.isFinite(maxSkew)
      ? Math.max(0, maxSkew)
      : DEFAULT_MAX_INVENTORY_SKEW_CENTS;
    const exitUrgency = Number(context.config.EXIT_URGENCY_START_SEC);
    this.exitUrgencyStartSec = Number.isFinite(exitUrgency)
      ? Math.max(0, exitUrgency)
      : DEFAULT_EXIT_URGENCY_START_SEC;
    const rampDown = Number(
      context.config.INVENTORY_RAMP_DOWN_SEC ?? context.config.INVENTORY_DECAY_START_SEC
    );
    this.inventoryRampDownSec = Number.isFinite(rampDown)
      ? Math.max(0, rampDown)
      : DEFAULT_INVENTORY_RAMP_DOWN_SEC;
    const maxBookSpread = Number(context.config.MAX_QUOTE_BOOK_SPREAD);
    this.maxQuoteBookSpread = Number.isFinite(maxBookSpread)
      ? Math.max(0, maxBookSpread)
      : DEFAULT_MAX_QUOTE_BOOK_SPREAD;
    const staleGap = Number(context.config.STALE_BOOK_GAP_MS);
    this.staleBookGapMs = Number.isFinite(staleGap)
      ? Math.max(0, staleGap)
      : DEFAULT_STALE_BOOK_GAP_MS;
    const touchMax = Number(
      context.config.QUOTE_TOUCH_MAX_CENTS ?? context.config.MAX_QUOTE_TOUCH_CENTS
    );
    this.quoteTouchMaxCents = Number.isFinite(touchMax)
      ? Math.max(0, touchMax)
      : DEFAULT_QUOTE_TOUCH_MAX_CENTS_CFG;
    this.paperFillModel = parseFillModel(
      context.config.PAPER_FILL_MODEL ?? context.config.FILL_MODEL
    );
    const ackLat = Number(context.config.ORDER_ACK_LATENCY_MS);
    this.orderAckLatencyMs = Number.isFinite(ackLat)
      ? Math.max(0, ackLat)
      : DEFAULT_ORDER_ACK_LATENCY_MS;
    const cancelLat = Number(context.config.CANCEL_ACK_LATENCY_MS);
    this.cancelAckLatencyMs = Number.isFinite(cancelLat)
      ? Math.max(0, cancelLat)
      : DEFAULT_CANCEL_ACK_LATENCY_MS;
    this.cancelAheadFraction = parseCancelAheadFraction(
      context.config.CANCEL_AHEAD_FRACTION
    );
    const makerMult = Number(
      context.config.KALSHI_MAKER_FEE_MULTIPLIER ?? context.config.MAKER_FEE_MULTIPLIER
    );
    this.makerFeeMultiplier = Number.isFinite(makerMult)
      ? Math.max(0, makerMult)
      : DEFAULT_MAKER_FEE_MULTIPLIER;
    this.legacyLongOnly = context.config.LEGACY_LONG_ONLY === true
      || context.config.LEGACY_LONG_ONLY === 'true';
    const twoSidedCfg = context.config.TWO_SIDED_FLAT_QUOTING;
    if (twoSidedCfg === false || twoSidedCfg === 'false') {
      this.twoSidedFlatQuoting = false;
    } else if (twoSidedCfg === true || twoSidedCfg === 'true') {
      this.twoSidedFlatQuoting = true;
    } else {
      this.twoSidedFlatQuoting = true;
    }
    const startCash = Number(context.config.PAPER_STARTING_CASH);
    this.paperCash = Number.isFinite(startCash) ? startCash : 300;

    // Paper ledger mode (shadow runners set SHADOW:<name> before/after init)
    if (context.config.PAPER_LEDGER_MODE) {
      this.paperLedgerMode = String(context.config.PAPER_LEDGER_MODE);
    }
    this.momentumFilterEnabled = parseFeatureEnabled(context.config.MOMENTUM_FILTER);
    const mfBps = Number(context.config.MOMENTUM_FILTER_BPS);
    this.momentumFilterBps = Number.isFinite(mfBps)
      ? Math.max(0, mfBps)
      : DEFAULT_MOMENTUM_FILTER_BPS;
    const mfMid = Number(context.config.MOMENTUM_FILTER_MID_DRIFT);
    this.momentumFilterMidDrift = Number.isFinite(mfMid)
      ? Math.max(0, mfMid)
      : DEFAULT_MID_DRIFT;
    const mfStrike = Number(context.config.MOMENTUM_FILTER_STRIKE_PCT);
    this.momentumFilterStrikePct = Number.isFinite(mfStrike)
      ? Math.max(0, mfStrike)
      : DEFAULT_STRIKE_PCT;
    const mfWiden = Number(context.config.MOMENTUM_FILTER_WIDEN_TICKS);
    this.momentumFilterWidenTicks = Number.isFinite(mfWiden)
      ? Math.max(0, Math.floor(mfWiden))
      : DEFAULT_WIDEN_TICKS;
    const mfMinSec = Number(context.config.MOMENTUM_FILTER_MIN_SEC);
    this.momentumFilterMinSec = Number.isFinite(mfMinSec)
      ? Math.max(0, mfMinSec)
      : DEFAULT_MIN_SEC;
    this._bookMidTracker = new BookMidTracker({ lookbackMs: this.toxicMomentumMs });

    this.regimeAdaptiveEnabled = parseFeatureEnabled(context.config.REGIME_ADAPTIVE);
    const rMinHalf = Number(context.config.REGIME_MIN_HALF_SPREAD);
    this.regimeMinHalfSpread = Number.isFinite(rMinHalf) && rMinHalf > 0
      ? rMinHalf
      : DEFAULT_REGIME_MIN_HALF;
    const rMaxHalf = Number(context.config.REGIME_MAX_HALF_SPREAD);
    this.regimeMaxHalfSpread = Number.isFinite(rMaxHalf) && rMaxHalf > 0
      ? rMaxHalf
      : DEFAULT_REGIME_MAX_HALF;
    const rMinInv = Number(context.config.REGIME_MIN_MAX_INVENTORY);
    this.regimeMinMaxInventory = Number.isFinite(rMinInv)
      ? Math.max(1, Math.floor(rMinInv))
      : DEFAULT_REGIME_MIN_MAX_INV;
    const rVolRef = Number(context.config.REGIME_VOL_REF_BPS);
    this.regimeVolRefBps = Number.isFinite(rVolRef) && rVolRef > 0
      ? rVolRef
      : DEFAULT_REGIME_VOL_REF_BPS;
    const rMomRef = Number(context.config.REGIME_MOMENTUM_REF_BPS);
    this.regimeMomentumRefBps = Number.isFinite(rMomRef) && rMomRef > 0
      ? rMomRef
      : DEFAULT_REGIME_MOM_REF_BPS;

    this.dailyRiskTz = context.config.DAILY_RISK_TZ || DEFAULT_DAILY_RISK_TZ;
    const slip = Number(context.config.DAILY_STOP_FLATTEN_SLIPPAGE);
    this.dailyStopFlattenSlippage = Number.isFinite(slip) && slip >= 0 ? slip : 0.03;
    const retries = Number(context.config.DAILY_STOP_FLATTEN_RETRIES);
    this.dailyStopFlattenRetries = Number.isFinite(retries)
      ? Math.max(1, Math.floor(retries))
      : 3;
    const maxCpo = Number(context.config.MAX_CONTRACTS_PER_ORDER);
    this.maxContractsPerOrder = Number.isFinite(maxCpo) && maxCpo > 0
      ? Math.floor(maxCpo)
      : null;

    // Shadow configs get an isolated daily-loss guard on their own TradingStore.
    if (this.shadowConfigName && this.tradingStore) {
      this._dailyGuard = new DailyLossGuard({
        tradingStore: this.tradingStore,
        dailyLossLimit: Number(context.config.DAILY_LOSS_LIMIT) || 24,
        timeZone: this.dailyRiskTz,
        label: this.shadowConfigName,
      });
    }

    // Rebuild cumulative paper cash / inventory / realized from ledger DB.
    if (this.dryRun && this.tradingStore) {
      this.restorePaperStateFromStore();
    }

    const reconMs = Number(context.config.LIVE_RECONCILE_MS);
    this.liveReconcileMs = Number.isFinite(reconMs) && reconMs >= 0 ? reconMs : 5000;
    const cancelAck = Number(context.config.CANCEL_ACK_TIMEOUT_MS);
    this.cancelAckTimeoutMs = Number.isFinite(cancelAck) && cancelAck > 0
      ? cancelAck
      : 3000;
    this.liveMinRequoteMs = Math.max(
      0,
      liveNumConfig(context.config, 'LIVE_MIN_REQUOTE_MS', LIVE_RATE_DEFAULTS.LIVE_MIN_REQUOTE_MS)
    );
    // Prefer LIVE_POST_FILL_REQUOTE_MS; fall back to POST_FILL_COOLDOWN_MS / paper cooldown
    const livePostFill = liveNumConfig(
      context.config,
      'LIVE_POST_FILL_REQUOTE_MS',
      NaN
    );
    this.livePostFillRequoteMs = Math.max(
      0,
      Number.isFinite(livePostFill)
        ? livePostFill
        : (Number.isFinite(this.fillsCooldownMs)
          ? this.fillsCooldownMs
          : LIVE_RATE_DEFAULTS.LIVE_POST_FILL_REQUOTE_MS)
    );
    this.liveRequoteHysteresis = Math.max(
      TICK,
      liveNumConfig(
        context.config,
        'LIVE_REQUOTE_HYSTERESIS',
        LIVE_RATE_DEFAULTS.LIVE_REQUOTE_HYSTERESIS
      )
    );
    this.liveTickerStackPauseMs = Math.max(
      0,
      liveNumConfig(
        context.config,
        'LIVE_TICKER_STACK_PAUSE_MS',
        LIVE_RATE_DEFAULTS.LIVE_TICKER_STACK_PAUSE_MS
      )
    );

    // Ensure OrderManager can push live fills into maker inventory
    const om = context.registry?.get?.('order-executor')?.orderManager;
    if (om) {
      om.onMakerFill = (evt) => this.onLiveMakerFill(evt);
    }
  }

  _paperMode() {
    return this.paperLedgerMode || 'DRY_RUN';
  }

  _shadowDailyGuard() {
    if (!this.shadowConfigName) return null;
    if (this._dailyGuard) return this._dailyGuard;
    if (!this.tradingStore) return null;
    this._dailyGuard = new DailyLossGuard({
      tradingStore: this.tradingStore,
      dailyLossLimit: Number(this.context?.config?.DAILY_LOSS_LIMIT) || 24,
      timeZone: this.dailyRiskTz || DEFAULT_DAILY_RISK_TZ,
      label: this.shadowConfigName,
    });
    return this._dailyGuard;
  }

  /**
   * Replay paper_fills into in-memory inventory + cash (no re-persist, no daily
   * risk double-count). Cash is derived from conservation:
   *   paperCash = startingCash + realizedPnL - openCostBasis
   */
  restorePaperStateFromStore() {
    if (!this.tradingStore) {
      return { restored: false, reason: 'no_store' };
    }
    const mode = this._paperMode();
    const fills = this.tradingStore.listPaperFills?.(mode) || [];
    this.inventory.clear();
    this.activeQuotes.clear();
    this.metrics.realizedPnL = 0;
    this.metrics.virtualFills = 0;
    this.settledMarkets = 0;

    for (const f of fills) {
      this._replayPaperFillRow(f);
    }

    const realized = this._totalRealized();
    this.metrics.realizedPnL = realized;
    this.metrics.virtualFills = fills.length;
    this.paperCash = this.startingPaperCash() + realized - this.openCostBasis();

    // Drop stale resting quotes from prior process — will re-quote if still active.
    for (const q of this.tradingStore.listPaperQuotes?.(mode) || []) {
      try { this.tradingStore.removePaperQuote(q.id); } catch (_) { /* ignore */ }
    }

    const openTickers = [...this.inventory.entries()]
      .filter(([, inv]) => inv.qty !== 0)
      .map(([t]) => t);

    console.log(
      `[MakerQuoter] Restored paper ledger mode=${mode} fills=${fills.length} `
      + `cash=$${this.paperCash.toFixed(2)} realized=$${realized.toFixed(2)} `
      + `openTickers=${openTickers.length}`
    );

    return {
      restored: true,
      mode,
      fills: fills.length,
      paperCash: this.paperCash,
      realizedPnL: realized,
      openTickers,
      openCostBasis: this.openCostBasis(),
    };
  }

  /**
   * Apply one persisted paper fill to qty/avgEntry/realized only (no cash mid-path).
   */
  _replayPaperFillRow(f) {
    const ticker = f.ticker;
    if (!ticker) return;
    const inv = this._inv(ticker);
    const action = String(f.action || 'buy').toLowerCase();
    const side = String(f.side || 'yes').toLowerCase();
    const px = Number(f.price);
    const size = Math.floor(Number(f.size) || 0);
    const pnl = Number(f.pnl) || 0;
    if (!(size > 0) || !Number.isFinite(px)) {
      if (pnl !== 0) {
        inv.realizedPnL += pnl;
      }
      return;
    }

    if (action === 'settle') {
      inv.realizedPnL += pnl;
      inv.qty = 0;
      inv.avgEntry = 0;
      inv.openedAt = null;
      this.settledMarkets += 1;
      return;
    }

    if (action === 'buy' && side === 'no') {
      const yesPx = Math.max(TICK, Math.min(1 - TICK, 1 - px));
      const absOld = Math.abs(inv.qty);
      const absNew = absOld + size;
      inv.avgEntry = absNew > 0
        ? ((inv.avgEntry * absOld) + (yesPx * size)) / absNew
        : 0;
      inv.qty -= size;
      if (pnl !== 0) inv.realizedPnL += pnl;
      this._markPositionOpened(inv);
      return;
    }

    if (action === 'buy' && side === 'yes') {
      let remaining = size;
      if (inv.qty < 0 && remaining > 0) {
        const cover = Math.min(remaining, -inv.qty);
        inv.qty += cover;
        remaining -= cover;
        if (inv.qty === 0) inv.avgEntry = 0;
      }
      if (remaining > 0) {
        const newQty = inv.qty + remaining;
        inv.avgEntry = newQty > 0
          ? ((inv.avgEntry * inv.qty) + (px * remaining)) / newQty
          : 0;
        inv.qty = newQty;
      }
      if (pnl !== 0) inv.realizedPnL += pnl;
      this._markPositionOpened(inv);
      return;
    }

    if (action === 'sell') {
      const fillQty = Math.min(size, Math.max(0, inv.qty));
      inv.qty -= fillQty;
      if (inv.qty <= 0) {
        inv.qty = 0;
        inv.avgEntry = 0;
      }
      if (pnl !== 0) inv.realizedPnL += pnl;
      this._markPositionOpened(inv);
    }
  }

  /**
   * Adopt live (or reconciled) openPositions into maker inventory so daily-stop
   * flatten / inventory caps see real exposure after restart.
   */
  adoptLivePositions(positions = [], { clear = true } = {}) {
    if (clear) {
      // Keep realized PnL rows; zero qty for tickers we will rewrite
      for (const inv of this.inventory.values()) {
        inv.qty = 0;
        inv.avgEntry = 0;
        inv.openedAt = null;
      }
    }
    let adopted = 0;
    for (const p of positions || []) {
      const ticker = p.ticker;
      if (!ticker || p.dryRun) continue;
      const contracts = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
      if (!(contracts > 0)) continue;
      const side = String(p.side || 'yes').toLowerCase();
      const signed = side === 'no' ? -contracts : contracts;
      const inv = this._inv(ticker);
      const absOld = Math.abs(inv.qty);
      const absAdd = Math.abs(signed);
      const cost = Number(p.totalCost);
      let px = Number(p.priceDecimal);
      if (!Number.isFinite(px) || px <= 0) {
        if (Number.isFinite(cost) && cost > 0 && absAdd > 0) {
          // For NO legs totalCost is NO premium; YES-equivalent avg = 1 - noPx
          px = side === 'no' ? (1 - cost / absAdd) : (cost / absAdd);
        } else {
          px = 0.5;
        }
      }
      px = Math.max(TICK, Math.min(1 - TICK, px));
      if (inv.qty !== 0 && Math.sign(inv.qty) !== Math.sign(signed)) {
        // Netting opposite sides on same ticker
        const net = inv.qty + signed;
        if (net === 0) {
          inv.qty = 0;
          inv.avgEntry = 0;
        } else if (Math.sign(net) === Math.sign(inv.qty)) {
          inv.qty = net;
        } else {
          inv.qty = net;
          inv.avgEntry = px;
        }
      } else {
        const absNew = absOld + absAdd;
        inv.avgEntry = absNew > 0
          ? ((inv.avgEntry * absOld) + (px * absAdd)) / absNew
          : px;
        inv.qty += signed;
      }
      if (Number.isFinite(Number(p.closeTime)) && Number(p.closeTime) > 0) {
        inv.closeTime = Number(p.closeTime);
      }
      this._markPositionOpened(inv);
      adopted += 1;
    }
    return { adopted, openContracts: this._netInventoryContracts({ includeExpired: true }) };
  }

  /**
   * After ledger/portfolio restore: settle expired paper, then if a restored
   * daily trip still has open inventory, flatten + HARD STOP (restored).
   */
  async ensureDailyStopAfterRestore({ now = Date.now() } = {}) {
    let settlements = null;
    try {
      // Paper + live: book settlements into risk_daily and clear held inventory
      settlements = await this.reconcilePaperSettlements({ now });
    } catch (err) {
      settlements = { error: err.message };
    }

    const guard = this.shadowConfigName
      ? this._shadowDailyGuard()
      : this.context?.registry?.get?.('risk-manager')?.dailyGuard;

    const paused = this._isDailyLossPaused(now)
      || Boolean(guard?.restoredTrip)
      || Boolean(guard?.isPaused?.(now));

    if (!paused) {
      return { settlements, gated: false };
    }

    const hasOpen = [...this.inventory.values()].some((inv) => inv.qty !== 0);
    // Even if flat, re-arm cancel so we don't place quotes while paused.
    const stop = await this._gateDailyLossStop({
      now,
      source: guard?.restoredTrip ? 'restore' : 'startup',
    });
    if (guard?.restoredTrip && !hasOpen) {
      guard.markFlattenDone(guard.riskDay(now));
      guard.markHardStopLogged(guard.riskDay(now));
      guard.clearRestoredTrip();
    }
    return { settlements, gated: true, hasOpen, stop };
  }

  /**
   * Record maker realized PnL (fills, flattens, settlements; fees already netted)
   * into the primary RiskManager or this shadow's DailyLossGuard.
   * On trip, synchronously purge resting quotes so same-tick fills cannot continue.
   */
  _recordDailyRealized(pnl, { now = Date.now() } = {}) {
    const delta = Number(pnl);
    if (!Number.isFinite(delta) || delta === 0) return { recorded: false };
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    let out;
    if (this.shadowConfigName) {
      const guard = this._shadowDailyGuard();
      if (!guard) return { recorded: false };
      out = guard.recordRealized(delta, {
        peakEquityHint: this.paperCash + this._totalUnrealized(),
        now,
      });
    } else {
      const risk = this.context?.registry?.get?.('risk-manager');
      if (!risk?.recordPnL) return { recorded: false };
      out = risk.recordPnL(delta, state || {}, { now });
    }
    if (out?.tripped || out?.newlyTripped) {
      this._purgeRestingQuotesSync('daily_loss_stop');
    }
    return out;
  }

  _dailyLossStatus() {
    const unrealized = this._totalUnrealized();
    if (this.shadowConfigName) {
      const guard = this._shadowDailyGuard();
      return guard
        ? guard.getStatus({ unrealizedPnL: unrealized })
        : { tripped: false, quotesPaused: false, unrealizedPnL: unrealized };
    }
    const risk = this.context?.registry?.get?.('risk-manager');
    return risk?.getDailyLossStatus?.({ unrealizedPnL: unrealized }) || {
      tripped: false,
      quotesPaused: false,
      unrealizedPnL: unrealized,
    };
  }

  _isDailyLossPaused(now = Date.now()) {
    if (this.shadowConfigName) {
      return Boolean(this._shadowDailyGuard()?.isPaused(now));
    }
    const risk = this.context?.registry?.get?.('risk-manager');
    if (!risk) return false;
    if (typeof risk._dailyLossPaused === 'function') {
      try {
        if (risk._dailyLossPaused()) return true;
      } catch (_) { /* stub */ }
    }
    if (typeof risk.isTradingAllowed !== 'function') return false;
    const gate = risk.isTradingAllowed();
    return Boolean(gate && !gate.allowed && gate.reason === 'daily_loss_stop');
  }

  /** Drop in-memory resting quotes immediately (blocks onBookUpdate/onTrade fills). */
  _purgeRestingQuotesSync(reason = 'daily_loss_stop') {
    const tickers = [...this.activeQuotes.keys()];
    for (const ticker of tickers) {
      this.invalidateRestingQuotes(ticker, reason);
      if (this.tradingStore) {
        try { this.tradingStore.removePaperQuote(`paper-${ticker}`); } catch (_) { /* ignore */ }
      }
    }
    return tickers.length;
  }

  /**
   * Single daily-loss gate for EVERY quoting / order / paper-fill path.
   * - First trip of the risk-day: log HARD STOP once, flatten once, cancel, pause
   * - Already paused: cancel any leftovers, block (no re-flatten / no re-log)
   * - Auto-clears when DAILY_RISK_TZ day rolls
   */
  async _gateDailyLossStop({ now = Date.now(), source = 'unknown' } = {}) {
    return this._enforceDailyLossStop({ now, source });
  }

  /**
   * Hard daily stop: cancel quotes, flatten inventory once, block new quotes until
   * the next risk-day reset. Alias kept for refreshAll / tests.
   */
  async _enforceDailyLossStop({ now = Date.now(), source = 'unknown' } = {}) {
    const unrealized = this._totalUnrealized();
    let ev;
    let nonDailyBreaker = null;

    if (this.shadowConfigName) {
      const guard = this._shadowDailyGuard();
      ev = guard
        ? guard.evaluate({ unrealizedPnL: unrealized, now })
        : { ok: true, tripped: false };
    } else {
      const risk = this.context?.registry?.get?.('risk-manager');
      if (!risk) return null;
      // Harness stubs may omit risk APIs — treat missing methods as not tripped.
      if (typeof risk.isTradingAllowed !== 'function' && !risk.dailyGuard) return null;
      const gate = typeof risk.isTradingAllowed === 'function'
        ? risk.isTradingAllowed()
        : { allowed: true };
      const breakers = risk._checkCircuitBreakers
        ? risk._checkCircuitBreakers(
          this.context.registry.get('state-manager')?.botState || {},
          { extraUnrealized: unrealized }
        )
        : { ok: true };
      const status = risk.getDailyLossStatus?.({ unrealizedPnL: unrealized }) || {};
      const dailyTripped = (!gate.allowed && gate.reason === 'daily_loss_stop')
        || breakers.reason === 'daily_loss_stop'
        || status.tripped
        || status.quotesPaused;

      if (!dailyTripped && breakers.ok !== false) return null;
      if (!dailyTripped && breakers.reason && breakers.reason !== 'daily_loss_stop') {
        nonDailyBreaker = breakers;
      } else {
        const day = status.day || risk.dailyGuard?.riskDay?.(now) || risk._utcDay?.(now);
        ev = {
          ...status,
          ok: false,
          tripped: true,
          shouldCancel: true,
          shouldFlatten: Boolean(
            risk.dailyGuard
              ? risk.dailyGuard.flattenDoneDay !== day
              : true
          ),
          newlyTripped: !risk.dailyGuard?.hardStopLoggedDay
            || risk.dailyGuard.hardStopLoggedDay !== day,
          reason: 'daily_loss_stop',
          pausedUntil: status.pausedUntil
            || nextRiskDayStartMs(now, risk.dailyRiskTz || this.dailyRiskTz),
          day,
        };
      }
    }

    if (nonDailyBreaker) {
      await this.cancelQuotes();
      this._purgeRestingQuotesSync(nonDailyBreaker.reason || 'circuit_breaker');
      let flattened = null;
      if (nonDailyBreaker.shouldFlatten) {
        flattened = await this._flattenAllForDailyStop({
          reason: nonDailyBreaker.reason,
        });
        this.context?.registry?.get?.('risk-manager')?.clearFlattenRequest?.();
      }
      return {
        quoted: false,
        cancelled: true,
        reason: nonDailyBreaker.reason || 'circuit_breaker',
        shouldLog: true,
        flattened,
        source,
      };
    }

    if (ev.ok && !ev.tripped && !ev.paused) return null;

    const day = ev.day || '?';
    const label = this.shadowConfigName || 'primary';
    const guard = this.shadowConfigName
      ? this._shadowDailyGuard()
      : this.context?.registry?.get?.('risk-manager')?.dailyGuard;
    const shouldLog = guard
      ? guard.shouldLogHardStop(day)
      : true;

    // Always purge resting quotes so paper fills cannot continue while paused.
    this._purgeRestingQuotesSync('daily_loss_stop');
    await this.cancelQuotes();

    if (shouldLog) {
      const restoredTag = guard?.restoredTrip ? ' (restored)' : '';
      console.error(
        `[DAILY_LOSS_STOP] HARD STOP${restoredTag} config=${label} day=${day} source=${source} `
        + `realized=$${Number(ev.realizedPnL || 0).toFixed(2)} `
        + `unrealized=$${Number(ev.unrealizedPnL || unrealized).toFixed(2)} `
        + `total=$${Number(ev.totalPnL || 0).toFixed(2)} `
        + `limit=-$${Number(ev.dailyLossLimit || this.context?.config?.DAILY_LOSS_LIMIT || 24)} `
        + `pausedUntil=${ev.pausedUntil || nextRiskDayStartMs(now, this.dailyRiskTz)}`
      );
      guard?.markHardStopLogged?.(day);
    }

    let flattened = null;
    const needsFlatten = guard
      ? (guard.flattenDoneDay !== day && (ev.shouldFlatten || ev.newlyTripped || guard.flattenRequested))
      : Boolean(ev.shouldFlatten || ev.newlyTripped);
    if (needsFlatten) {
      flattened = await this._flattenAllForDailyStop({ reason: 'daily_loss_stop' });
      guard?.markFlattenDone?.(day);
      if (this.shadowConfigName) this._shadowDailyGuard()?.clearFlattenRequest();
      else this.context?.registry?.get?.('risk-manager')?.clearFlattenRequest?.();
    }

    return {
      quoted: false,
      cancelled: true,
      reason: 'daily_loss_stop',
      shouldLog,
      dailyLoss: {
        ...ev,
        pausedUntil: ev.pausedUntil
          || nextRiskDayStartMs(now, this.dailyRiskTz || DEFAULT_DAILY_RISK_TZ),
      },
      flattened,
      source,
    };
  }

  async _flattenAllForDailyStop({ reason = 'daily_loss_stop' } = {}) {
    const results = [];
    // Live: pull exchange positions into inventory before flattening
    if (!this.dryRun) {
      const state = this.context?.registry?.get?.('state-manager')?.botState;
      if (state?.openPositions?.length) {
        this.adoptLivePositions(
          state.openPositions.filter((p) => !p.dryRun),
          { clear: true }
        );
      }
    }
    const tickers = new Set([
      ...this.inventory.keys(),
      ...this.activeQuotes.keys(),
      ...((this.context?.registry?.get?.('state-manager')?.botState?.openPositions || [])
        .map((p) => p.ticker)),
    ]);
    for (const ticker of tickers) {
      if (!this.dryRun) {
        try { await this.reconcileTickerLive(ticker, { force: true }); } catch (_) { /* ignore */ }
      }
      const inv = this._inv(ticker);
      if (!inv || inv.qty === 0) {
        await this.cancelQuotes(ticker);
        continue;
      }
      const mid = this._markMid(ticker);
      const state = this.context?.registry?.get?.('state-manager')?.botState;
      const market = (state?.activeMarkets || []).find((m) => m.ticker === ticker);
      let bestBid = Number(market?.yesBid);
      let bestAsk = Number(market?.yesAsk);
      if (!Number.isFinite(bestBid) && Number.isFinite(mid)) {
        bestBid = Math.max(MIN_TAPERED_PRICE, mid - this.dailyStopFlattenSlippage);
      }
      if (!Number.isFinite(bestAsk) && Number.isFinite(mid)) {
        bestAsk = Math.min(MAX_TAPERED_PRICE, mid + this.dailyStopFlattenSlippage);
      }

      let last = null;
      for (let attempt = 0; attempt < this.dailyStopFlattenRetries; attempt += 1) {
        if (this.dryRun) {
          last = await this._flattenPaperInventory(ticker, {
            bestBid,
            bestAsk,
            reason,
          });
        } else {
          last = await this._flattenLiveInventory(ticker, {
            bestBid,
            bestAsk,
            reason,
            attempt,
          });
        }
        if (last?.flattened && this._inv(ticker).qty === 0) break;
        // Widen slippage on retry
        if (Number.isFinite(bestBid)) {
          bestBid = Math.max(MIN_TAPERED_PRICE, bestBid - this.dailyStopFlattenSlippage);
        }
        if (Number.isFinite(bestAsk)) {
          bestAsk = Math.min(MAX_TAPERED_PRICE, bestAsk + this.dailyStopFlattenSlippage);
        }
      }
      results.push({ ticker, ...last });
    }
    return results;
  }

  _flattenTag(reason = '') {
    const r = String(reason || '');
    if (r.includes('pre_close') || r.includes('preclose')) return 'preclose';
    if (r.includes('daily')) return 'dailystop';
    return 'flatten';
  }

  _flattenState(ticker) {
    let st = this._flattenAttempts.get(ticker);
    if (!st) {
      st = {
        attempts: 0,
        nextAt: 0,
        exhausted: false,
        inFlight: false,
      };
      this._flattenAttempts.set(ticker, st);
    }
    return st;
  }

  /**
   * Live flatten via marketable IOC (never post_only). Honors max attempts +
   * exponential backoff so pre-close quote ticks cannot storm the write path.
   * Prices are aggressive 1¢ ticks in [0.01, 0.99]. Prefer exchange qty.
   */
  async _flattenLiveInventory(ticker, {
    bestBid,
    bestAsk,
    reason = 'daily_loss_stop',
    attempt = 0,
    now = Date.now(),
  } = {}) {
    const orderExecutor = this.context?.registry?.get?.('order-executor');
    if (!orderExecutor?.canSubmitLive?.()) {
      return this._flattenPaperInventory(ticker, { bestBid, bestAsk, reason });
    }

    const st = this._flattenState(ticker);
    const maxAttempts = Math.max(1, Number(this.dailyStopFlattenRetries) || 3);
    if (st.exhausted) {
      return {
        flattened: false,
        qty: this._inv(ticker).qty,
        reason: 'flatten_exhausted',
        live: true,
        deferred: true,
      };
    }
    if (st.inFlight) {
      return {
        flattened: false,
        qty: this._inv(ticker).qty,
        reason: 'flatten_in_flight',
        live: true,
        deferred: true,
      };
    }
    if (now < st.nextAt) {
      return {
        flattened: false,
        qty: this._inv(ticker).qty,
        reason: 'flatten_backoff',
        live: true,
        deferred: true,
        nextAt: st.nextAt,
      };
    }
    if (st.attempts >= maxAttempts) {
      st.exhausted = true;
      console.error(
        `[MakerQuoter] FLATTEN EXHAUSTED ticker=${ticker} attempts=${st.attempts} `
        + `reason=${reason} — stopping; will settle residual`
      );
      return {
        flattened: false,
        qty: this._inv(ticker).qty,
        reason: 'flatten_exhausted',
        live: true,
        exhausted: true,
      };
    }

    st.inFlight = true;
    st.attempts += 1;
    const tag = this._flattenTag(reason);
    try {
      await this._cancelLiveQuotesConfirmed(ticker);

      // Trust exchange position for flatten size
      let recon = null;
      try {
        recon = await this.reconcileTickerLive(ticker, { force: true, now });
      } catch (_) { /* ignore */ }
      const state = this.context?.registry?.get?.('state-manager')?.botState;
      let qty = Number.isFinite(recon?.exchQty)
        ? recon.exchQty
        : this._liveInventory(ticker, state);
      this._inv(ticker).qty = qty;
      if (qty === 0) {
        st.exhausted = false;
        st.attempts = 0;
        st.nextAt = 0;
        return { flattened: true, qty: 0, reason: 'already_flat', live: true };
      }

      const client = this.context.registry.get('kalshi-market-data').getClient();
      // Fresh REST book — never price off a stale WS BBO that mirrors our own quote
      const fresh = await this._fetchFreshBookBbo(ticker, { bestBid, bestAsk });
      let useBid = fresh.bestBid;
      let useAsk = fresh.bestAsk;
      const attemptIdx = Math.max(attempt, st.attempts - 1);
      // Retry after a no-fill: cross at the extreme (0.01 sell / 0.99 buy)
      const useExtreme = attemptIdx >= 1;
      const slip = this.dailyStopFlattenSlippage * (1 + attemptIdx);
      const absQ = Math.abs(qty);
      const maxCpo = this.maxContractsPerOrder;
      const size = Math.max(
        1,
        Math.floor(maxCpo != null ? Math.min(absQ, maxCpo) : absQ)
      );

      let order = null;
      let intent = null;
      let px;
      const coverShort = qty < 0;
      console.log(
        `[MakerQuoter] FLATTEN attempt ticker=${ticker} qty=${qty} `
        + `side=${coverShort ? 'buy_yes' : 'sell_yes'} size=${size} `
        + `bestBid=${Number.isFinite(useBid) ? useBid : 'n/a'} `
        + `bestAsk=${Number.isFinite(useAsk) ? useAsk : 'n/a'} `
        + `bookSrc=${fresh.source} extreme=${useExtreme} `
        + `slip=${slip.toFixed(4)} tag=${tag} attempt=${st.attempts}/${maxAttempts}`
      );
      if (qty > 0) {
        // Sell YES — first attempt: book−slip; later: 0.01
        const raw = useExtreme
          ? 0.01
          : ((Number.isFinite(useBid) ? useBid : 0.5) - slip);
        px = Math.min(0.99, Math.max(0.01, raw));
        intent = buildCreateOrderV2({
          ticker,
          outcomeSide: 'yes',
          action: 'sell',
          priceDecimal: px,
          count: size,
          clientOrderId: `maker-${tag}-sell-${Date.now()}`,
          postOnly: false,
          timeInForce: 'immediate_or_cancel',
          selfTradePreventionType: 'taker_at_cross',
          aggressive: true,
        });
        order = await client.placeOrder(intent);
        this._registerLiveMakerOrder({
          order,
          intent,
          ticker,
          side: 'yes',
          action: 'sell',
          priceDecimal: Number(intent.price) || px,
          contracts: size,
          signalType: `maker_${tag}`,
          closeTime: this._inv(ticker).closeTime,
          postOnly: false,
          bookSide: 'ask',
        });
      } else {
        // Buy YES — first attempt: book+slip; later: 0.99
        const raw = useExtreme
          ? 0.99
          : ((Number.isFinite(useAsk) ? useAsk : 0.5) + slip);
        px = Math.min(0.99, Math.max(0.01, raw));
        intent = buildCreateOrderV2({
          ticker,
          outcomeSide: 'yes',
          action: 'buy',
          priceDecimal: px,
          count: size,
          clientOrderId: `maker-${tag}-buy-${Date.now()}`,
          postOnly: false,
          timeInForce: 'immediate_or_cancel',
          selfTradePreventionType: 'taker_at_cross',
          aggressive: true,
        });
        order = await client.placeOrder(intent);
        this._registerLiveMakerOrder({
          order,
          intent,
          ticker,
          side: 'yes',
          action: 'buy',
          priceDecimal: Number(intent.price) || px,
          contracts: size,
          signalType: `maker_${tag}`,
          closeTime: this._inv(ticker).closeTime,
          postOnly: false,
          bookSide: 'bid',
        });
      }

      const fillCount = extractFillCount(order);
      const remCount = Number(order?.remainingCount ?? order?.remaining_count);
      console.log(
        `[MakerQuoter] FLATTEN placed ticker=${ticker} order=${order?.orderId || order?.order_id} `
        + `wireSide=${intent?.side} wirePx=${intent?.price} postOnly=${intent?.post_only} `
        + `tif=${intent?.time_in_force} fillCount=${fillCount} remaining=${remCount} `
        + `status=${order?.status || '?'}`
      );

      await this._sleep(250);
      recon = await this.reconcileTickerLive(ticker, { force: true });
      qty = Number.isFinite(recon?.exchQty) ? recon.exchQty : this._inv(ticker).qty;
      this._inv(ticker).qty = qty;
      const flat = Math.abs(qty) < 1e-9;
      const clock = Number.isFinite(now) ? now : Date.now();
      if (flat) {
        st.attempts = 0;
        st.nextAt = 0;
        st.exhausted = false;
      } else {
        const backoff = this.flattenBackoffMs * (2 ** Math.max(0, st.attempts - 1));
        st.nextAt = clock + Math.min(30_000, backoff);
        const emptyBook = !Number.isFinite(useBid) && !Number.isFinite(useAsk);
        const iocLikelyCanceled = fillCount <= 0 && (
          String(order?.status || '').toLowerCase() === 'canceled'
          || String(order?.status || '').toLowerCase() === 'cancelled'
          || (Number.isFinite(remCount) && remCount <= 0)
        );
        if (st.attempts >= maxAttempts) {
          st.exhausted = true;
          console.error(
            `[MakerQuoter] FLATTEN EXHAUSTED ticker=${ticker} attempts=${st.attempts} `
            + `qty=${qty} reason=${reason} wireSide=${intent?.side} px=${intent?.price} `
            + `bestBid=${Number.isFinite(bestBid) ? bestBid : 'n/a'} `
            + `bestAsk=${Number.isFinite(bestAsk) ? bestAsk : 'n/a'} `
            + `emptyBook=${emptyBook} iocCanceled=${iocLikelyCanceled} — stopping; will settle residual`
          );
        } else {
          console.warn(
            `[MakerQuoter] FLATTEN no-fill ticker=${ticker} qty=${qty} `
            + `attempt=${st.attempts}/${maxAttempts} backoffMs=${st.nextAt - clock} `
            + `px=${intent?.price} wireSide=${intent?.side} tag=${tag} `
            + `bestBid=${Number.isFinite(bestBid) ? bestBid : 'n/a'} `
            + `bestAsk=${Number.isFinite(bestAsk) ? bestAsk : 'n/a'} `
            + `emptyBook=${emptyBook} iocCanceled=${iocLikelyCanceled}`
          );
        }
      }
      return {
        flattened: flat,
        qty,
        reason,
        live: true,
        size,
        price: intent?.price || px,
        orderId: order?.orderId || order?.order_id || null,
        tag,
        attempts: st.attempts,
        exhausted: st.exhausted,
        recon,
      };
    } catch (err) {
      const clock = Number.isFinite(now) ? now : Date.now();
      const backoff = this.flattenBackoffMs * (2 ** Math.max(0, st.attempts - 1));
      st.nextAt = clock + Math.min(30_000, backoff);
      if (st.attempts >= maxAttempts) {
        st.exhausted = true;
        console.error(
          `[MakerQuoter] FLATTEN EXHAUSTED ticker=${ticker} err=${err.message} — stopping`
        );
      }
      return {
        flattened: false,
        qty: this._inv(ticker).qty,
        reason: err.message,
        live: true,
        attempts: st.attempts,
        exhausted: st.exhausted,
      };
    } finally {
      st.inFlight = false;
    }
  }

  _optimisticFills() {
    return this.paperFillModel === 'optimistic';
  }

  _trackBookMid(ticker, bestBid, bestAsk, now = Date.now()) {
    if (!ticker) return;
    if (!(Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestBid < bestAsk)) return;
    this._bookMidTracker.update(ticker, (bestBid + bestAsk) / 2, now);
  }

  _makerFeeFor(price, size) {
    if (this._optimisticFills()) return 0;
    return estimateMakerFeeDollars(price, size, this.makerFeeMultiplier);
  }

  /**
   * Additive inventory skew in probability space (dollars).
   * Positive inventory (long YES) → negative reservation shift (toward selling).
   * When inventorySkewCentsPerContract is 0, returns 0 (pure AS_GAMMA).
   */
  _inventorySkewDollars(inventory) {
    const per = this.inventorySkewCentsPerContract;
    if (!(per > 0) || !Number.isFinite(inventory) || inventory === 0) return 0;
    const raw = inventory * (per / 100);
    const cap = (this.maxInventorySkewCents || 0) / 100;
    if (!(cap > 0)) return raw;
    return Math.max(-cap, Math.min(cap, raw));
  }

  /**
   * Live book-event path: stale-gap cancel → fill-match → reprice.
   * Parity with scripts/backtest-maker.js:
   *   1) Invalidate resting quotes on staleBookGapMs / snapshot gaps
   *   2) Match fills against EXISTING resting quotes (onBookUpdate)
   *   3) Reprice (quoteMarket) with post_only clamp so newly posted quotes
   *      cannot self-fill on this same book event
   */
  /**
   * Prefer full-depth executable quotes for paper queue position.
   * Live WS events carry `book`; dry-run getQuotes may be BBO-only.
   */
  _quotesWithDepth(ticker, quotes = null, book = null) {
    if (book && (book.yes || book.no)) {
      return executableQuotes(book);
    }
    if (quotes?.depth?.yesBids || quotes?.depth?.yesAsks) return quotes;
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const ws = kalshi?.getWs?.();
    const state = ws?.getBook?.(ticker);
    const raw = state?.book || (state?.yes || state?.no ? state : null);
    if (raw && (raw.yes || raw.no)) return executableQuotes(raw);
    return quotes || ws?.getQuotes?.(ticker) || null;
  }

  _bookMid(quotes) {
    const bid = quotes?.yesBid?.price;
    const ask = quotes?.yesAsk?.price;
    if (Number.isFinite(bid) && Number.isFinite(ask)) return (bid + ask) / 2;
    if (Number.isFinite(bid)) return bid;
    if (Number.isFinite(ask)) return ask;
    return null;
  }

  async handleBookEvent({ ticker, quotes, book, ts } = {}) {
    if (!ticker) return { fills: 0 };
    const now = Number.isFinite(ts) ? ts : Date.now();

    // Already paused: cancel leftovers, place nothing, allow no paper fills.
    if (this._isDailyLossPaused(now)) {
      const stop = await this._gateDailyLossStop({ now, source: 'handleBookEvent' });
      return {
        ...(stop || { reason: 'daily_loss_stop', cancelled: true }),
        fills: 0,
        repriced: false,
      };
    }

    const prev = this._lastBookTs.get(ticker);
    const gapMs = prev != null ? (now - prev) : 0;
    if (
      this.staleBookGapMs > 0
      && prev != null
      && gapMs > this.staleBookGapMs
    ) {
      // Live: cancel on exchange before dropping local ids (avoid orphans)
      if (!this.dryRun) {
        try { await this._cancelLiveQuotesConfirmed(ticker); } catch (_) { /* ignore */ }
      }
      this.invalidateRestingQuotes(ticker, 'stale_book_gap');
    }
    this._lastBookTs.set(ticker, now);

    // Fill-match first against resting quotes that survived gap invalidation.
    // Repricing before this step would post_only-clamp quotes away from the
    // incoming BBO and make BBO-cross virtual fills impossible.
    const deepQuotes = this._quotesWithDepth(ticker, quotes, book);
    let fillResult = { fills: 0 };
    if (deepQuotes) {
      fillResult = this.onBookUpdate({ ticker, quotes: deepQuotes, ts: now });
    }

    // Re-check after fills: a trip mid-event must block reprice.
    if (this._isDailyLossPaused(now)) {
      const stop = await this._gateDailyLossStop({ now, source: 'handleBookEvent' });
      return {
        ...(stop || { reason: 'daily_loss_stop', cancelled: true }),
        ...fillResult,
        repriced: false,
      };
    }

    try {
      await this.quoteMarket({ ticker });
    } catch (_) { /* ignore quote errors after fill match */ }

    return { ...fillResult, repriced: true };
  }

  /**
   * Flat-inventory long-only gate (no NO bid / short YES when flat).
   * Uses legacyLongOnly OR TWO_SIDED_FLAT_QUOTING=false — does NOT disable
   * the directional toxic-flow shield (that remains tied to legacyLongOnly).
   */
  _longOnlyFlat() {
    return this.legacyLongOnly === true || this.twoSidedFlatQuoting === false;
  }

  /**
   * Market-consensus fair: blend calibrated BS pFair with Kalshi book mid,
   * clamp |fair − mid| ≤ MAX_FAIR_MID_DEV (unless deep through strike), then
   * apply POLY_LEAD_WEIGHT × Polymarket lead-lag Δmid capped at ±3¢.
   */
  _anchorFairValue({
    rawProb,
    kalshiMid = null,
    polymarketLeadLag = null,
    spot = null,
    floorStrike = null,
  } = {}) {
    const raw = Number.isFinite(rawProb) ? rawProb : 0.5;
    const midAnchored = shrinkFairToKalshiMid(raw, kalshiMid, {
      spot,
      floorStrike,
      maxDev: this.maxFairMidDev ?? DEFAULT_MAX_FAIR_MID_DEV,
      bookMidWeight: this.bookMidWeight ?? DEFAULT_BOOK_MID_WEIGHT,
    });
    let polyLeadLagAdj = 0;
    if (Number.isFinite(polymarketLeadLag)) {
      const w = this.polyLeadWeight ?? DEFAULT_POLY_LEAD_WEIGHT;
      const cap = this.maxPolyLeadLag ?? DEFAULT_MAX_POLY_LEAD_LAG;
      polyLeadLagAdj = Math.max(-cap, Math.min(cap, w * polymarketLeadLag));
    }
    const probUp = Math.max(0.001, Math.min(0.999, midAnchored + polyLeadLagAdj));
    return {
      probUp,
      rawProbUp: raw,
      kalshiShrink: Number.isFinite(kalshiMid) ? midAnchored - raw : 0,
      polyLeadLagAdj,
    };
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
      row = {
        qty: 0, avgEntry: 0, realizedPnL: 0, cash: 0, closeTime: null, openedAt: null,
      };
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
   * Global inventory for caps — absolute signed exposure on non-expired markets
   * so positions waiting on Kalshi `finalized` never block the next 15m window.
   */
  _netInventoryContracts({ includeExpired = false, now = Date.now() } = {}) {
    if (!this.dryRun) {
      const state = this.context?.registry?.get?.('state-manager')?.botState;
      let net = 0;
      for (const p of state?.openPositions || []) {
        if (p.dryRun) continue;
        const c = Number(p.remainingContracts ?? p.filledContracts ?? p.contracts) || 0;
        if (!(c > 0)) continue;
        if (!includeExpired && Number.isFinite(p.closeTime) && p.closeTime > 0 && p.closeTime <= now) {
          continue;
        }
        net += Math.abs(c);
      }
      return net;
    }
    let net = 0;
    for (const row of this.inventory.values()) {
      if (row.qty === 0) continue;
      if (!includeExpired && Number.isFinite(row.closeTime) && row.closeTime <= now) continue;
      net += Math.abs(row.qty);
    }
    return net;
  }

  _expiredPendingCount(now = Date.now()) {
    let n = 0;
    for (const row of this.inventory.values()) {
      if (row.qty !== 0 && Number.isFinite(row.closeTime) && row.closeTime <= now) n += 1;
    }
    return n;
  }

  /** Absolute |net| contract cap: min(MAX_POSITION_SIZE, MAX_NET_INVENTORY, adaptive). */
  _hardMaxContracts() {
    return effectiveMaxPositionSize(
      this.context?.config || {},
      this._adaptiveMaxInventory
    );
  }

  _maxContractsForPrice(price) {
    const maxPos = this._hardMaxContracts();
    const px = Math.max(Number(price) || TICK, TICK);
    // Cap contracts by dollar notional AND by a hard contract ceiling of maxPos
    // so a 12¢ bid cannot open 125 contracts on a $15 pilot limit.
    const byNotional = Math.max(0, Math.floor(maxPos / px));
    const byContracts = Math.max(0, Math.floor(maxPos));
    let cap = Math.min(byNotional, byContracts);
    if (this.maxContractsPerOrder != null) {
      cap = Math.min(cap, this.maxContractsPerOrder);
    }
    return Math.max(0, cap);
  }

  /**
   * Room to increase |net| on the long (YES bid) or short (NO bid / YES ask) side.
   * Live place sizing counts resting same-direction qty. Fill matching / paper
   * must exclude the active quote's own remaining (converting rest→pos).
   * Returns 0 at/over the hard cap.
   */
  _increasingRoom(ticker, direction, opts = {}) {
    const excludeActiveResting = opts.excludeActiveResting != null
      ? Boolean(opts.excludeActiveResting)
      : Boolean(this.dryRun); // paper fills: never count own resting against itself
    const qty = this._signedQty(ticker);
    const absPos = Math.abs(qty);
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    let resting;
    if (excludeActiveResting) {
      resting = 0;
    } else if (!this.dryRun) {
      // Live: registry + pending + active quote + cancel-pending exposure holds
      resting = this._restingAndInFlightSameDir(ticker, direction);
    } else {
      resting = restingSameDirectionQty({
        direction,
        activeQuote: this.activeQuotes.get(ticker) || null,
        pendingOrders: state?.pendingOrders || [],
        ticker,
      });
    }
    // Place sizing applies per-order cap; fill matching uses only the hard |net| cap
    // so a resting 10-lot can still fill up to MAX_POSITION_SIZE.
    return positionIncreasingRoom({
      absPosition: absPos,
      restingSameDirection: resting,
      maxPositionSize: this._hardMaxContracts(),
      maxContractsPerOrder: excludeActiveResting ? null : this.maxContractsPerOrder,
    });
  }

  /**
   * Resting + in-flight same-direction qty for cap checks (live only).
   * Prefer max(local pending/quote, side registry) so neither undercounts.
   */
  _restingAndInFlightSameDir(ticker, direction) {
    if (this.dryRun) return 0;
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    return sameSideExposureRemaining({
      direction,
      ticker,
      registry: this._sideRegistry,
      pendingOrders: state?.pendingOrders || [],
      activeQuote: this.activeQuotes.get(ticker) || null,
      exposureHolds: this._exposureHolds?.list(ticker) || [],
    });
  }

  /**
   * Opening-size cap that linearly ramps max position down between
   * INVENTORY_RAMP_DOWN_SEC and PRE_CLOSE_FLATTEN_SEC. Does not affect fill
   * matching of already-resting quotes (_buyRoom / _maxContractsForPrice).
   */
  _openingSizeCap(price, secondsUntilClose) {
    const base = this._maxContractsForPrice(price);
    const ramp = this.inventoryRampDownSec || 0;
    if (!(ramp > 0) || !Number.isFinite(secondsUntilClose) || secondsUntilClose >= ramp) {
      return base;
    }
    const flatten = Math.max(0, this.flattenSecs || 0);
    if (secondsUntilClose <= flatten) return 0;
    const t = (secondsUntilClose - flatten) / Math.max(1e-9, ramp - flatten);
    return Math.max(0, Math.floor(base * Math.min(1, Math.max(0, t))));
  }

  /**
   * Room to buy YES (increase signed inventory toward +maxPosition).
   * Closing a short also counts as YES-buy room.
   */
  _signedQty(ticker) {
    if (this.dryRun) return this._inv(ticker).qty;
    // Prefer last exchange reconcile over transient local fill overcounts so
    // caps/flattens never act on a stale inflated local ledger.
    const recon = this._lastLiveReconcile.get(ticker);
    if (recon && Number.isFinite(recon.exchQty) && !recon.skipped) {
      return recon.exchQty;
    }
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    if (state?.openPositions) return this._liveInventory(ticker, state);
    return this._inv(ticker).qty;
  }

  _buyRoom(ticker, price, opts = {}) {
    const qty = this._signedQty(ticker);
    // Keep paper ledger qty in sync for live so flatten/daily-stop see it
    if (!this.dryRun) this._inv(ticker).qty = qty;
    // When covering a short, abs exposure falls — cover up to |qty|, then
    // only open long with increasing-room (hard cap − resting).
    if (qty < 0) {
      const coverRoom = Math.min(Math.max(0, -qty), this._maxContractsForPrice(price));
      const openLongRoom = this._increasingRoom(ticker, 'long', opts);
      return coverRoom + openLongRoom;
    }
    return this._increasingRoom(ticker, 'long', opts);
  }

  /**
   * Room on the ask / short-YES side:
   *  - qty > 0: sell YES up to held inventory (reduce long)
   *  - qty <= 0 (non-legacy): buy NO / short YES up to hard |net| cap − resting
   *  - legacyLongOnly: long-only — cannot sell without inventory
   */
  _sellRoom(ticker, yesPrice = null, opts = {}) {
    const qty = this._signedQty(ticker);
    if (!this.dryRun) this._inv(ticker).qty = qty;
    if (this._longOnlyFlat()) {
      return Math.max(0, qty);
    }
    if (qty > 0) {
      return qty;
    }
    return this._increasingRoom(ticker, 'short', opts);
  }

  /** Alias used by quote sizing for clarity */
  _askRoom(ticker, yesPrice = null, opts = {}) {
    return this._sellRoom(ticker, yesPrice, opts);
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
      mode: this._paperMode(),
    }));
    const realizedPnL = this._totalRealized();
    const unrealizedPnL = this._totalUnrealized();
    const storeStats = this.tradingStore?.paperFillStats?.(this._paperMode()) || { fills: 0, pnl: 0 };
    return {
      mode: this.dryRun ? 'DRY_RUN' : 'LIVE',
      ledgerMode: this._paperMode(),
      shadowConfigName: this.shadowConfigName || null,
      momentumFilter: this.momentumFilterEnabled,
      regimeAdaptive: this.regimeAdaptiveEnabled,
      lastRegimeAdaptive: this._lastRegimeAdaptive || null,
      dailyLoss: this._dailyLossStatus(),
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
          openedAt: r.openedAt ?? null,
          expired: Number.isFinite(r.closeTime) && r.closeTime <= now && r.qty !== 0,
        }])
      ),
      paperCash: this.paperCash,
      openCostBasis: this.openCostBasis(),
      startingCash: this.startingPaperCash(),
      cashConservation: this.checkCashConservation(),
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
    const kill = this._checkLiveKill();
    if (kill.killed) {
      await this.cancelQuotes();
      await this._logLiveKillThrottled(kill.source, { sleepMs: 250 });
      return { quoted: 0, cancelled: true, reason: 'live_kill', source: kill.source };
    }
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

    // Equity daily stop sync (primary live) before gating
    if (!this.shadowConfigName && !this.dryRun) {
      try {
        const risk = this.context.registry.get('risk-manager');
        const st = this.context.registry.get('state-manager')?.botState;
        if (risk?.syncEquityDailyRisk && st) {
          risk.syncEquityDailyRisk(st, { mark: 'cost' });
        }
      } catch (_) { /* ignore */ }
    }

    // Hard daily stop (equity drawdown) — cancel, flatten, block until risk-day reset.
    // Shadow configs use an isolated DailyLossGuard; primary uses RiskManager.
    const dailyStop = await this._gateDailyLossStop({ source: 'refreshAll' });
    if (dailyStop) return dailyStop;

    if (!this.shadowConfigName) {
      const risk = this.context.registry.get('risk-manager');
      const gate = risk.isTradingAllowed();
      if (!gate.allowed) {
        await this.cancelQuotes();
        return { quoted: 0, cancelled: true, reason: gate.reason, shouldLog: true };
      }
      const breakers = await risk.execute({
        action: 'check-circuit-breakers',
        params: { extraUnrealized: this._totalUnrealized() },
      });
      if (breakers.success === false || breakers.ok === false) {
        await this.cancelQuotes();
        if (breakers.shouldFlatten) {
          const flattened = await this._flattenAllForDailyStop({
            reason: breakers.reason || 'circuit_breaker',
          });
          risk.clearFlattenRequest?.();
          return {
            quoted: 0,
            cancelled: true,
            reason: breakers.reason || 'circuit_breaker',
            shouldLog: true,
            flattened,
          };
        }
        return { quoted: 0, cancelled: true, reason: breakers.reason || 'circuit_breaker' };
      }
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

  _sideFillEligible(quote, side, eventGen, now = Date.now()) {
    if (!quote) return false;
    const restedAt = side === 'bid' ? quote.bidRestGeneration : quote.askRestGeneration;
    if (Number.isFinite(restedAt) && !(eventGen > restedAt)) return false;
    const eligibleAt = side === 'bid' ? quote.bidEligibleAt : quote.askEligibleAt;
    return isLatencyEligible(eligibleAt, now, this._optimisticFills());
  }

  /**
   * Ghost cancel: after a reprice, the prior price stays fillable until
   * cancelAckLatencyMs elapses (conservative adverse-selection assumption).
   */
  _armGhostCancel(quote, side, now = Date.now()) {
    if (!quote || this._optimisticFills()) return;
    const latency = Math.max(0, this.cancelAckLatencyMs || 0);
    if (!(latency > 0)) return;
    const isBid = side === 'bid';
    const price = isBid ? quote.bid : quote.ask;
    const remaining = isBid ? quote.bidRemaining : quote.askRemaining;
    const queue = isBid ? quote.bidQueue : quote.askQueue;
    if (!Number.isFinite(price) || !(remaining > 0)) return;
    const ghost = {
      price,
      remaining,
      queueAhead: Math.max(0, queue || 0),
      expiresAt: now + latency,
    };
    if (isBid) quote.bidGhost = ghost;
    else quote.askGhost = ghost;
  }

  _expireGhosts(quote, now = Date.now()) {
    if (!quote) return;
    if (quote.bidGhost && now >= quote.bidGhost.expiresAt) quote.bidGhost = null;
    if (quote.askGhost && now >= quote.askGhost.expiresAt) quote.askGhost = null;
  }

  /**
   * Shrink queue ahead when displayed size AT OUR resting price falls.
   * Only cancel-residual after subtracting trade volume already applied in
   * onTrade (never double-count a print as both trade and book decrease).
   * Never compares sizes across different price levels.
   */
  _updateQueueFromBook(quote, quotes) {
    if (!quote || this._optimisticFills()) return;

    if (Number.isFinite(quote.bid) && quote.bidRemaining > 0) {
      const levelSize = levelSizeAtPrice(quotes, 'bid', quote.bid);
      if (levelSize != null) {
        const prev = Number.isFinite(quote.bidDisplayedSize)
          ? quote.bidDisplayedSize
          : levelSize;
        const synced = syncQueueAfterBookSize({
          queueAhead: quote.bidQueue || 0,
          prevDisplayedSize: prev,
          newDisplayedSize: levelSize,
          pendingTradeVol: quote.bidPendingTradeVol || 0,
          cancelAheadFraction: this.cancelAheadFraction,
        });
        quote.bidQueue = synced.queueAhead;
        quote.bidDisplayedSize = synced.displayedSize;
        quote.bidPendingTradeVol = synced.pendingTradeVol;
      }
      // If levelSize is null (behind BBO, no depth), leave queue/displayed alone.
    }

    if (Number.isFinite(quote.ask) && quote.askRemaining > 0) {
      const levelSize = levelSizeAtPrice(quotes, 'ask', quote.ask);
      if (levelSize != null) {
        const prev = Number.isFinite(quote.askDisplayedSize)
          ? quote.askDisplayedSize
          : levelSize;
        const synced = syncQueueAfterBookSize({
          queueAhead: quote.askQueue || 0,
          prevDisplayedSize: prev,
          newDisplayedSize: levelSize,
          pendingTradeVol: quote.askPendingTradeVol || 0,
          cancelAheadFraction: this.cancelAheadFraction,
        });
        quote.askQueue = synced.queueAhead;
        quote.askDisplayedSize = synced.displayedSize;
        quote.askPendingTradeVol = synced.pendingTradeVol;
      }
    }
  }

  _clampFillPrice(price, structure = 'tapered_deci_cent') {
    const px = Number(price);
    if (!Number.isFinite(px)) return null;
    const { minPrice, maxPrice } = priceBounds(structure);
    const tick = tickForPrice(px, structure);
    return Math.max(minPrice, Math.min(maxPrice, roundTick(px, tick)));
  }

  /**
   * Clear resting paper quotes without waiting for exchange cancels.
   * Used when a fresh snapshot / sequence gap / stale book gap arrives so
   * onBookUpdate cannot match against the pre-gap book.
   */
  invalidateRestingQuotes(ticker, reason = 'stale_book_gap') {
    if (!ticker) return false;
    const had = this.activeQuotes.has(ticker);
    if (had) this.activeQuotes.delete(ticker);
    return had;
  }

  /**
   * Fetch a fresh REST orderbook BBO for live exits. Falls back to WS / args.
   */
  async _fetchFreshBookBbo(ticker, { bestBid = null, bestAsk = null } = {}) {
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const client = kalshi?.getClient?.();
    let bid = bestBid;
    let ask = bestAsk;
    let source = 'arg_or_ws';
    let bookUpdatedAt = null;
    try {
      if (client?.fetchOrderbook) {
        const ob = await client.fetchOrderbook(ticker, { depth: 5 });
        if (Number.isFinite(ob?.yesBid)) bid = ob.yesBid;
        if (Number.isFinite(ob?.yesAsk)) ask = ob.yesAsk;
        source = 'rest_orderbook';
        bookUpdatedAt = ob?.fetchedAt ?? Date.now();
      } else if (client?.fetchMarket) {
        const m = await client.fetchMarket(ticker);
        if (Number.isFinite(m?.yesBid)) bid = m.yesBid;
        if (Number.isFinite(m?.yesAsk)) ask = m.yesAsk;
        source = 'rest_market';
        bookUpdatedAt = Date.now();
      }
    } catch (err) {
      console.warn(`[MakerQuoter] fresh book fetch failed ${ticker}: ${err.message}`);
    }
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) {
      const ws = kalshi?.getWs?.();
      const q = ws?.getQuotes?.(ticker);
      if (!Number.isFinite(bid) && Number.isFinite(q?.yesBid?.price)) bid = q.yesBid.price;
      if (!Number.isFinite(ask) && Number.isFinite(q?.yesAsk?.price)) ask = q.yesAsk.price;
      bookUpdatedAt = ws?.getBookUpdatedAt?.(ticker) ?? bookUpdatedAt;
      source = `${source}+ws_fallback`;
    }
    return { bestBid: bid, bestAsk: ask, source, bookUpdatedAt };
  }

  /**
   * Wall-clock stale-book watchdog. STALE_BOOK_GAP previously only ran between
   * consecutive book events — silence left quotes stranded for minutes (root
   * cause of live quotes 20–40¢ off touch and paper fills vs a stale book).
   */
  async _enforceBookFreshness(ticker, now = Date.now()) {
    if (!ticker || !(this.staleBookGapMs > 0)) {
      return { stale: false };
    }
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const wsUpdated = kalshi?.getWs?.()?.getBookUpdatedAt?.(ticker);
    const last = Number.isFinite(wsUpdated)
      ? wsUpdated
      : (this._lastBookTs.get(ticker) ?? null);
    if (!isBookSilenceStale(last, now, this.staleBookGapMs, { missingIsStale: true })) {
      return { stale: false, lastBookTs: last };
    }
    const age = Number.isFinite(last) ? (now - last) : null;
    console.warn(
      `[MakerQuoter] STALE_BOOK_SILENCE ticker=${ticker} `
      + `ageMs=${age == null ? 'never' : age} gapMs=${this.staleBookGapMs} — cancelling quotes`
    );
    if (!this.dryRun) {
      try { await this._cancelLiveQuotesConfirmed(ticker); } catch (_) { /* ignore */ }
    }
    this.invalidateRestingQuotes(ticker, 'stale_book_silence');
    return { stale: true, lastBookTs: last, ageMs: age };
  }

  /**
   * Cancel/reprice when a resting live quote is more than quoteTouchMaxCents
   * from the touch (always; forced inside exit urgency).
   */
  _quoteFarFromTouch(existing, bestBid, bestAsk, { force = false } = {}) {
    const max = (Number(this.quoteTouchMaxCents) || DEFAULT_QUOTE_TOUCH_MAX_CENTS_CFG) / 100;
    if (!(max > 0) && !force) return { far: false };
    const lim = force ? Math.min(max || 0.03, 0.03) : max;
    const out = { far: false, bidDist: null, askDist: null };
    if (existing?.bidOrderId && Number.isFinite(existing.bid) && Number.isFinite(bestBid)) {
      out.bidDist = quoteTouchDistance(existing.bid, bestBid);
      if (out.bidDist != null && out.bidDist > lim + 1e-12) out.far = true;
    }
    if (existing?.askOrderId && Number.isFinite(existing.ask) && Number.isFinite(bestAsk)) {
      out.askDist = quoteTouchDistance(existing.ask, bestAsk);
      if (out.askDist != null && out.askDist > lim + 1e-12) out.far = true;
    }
    return out;
  }

  /**
   * Active inventory stop-loss: cross the spread when unrealized adverse move
   * reaches INVENTORY_STOP_LOSS_CENTS/100. Live + paper. Returns flatten result or null.
   */
  async _maybeInventoryStopLoss(ticker, { bestBid, bestAsk, inventory, avgEntry, now } = {}) {
    const cents = this.inventoryStopLossCents;
    if (!(cents > 0) || inventory === 0) return null;
    if (this.dryRun && !this.flattenAllowTaker) return null;

    let bid = bestBid;
    let ask = bestAsk;
    if (!this.dryRun) {
      const fresh = await this._fetchFreshBookBbo(ticker, { bestBid: bid, bestAsk: ask });
      bid = fresh.bestBid;
      ask = fresh.bestAsk;
    }

    const stop = cents / 100;
    let hit = false;
    if (inventory > 0 && Number.isFinite(bid) && Number.isFinite(avgEntry)) {
      hit = (avgEntry - bid) >= stop - 1e-12;
    } else if (inventory < 0 && Number.isFinite(ask) && Number.isFinite(avgEntry)) {
      hit = (ask - avgEntry) >= stop - 1e-12;
    }
    if (!hit) return null;

    const flat = !this.dryRun
      ? await this._flattenLiveInventory(ticker, {
        bestBid: bid,
        bestAsk: ask,
        reason: 'inventory_stop_loss',
        now: now || Date.now(),
      })
      : await this._flattenPaperInventory(ticker, {
        bestBid: bid,
        bestAsk: ask,
        reason: 'inventory_stop_loss',
      });
    const until = (now || Date.now()) + (this.stopLossCooldownMs || 0);
    this._stopLossCooldownByTicker.set(ticker, until);
    return {
      quoted: false,
      reason: 'inventory_stop_loss',
      ...flat,
      cooldownUntil: until,
    };
  }

  /**
   * Event-driven book update: check virtual fills against resting paper quotes.
   * Post-only: bid fills when live ask crosses <= bid; ask fills when live bid >= ask.
   * Never fills on the same market-event generation the quote was (re)posted.
   */
  onBookUpdate({ ticker, quotes, ts } = {}) {
    if (!this.dryRun || !ticker || !quotes) return { fills: 0 };
    // Stale-gap cancel when called directly (backtest / fallback path).
    // handleBookEvent already applies this before reprice; idempotent here.
    const now = Date.now();
    const eventTs = Number.isFinite(ts) ? Number(ts) : now;
    if (this._isDailyLossPaused(now)) {
      this._purgeRestingQuotesSync('daily_loss_stop');
      return { fills: 0, reason: 'daily_loss_stop', cancelled: true };
    }
    // Reject fills on a book event older than STALE_BOOK_GAP_MS (wall clock).
    if (isBookEventStale(eventTs, now, this.staleBookGapMs)) {
      this.invalidateRestingQuotes(ticker, 'stale_book_event');
      return { fills: 0, reason: 'stale_book_event', cancelled: true };
    }
    const prev = this._lastBookTs.get(ticker);
    if (
      this.staleBookGapMs > 0
      && prev != null
      && (eventTs - prev) > this.staleBookGapMs
    ) {
      this.invalidateRestingQuotes(ticker, 'stale_book_gap');
    }
    this._lastBookTs.set(ticker, eventTs);

    const eventGen = this._nextMarketEvent();
    const q = this.activeQuotes.get(ticker);
    const yesAskEarly = quotes.yesAsk?.price;
    const yesBidEarly = quotes.yesBid?.price;
    this._trackBookMid(ticker, yesBidEarly, yesAskEarly, now);
    if (!q) return { fills: 0 };

    this._expireGhosts(q, now);
    this._updateQueueFromBook(q, quotes);

    const fills = [];
    const yesAsk = quotes.yesAsk?.price;
    const yesBid = quotes.yesBid?.price;
    const askSize = Number(quotes.yesAsk?.quantity) || 0;
    const bidSize = Number(quotes.yesBid?.quantity) || 0;
    const markMid = Number.isFinite(yesBid) && Number.isFinite(yesAsk)
      ? (yesBid + yesAsk) / 2
      : (Number.isFinite(yesAsk) ? yesAsk : yesBid);

    // Active resting bid + optional ghost cancel bid
    const bidTargets = [];
    if (
      this._sideFillEligible(q, 'bid', eventGen, now)
      && Number.isFinite(q.bid) && q.bidRemaining > 0
    ) {
      bidTargets.push({
        price: q.bid,
        remainingKey: 'bidRemaining',
        queueKey: 'bidQueue',
        ghost: false,
      });
    }
    if (
      q.bidGhost
      && now < q.bidGhost.expiresAt
      && Number.isFinite(q.bidGhost.price)
      && q.bidGhost.remaining > 0
    ) {
      bidTargets.push({
        price: q.bidGhost.price,
        remainingKey: null,
        queueKey: null,
        ghost: true,
      });
    }

    for (const target of bidTargets) {
      if (!(Number.isFinite(yesAsk) && yesAsk <= target.price)) continue;
      const remaining = target.ghost ? q.bidGhost.remaining : q.bidRemaining;
      const ahead = target.ghost ? (q.bidGhost.queueAhead || 0) : (q.bidQueue || 0);
      const cross = consumeBboCross({
        queueAhead: ahead,
        remaining,
        ourPrice: target.price,
        crossPrice: yesAsk,
        crossSize: askSize,
        side: 'bid',
        optimistic: this._optimisticFills(),
      });
      if (!(cross.fillQty > 0)) continue;
      // Book-only: never credit a fill better than the current touch (buying
      // below ask / selling above bid). Through-the-book still fills at our
      // quote when that quote is not better than touch.
      const fillPx = this._clampFillPrice(target.price);
      const touchOk = assertFillNotBetterThanTouch({
        side: 'bid',
        fillPx,
        yesBid,
        yesAsk,
        viaTrade: false,
      });
      if (!touchOk.ok) continue;
      const room = this._buyRoom(ticker, fillPx);
      const fillSize = Math.min(cross.fillQty, room);
      if (fillPx == null || fillSize <= 0) continue;
      const fee = this._makerFeeFor(fillPx, fillSize);
      const fill = this._recordVirtualFill({
        ticker,
        side: 'yes',
        action: 'buy',
        price: fillPx,
        size: fillSize,
        reason: bboCrossReason('bid', cross.fillKind, false, this._optimisticFills()),
        quoteId: q.id,
        markMid,
        fee,
        fillKind: cross.fillKind,
      });
      if (!fill) continue;
      fills.push(fill);
      if (target.ghost) {
        q.bidGhost.remaining -= fillSize;
        if (q.bidGhost.remaining <= 0) q.bidGhost = null;
      } else {
        q.bidRemaining -= fillSize;
        q.bidQueue = cross.queueAhead;
        if (q.bidRemaining <= 0) {
          q.bidOrderId = null;
          q.bidCooldownUntil = now + this.fillCooldownMs;
        }
      }
    }

    // Resting ask: long → sell YES; flat/short → buy NO at (1 - ask)
    const askTargets = [];
    if (
      this._sideFillEligible(q, 'ask', eventGen, now)
      && Number.isFinite(q.ask) && q.askRemaining > 0
    ) {
      askTargets.push({
        price: q.ask,
        ghost: false,
      });
    }
    if (
      q.askGhost
      && now < q.askGhost.expiresAt
      && Number.isFinite(q.askGhost.price)
      && q.askGhost.remaining > 0
    ) {
      askTargets.push({
        price: q.askGhost.price,
        ghost: true,
      });
    }

    for (const target of askTargets) {
      if (!(Number.isFinite(yesBid) && yesBid >= target.price)) continue;
      const remaining = target.ghost ? q.askGhost.remaining : q.askRemaining;
      const ahead = target.ghost ? (q.askGhost.queueAhead || 0) : (q.askQueue || 0);
      const cross = consumeBboCross({
        queueAhead: ahead,
        remaining,
        ourPrice: target.price,
        crossPrice: yesBid,
        crossSize: bidSize,
        side: 'ask',
        optimistic: this._optimisticFills(),
      });
      if (!(cross.fillQty > 0)) continue;
      const fillPx = this._clampFillPrice(target.price);
      const touchOk = assertFillNotBetterThanTouch({
        side: 'ask',
        fillPx,
        yesBid,
        yesAsk,
        viaTrade: false,
      });
      if (!touchOk.ok) continue;
      const invQty = this._inv(ticker).qty;
      const asNoBuy = !this._longOnlyFlat() && invQty <= 0;
      const room = asNoBuy
        ? this._sellRoom(ticker, fillPx)
        : Math.max(0, invQty);
      const fillSize = Math.min(cross.fillQty, room);
      if (fillPx == null || fillSize <= 0) continue;
      const fee = this._makerFeeFor(fillPx, fillSize);
      const fill = asNoBuy
        ? this._recordVirtualFill({
          ticker,
          side: 'no',
          action: 'buy',
          price: roundTick(1 - fillPx, TICK),
          size: fillSize,
          reason: bboCrossReason('ask', cross.fillKind, true, this._optimisticFills()),
          quoteId: q.id,
          markMid,
          fee,
          fillKind: cross.fillKind,
        })
        : this._recordVirtualFill({
          ticker,
          side: 'yes',
          action: 'sell',
          price: fillPx,
          size: fillSize,
          reason: bboCrossReason('ask', cross.fillKind, false, this._optimisticFills()),
          quoteId: q.id,
          markMid,
          fee,
          fillKind: cross.fillKind,
        });
      if (!fill) continue;
      fills.push(fill);
      if (target.ghost) {
        q.askGhost.remaining -= fill.size || fillSize;
        if (q.askGhost.remaining <= 0) q.askGhost = null;
      } else {
        q.askRemaining -= fill.size || fillSize;
        q.askQueue = cross.queueAhead;
        if (q.askRemaining <= 0) {
          q.askOrderId = null;
          q.askCooldownUntil = now + this.fillCooldownMs;
        }
      }
    }

    this._persistQuoteAfterFill(q, fills.length);
    if (fills.length) this._maybeSummaryLog('virtual_fill');
    return { fills: fills.length, details: fills };
  }

  /**
   * Trade-print fill matching. Accepts either normalized { ticker, price, count, side }
   * or raw Kalshi WS trade payloads ({ yes_price_dollars, count_fp, taker_side, ... }).
   */
  onTrade(raw = {}) {
    if (!this.dryRun) return { fills: 0 };
    const trade = normalizeWsTrade(raw);
    if (!trade) return { fills: 0 };
    const { ticker, price: px, count: sz } = trade;
    const wallNow = Date.now();
    const eventTs = Number.isFinite(raw.ts) ? Number(raw.ts)
      : (Number.isFinite(trade.ts) ? Number(trade.ts) : wallNow);
    if (this._isDailyLossPaused(wallNow)) {
      this._purgeRestingQuotesSync('daily_loss_stop');
      return { fills: 0, reason: 'daily_loss_stop', cancelled: true };
    }
    // If we have a book timestamp and it went silent, cancel — don't fill on a
    // ghost book. Missing timestamp (trade-only tests) does not block.
    const lastBook = this._lastBookTs.get(ticker);
    if (isBookSilenceStale(lastBook, wallNow, this.staleBookGapMs, { missingIsStale: false })) {
      this.invalidateRestingQuotes(ticker, 'stale_book_silence');
      return { fills: 0, reason: 'stale_book_silence', cancelled: true };
    }
    const now = eventTs;
    const eventGen = this._nextMarketEvent();
    const q = this.activeQuotes.get(ticker);
    if (!q) return { fills: 0 };

    this._expireGhosts(q, now);
    const bookQuotes = this._quotesWithDepth(ticker);
    const markMid = this._bookMid(bookQuotes) ?? px;
    const yesBid = bookQuotes?.yesBid?.price;
    const yesAsk = bookQuotes?.yesAsk?.price;
    const fills = [];
    let tradeLeft = sz;
    const optimistic = this._optimisticFills();

    // --- Active bid ---
    if (
      this._sideFillEligible(q, 'bid', eventGen, now)
      && q.bidRemaining > 0
      && Number.isFinite(q.bid)
      && tradeLeft > 0
    ) {
      const result = consumeTradeAgainstQueue({
        queueAhead: q.bidQueue || 0,
        remaining: q.bidRemaining,
        tradePrice: px,
        tradeSize: tradeLeft,
        ourPrice: q.bid,
        side: 'bid',
        optimistic,
      });
      q.bidQueue = result.queueAhead;
      if (result.levelHit > 0) {
        q.bidPendingTradeVol = (q.bidPendingTradeVol || 0) + result.levelHit;
      }
      tradeLeft = result.tradeRemaining;
      if (result.fillQty > 0) {
        const fillPx = this._clampFillPrice(q.bid);
        const touchOk = assertFillNotBetterThanTouch({
          side: 'bid',
          fillPx,
          yesBid,
          yesAsk,
          viaTrade: true,
          tradePrice: px,
          ourPrice: q.bid,
        });
        if (touchOk.ok) {
          const room = this._buyRoom(ticker, fillPx);
          const fillSize = Math.min(result.fillQty, room);
          if (fillPx != null && fillSize > 0) {
            const fee = this._makerFeeFor(fillPx, fillSize);
            const fill = this._recordVirtualFill({
              ticker, side: 'yes', action: 'buy', price: fillPx, size: fillSize,
              reason: tradeCrossReason('bid', result.fillKind, optimistic),
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            });
            if (fill) {
              fills.push(fill);
              q.bidRemaining -= fillSize;
              if (q.bidRemaining <= 0) {
                q.bidOrderId = null;
                q.bidCooldownUntil = now + this.fillCooldownMs;
              }
            }
          }
        }
      }
    }

    // --- Ghost cancel bid ---
    if (
      q.bidGhost
      && now < q.bidGhost.expiresAt
      && q.bidGhost.remaining > 0
      && tradeLeft > 0
    ) {
      const result = consumeTradeAgainstQueue({
        queueAhead: q.bidGhost.queueAhead || 0,
        remaining: q.bidGhost.remaining,
        tradePrice: px,
        tradeSize: tradeLeft,
        ourPrice: q.bidGhost.price,
        side: 'bid',
        optimistic,
      });
      q.bidGhost.queueAhead = result.queueAhead;
      tradeLeft = result.tradeRemaining;
      if (result.fillQty > 0) {
        const fillPx = this._clampFillPrice(q.bidGhost.price);
        const touchOk = assertFillNotBetterThanTouch({
          side: 'bid',
          fillPx,
          yesBid,
          yesAsk,
          viaTrade: true,
          tradePrice: px,
          ourPrice: q.bidGhost.price,
        });
        if (touchOk.ok) {
          const room = this._buyRoom(ticker, fillPx);
          const fillSize = Math.min(result.fillQty, room);
          if (fillPx != null && fillSize > 0) {
            const fee = this._makerFeeFor(fillPx, fillSize);
            const fill = this._recordVirtualFill({
              ticker, side: 'yes', action: 'buy', price: fillPx, size: fillSize,
              reason: tradeCrossReason('bid', result.fillKind, optimistic),
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            });
            if (fill) {
              fills.push(fill);
              q.bidGhost.remaining -= fillSize;
              if (q.bidGhost.remaining <= 0) q.bidGhost = null;
            }
          }
        }
      }
    }

    // --- Active ask ---
    if (
      this._sideFillEligible(q, 'ask', eventGen, now)
      && q.askRemaining > 0
      && Number.isFinite(q.ask)
      && tradeLeft > 0
    ) {
      const result = consumeTradeAgainstQueue({
        queueAhead: q.askQueue || 0,
        remaining: q.askRemaining,
        tradePrice: px,
        tradeSize: tradeLeft,
        ourPrice: q.ask,
        side: 'ask',
        optimistic,
      });
      q.askQueue = result.queueAhead;
      if (result.levelHit > 0) {
        q.askPendingTradeVol = (q.askPendingTradeVol || 0) + result.levelHit;
      }
      tradeLeft = result.tradeRemaining;
      if (result.fillQty > 0) {
        const fillPx = this._clampFillPrice(q.ask);
        const touchOk = assertFillNotBetterThanTouch({
          side: 'ask',
          fillPx,
          yesBid,
          yesAsk,
          viaTrade: true,
          tradePrice: px,
          ourPrice: q.ask,
        });
        if (!touchOk.ok) {
          // skip — trade not at/through our ask
        } else {
        const invQty = this._inv(ticker).qty;
        const asNoBuy = !this._longOnlyFlat() && invQty <= 0;
        const room = asNoBuy
          ? this._sellRoom(ticker, fillPx)
          : Math.max(0, invQty);
        const fillSize = Math.min(result.fillQty, room);
        if (fillPx != null && fillSize > 0) {
          const fee = this._makerFeeFor(fillPx, fillSize);
          const askReason = tradeCrossReason('ask', result.fillKind, optimistic);
          const fill = asNoBuy
            ? this._recordVirtualFill({
              ticker, side: 'no', action: 'buy',
              price: roundTick(1 - fillPx, TICK), size: fillSize,
              reason: optimistic ? 'trade_cross_ask_no' : `${askReason}_no`,
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            })
            : this._recordVirtualFill({
              ticker, side: 'yes', action: 'sell', price: fillPx, size: fillSize,
              reason: askReason,
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            });
          if (fill) {
            fills.push(fill);
            q.askRemaining -= fill.size || fillSize;
            if (q.askRemaining <= 0) {
              q.askOrderId = null;
              q.askCooldownUntil = now + this.fillCooldownMs;
            }
          }
        }
        } // touchOk.ok
      }
    }

    // --- Ghost cancel ask ---
    if (
      q.askGhost
      && now < q.askGhost.expiresAt
      && q.askGhost.remaining > 0
      && tradeLeft > 0
    ) {
      const result = consumeTradeAgainstQueue({
        queueAhead: q.askGhost.queueAhead || 0,
        remaining: q.askGhost.remaining,
        tradePrice: px,
        tradeSize: tradeLeft,
        ourPrice: q.askGhost.price,
        side: 'ask',
        optimistic,
      });
      q.askGhost.queueAhead = result.queueAhead;
      if (result.fillQty > 0) {
        const fillPx = this._clampFillPrice(q.askGhost.price);
        const touchOk = assertFillNotBetterThanTouch({
          side: 'ask',
          fillPx,
          yesBid,
          yesAsk,
          viaTrade: true,
          tradePrice: px,
          ourPrice: q.askGhost.price,
        });
        if (!touchOk.ok) {
          // skip
        } else {
        const invQty = this._inv(ticker).qty;
        const asNoBuy = !this._longOnlyFlat() && invQty <= 0;
        const room = asNoBuy
          ? this._sellRoom(ticker, fillPx)
          : Math.max(0, invQty);
        const fillSize = Math.min(result.fillQty, room);
        if (fillPx != null && fillSize > 0) {
          const fee = this._makerFeeFor(fillPx, fillSize);
          const askReason = tradeCrossReason('ask', result.fillKind, optimistic);
          const fill = asNoBuy
            ? this._recordVirtualFill({
              ticker, side: 'no', action: 'buy',
              price: roundTick(1 - fillPx, TICK), size: fillSize,
              reason: optimistic ? 'trade_cross_ask_no' : `${askReason}_no`,
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            })
            : this._recordVirtualFill({
              ticker, side: 'yes', action: 'sell', price: fillPx, size: fillSize,
              reason: askReason,
              quoteId: q.id, markMid, fee, fillKind: result.fillKind,
            });
          if (fill) {
            fills.push(fill);
            q.askGhost.remaining -= fill.size || fillSize;
            if (q.askGhost.remaining <= 0) q.askGhost = null;
          }
        }
        } // touchOk.ok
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
        mode: this._paperMode(),
      });
    }
  }

  _markPositionOpened(inv) {
    if (inv.qty !== 0 && !Number.isFinite(inv.openedAt)) {
      inv.openedAt = Date.now();
    }
    if (inv.qty === 0) inv.openedAt = null;
  }

  /**
   * Open cost basis locked in paper inventory (cash already spent).
   * Long YES: qty * avgYesEntry
   * Short YES / long NO: |qty| * (1 - avgYesEntry) = |qty| * avgNoEntry
   */
  openCostBasis(ticker = null) {
    let total = 0;
    const rows = ticker
      ? [[ticker, this._inv(ticker)]]
      : [...this.inventory.entries()];
    for (const [, inv] of rows) {
      if (!inv || inv.qty === 0 || !Number.isFinite(inv.avgEntry)) continue;
      if (inv.qty > 0) total += inv.qty * inv.avgEntry;
      else total += Math.abs(inv.qty) * (1 - inv.avgEntry);
    }
    return total;
  }

  startingPaperCash() {
    const start = Number(this.context?.config?.PAPER_STARTING_CASH);
    return Number.isFinite(start) ? start : 300;
  }

  /**
   * Cash conservation:
   *   paperCash + openCostBasis === startingCash + realizedPnL - fees
   * Returns { ok, left, right, drift } (ok if |drift| <= eps).
   */
  checkCashConservation({ fees = 0, eps = 1e-6 } = {}) {
    const left = this.paperCash + this.openCostBasis();
    const right = this.startingPaperCash() + this._totalRealized() - (Number(fees) || 0);
    const drift = left - right;
    return {
      ok: Math.abs(drift) <= eps,
      left,
      right,
      drift,
      paperCash: this.paperCash,
      openCostBasis: this.openCostBasis(),
      realizedPnL: this._totalRealized(),
      fees: Number(fees) || 0,
    };
  }

  /**
   * Apply average-cost signed inventory accounting.
   * - buy YES: qty↑; covering short sells NO at (1 - yesPx) → cash += (1 - yesPx);
   *   opening long spends yesPx. Realized on cover: (avgEntry - yesPx) * cover
   * - sell YES: qty↓ (long only); cash += yesPx; realizes (yesPx - avgEntry) * fill
   * - buy NO: qty↓ (open/add short); YES-equivalent avgEntry = 1 - noPx;
   *   cash spends noPx = 1 - yesPx
   * Returns fill record or null if rejected.
   */
  _recordVirtualFill({
    ticker, side, action, price, size, reason, quoteId, markMid, fee = 0, fillKind = null,
  }) {
    const qty = Math.floor(Number(size) || 0);
    const px = Number(price);
    if (!Number.isFinite(px) || qty <= 0) return null;
    const feeSafe = Number.isFinite(fee) && fee > 0 ? fee : 0;

    const inv = this._inv(ticker);
    const sideNorm = String(side || 'yes').toLowerCase();

    const applyFeeAndEmit = (partial) => {
      let realizedDelta = Number(partial.realizedDelta) || 0;
      if (feeSafe > 0) {
        this.paperCash -= feeSafe;
        inv.cash -= feeSafe;
        inv.realizedPnL -= feeSafe;
        this.metrics.realizedPnL -= feeSafe;
        realizedDelta -= feeSafe;
      }
      return this._emitFill({
        ...partial,
        pnl: realizedDelta,
        realizedDelta,
        fee: feeSafe,
        fillKind: fillKind || partial.fillKind || null,
      });
    };

    // ---- Buy NO (short YES) ----
    if (action === 'buy' && sideNorm === 'no') {
      if (this._longOnlyFlat()) return null;
      const yesPx = this._clampFillPrice(1 - px) ?? roundTick(1 - px, TICK);
      const noPx = this._clampFillPrice(px) ?? roundTick(px, TICK);
      if (!(yesPx > 0) || !(noPx > 0)) return null;
      // Only open/add short when flat or already short (do not flip long→short here)
      if (inv.qty > 0) return null;
      const room = this._sellRoom(ticker, yesPx);
      let fillQty = Math.min(qty, room);
      if (fillQty <= 0) return null;
      const cost = fillQty * noPx;
      if (cost > this.paperCash + 1e-9) {
        const affordable = Math.floor(this.paperCash / Math.max(noPx, TICK));
        if (affordable <= 0) return null;
        fillQty = Math.min(fillQty, affordable);
      }
      const absOld = Math.abs(inv.qty);
      const absNew = absOld + fillQty;
      inv.avgEntry = absNew > 0
        ? ((inv.avgEntry * absOld) + (yesPx * fillQty)) / absNew
        : 0;
      inv.qty -= fillQty;
      this.paperCash -= fillQty * noPx;
      inv.cash -= fillQty * noPx;
      this._markPositionOpened(inv);
      return applyFeeAndEmit({
        ticker, side: 'no', action: 'buy', price: noPx, size: fillQty,
        realizedDelta: 0, quoteId, reason, markMid,
        yesPrice: yesPx,
      });
    }

    // ---- Buy YES ----
    if (action === 'buy' && sideNorm === 'yes') {
      const room = this._buyRoom(ticker, px);
      let fillQty = Math.min(qty, room);
      if (fillQty <= 0) return null;

      // Covering a short returns (1 - yesPx) cash (sell NO); only the long-open
      // remainder spends yesPx. Do not require yesPx capital for the cover leg.
      const coverPreview = inv.qty < 0 ? Math.min(fillQty, -inv.qty) : 0;
      const openLongPreview = fillQty - coverPreview;
      const cost = openLongPreview * px;
      if (cost > this.paperCash + 1e-9) {
        const affordable = Math.floor(this.paperCash / Math.max(px, TICK));
        if (affordable <= 0 && coverPreview <= 0) return null;
        // Keep full cover; shrink only the long-open remainder
        fillQty = coverPreview + Math.min(openLongPreview, Math.max(0, affordable));
        if (fillQty <= 0) return null;
      }

      let realizedDelta = 0;
      let remaining = fillQty;
      let covered = 0;
      // Cover short first: realize (avgEntry - yesPx) per contract.
      // Cash: credit (1 - yesPx) = sell NO / redeem YES+NO pair net of buy.
      if (inv.qty < 0 && remaining > 0) {
        const cover = Math.min(remaining, -inv.qty);
        realizedDelta += (inv.avgEntry - px) * cover;
        inv.qty += cover;
        remaining -= cover;
        covered = cover;
        if (inv.qty === 0) inv.avgEntry = 0;
        const credit = cover * (1 - px);
        this.paperCash += credit;
        inv.cash += credit;
      }
      // Open / add long with any remainder
      if (remaining > 0) {
        const newQty = inv.qty + remaining;
        inv.avgEntry = newQty > 0
          ? ((inv.avgEntry * inv.qty) + (px * remaining)) / newQty
          : 0;
        inv.qty = newQty;
        this.paperCash -= remaining * px;
        inv.cash -= remaining * px;
      }
      if (realizedDelta !== 0) {
        inv.realizedPnL += realizedDelta;
        this.metrics.realizedPnL += realizedDelta;
      }
      this._markPositionOpened(inv);
      return applyFeeAndEmit({
        ticker, side: 'yes', action: 'buy', price: px, size: fillQty,
        realizedDelta, quoteId, reason, markMid,
        covered,
      });
    }

    // ---- Sell YES (reduce long only; never opens a short) ----
    if (action === 'sell') {
      const room = Math.max(0, inv.qty); // cannot sell more YES than held
      const fillQty = Math.min(qty, room);
      if (fillQty <= 0) return null;
      const realizedDelta = (px - inv.avgEntry) * fillQty;
      inv.qty -= fillQty;
      if (inv.qty <= 0) {
        inv.qty = 0;
        inv.avgEntry = 0;
      }
      inv.realizedPnL += realizedDelta;
      this.metrics.realizedPnL += realizedDelta;
      this.paperCash += fillQty * px;
      inv.cash += fillQty * px;
      this._markPositionOpened(inv);

      return applyFeeAndEmit({
        ticker, side: 'yes', action: 'sell', price: px, size: fillQty,
        realizedDelta, quoteId, reason, markMid,
      });
    }

    return null;
  }

  _emitFill({
    ticker, side, action, price, size, pnl, realizedDelta, quoteId, reason, markMid,
    fee = 0, fillKind = null,
  }) {
    this.metrics.virtualFills += 1;
    this.metrics.lastChangeAt = Date.now();
    this.metrics.pendingFillLogs += 1;

    const fill = {
      mode: this._paperMode(),
      ticker,
      side,
      action,
      price,
      size,
      pnl: realizedDelta ?? pnl ?? 0,
      fee: Number.isFinite(fee) ? fee : 0,
      quoteId,
      reason,
      fillKind: fillKind || null,
      markMid: markMid ?? null,
      inventoryAfter: this._inv(ticker).qty,
      filledAt: Date.now(),
    };
    // Persist AFTER fee is already reflected in fill.pnl (ledger == realizedPnL)
    if (this.tradingStore) this.tradingStore.recordPaperFill(fill);

    // Feed daily risk ledger (paper + live maker path share _emitFill for paper;
    // live maker fills that go through virtual paper ledger also land here).
    this._recordDailyRealized(fill.pnl);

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
   * Long YES (qty>0): pays $1 if yes else $0.
   * Short YES / long NO (qty<0): pays $1 per |qty| if no else $0.
   * Realized PnL = (settle - avgEntry) * qty for both signs.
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
    const qty = inv.qty;
    const absQ = Math.abs(qty);
    const pnl = (settle - inv.avgEntry) * qty;
    inv.realizedPnL += pnl;
    this.metrics.realizedPnL += pnl;
    // Long YES: credit settle; short YES/long NO: credit (1 - settle)
    this.paperCash += (qty > 0 ? settle : (1 - settle)) * absQ;
    inv.qty = 0;
    inv.avgEntry = 0;
    inv.openedAt = null;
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
        mode: this._paperMode(),
        ticker,
        side: qty > 0 ? 'yes' : 'no',
        action: 'settle',
        price: settle,
        size: absQ,
        pnl,
        reason,
        filledAt: Date.now(),
      });
    }
    this._recordDailyRealized(pnl);
    // Equity stop: open inventory marked at cost drops off after settle
    try {
      const risk = this.context?.registry?.get?.('risk-manager');
      const state = this.context?.registry?.get?.('state-manager')?.botState;
      if (risk?.syncEquityDailyRisk && state && !this.shadowConfigName) {
        risk.syncEquityDailyRisk(state, { mark: 'cost' });
      }
    } catch (_) { /* ignore */ }
    this.settledMarkets += 1;
    this.metrics.lastChangeAt = Date.now();
    this._maybeSummaryLog('settlement');
    return { settled: true, pnl, qty, settlementPrice: settle, result: resultSide, reason };
  }

  /**
   * Reconcile expired maker positions (paper + live) via Kalshi market
   * status/result. Clears inventory/openPositions, records risk_daily PnL,
   * and frees the position cap so a stop-before-settlement still books the
   * settlement into daily realized.
   */
  async reconcilePaperSettlements({ now = Date.now() } = {}) {
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    for (const market of state?.activeMarkets || []) {
      if (market?.ticker && market.closeTime) this._touchCloseTime(market.ticker, market.closeTime);
    }

    // Also adopt closeTimes from openPositions / bot_positions
    for (const p of state?.openPositions || []) {
      if (p?.ticker && Number(p.closeTime) > 0) this._touchCloseTime(p.ticker, Number(p.closeTime));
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

    const tickers = new Set([
      ...this.inventory.keys(),
      ...(state?.openPositions || []).map((p) => p.ticker).filter(Boolean),
    ]);

    for (const ticker of tickers) {
      const inv = this._inv(ticker);
      const posLegs = (state?.openPositions || []).filter((p) => p.ticker === ticker && !p.dryRun);
      const signedFromPos = signedContractsFromPositions(posLegs, ticker);
      if (inv.qty === 0 && !(Math.abs(signedFromPos) > 0)) continue;

      const closeTime = inv.closeTime
        || posLegs.map((p) => Number(p.closeTime)).find((t) => t > 0);
      const expired = Number.isFinite(closeTime) && closeTime <= now;
      // Skip markets still open; if closeTime missing, still probe (stale held)
      if (Number.isFinite(closeTime) && closeTime > now) continue;
      if (!expired && !Number.isFinite(closeTime) && this.dryRun) continue;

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
          if (expired || !this.dryRun) {
            results.push({
              ticker,
              settled: false,
              reason: 'not_settled_yet',
              status: market?.status ?? null,
              result: market?.result ?? null,
            });
          }
          continue;
        }
        // Sync inventory from openPositions if maker ledger was flat but state held
        if (inv.qty === 0 && Math.abs(signedFromPos) > 0) {
          this.adoptLivePositions(posLegs, { clear: false });
        }
        const settlementPrice = result === 'yes' ? 1 : 0;
        const qtyBefore = this._inv(ticker).qty;
        const sideBefore = qtyBefore >= 0 ? 'yes' : 'no';
        const absBefore = Math.abs(qtyBefore);
        const avgBefore = this._inv(ticker).avgEntry;
        const out = this.settlePaper({ ticker, settlementPrice, result });
        // Always persist a settlements row + clear held positions (live + paper)
        if (this.tradingStore && out.settled && absBefore > 0) {
          const settleId = `settle-${ticker}`;
          if (!this.tradingStore.getSettlement(settleId)
            && !this.tradingStore.getSettlement(`settle-${ticker}-${result}`)) {
            const won = sideBefore === result;
            const cost = (Number.isFinite(avgBefore) ? avgBefore : 0.5) * absBefore;
            const payout = won ? absBefore : 0;
            const pnl = Number(out.pnl) || (payout - cost);
            try {
              this.tradingStore.recordSettlement({
                orderId: settleId,
                ticker,
                side: sideBefore,
                filled: absBefore,
                won,
                pnl,
                payout,
                cost,
                result,
              });
            } catch (_) { /* ignore */ }
          }
        }
        // Net YES+NO legs before clearing
        const omNet = this.context?.registry?.get?.('order-executor')?.orderManager;
        if (omNet?.netOpenPositionsForTicker) omNet.netOpenPositionsForTicker(ticker);
        if (state?.openPositions) {
          const removed = state.openPositions.filter((p) => p.ticker === ticker);
          state.openPositions = state.openPositions.filter((p) => p.ticker !== ticker);
          if (this.tradingStore) {
            for (const p of removed) {
              const oid = p.orderId || p.id;
              if (!oid) continue;
              try {
                // Drop per-order payout−cost settle rows (turnover double-count).
                // Cash-flow PnL lives on settle-${ticker} / exchange reconcile only.
                this.tradingStore.removePosition(oid);
              } catch (_) { /* ignore */ }
            }
          }
        }
        if (out.settled && qtyBefore !== 0) settled += 1;
        results.push({ ticker, ...out, live: !this.dryRun });
      } catch (err) {
        results.push({ ticker, settled: false, reason: err.message });
      }
    }

    // Live backstop: Kalshi /portfolio/settlements when local ledgers were empty
    // (desync after fills) so risk_daily still sees the Chicago-day loss.
    if (!this.dryRun && client?.fetchSettlements) {
      try {
        const exchange = await this._reconcileExchangeSettlements({ client, state, now });
        settled += exchange.settled || 0;
        results.push(...(exchange.results || []));
      } catch (err) {
        results.push({ settled: false, reason: `exchange_settlements:${err.message}` });
      }
    }

    if (!this.dryRun && settled > 0) {
      await this._refreshEquityAfterActivity({ reason: 'settlement' });
    }

    return {
      checked: results.length,
      settled,
      pending: this._expiredPendingCount(now),
      results,
      live: !this.dryRun,
    };
  }

  /**
   * Whether we have local evidence this ticker was traded (skip untouched markets).
   */
  _locallyTradedTicker(ticker, state) {
    if (!ticker) return false;
    if (Math.abs(this._inv(ticker).qty) > 0) return true;
    if ((state?.openPositions || []).some((p) => p.ticker === ticker && !p.dryRun)) return true;
    if ((state?.pendingOrders || []).some((p) => p.ticker === ticker && !p.dryRun)) return true;
    if (this.tradingStore) {
      try {
        const orders = this.tradingStore.listOpenOrders?.() || [];
        if (orders.some((o) => o.ticker === ticker)) return true;
      } catch (_) { /* ignore */ }
      try {
        if (this.tradingStore.getSettlement?.(`settle-${ticker}`)) return true;
      } catch (_) { /* ignore */ }
    }
    return false;
  }

  /**
   * Book Kalshi /portfolio/settlements into settlements table.
   * Per-market PnL = fill cash flows + settlement revenue − fees (NOT revenue−turnover).
   * Daily stop is equity-based via RiskManager.syncEquityDailyRisk — fill/settle
   * deltas only update display realized.
   */
  async _reconcileExchangeSettlements({ client, state, now = Date.now() } = {}) {
    const { normalizeSettlement } = require('../../../lib/kalshi-v2');
    const { marketCashFlowPnL, normalizeFill } = require('../../../lib/cash-flow-pnl');
    const results = [];
    let settled = 0;
    if (!client?.fetchSettlements) {
      return { settled: 0, results };
    }
    const { settlements: rows } = await client.fetchSettlements({ limit: 200 });
    let fills = [];
    if (client.fetchFills) {
      try {
        const { buildOrderHintMap } = require('../../../lib/cash-flow-pnl');
        const hintMap = buildOrderHintMap(this.tradingStore?.listAllOrders?.() || []);
        const fr = await client.fetchFills({ limit: 200 });
        fills = (fr.fills || []).map((f) => {
          const hint = hintMap.get(String(f.order_id || f.orderId || ''));
          return normalizeFill(f, hint);
        }).filter(Boolean);
      } catch (_) { /* optional */ }
    }
    const fillsByTicker = new Map();
    for (const f of fills) {
      if (!fillsByTicker.has(f.ticker)) fillsByTicker.set(f.ticker, []);
      fillsByTicker.get(f.ticker).push(f);
    }

    const seen = new Set();
    for (const raw of rows || []) {
      const row = raw.settlementCashIn != null && raw.revenue != null && raw.traded != null
        ? raw
        : (normalizeSettlement(raw) || raw);
      const ticker = row.ticker;
      if (!ticker || seen.has(ticker)) continue;
      seen.add(ticker);

      const result = String(row.result || '').toLowerCase();
      if (result !== 'yes' && result !== 'no') {
        results.push({ ticker, settled: false, reason: 'no_result', source: 'exchange' });
        continue;
      }

      const settleId = `settle-${ticker}`;
      if (this.tradingStore?.getSettlement?.(settleId)) {
        results.push({ ticker, settled: false, reason: 'already_recorded', source: 'exchange' });
        continue;
      }
      // Also skip legacy settle-{ticker}-{yes|no} ids from prior builds
      if (
        this.tradingStore?.getSettlement?.(`settle-${ticker}-yes`)
        || this.tradingStore?.getSettlement?.(`settle-${ticker}-no`)
      ) {
        results.push({ ticker, settled: false, reason: 'already_recorded_legacy', source: 'exchange' });
        continue;
      }

      const yesCount = Number(row.yesCount) || 0;
      const noCount = Number(row.noCount) || 0;
      const traded = row.traded === true
        || yesCount > 0
        || noCount > 0
        || (Number(row.cost) || 0) > 0
        || (fillsByTicker.get(ticker) || []).length > 0;
      if (!traded) {
        results.push({ ticker, settled: false, reason: 'untouched', source: 'exchange' });
        continue;
      }
      if (!this._locallyTradedTicker(ticker, state)
        && yesCount + noCount <= 0
        && !(fillsByTicker.get(ticker) || []).length) {
        results.push({ ticker, settled: false, reason: 'not_our_trade', source: 'exchange' });
        continue;
      }

      const revenue = Number(row.revenue) || 0;
      const cost = Number(row.cost) || 0; // turnover — stored for diagnostics only
      const fees = Number(row.fees) || 0;
      const marketFills = fillsByTicker.get(ticker) || [];
      const cf = marketCashFlowPnL({ fills: marketFills, settlement: row });
      let pnl = cf.pnl;
      // Without fills: never use revenue−turnover (double-counts round-trips).
      // settlementCashIn = revenue − fees only; held cost must come from fills.
      if (!marketFills.length) {
        pnl = Number(row.settlementCashIn);
        if (!Number.isFinite(pnl)) pnl = revenue - fees;
      }

      // Sanity: cash-flow |pnl| should be O(contracts), never hundreds from mis-scaled cents
      const contracts = Math.max(
        yesCount,
        noCount,
        Math.abs(Number(row.signedQty) || 0),
        marketFills.reduce((s, f) => s + (f.count || 0), 0),
        1
      );
      if (Math.abs(pnl) > contracts * 1.05 + 0.01) {
        console.error(
          `[MakerQuoter] SETTLEMENT SUSPECT ticker=${ticker} pnl=${pnl} `
          + `revenue=${revenue} cost_turnover=${cost} fees=${fees} contracts=${contracts} — skipping`
        );
        results.push({ ticker, settled: false, reason: 'suspect_units', pnl, source: 'exchange' });
        continue;
      }

      const settledAt = Number.isFinite(row.settledAt) ? row.settledAt : now;
      const signed = Number.isFinite(row.signedQty) ? row.signedQty : (yesCount - noCount);
      const side = signed >= 0 ? 'yes' : 'no';
      const filled = Math.max(Math.abs(signed), yesCount, noCount, 1);
      const won = side === result;
      const payout = revenue;

      const inv = this._inv(ticker);
      if (inv.qty !== 0) {
        inv.realizedPnL += pnl;
        this.metrics.realizedPnL += pnl;
        inv.qty = 0;
        inv.avgEntry = 0;
        inv.openedAt = null;
        this.activeQuotes.delete(ticker);
      } else {
        this.metrics.realizedPnL += pnl;
      }
      // Display-only when equity daily stop is active
      this._recordDailyRealized(pnl, { now: settledAt });

      const om = this.context?.registry?.get?.('order-executor')?.orderManager;
      if (om?.netOpenPositionsForTicker) om.netOpenPositionsForTicker(ticker);
      if (state?.openPositions) {
        state.openPositions = state.openPositions.filter((p) => p.ticker !== ticker);
      }

      if (this.tradingStore) {
        try {
          this.tradingStore.recordSettlement({
            orderId: settleId,
            ticker,
            side,
            filled,
            won,
            pnl,
            payout,
            cost,
            result,
            settledAt,
          });
        } catch (_) { /* ignore */ }
      }
      settled += 1;
      results.push({
        ticker,
        settled: true,
        pnl,
        revenue,
        cost,
        fees,
        fillCash: cf.fillCash,
        result,
        settledAt,
        source: 'exchange',
      });
    }

    // Equity-based daily stop (exchange truth)
    try {
      const risk = this.context?.registry?.get?.('risk-manager');
      if (risk?.syncEquityDailyRisk && state) {
        const norms = (rows || []).map((r) => (
          r.settlementCashIn != null ? r : normalizeSettlement(r)
        )).filter(Boolean);
        risk.syncEquityDailyRisk(state, {
          now,
          fills,
          settlements: norms,
          mark: 'cost',
        });
      }
    } catch (err) {
      results.push({ settled: false, reason: `equity_sync:${err.message}`, source: 'exchange' });
    }

    return { settled, results };
  }

  /**
   * DRY_RUN pre-close flatten — immediate taker cross against BBO:
   *  - qty > 0: sell YES at bestBid
   *  - qty < 0: buy YES at bestAsk (≡ sell NO at 1 - bestAsk)
   * Goes through `_recordVirtualFill` / `_emitFill` so replay fillEvents,
   * flattenPnl, and cash conservation all see the fill.
   */
  async _flattenPaperInventory(ticker, {
    bestBid,
    bestAsk,
    reason = 'pre_close_flatten',
  } = {}) {
    const inv = this._inv(ticker);
    if (inv.qty === 0) {
      await this.cancelQuotes(ticker);
      return { flattened: true, qty: 0, reason: 'already_flat', pnl: 0 };
    }
    const feeRate = this.context?.config?.KALSHI_TAKER_FEE_RATE ?? 0.07;

    // Prefer a non-stale WS book when we have a recent timestamp; otherwise use
    // the caller BBO (tests / quoteMarket pass the contemporaneous touch).
    // Never invent a flatten price from a silent/stale book (root cause of
    // paper flatten fills off the real touch).
    const fresh = this._quotesWithDepth(ticker);
    const lastBook = this._lastBookTs.get(ticker);
    const wall = Date.now();
    const silent = isBookSilenceStale(lastBook, wall, this.staleBookGapMs, {
      missingIsStale: false,
    });
    const wsFresh = !silent && Number.isFinite(lastBook);
    let bid = bestBid;
    let ask = bestAsk;
    if (wsFresh) {
      if (Number.isFinite(fresh?.yesBid?.price)) bid = fresh.yesBid.price;
      if (Number.isFinite(fresh?.yesAsk?.price)) ask = fresh.yesAsk.price;
    } else if (silent) {
      bid = null;
      ask = null;
    }

    if (inv.qty > 0) {
      const px = Number(bid);
      if (!Number.isFinite(px) || px < MIN_TAPERED_PRICE) {
        // No bid: settle residual at 0 (YES expires worthless for long)
        const settled = this.settlePaper({
          ticker,
          settlementPrice: 0,
          result: 'no',
        });
        await this.cancelQuotes(ticker);
        return {
          flattened: Boolean(settled?.settled),
          qty: settled?.qty ?? inv.qty,
          reason: 'no_bid_settle',
          pnl: settled?.pnl || 0,
          settled: true,
        };
      }
      const qty = inv.qty;
      const fee = estimateTakerFeeDollars(px, qty, feeRate, 1);
      const feeSafe = Number.isFinite(fee) ? fee : 0;
      // Deduct fee inside _recordVirtualFill BEFORE recordPaperFill so
      // SUM(paper_fills.pnl) matches realizedPnL to the penny.
      const fill = this._recordVirtualFill({
        ticker,
        side: 'yes',
        action: 'sell',
        price: px,
        size: qty,
        reason,
        markMid: px,
        fee: feeSafe,
      });
      if (!fill) {
        return { flattened: false, qty: inv.qty, reason: 'fill_rejected', pnl: 0 };
      }
      await this.cancelQuotes(ticker);
      this._maybeSummaryLog('pre_close_flatten');
      return {
        flattened: true,
        qty,
        price: px,
        fee: feeSafe,
        pnl: fill.pnl,
        reason,
        fill,
      };
    }

    // Short YES / long NO: cover at bestAsk via buy-YES (cash credits 1 - yesPx)
    const px = Number(ask);
    if (!Number.isFinite(px) || px > MAX_TAPERED_PRICE || px < MIN_TAPERED_PRICE) {
      // No ask: settle residual at 1 (YES pays $1 → short loses full)
      const settled = this.settlePaper({
        ticker,
        settlementPrice: 1,
        result: 'yes',
      });
      await this.cancelQuotes(ticker);
      return {
        flattened: Boolean(settled?.settled),
        qty: settled?.qty ?? inv.qty,
        reason: 'no_ask_settle',
        pnl: settled?.pnl || 0,
        settled: true,
      };
    }
    const absQ = Math.abs(inv.qty);
    const fee = estimateTakerFeeDollars(px, absQ, feeRate, 1);
    const feeSafe = Number.isFinite(fee) ? fee : 0;
    const signedQty = inv.qty;
    const fill = this._recordVirtualFill({
      ticker,
      side: 'yes',
      action: 'buy',
      price: px,
      size: absQ,
      reason,
      markMid: px,
      fee: feeSafe,
    });
    if (!fill) {
      return { flattened: false, qty: inv.qty, reason: 'fill_rejected', pnl: 0 };
    }
    await this.cancelQuotes(ticker);
    this._maybeSummaryLog('pre_close_flatten');
    return {
      flattened: true,
      qty: signedQty,
      price: px,
      fee: feeSafe,
      pnl: fill.pnl,
      reason,
      fill,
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

  /**
   * Volatility-scaled half-spread: widen when short-term BTC vol is elevated.
   * When REGIME_ADAPTIVE is on, delegates to adaptiveQuoteParams (also sets
   * this._adaptiveMaxInventory for the current quote cycle).
   */
  _scaledHalfSpread(now = Date.now(), { secondsUntilClose = null } = {}) {
    const base = this.baseHalfSpread || this.delta || DEFAULT_BASE_HALF_SPREAD;
    const maxSpread = this.maxHalfSpread || DEFAULT_MAX_HALF_SPREAD;
    const volBps = this.toxic?.realizedVolBps?.(this.toxicMomentumMs, now) || 0;
    const spotBps = this.toxic?.spotReturnBps?.(this.toxicMomentumMs, now) || 0;

    if (this.regimeAdaptiveEnabled) {
      const configuredMax = Number(this.context?.config?.MAX_POSITION_SIZE) || 15;
      const adapt = adaptiveQuoteParams({
        enabled: true,
        realizedVolBps: volBps,
        spotReturnBps: spotBps,
        secondsUntilClose,
        baseHalfSpread: base,
        minHalfSpread: this.regimeMinHalfSpread,
        maxHalfSpread: Math.min(maxSpread, this.regimeMaxHalfSpread),
        baseMaxInventory: configuredMax,
        minMaxInventory: this.regimeMinMaxInventory,
        volRefBps: this.regimeVolRefBps,
        momentumRefBps: this.regimeMomentumRefBps,
        exitUrgencyStartSec: this.exitUrgencyStartSec,
        flattenSecs: this.flattenSecs,
      });
      this._adaptiveMaxInventory = adapt.maxInventory;
      this._lastRegimeAdaptive = adapt;
      return adapt.halfSpread;
    }

    this._adaptiveMaxInventory = null;
    this._lastRegimeAdaptive = null;
    const ref = this.volScaleRefBps || DEFAULT_VOL_SCALE_REF_BPS;
    const scale = 1 + Math.max(0, volBps / ref);
    return Math.min(maxSpread, Math.max(base, base * scale));
  }

  /**
   * Anti-panic-dump exit guard: within EXIT_PROTECT_SECS of entry, do not let
   * inventory skew slash the exit quote through avgEntry ± EXIT_PROTECT_MIN_EDGE
   * unless hard stop-loss fires.
   *
   * Disabled entirely during the pre-close window (secsToClose <= NO_NEW_INVENTORY_SECS)
   * so both long and short inventory can always exit at BBO before expiry.
   *
   * Stop-loss signs (YES-equivalent avgEntry):
   *  - qty > 0 (long YES): adverse when fair falls (avgEntry - pFair >= stop)
   *  - qty < 0 (short YES): adverse when fair rises (pFair - avgEntry >= stop)
   */
  _applyExitProtect({
    bid,
    ask,
    inventory,
    avgEntry,
    openedAt,
    pFair,
    secondsUntilClose,
    tick = TICK,
    now = Date.now(),
  }) {
    let outBid = bid;
    let outAsk = ask;
    let protectedSide = null;
    if (!Number.isFinite(avgEntry) || avgEntry <= 0 || inventory === 0) {
      return { bid: outBid, ask: outAsk, protectedSide };
    }
    if (!(this.exitProtectSecs > 0) || !Number.isFinite(openedAt)) {
      return { bid: outBid, ask: outAsk, protectedSide };
    }
    const ageSec = (now - openedAt) / 1000;
    if (ageSec > this.exitProtectSecs) {
      return { bid: outBid, ask: outAsk, protectedSide };
    }
    // Pre-close: disable soft guard so flatten / one-sided unwind can hit BBO
    if (Number.isFinite(secondsUntilClose) && secondsUntilClose <= this.noNewInventorySecs) {
      return { bid: outBid, ask: outAsk, protectedSide, disabled: 'pre_close' };
    }

    const stop = this.stopLossCents || DEFAULT_STOP_LOSS_CENTS;
    const edge = this.exitProtectMinEdge || DEFAULT_EXIT_PROTECT_MIN_EDGE;

    if (inventory > 0) {
      const adverse = Number.isFinite(pFair) && (avgEntry - pFair) >= stop;
      if (!adverse && Number.isFinite(outAsk)) {
        const floorAsk = roundTick(avgEntry + edge, tick);
        if (outAsk < floorAsk - 1e-12) {
          outAsk = floorAsk;
          protectedSide = 'ask';
        }
      }
    } else if (inventory < 0) {
      // Short YES loses when YES price rises
      const adverse = Number.isFinite(pFair) && (pFair - avgEntry) >= stop;
      if (!adverse && Number.isFinite(outBid)) {
        const capBid = roundTick(avgEntry - edge, tick);
        if (outBid > capBid + 1e-12) {
          outBid = capBid;
          protectedSide = 'bid';
        }
      }
    }
    return { bid: outBid, ask: outAsk, protectedSide };
  }

  _checkLiveKill() {
    const cfg = this.context?.config;
    const kill = isLiveKillActive({
      env: cfg?.env || process.env,
      // undefined → default data/KILL (skipped under node:test); null disables file
      killFile: cfg && Object.prototype.hasOwnProperty.call(cfg, 'LIVE_KILL_FILE')
        ? cfg.LIVE_KILL_FILE
        : undefined,
    });
    if (kill.killed) {
      this._killLatched = true;
      return kill;
    }
    return kill;
  }

  /**
   * Log LIVE_KILL at most once per _killLogEveryMs; count suppressed repeats.
   * Optional sleep avoids a tight cancel/log spin when refreshAll/quoteMarket loop.
   */
  async _logLiveKillThrottled(source, { sleepMs = 250 } = {}) {
    const now = Date.now();
    const due = !this._lastKillLogAt
      || (now - this._lastKillLogAt) >= (this._killLogEveryMs || 5000);
    if (due) {
      const suppressed = this._killLogSuppressed;
      this._killLogSuppressed = 0;
      this._lastKillLogAt = now;
      const extra = suppressed > 0 ? ` (suppressed=${suppressed})` : '';
      console.error(
        `[MakerQuoter] LIVE_KILL active (${source}) — quotes cancelled${extra}`
      );
    } else {
      this._killLogSuppressed += 1;
    }
    if (sleepMs > 0) await this._sleep(sleepMs);
  }

  _confirmedExchangeQty(ticker) {
    const recon = this._lastLiveReconcile.get(ticker);
    if (recon && Number.isFinite(recon.exchQty) && !recon.skipped) {
      return recon.exchQty;
    }
    return null;
  }

  _isFillFrozen(ticker) {
    return Boolean(this._fillFreezeTickers.get(ticker));
  }

  _freezeTickerAfterFill(ticker, localQty) {
    this._fillFreezeTickers.set(ticker, {
      since: Date.now(),
      localQty: Number(localQty) || 0,
    });
    // Also block adds via the existing mismatch window until reconcile clears it
    this._liveInventoryBlockedUntil = Math.max(
      this._liveInventoryBlockedUntil || 0,
      Date.now() + Math.max(this.liveReconcileMs || 0, 1000)
    );
  }

  _clearFillFreeze(ticker) {
    this._fillFreezeTickers.delete(ticker);
  }

  /**
   * Worst-case |position| gate before any exposure-increasing place/amend.
   * Counts exchange pos + unseen local fills + every resting/pending/hold on side.
   */
  _assertWorstCaseExposureGate({
    ticker,
    direction,
    proposedContracts = 0,
    localQty = null,
  } = {}) {
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    const local = localQty != null
      ? Number(localQty)
      : (state ? this._liveInventory(ticker, state) : this._inv(ticker).qty);
    const exch = this._confirmedExchangeQty(ticker);
    const confirmed = exch != null ? exch : local;
    const remaining = sameSideExposureRemaining({
      direction,
      ticker,
      registry: this._sideRegistry,
      pendingOrders: state?.pendingOrders || [],
      activeQuote: this.activeQuotes.get(ticker) || null,
      exposureHolds: this._exposureHolds?.list(ticker) || [],
    });
    return assertWorstCaseWithinCap({
      confirmedExchangeQty: confirmed,
      localQty: local,
      direction,
      sameSideRemaining: remaining,
      proposedContracts,
      maxPositionSize: this._hardMaxContracts(),
    });
  }

  _noteHoldForPending(pending, {
    status = 'unknown',
    bookSide = null,
  } = {}) {
    if (!pending?.orderId || !pending.ticker) return;
    const side = String(pending.side || 'yes').toLowerCase();
    const action = String(pending.action || 'buy').toLowerCase();
    const isShort = (action === 'buy' && side === 'no')
      || (action === 'sell' && side === 'yes');
    const direction = bookSide === 'ask' || isShort ? 'short' : 'long';
    const contracts = Number(pending.contracts) || 0;
    const fills = Number(pending.fillCount) || 0;
    this._exposureHolds.note({
      orderId: pending.orderId,
      ticker: pending.ticker,
      direction,
      contracts,
      remaining: Math.max(0, contracts - fills),
      fillCount: fills,
      status,
    });
  }

  /**
   * Apply a live maker fill into local inventory + activeQuotes remaining.
   * Called from OrderManager.onMakerFill (WS or REST).
   */
  onLiveMakerFill({ pendingOrder, newFills, currentFills, source, fillMeta } = {}) {
    if (!pendingOrder || !(newFills > 0)) return;
    // Belt-and-suspenders: skip if this trade_id was already applied to maker inventory
    const tradeKey = fillMeta?.tradeId || fillMeta?.trade_id || null;
    if (tradeKey) {
      if (!this._makerFillDedupe) {
        const { FillDedupe } = require('../../../lib/live-maker-safety');
        this._makerFillDedupe = new FillDedupe();
      }
      if (!this._makerFillDedupe.accept(`mq:${tradeKey}`)) {
        console.warn(
          `[MakerQuoter] duplicate maker fill ignored trade=${tradeKey} `
          + `order=${pendingOrder.orderId} source=${source}`
        );
        return;
      }
    }
    const ticker = pendingOrder.ticker;
    const fillNow = Date.now();
    this._lastLiveFillAt.set(ticker, fillNow);
    const side = String(pendingOrder.side || 'yes').toLowerCase();
    const action = String(pendingOrder.action || 'buy').toLowerCase();
    const px = Number(pendingOrder.priceDecimal) || 0;
    const inv = this._inv(ticker);
    let deltaQty = 0;
    if (action === 'buy' && side === 'yes') deltaQty = newFills;
    else if (action === 'buy' && side === 'no') deltaQty = -newFills;
    else if (action === 'sell' && side === 'yes') deltaQty = -newFills;
    else if (action === 'sell' && side === 'no') deltaQty = newFills;

    // Average-cost update + realize PnL on closes (feeds risk_daily / daily stop)
    const absOld = Math.abs(inv.qty);
    const yesPx = side === 'no' ? (1 - px) : px;
    const prevQty = inv.qty;
    const next = inv.qty + deltaQty;
    let realized = 0;
    if (prevQty !== 0 && Math.sign(deltaQty) !== Math.sign(prevQty)) {
      const closed = Math.min(Math.abs(prevQty), Math.abs(deltaQty));
      // Long YES exit: (exit - entry) * closed; short YES cover: (entry - exit) * closed
      realized = prevQty > 0
        ? (yesPx - inv.avgEntry) * closed
        : (inv.avgEntry - yesPx) * closed;
    }
    if (inv.qty === 0 || Math.sign(inv.qty) === Math.sign(deltaQty) || Math.sign(next) === Math.sign(deltaQty)) {
      const absAdd = Math.abs(deltaQty);
      const absNew = Math.abs(next);
      if (absNew > 0 && absAdd > 0 && Math.sign(next) !== 0) {
        if (Math.sign(inv.qty) === Math.sign(next) || inv.qty === 0) {
          inv.avgEntry = absOld + absAdd > 0
            ? ((inv.avgEntry * absOld) + (yesPx * absAdd)) / (absOld + absAdd)
            : yesPx;
        } else {
          inv.avgEntry = yesPx;
        }
      }
    }
    if (next === 0) inv.avgEntry = 0;
    inv.qty = next;
    if (realized !== 0) {
      inv.realizedPnL += realized;
      this.metrics.realizedPnL += realized;
      this._recordDailyRealized(realized);
    }
    this._markPositionOpened(inv);

    const q = this.activeQuotes.get(ticker);
    if (q) {
      const isBid = action === 'buy' && side === 'yes';
      const isNoBid = action === 'buy' && side === 'no';
      const isAskSell = action === 'sell' && side === 'yes';
      if (isBid && q.bidOrderId === pendingOrder.orderId) {
        q.bidRemaining = Math.max(0, (q.bidRemaining || 0) - newFills);
      } else if ((isNoBid || isAskSell) && q.askOrderId === pendingOrder.orderId) {
        q.askRemaining = Math.max(0, (q.askRemaining || 0) - newFills);
      }
    }

    // Force next quote cycle to reconcile with exchange
    this._lastLiveReconcileAt.delete(ticker);
    // Hard freeze: no new exposure-increasing orders until REST reconcile agrees
    this._freezeTickerAfterFill(ticker, inv.qty);
    // Shrink hold remaining if we were still counting this order
    if (this._exposureHolds?._holds?.has(pendingOrder.orderId)) {
      const contracts = Number(pendingOrder.contracts) || 0;
      const fills = Number(currentFills) || (Number(pendingOrder.fillCount) || 0);
      this._exposureHolds.note({
        orderId: pendingOrder.orderId,
        ticker,
        direction: deltaQty < 0 ? 'short' : 'long',
        contracts,
        remaining: Math.max(0, contracts - fills),
        fillCount: fills,
        status: fills >= contracts && contracts > 0 ? 'resting' : 'resting',
      });
      if (fills >= contracts && contracts > 0) {
        // Fully filled — still keep until GET/reconcile confirms (cancel race)
        this._exposureHolds.markCancelUntrusted(pendingOrder.orderId);
      }
    }
    console.log(
      `[MakerQuoter] LIVE fill source=${source || '?'} ${ticker} ${side}/${action} `
      + `x${newFills} → qty=${inv.qty} order=${pendingOrder.orderId} fill_freeze=1`
    );
    // Fresh balance → equity daily stop (avoid stale dashboard / stop PnL)
    this._refreshEquityAfterActivity({ reason: 'fill', ticker }).catch(() => {});
  }

  /**
   * Pull Kalshi balance (and optionally positions) then sync equity daily risk.
   */
  async _refreshEquityAfterActivity({ reason = 'activity', ticker = null } = {}) {
    if (this.dryRun || this.shadowConfigName) return null;
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const client = kalshi?.getClient?.();
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    const risk = this.context?.registry?.get?.('risk-manager');
    if (!state || !risk?.syncEquityDailyRisk) return null;
    try {
      if (client?.fetchBalance) {
        const bal = await client.fetchBalance();
        if (bal && state.balance) {
          state.balance.total = Number(bal.total);
          state.balance.available = Number(bal.available);
          if (bal.reserved != null) state.balance.reserved = Number(bal.reserved);
        }
      }
      if (client?.fetchPositions && state.openPositions) {
        // Prefer local openPositions cost mark; exchange positions refresh is optional
      }
      const out = risk.syncEquityDailyRisk(state, { mark: 'cost' });
      if (out?.dailyPnL != null) {
        console.log(
          `[MakerQuoter] equity sync after ${reason}`
          + (ticker ? ` ${ticker}` : '')
          + ` dailyPnL=$${Number(out.dailyPnL).toFixed(2)}`
          + ` equity=$${Number(out.equity).toFixed(2)}`
        );
      }
      return out;
    } catch (err) {
      console.warn(`[MakerQuoter] equity sync failed after ${reason}: ${err.message}`);
      return null;
    }
  }

  _markLiveQuoteSide(ticker, side, now = Date.now()) {
    const cur = this._lastLiveQuoteSideAt.get(ticker) || { bid: 0, ask: 0 };
    if (side === 'bid') cur.bid = now;
    if (side === 'ask') cur.ask = now;
    this._lastLiveQuoteSideAt.set(ticker, cur);
    this._lastLiveQuoteAt.set(ticker, now);
  }

  _sideWithinMinRequote(ticker, side, now = Date.now()) {
    if (!(this.liveMinRequoteMs > 0)) return false;
    const cur = this._lastLiveQuoteSideAt.get(ticker) || { bid: 0, ask: 0 };
    const last = side === 'ask' ? cur.ask : cur.bid;
    return last > 0 && (now - last) < this.liveMinRequoteMs;
  }

  _withinPostFillRequoteCooldown(ticker, now = Date.now()) {
    if (!(this.livePostFillRequoteMs > 0)) return false;
    const last = this._lastLiveFillAt.get(ticker) || 0;
    return last > 0 && (now - last) < this.livePostFillRequoteMs;
  }

  _recordAmendInStore(pending, {
    orderId,
    ticker,
    side,
    action,
    priceDecimal,
    contracts,
    fillCount,
    signalType,
    clientOrderId,
  }) {
    if (!this.tradingStore?.saveOrder || !orderId) return;
    try {
      this.tradingStore.saveOrder({
        orderId,
        clientOrderId: clientOrderId || pending?.clientOrderId || null,
        ticker,
        side,
        action,
        priceDecimal,
        contracts,
        fillCount: fillCount || 0,
        remainingCount: Math.max(0, (contracts || 0) - (fillCount || 0)),
        status: 'resting',
        signalType: signalType || pending?.signalType || null,
        closeTime: pending?.closeTime || null,
        placedAt: pending?.placedAt || Date.now(),
        botOwned: true,
        mode: 'LIVE',
      });
    } catch (_) { /* ignore */ }
  }

  /**
   * After amend 404/error: do NOT clear locally. Ask Kalshi for truth.
   * @returns {{ resting: boolean, gone: boolean, order: object|null, openMatch: object|null }}
   */
  async _verifyLiveOrderStatus(client, {
    orderId,
    ticker,
    bookSide = null,
  } = {}) {
    if (!client || !orderId) return { resting: false, gone: true, order: null, openMatch: null };
    let order = null;
    try {
      order = await client.getOrder(orderId);
    } catch (err) {
      const status = err?.response?.status ?? err?.status;
      if (status && status !== 404) {
        console.warn(
          `[MakerQuoter] getOrder failed ticker=${ticker} order=${orderId}: ${err.message}`
        );
      }
      order = null;
    }
    const st = String(order?.status || '').toLowerCase();
    if (order && (st === 'resting' || st === 'pending' || st === 'open')) {
      return { resting: true, gone: false, order, openMatch: null };
    }
    // Cross-check open orders for this ticker (404 on GET can be shard/routing)
    let openMatch = null;
    if (client.fetchOpenOrders && ticker) {
      try {
        const open = await client.fetchOpenOrders({ ticker, limit: 50 });
        openMatch = (open || []).find((o) => {
          const oid = o.orderId || o.order_id;
          if (oid === orderId) return true;
          if (bookSide && String(o.bookSide || '').toLowerCase() === bookSide) {
            const cid = String(o.clientOrderId || o.client_order_id || '');
            return cid.startsWith('maker-');
          }
          return false;
        }) || null;
      } catch (_) { /* ignore */ }
    }
    if (openMatch) {
      return {
        resting: true,
        gone: false,
        order: openMatch,
        openMatch,
      };
    }
    if (order && (st === 'executed' || st === 'canceled' || st === 'cancelled')) {
      return { resting: false, gone: true, order, openMatch: null };
    }
    // No GET body and not on open book → treat as gone
    return { resting: false, gone: true, order, openMatch: null };
  }

  _harvestGoneOrder(orderId, kalshiOrder = null) {
    const orderExecutor = this.context?.registry?.get?.('order-executor');
    const om = orderExecutor?.orderManager;
    if (om?.harvestOrderFills) {
      try { om.harvestOrderFills(orderId, kalshiOrder, 'amend_verify'); } catch (_) { /* ignore */ }
    }
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    if (state?.pendingOrders) {
      state.pendingOrders = state.pendingOrders.filter((p) => p.orderId !== orderId);
    }
  }

  /**
   * Amend resting maker quotes in place (1 write per side) when price/size moves.
   * Falls back to cancel+place when amend unavailable or a side must be dropped/added.
   * On 404 (order gone), clear that side locally instead of a wasted cancel+place.
   */
  async _tryAmendLiveQuotes({
    ticker,
    existing,
    quotes,
    wantBidSz,
    wantAskSz,
    inventory,
    market,
    fair,
    now,
    client,
    tick,
    orderExecutor,
    amendBid = true,
    amendAsk = true,
  } = {}) {
    if (!client?.amendOrder || !existing) return { ok: false };
    // Adding a missing side or dropping to zero still needs place/cancel
    const needPlaceBid = quotes.bid != null && wantBidSz > 0 && !existing.bidOrderId;
    const needPlaceAsk = quotes.ask != null && wantAskSz > 0 && !existing.askOrderId;
    const dropBid = existing.bidOrderId && !(quotes.bid != null && wantBidSz > 0);
    const dropAsk = existing.askOrderId && !(quotes.ask != null && wantAskSz > 0);
    if (needPlaceBid || needPlaceAsk || dropBid || dropAsk) {
      return { ok: false, reason: 'side_add_or_drop' };
    }
    if (!amendBid && !amendAsk) {
      return { ok: false, reason: 'nothing_amended' };
    }

    const state = this.context?.registry?.get?.('state-manager')?.botState;
    const askIsNoBid = !this._longOnlyFlat() && inventory <= 0 && quotes.ask != null;
    let bidAmended = false;
    let askAmended = false;
    let clearedGoneSide = false;
    let keptAfterVerify = false;

    const applyGoneSide = (bookSide, verifiedOrder = null) => {
      const orderId = bookSide === 'bid' ? existing.bidOrderId : existing.askOrderId;
      if (orderId) this._harvestGoneOrder(orderId, verifiedOrder);
      if (bookSide === 'bid') {
        existing.bidOrderId = null;
        existing.bid = null;
        existing.bidRemaining = 0;
        existing.bidSize = 0;
      } else {
        existing.askOrderId = null;
        existing.ask = null;
        existing.askRemaining = 0;
        existing.askSize = 0;
      }
      this._sideRegistry?.clear(ticker, bookSide);
      clearedGoneSide = true;
    };

    const keepTrackingSide = (bookSide, verified) => {
      const o = verified?.openMatch || verified?.order;
      const rem = Number(o?.remainingCount ?? o?.remaining_count)
        || Number(existing[bookSide === 'bid' ? 'bidRemaining' : 'askRemaining'])
        || 0;
      const px = Number(o?.yesPrice ?? o?.price) || (
        bookSide === 'bid' ? existing.bid : existing.ask
      );
      const oid = o?.orderId || o?.order_id
        || (bookSide === 'bid' ? existing.bidOrderId : existing.askOrderId);
      if (bookSide === 'bid') {
        existing.bidOrderId = oid;
        if (Number.isFinite(px)) existing.bid = px;
        existing.bidRemaining = Math.max(0, rem);
      } else {
        existing.askOrderId = oid;
        if (Number.isFinite(px)) existing.ask = px;
        existing.askRemaining = Math.max(0, rem);
      }
      this._sideRegistry?.markResting(ticker, bookSide, {
        orderId: oid,
        clientOrderId: o?.clientOrderId || o?.client_order_id || null,
        contracts: Math.max(rem, Number(o?.fillCount) || 0),
        remaining: rem,
        price: px,
        now,
      });
    };

    const amendOne = async ({
      orderId,
      bookSide,
      price,
      wantSz,
      pending,
      localPrice,
      signalType,
      action,
      outcomeSide,
      updatedCid,
    }) => {
      const remKey = bookSide === 'bid' ? 'bidRemaining' : 'askRemaining';
      const rem = Math.max(0, Number(existing[remKey]) || 0);
      if (Math.floor(wantSz) <= 0) {
        return { drop: true };
      }
      // Local rem=0 may be stale after a fill — verify before treating as gone
      if (rem <= 0) {
        const verified = await this._verifyLiveOrderStatus(client, {
          orderId, ticker, bookSide,
        });
        if (verified.resting) {
          keepTrackingSide(bookSide, verified);
          return { kept: true, verified };
        }
        return { gone: true, verified };
      }
      const filled = Number(pending?.fillCount) || 0;
      const totalCount = filled + Math.floor(wantSz);
      // Skip no-op amends (Kalshi returns 400 AMEND_ORDER_NO_OP)
      const samePx = pending?.priceDecimal != null
        && Math.abs(Number(pending.priceDecimal) - Number(localPrice)) < 1e-9;
      const sameSz = Math.abs((Number(pending?.contracts) || 0) - totalCount) < 1e-9
        && Math.abs(rem - Math.floor(wantSz)) < 1e-9;
      if (samePx && sameSz) return { skipped: true };

      // Size-up amends increase exposure — apply worst-case + fill-freeze gates
      const growBy = Math.max(0, Math.floor(wantSz) - rem);
      const amendIncreases = bookSide === 'bid'
        ? inventory >= 0
        : inventory <= 0;
      if (growBy > 0 && amendIncreases) {
        if (this._isFillFrozen(ticker)) {
          return { blocked: true, reason: 'fill_freeze' };
        }
        const worst = this._assertWorstCaseExposureGate({
          ticker,
          direction: bookSide === 'bid' ? 'long' : 'short',
          proposedContracts: growBy,
          localQty: inventory,
        });
        if (!worst.ok) {
          return { blocked: true, reason: worst.reason, worst };
        }
      }

      this._sideRegistry?.markAmending(ticker, bookSide, { orderId, now });
      try {
        // V2: side bid|ask on YES book; price is always YES dollars
        const amended = await client.amendOrder(orderId, {
          ticker,
          side: bookSide,
          price,
          count: totalCount,
          clientOrderId: pending?.clientOrderId
            || (bookSide === 'bid' ? existing.bidClientOrderId : existing.askClientOrderId),
          updatedClientOrderId: updatedCid,
          exchangeIndex: pending?.exchangeIndex ?? existing.exchangeIndex,
        });
        const newCid = amended?.clientOrderId || updatedCid;
        const newFilled = extractFillCount(amended);
        if (pending) {
          pending.clientOrderId = newCid;
          pending.priceDecimal = localPrice;
          pending.contracts = totalCount;
          if (Number.isFinite(newFilled) && newFilled > 0) {
            pending.fillCount = Math.max(filled, newFilled);
          }
        }
        this._recordAmendInStore(pending, {
          orderId,
          ticker,
          side: outcomeSide,
          action,
          priceDecimal: localPrice,
          contracts: totalCount,
          fillCount: pending?.fillCount || filled,
          signalType,
          clientOrderId: newCid,
        });
        this._markLiveQuoteSide(ticker, bookSide, now);
        this._sideRegistry?.markResting(ticker, bookSide, {
          orderId,
          clientOrderId: newCid,
          contracts: totalCount,
          remaining: Math.floor(wantSz),
          price: Number(price),
          now,
        });
        return { amended: true, noOp: Boolean(amended?._amendNoOp) };
      } catch (err) {
        const status = err.status || err.response?.status;
        // Amend 404/error: NEVER clear locally without exchange confirmation
        console.warn(
          `[MakerQuoter] amend ${status || 'err'} ticker=${ticker} side=${bookSide} `
          + `order=${orderId} — verifying with exchange (${err.message})`
        );
        const verified = await this._verifyLiveOrderStatus(client, {
          orderId, ticker, bookSide,
        });
        if (verified.resting) {
          keepTrackingSide(bookSide, verified);
          return { kept: true, verified, amendError: err.message, status };
        }
        return { gone: true, verified, amendError: err.message, status };
      }
    };

    try {
      if (amendBid && existing.bidOrderId && quotes.bid != null && wantBidSz > 0) {
        if (this._sideWithinMinRequote(ticker, 'bid', now)) {
          // leave bid alone this cycle
        } else {
          const pending = (state?.pendingOrders || [])
            .find((p) => p.orderId === existing.bidOrderId);
          const out = await amendOne({
            orderId: existing.bidOrderId,
            bookSide: 'bid',
            price: quotes.bid,
            wantSz: wantBidSz,
            pending,
            localPrice: quotes.bid,
            signalType: 'maker_bid',
            action: 'buy',
            outcomeSide: 'yes',
            updatedCid: `maker-bid-${now}`,
          });
          if (out.gone) {
            applyGoneSide('bid', out.verified?.order || null);
          } else if (out.amended) {
            existing.bid = quotes.bid;
            existing.bidRemaining = Math.floor(wantBidSz);
            existing.bidSize = Math.floor(wantBidSz);
            bidAmended = true;
          } else if (out.kept || out.blocked) {
            // still resting after verify / cap block — do not place a second bid
            keptAfterVerify = true;
          }
        }
      }

      if (amendAsk && existing.askOrderId && quotes.ask != null && wantAskSz > 0) {
        if (this._sideWithinMinRequote(ticker, 'ask', now)) {
          // leave ask alone
        } else {
          const pending = (state?.pendingOrders || [])
            .find((p) => p.orderId === existing.askOrderId);
          const yesWirePx = quotes.ask;
          const localPx = askIsNoBid ? roundTick(1 - quotes.ask, tick) : quotes.ask;
          const out = await amendOne({
            orderId: existing.askOrderId,
            bookSide: 'ask',
            price: yesWirePx,
            wantSz: wantAskSz,
            pending,
            localPrice: localPx,
            signalType: askIsNoBid ? 'maker_no_bid' : 'maker_ask',
            action: askIsNoBid ? 'buy' : 'sell',
            outcomeSide: askIsNoBid ? 'no' : 'yes',
            updatedCid: `maker-ask-${now}`,
          });
          if (out.gone) {
            applyGoneSide('ask', out.verified?.order || null);
          } else if (out.amended) {
            existing.ask = quotes.ask;
            existing.askRemaining = Math.floor(wantAskSz);
            existing.askSize = Math.floor(wantAskSz);
            askAmended = true;
          } else if (out.kept || out.blocked) {
            keptAfterVerify = true;
          }
        }
      }
    } catch (err) {
      console.warn(`[MakerQuoter] amend failed ticker=${ticker}: ${err.message} — fallback cancel+place`);
      return { ok: false, reason: err.message };
    }

    if (!bidAmended && !askAmended) {
      if (clearedGoneSide) {
        this.activeQuotes.set(ticker, existing);
        // Side confirmed gone after verify — allow place of missing side only
        return { ok: false, reason: 'amend_gone_verified', clearedGoneSide: true };
      }
      // Kept resting after amend 404/error — MUST NOT cancel+place (would stack)
      if (keptAfterVerify) {
        this.activeQuotes.set(ticker, existing);
        return {
          ok: true,
          result: {
            quoted: true,
            unchanged: true,
            dryRun: false,
            reason: 'amend_kept_resting',
            quotes,
            inventory,
          },
        };
      }
      return { ok: false, reason: 'nothing_amended' };
    }

    existing.pFair = fair.probUp;
    existing.inventory = inventory;
    existing.closeTime = market.closeTime;
    existing.updatedAt = now;
    this.activeQuotes.set(ticker, existing);
    this._lastLiveQuoteAt.set(ticker, now);
    this.metrics.quotesPlaced += 1;
    this.metrics.lastChangeAt = now;
    void orderExecutor;
    return {
      ok: true,
      result: {
        quoted: true,
        amended: true,
        dryRun: false,
        reason: 'live_amend',
        quotes,
        fair: fair.probUp,
        inventory,
      },
    };
  }

  _registerLiveMakerOrder({
    order,
    intent,
    ticker,
    side,
    action,
    priceDecimal,
    contracts,
    signalType,
    closeTime,
    postOnly = true,
    bookSide = null,
  }) {
    const orderExecutor = this.context?.registry?.get?.('order-executor');
    const om = orderExecutor?.orderManager;
    if (!om || !order) return null;
    const orderId = order.orderId || order.order_id;
    if (!orderId) return null;
    const pending = {
      orderId,
      clientOrderId: intent?.client_order_id || intent?.clientOrderId || null,
      ticker,
      signalType,
      side,
      action,
      contracts,
      fillCount: 0,
      priceCents: Math.round(Number(priceDecimal) * 100),
      priceDecimal: Number(priceDecimal),
      reservedCost: String(action).toLowerCase() === 'sell'
        ? 0
        : Number(priceDecimal) * Number(contracts),
      edge: 0,
      modelProb: 0,
      reason: 'maker_quote',
      placedAt: Date.now(),
      closeTime: closeTime || 0,
      orderStatus: order.status || 'resting',
      postOnly: postOnly !== false,
      dryRun: false,
    };
    om.addPendingOrder(pending);
    if (this.tradingStore) {
      this.tradingStore.saveOrder({
        ...pending,
        status: pending.orderStatus,
        mode: 'LIVE',
      });
    }
    const bSide = bookSide || bookSideFromIntent({
      action,
      outcomeSide: side,
      bookSide: intent?.side,
    });
    if (bSide === 'bid' || bSide === 'ask') {
      this._sideRegistry?.markResting(ticker, bSide, {
        orderId,
        clientOrderId: pending.clientOrderId,
        contracts,
        remaining: contracts,
        price: Number(priceDecimal),
      });
    }
    return pending;
  }

  async _sleep(ms) {
    await new Promise((r) => setTimeout(r, ms));
  }

  /**
   * Cancel live resting quotes and wait until confirmed gone/filled.
   * Returns { ok:false } if any order remains resting — caller must NOT place.
   */
  async _cancelLiveQuotesConfirmed(ticker, {
    timeoutMs = this.cancelAckTimeoutMs,
  } = {}) {
    const orderExecutor = this.context?.registry?.get?.('order-executor');
    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const client = kalshi?.getClient?.();
    const q = this.activeQuotes.get(ticker);
    const ids = q
      ? [q.bidOrderId, q.askOrderId].filter((id) => id && !String(id).startsWith('dry-'))
      : [];

    // Also cancel any pending maker orders for this ticker registered with OM
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    const pendingIds = (state?.pendingOrders || [])
      .filter((o) => {
        const sig = String(o.signalType || '');
        if (o.ticker !== ticker || !sig.startsWith('maker')) return false;
        // Don't cancel in-flight flatten IOC when requoting
        if (/dailystop|preclose|flatten/.test(sig)) return false;
        return true;
      })
      .map((o) => o.orderId)
      .filter(Boolean);
    for (const id of pendingIds) {
      if (!ids.includes(id)) ids.push(id);
    }

    if (!ids.length) {
      this.activeQuotes.delete(ticker);
      return { ok: true, cancelled: 0, gone: true };
    }

    if (!orderExecutor?.canSubmitLive?.() || !client) {
      this.activeQuotes.delete(ticker);
      return { ok: true, cancelled: 0, dry: true };
    }

    const om = orderExecutor?.orderManager;
    const directionForOrderId = (orderId) => {
      if (q?.bidOrderId === orderId) return 'long';
      if (q?.askOrderId === orderId) return 'short';
      const pending = (state?.pendingOrders || []).find((p) => p.orderId === orderId);
      if (pending) {
        const side = String(pending.side || 'yes').toLowerCase();
        const action = String(pending.action || 'buy').toLowerCase();
        if ((action === 'buy' && side === 'no') || (action === 'sell' && side === 'yes')) {
          return 'short';
        }
      }
      return 'long';
    };

    const noteHold = (orderId, status = 'cancel_pending') => {
      const pending = (state?.pendingOrders || []).find((p) => p.orderId === orderId);
      const contracts = Number(pending?.contracts)
        || (q?.bidOrderId === orderId ? Number(q.bidRemaining) : 0)
        || (q?.askOrderId === orderId ? Number(q.askRemaining) : 0)
        || 0;
      const fills = Number(pending?.fillCount) || 0;
      this._exposureHolds.note({
        orderId,
        ticker,
        direction: directionForOrderId(orderId),
        contracts: Math.max(contracts, fills),
        remaining: Math.max(0, Math.max(contracts, fills) - fills) || Math.max(contracts, 1),
        fillCount: fills,
        status,
      });
      // If we don't know size, assume at least max order size worst-case
      if (!(contracts > 0)) {
        const hold = this._exposureHolds._holds.get(orderId);
        if (hold) {
          hold.remaining = Math.max(
            hold.remaining,
            Number(this.maxContractsPerOrder) || this._hardMaxContracts() || 5
          );
        }
      }
    };

    const markCanceled = async (orderId, status = 'canceled', kalshiOrder = null) => {
      // Always prefer a fresh GET for final fill_count — never trust cancel ACK alone
      let verified = kalshiOrder;
      try {
        const again = await client.getOrder(orderId);
        if (again) verified = again;
      } catch (_) { /* keep prior snapshot */ }

      // Harvest fills BEFORE removing pending — cancel/fill race left fill_count=0
      if (om?.harvestOrderFills) {
        try { om.harvestOrderFills(orderId, verified, 'cancel_confirm'); } catch (_) { /* ignore */ }
      }

      const fills = Number(
        verified?.fillCount ?? extractFillCount(verified || {})
      ) || 0;
      const st = String(verified?.status || status || '').toLowerCase();
      const terminal = st === 'canceled' || st === 'cancelled' || st === 'executed';

      if (state) {
        const pending = (state.pendingOrders || []).find((p) => p.orderId === orderId);
        // Keep counting against cap until GET confirms terminal + fill_count
        if (pending) this._noteHoldForPending(pending, { status: 'cancel_pending' });
        else noteHold(orderId, 'cancel_pending');

        if (terminal && verified && Number.isFinite(fills)) {
          // Suspicious: terminal with 0 fills — re-GET once more before releasing
          if (fills === 0) {
            await this._sleep(150);
            try {
              const third = await client.getOrder(orderId);
              if (third) {
                verified = third;
                const fills2 = Number(third.fillCount ?? extractFillCount(third)) || 0;
                if (fills2 > 0 && om?.harvestOrderFills) {
                  om.harvestOrderFills(orderId, third, 'cancel_confirm_reget');
                }
                const conf = this._exposureHolds.confirmTerminal(orderId, {
                  status: third.status || st,
                  fillCount: fills2,
                  contracts: Number(pending?.contracts) || null,
                });
                if (!conf.released) {
                  this._exposureHolds.markCancelUntrusted(orderId);
                }
              } else {
                this._exposureHolds.markCancelUntrusted(orderId);
              }
            } catch (_) {
              this._exposureHolds.markCancelUntrusted(orderId);
            }
          } else {
            // Partial/full fills on terminal order — safe to release hold remainder
            this._exposureHolds.confirmTerminal(orderId, {
              status: st,
              fillCount: fills,
              contracts: Number(pending?.contracts) || null,
            });
          }
        } else {
          // 404 / no body — do NOT trust as zero fills
          this._exposureHolds.markCancelUntrusted(orderId);
        }

        state.pendingOrders = (state.pendingOrders || [])
          .filter((p) => p.orderId !== orderId);
        if (this.tradingStore) {
          try {
            const fillOut = Number(pending?.fillCount)
              || Number(verified?.fillCount)
              || fills
              || 0;
            this.tradingStore.saveOrder({
              ...(pending || { orderId, ticker }),
              orderId,
              ticker,
              status: st || status,
              orderStatus: st || status,
              fillCount: fillOut,
            });
          } catch (_) { /* ignore */ }
        }
      } else {
        noteHold(orderId, 'cancel_pending');
        this._exposureHolds.markCancelUntrusted(orderId);
      }
    };

    if (q?.bidOrderId) {
      this._sideRegistry?.markCanceling(ticker, 'bid', { orderId: q.bidOrderId });
      noteHold(q.bidOrderId, 'canceling');
    }
    if (q?.askOrderId) {
      this._sideRegistry?.markCanceling(ticker, 'ask', { orderId: q.askOrderId });
      noteHold(q.askOrderId, 'canceling');
    }

    for (const orderId of ids) {
      try {
        await client.cancelOrder(orderId, { marketTicker: ticker });
      } catch (_) { /* may already be gone/filled */ }
    }

    const deadline = Date.now() + Math.max(250, Number(timeoutMs) || 3000);
    const remaining = new Set(ids);
    while (remaining.size && Date.now() < deadline) {
      for (const orderId of [...remaining]) {
        try {
          const o = await client.getOrder(orderId);
          const st = String(o?.status || '').toLowerCase();
          if (!o || st === 'canceled' || st === 'cancelled' || st === 'executed') {
            remaining.delete(orderId);
            await markCanceled(orderId, st === 'executed' ? 'executed' : 'canceled', o);
            this._sideRegistry?.clearOrderId(orderId);
          }
        } catch (err) {
          const code = err?.response?.status ?? err?.status;
          if (code === 404 || !code) {
            remaining.delete(orderId);
            // 404 is not proof of 0 fills — hold until reconcile
            await markCanceled(orderId, 'canceled', null);
            this._sideRegistry?.clearOrderId(orderId);
          }
        }
      }
      if (remaining.size) await this._sleep(120);
    }

    if (remaining.size) {
      // Re-query open orders — trust exchange
      try {
        const open = await client.fetchOpenOrders({ ticker, limit: 50 });
        const still = open.filter((o) => remaining.has(o.orderId));
        if (still.length) {
          console.error(
            `[MakerQuoter] CANCEL UNCONFIRMED ticker=${ticker} stillResting=`
            + still.map((o) => o.orderId).join(',')
          );
          // Keep canceling status — must not place until confirmed
          return {
            ok: false,
            reason: 'cancel_unconfirmed',
            remaining: still.map((o) => o.orderId),
          };
        }
        // Open-orders says gone — mark any leftover ids canceled (still hold exposure)
        for (const orderId of remaining) {
          await markCanceled(orderId, 'canceled');
          this._sideRegistry?.clearOrderId(orderId);
        }
        remaining.clear();
      } catch (err) {
        console.error(`[MakerQuoter] cancel confirm re-query failed: ${err.message}`);
        return { ok: false, reason: 'cancel_requery_failed', error: err.message };
      }
    }

    this.activeQuotes.delete(ticker);
    this._sideRegistry?.clear(ticker, 'bid');
    this._sideRegistry?.clear(ticker, 'ask');
    if (this.tradingStore) {
      try { this.tradingStore.removePaperQuote(`paper-${ticker}`); } catch (_) { /* ignore */ }
    }
    return { ok: true, cancelled: ids.length };
  }

  /**
   * Reconcile local maker state with Kalshi position + resting orders for ticker.
   * On mismatch: adopt exchange, log loudly, block new inventory until consistent.
   */
  async reconcileTickerLive(ticker, { force = false, now = Date.now() } = {}) {
    if (this.dryRun || !ticker) return { ok: true, skipped: true };
    const last = this._lastLiveReconcileAt.get(ticker) || 0;
    if (!force && this.liveReconcileMs > 0 && (now - last) < this.liveReconcileMs) {
      return this._lastLiveReconcile.get(ticker) || { ok: true, skipped: true };
    }
    this._lastLiveReconcileAt.set(ticker, now);

    const kalshi = this.context?.registry?.get?.('kalshi-market-data');
    const client = kalshi?.getClient?.();
    const state = this.context?.registry?.get?.('state-manager')?.botState;
    if (!client || !state) {
      const out = { ok: false, reason: 'no_client' };
      this._lastLiveReconcile.set(ticker, out);
      return out;
    }

    let positions = [];
    let openOrders = [];
    try {
      const allPos = await client.fetchPositions(
        this.context?.config?.SERIES_TICKER || undefined
      );
      positions = (allPos || []).filter((p) => p.ticker === ticker);
      openOrders = await client.fetchOpenOrders({ ticker, limit: 50 });
    } catch (err) {
      const out = { ok: false, reason: 'fetch_failed', error: err.message };
      this._lastLiveReconcile.set(ticker, out);
      this._liveInventoryBlockedUntil = now + this.liveReconcileMs;
      console.error(`[MakerQuoter] LIVE RECONCILE FETCH FAILED ${ticker}: ${err.message}`);
      return out;
    }

    const exchQty = signedContractsFromPositions(
      positions.map((p) => ({
        ticker: p.ticker,
        side: p.side,
        contracts: p.contracts,
        remainingContracts: p.contracts,
        dryRun: false,
      })),
      ticker
    );
    const localQty = this._liveInventory(ticker, state);
    const makerOrders = (openOrders || []).filter((o) => {
      const cid = String(o.clientOrderId || '');
      return cid.startsWith('maker-');
    });

    // Count resting maker orders per side (bid=yes buy, ask=yes sell or no buy)
    const restingBySide = { bid: 0, ask: 0 };
    const byBook = { bid: [], ask: [] };
    for (const o of makerOrders) {
      const side = String(o.outcomeSide || '').toLowerCase();
      const action = String(o.action || 'buy').toLowerCase();
      const book = (action === 'buy' && side === 'yes')
        ? 'bid'
        : (String(o.bookSide || '').toLowerCase() === 'bid' ? 'bid' : 'ask');
      restingBySide[book] += 1;
      byBook[book].push(o);
    }

    const qtyMismatch = Math.abs(exchQty - localQty) > 1e-6;
    const restingStack = restingBySide.bid > 1 || restingBySide.ask > 1;

    // Stacking is the dangerous case: cancel extras (keep closest to target),
    // confirm cancels, then pause until clear.
    if (restingStack) {
      console.error(
        `[MakerQuoter] LIVE RECONCILE MISMATCH ticker=${ticker} `
        + `localQty=${localQty} exchQty=${exchQty} `
        + `restingBid=${restingBySide.bid} restingAsk=${restingBySide.ask}`
      );
      const qTarget = this.activeQuotes.get(ticker) || {};
      const pickClosest = (list, targetPx) => {
        if (!list.length) return null;
        if (!(Number.isFinite(targetPx))) return list[list.length - 1];
        let best = list[0];
        let bestDist = Math.abs((Number(best.yesPrice) || 0) - targetPx);
        for (const o of list.slice(1)) {
          const d = Math.abs((Number(o.yesPrice) || 0) - targetPx);
          if (d + 1e-12 < bestDist) {
            best = o;
            bestDist = d;
          }
        }
        return best;
      };
      const cancelled = [];
      const kept = { bid: null, ask: null };
      for (const book of ['bid', 'ask']) {
        const list = byBook[book];
        if (!list.length) continue;
        const targetPx = book === 'bid' ? qTarget.bid : qTarget.ask;
        const keep = list.length === 1 ? list[0] : pickClosest(list, targetPx);
        kept[book] = keep;
        for (const o of list) {
          if (o === keep) continue;
          // Do NOT markCanceling on the side slot — that would displace the kept order.
          this._sideRegistry?.noteExtraCancel(ticker, book, o.orderId);
          try {
            await client.cancelOrder(o.orderId, { marketTicker: ticker });
            cancelled.push(o.orderId);
          } catch (_) { /* ignore */ }
        }
        // Re-assert kept order owns the side after canceling extras
        this._sideRegistry?.markResting(ticker, book, {
          orderId: keep.orderId,
          clientOrderId: keep.clientOrderId || null,
          contracts: Number(keep.remainingCount) || 0,
          remaining: Number(keep.remainingCount) || 0,
          price: keep.yesPrice ?? null,
          now,
        });
      }
      // Confirm extras are gone before allowing new places
      const deadline = now + Math.max(500, Number(this.cancelAckTimeoutMs) || 3000);
      const pendingCancel = new Set(cancelled);
      while (pendingCancel.size && Date.now() < deadline) {
        for (const orderId of [...pendingCancel]) {
          try {
            const o = await client.getOrder(orderId);
            const st = String(o?.status || '').toLowerCase();
            if (!o || st === 'canceled' || st === 'cancelled' || st === 'executed') {
              pendingCancel.delete(orderId);
              this._sideRegistry?.clearExtraCancel(orderId);
            }
          } catch (err) {
            const code = err?.response?.status ?? err?.status;
            if (code === 404 || !code) {
              pendingCancel.delete(orderId);
              this._sideRegistry?.clearExtraCancel(orderId);
            }
          }
        }
        if (pendingCancel.size) await this._sleep(100);
      }
      const pauseMs = this.liveTickerStackPauseMs || LIVE_RATE_DEFAULTS.LIVE_TICKER_STACK_PAUSE_MS;
      // Pause until cancels confirmed; extend if still unconfirmed
      const pauseUntil = pendingCancel.size
        ? Date.now() + pauseMs
        : Date.now() + Math.min(pauseMs, 1500);
      this._liveTickerPausedUntil.set(ticker, pauseUntil);
      this._liveInventoryBlockedUntil = Date.now() + Math.max(this.liveReconcileMs, pauseMs);
      if (kept.bid || kept.ask) {
        const q = this.activeQuotes.get(ticker) || { ticker };
        q.bidOrderId = kept.bid?.orderId || null;
        q.askOrderId = kept.ask?.orderId || null;
        q.bid = kept.bid?.yesPrice ?? q.bid ?? null;
        q.ask = kept.ask?.yesPrice ?? q.ask ?? null;
        q.bidRemaining = Number(kept.bid?.remainingCount) || q.bidRemaining || 0;
        q.askRemaining = Number(kept.ask?.remainingCount) || q.askRemaining || 0;
        this.activeQuotes.set(ticker, q);
      }
      const out = {
        ok: false,
        mismatch: true,
        reason: 'resting_stack',
        localQty,
        exchQty,
        restingBySide,
        cancelledExtras: cancelled,
        unconfirmedCancels: [...pendingCancel],
        blockAddInventory: true,
        pauseTicker: true,
      };
      this._lastLiveReconcile.set(ticker, out);
      return out;
    }

    if (qtyMismatch) {
      console.error(
        `[MakerQuoter] LIVE RECONCILE MISMATCH ticker=${ticker} `
        + `localQty=${localQty} exchQty=${exchQty} `
        + `restingBid=${restingBySide.bid} restingAsk=${restingBySide.ask}`
      );
      // Trust exchange: rebuild openPositions for this ticker from positions
      state.openPositions = (state.openPositions || []).filter(
        (p) => p.ticker !== ticker || p.dryRun
      );
      for (const kp of positions) {
        if (!(kp.contracts > 0) || !kp.side) continue;
        const exposure = Number(kp.marketExposure);
        let priceDecimal = 0.5;
        let totalCost = 0;
        if (Number.isFinite(exposure) && exposure > 0) {
          totalCost = exposure;
          priceDecimal = kp.side === 'no'
            ? Math.min(0.99, Math.max(0.01, 1 - exposure / kp.contracts))
            : Math.min(0.99, Math.max(0.01, exposure / kp.contracts));
        }
        state.openPositions.push({
          orderId: `reconciled-${kp.ticker}-${kp.side}`,
          clientOrderId: 'reconciled',
          ticker: kp.ticker,
          type: 'RECONCILED',
          side: kp.side,
          contracts: kp.contracts,
          filledContracts: kp.contracts,
          remainingContracts: kp.contracts,
          priceDecimal,
          totalCost,
          entryTime: now,
          closeTime: 0,
          status: 'executed',
        });
      }
      // Reset this ticker's inventory then adopt exchange legs
      const invReset = this._inv(ticker);
      invReset.qty = 0;
      invReset.avgEntry = 0;
      invReset.openedAt = null;
      this.adoptLivePositions(
        state.openPositions.filter((p) => !p.dryRun && p.ticker === ticker),
        { clear: false }
      );
      this._inv(ticker).qty = exchQty;

      // Cancel ALL resting orders on this ticker; freeze until next reconcile agrees
      const cancelledAll = [];
      for (const o of makerOrders) {
        try {
          await client.cancelOrder(o.orderId, { marketTicker: ticker });
          cancelledAll.push(o.orderId);
          this._sideRegistry?.noteExtraCancel(
            ticker,
            (String(o.action).toLowerCase() === 'buy'
              && String(o.outcomeSide).toLowerCase() === 'yes')
              ? 'bid'
              : 'ask',
            o.orderId
          );
        } catch (_) { /* ignore */ }
      }
      this.activeQuotes.delete(ticker);
      this._sideRegistry?.clear(ticker, 'bid');
      this._sideRegistry?.clear(ticker, 'ask');
      // Keep exposure holds until a later agreeing reconcile releases them
      for (const id of cancelledAll) {
        this._exposureHolds.markCancelUntrusted(id);
      }
      this._fillFreezeTickers.set(ticker, {
        since: now,
        localQty: exchQty,
        reason: 'qty_mismatch',
      });
      const pauseMs = this.liveTickerStackPauseMs || LIVE_RATE_DEFAULTS.LIVE_TICKER_STACK_PAUSE_MS;
      this._liveTickerPausedUntil.set(ticker, now + pauseMs);
      this._liveInventoryBlockedUntil = now + Math.max(this.liveReconcileMs, pauseMs);

      const out = {
        ok: false,
        mismatch: true,
        reason: 'qty_mismatch',
        localQty,
        exchQty,
        restingBySide,
        cancelledAll,
        blockAddInventory: true,
        pauseTicker: true,
        fillFreeze: true,
      };
      this._lastLiveReconcile.set(ticker, out);
      return out;
    }

    // Consistent — clear block / fill freeze / exposure holds for this ticker
    if (this._liveInventoryBlockedUntil && now >= this._liveInventoryBlockedUntil) {
      this._liveInventoryBlockedUntil = 0;
    }
    this._clearFillFreeze(ticker);
    this._exposureHolds.releaseTicker(ticker);
    this._inv(ticker).qty = exchQty;
    const out = {
      ok: true,
      mismatch: false,
      localQty,
      exchQty,
      restingBySide,
      blockAddInventory: false,
      fillFreeze: false,
    };
    this._lastLiveReconcile.set(ticker, out);
    return out;
  }

  /**
   * Public entry: per-ticker single-flight. While place/cancel/reconcile is in
   * flight, later ticks coalesce into one follow-up run (never pile concurrent
   * live writes for the same market).
   */
  async quoteMarket(args = {}) {
    const ticker = args?.ticker;
    if (!this.enabled || !ticker) return { quoted: false };
    if (this._quoteInFlight.get(ticker)) {
      this._quoteCoalesce.set(ticker, true);
      return { quoted: false, reason: 'in_flight' };
    }
    this._quoteInFlight.set(ticker, true);
    try {
      let result;
      do {
        this._quoteCoalesce.set(ticker, false);
        result = await this._quoteMarketOnce(args);
      } while (this._quoteCoalesce.get(ticker));
      return result;
    } finally {
      this._quoteInFlight.delete(ticker);
      this._quoteCoalesce.delete(ticker);
    }
  }

  async _quoteMarketOnce({ ticker }) {
    if (!this.enabled || !ticker) return { quoted: false };
    const now = Date.now();
    const kill = this._checkLiveKill();
    if (kill.killed) {
      await this.cancelQuotes(ticker);
      await this._logLiveKillThrottled(kill.source, { sleepMs: 250 });
      return { quoted: false, reason: 'live_kill', source: kill.source };
    }
    const dailyStop = await this._gateDailyLossStop({ now, source: 'quoteMarket' });
    if (dailyStop) return { ...dailyStop, quoted: false };
    if (this.isToxicCooldownActive(ticker, now)) {
      return { quoted: false, reason: 'toxic_cooldown' };
    }

    const orderExecutor = this.context.registry.get('order-executor');
    this.dryRun = !orderExecutor?.canSubmitLive?.();

    const state = this.context.registry.get('state-manager').botState;
    const kalshi = this.context.registry.get('kalshi-market-data');
    const liveClient = !this.dryRun ? kalshi?.getClient?.() : null;

    // Global 429 circuit — pause all live quoting while open
    if (!this.dryRun && liveClient?.writeCircuit?.isOpen?.()) {
      return {
        quoted: false,
        reason: 'live_429_circuit',
        remainingMs: liveClient.writeCircuit.remainingMs(),
      };
    }

    // Per-ticker pause after resting-stack cleanup
    const pausedUntil = this._liveTickerPausedUntil.get(ticker) || 0;
    if (!this.dryRun && now < pausedUntil) {
      return {
        quoted: false,
        reason: 'ticker_paused_stack',
        remainingMs: pausedUntil - now,
      };
    }

    // Wall-clock stale-book watchdog (root cause of stranded quotes / stale fills)
    const freshness = await this._enforceBookFreshness(ticker, now);
    if (freshness.stale && !this.dryRun) {
      return {
        quoted: false,
        reason: 'stale_book_silence',
        ageMs: freshness.ageMs,
      };
    }

    // Live: reconcile with exchange before sizing/placing
    let liveReconcile = null;
    if (!this.dryRun) {
      liveReconcile = await this.reconcileTickerLive(ticker, { now });
      if (liveReconcile?.ok === false && liveReconcile?.reason === 'fetch_failed') {
        return { quoted: false, reason: 'live_reconcile_failed', liveReconcile };
      }
      if (liveReconcile?.pauseTicker || liveReconcile?.reason === 'resting_stack') {
        return {
          quoted: false,
          reason: 'resting_stack',
          liveReconcile,
        };
      }
    }

    const bookQuotes = this._quotesWithDepth(
      ticker,
      kalshi.getWs?.()?.getQuotes?.(ticker)
    );
    const bookUpdatedAt = kalshi.getWs?.()?.getBookUpdatedAt?.(ticker)
      ?? bookQuotes?.bookUpdatedAt
      ?? this._lastBookTs.get(ticker)
      ?? null;
    const invRow = this._inv(ticker);
    const inventory = this._liveInventory(ticker, state);
    if (!this.dryRun) invRow.qty = inventory;

    // Resolve close time even if market row briefly drops out of activeMarkets
    const market = state.activeMarkets.find((m) => m.ticker === ticker);
    const closeTime = market?.closeTime
      ?? invRow.closeTime
      ?? null;
    if (Number.isFinite(closeTime)) this._touchCloseTime(ticker, closeTime);

    const bestBid = bookQuotes?.yesBid?.price ?? market?.yesBid;
    const bestAsk = bookQuotes?.yesAsk?.price ?? market?.yesAsk;
    const noNewSecs = this.noNewInventorySecs;
    const flattenSecs = this.flattenSecs;
    const exitUrgencyStart = this.exitUrgencyStartSec ?? DEFAULT_EXIT_URGENCY_START_SEC;
    const secondsUntilClose = Number.isFinite(closeTime)
      ? (closeTime - now) / 1000
      : Infinity;

    // Active inventory stop-loss (live + paper), kept active through close
    if (inventory !== 0) {
      const stopResult = await this._maybeInventoryStopLoss(ticker, {
        bestBid,
        bestAsk,
        inventory,
        avgEntry: invRow.avgEntry,
        now,
      });
      if (stopResult) return stopResult;
    }

    // Flatten window: actively exit remaining signed inventory (long AND short).
    // Runs even if the market row is missing from activeMarkets, as long as we
    // have a closeTime + BBO — prevents expiry traps after quiet books.
    if (secondsUntilClose <= flattenSecs) {
      if (inventory !== 0) {
        if (this.dryRun && this.flattenAllowTaker) {
          const flat = await this._flattenPaperInventory(ticker, {
            bestBid,
            bestAsk,
            reason: 'pre_close_flatten',
          });
          return {
            quoted: false,
            reason: 'pre_close_flatten',
            ...flat,
          };
        }
        if (!this.dryRun) {
          const flat = await this._flattenLiveInventory(ticker, {
            bestBid,
            bestAsk,
            reason: 'pre_close_flatten',
            now,
          });
          return {
            quoted: false,
            reason: flat.exhausted
              ? 'pre_close_flatten_exhausted'
              : (flat.deferred ? (flat.reason || 'pre_close_flatten_deferred') : 'pre_close_flatten'),
            ...flat,
          };
        }
        // Taker-disabled paper: need market row to continue one-sided quoting
        if (!market) return { quoted: false, reason: 'pre_close_no_market' };
      } else {
        await this.cancelQuotes(ticker);
        return { quoted: false, reason: 'pre_close_flat' };
      }
    }

    if (!market) return { quoted: false, reason: 'no_market' };

    const timeRemainingMs = market.closeTime - now;

    // Stop-loss re-entry cooldown: no new opening quotes on this ticker
    if (inventory === 0) {
      const coolUntil = this._stopLossCooldownByTicker.get(ticker) || 0;
      if (now < coolUntil) {
        await this.cancelQuotes(ticker);
        return { quoted: false, reason: 'stop_loss_cooldown' };
      }
    }

    // NEW_ENTRY_CUTOFF_SEC / no-new-inventory: block inventory-increasing quotes
    // qty===0 → stop; qty>0 → ask-only (sell YES); qty<0 → bid-only (buy YES)
    if (secondsUntilClose <= noNewSecs && inventory === 0) {
      await this.cancelQuotes(ticker);
      return { quoted: false, reason: 'pre_close_no_inventory' };
    }

    // Reject uninitialized / $0.00 / crossed / overly wide books before posting quotes.
    // Runs AFTER flatten/stop-loss so inventory exits still work on sparse books.
    // Newly discovered markets (REST stub before WS) wait for a real two-sided book.
    if (!isValidQuoteBook(bestBid, bestAsk, this.maxQuoteBookSpread)) {
      await this.cancelQuotes(ticker);
      return {
        quoted: false,
        reason: 'invalid_book',
        bestBid,
        bestAsk,
        maxQuoteBookSpread: this.maxQuoteBookSpread,
      };
    }

    // Exit urgency: one-sided exit quoting starts at EXIT_URGENCY_START_SEC (default 180)
    const askOnly = secondsUntilClose <= exitUrgencyStart && inventory > 0;
    const bidOnly = secondsUntilClose <= exitUrgencyStart && inventory < 0;

    const floorStrike = state.marketOpenPrices?.[ticker] || market.floorStrike;
    const spot = state.btcPrice?.coinbase || state.btcPrice?.binance;
    if (!floorStrike || !spot) return { quoted: false, reason: 'missing_spot_or_strike' };

    // Valid two-sided book guaranteed above — mid is always well-defined here
    const kalshiMid = (bestBid + bestAsk) / 2;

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

    // Slot duration: never pass NaN into fairProbUp (returns pinned 0.5)
    let totalDurationMs = Number(market.closeTime) - Number(market.openTime);
    if (!Number.isFinite(totalDurationMs) || totalDurationMs <= 0) {
      totalDurationMs = Number(this.context?.config?.SLOT_DURATION) * 1000
        || DEFAULT_SLOT_DURATION_MS;
    }

    const probModel = this.context.registry.get('probability-model');
    const fairRaw = probModel.calculateImpliedProbability(
      spot,
      floorStrike,
      timeRemainingMs,
      totalDurationMs,
      this.context.registry.get('binance-price-feed')?.getFeed?.() || null,
      observed,
      // Pass null anchors so MakerQuoter owns consensus blend (avoids double-shrink)
      { kalshiMid: null, polymarketLeadLag: null }
    );
    const rawProbUp = Number.isFinite(fairRaw?.rawProbUp)
      ? fairRaw.rawProbUp
      : (Number.isFinite(fairRaw?.probUp) ? fairRaw.probUp : 0.5);
    const anchored = this._anchorFairValue({
      rawProb: rawProbUp,
      kalshiMid,
      polymarketLeadLag,
      spot,
      floorStrike,
    });
    const fair = {
      ...fairRaw,
      probUp: anchored.probUp,
      rawProbUp,
      kalshiShrink: anchored.kalshiShrink,
      polyLeadLagAdj: anchored.polyLeadLagAdj,
    };

    const tau = effectiveTau(timeRemainingMs / 1000, { observedPrints: observed }) / 900;
    const sigmaP = Math.max(0.02, Math.min(0.5, fair.remainingSigma * 10 || 0.05));
    const structure = market.priceLevelStructure || 'tapered_deci_cent';
    const bounds = priceBounds(structure);
    const tick = tickForPrice(fair.probUp, structure);
    this._trackBookMid(ticker, bestBid, bestAsk, now);
    const halfSpread = this._scaledHalfSpread(now, { secondsUntilClose });

    const preCloseSkew = askOnly || bidOnly;
    // Additive cents/contract skew (0 → pure AS_GAMMA). Shifts pFair so reservation
    // moves toward exiting inventory immediately (e.g. 15 contracts × 0.2¢ = 3¢).
    const invSkewDollars = this._inventorySkewDollars(inventory);
    const pFairSkewed = Math.max(
      bounds.minPrice,
      Math.min(bounds.maxPrice, fair.probUp - invSkewDollars)
    );
    // When cents skew is active, still keep AS_GAMMA; when skew=0, pure AS_GAMMA.
    const asGamma = this.inventorySkewCentsPerContract > 0
      ? this.gamma
      : this.gamma;
    const rawQuotes = quotePrices({
      pFair: pFairSkewed,
      inventory,
      // Boost inventory skew in the pre-close one-sided window
      gamma: preCloseSkew
        ? asGamma * (1 + Math.min(3, (exitUrgencyStart - secondsUntilClose) / Math.max(1, exitUrgencyStart)))
        : asGamma,
      sigmaP,
      tau: Math.max(tau, preCloseSkew ? 0.05 : 0.01),
      delta: halfSpread,
      tick,
      minPrice: bounds.minPrice,
      maxPrice: bounds.maxPrice,
    });
    rawQuotes.inventorySkewDollars = invSkewDollars;
    rawQuotes.pFairSkewed = pFairSkewed;

    if (askOnly) {
      // Progressively tighten ask toward bestBid + tick (still post_only)
      const span = Math.max(1, exitUrgencyStart - flattenSecs);
      const urgency = Math.min(1, Math.max(0, (exitUrgencyStart - secondsUntilClose) / span));
      const floorAsk = Number.isFinite(bestBid) ? bestBid + tick : tick;
      if (Number.isFinite(rawQuotes.ask)) {
        rawQuotes.ask = roundTick(rawQuotes.ask * (1 - urgency) + floorAsk * urgency, tick);
      } else {
        rawQuotes.ask = roundTick(floorAsk, tick);
      }
      rawQuotes.bid = null;
    } else if (bidOnly) {
      const span = Math.max(1, exitUrgencyStart - flattenSecs);
      const urgency = Math.min(1, Math.max(0, (exitUrgencyStart - secondsUntilClose) / span));
      const ceilBid = Number.isFinite(bestAsk) ? bestAsk - tick : (1 - tick);
      if (Number.isFinite(rawQuotes.bid)) {
        rawQuotes.bid = roundTick(rawQuotes.bid * (1 - urgency) + ceilBid * urgency, tick);
      } else {
        rawQuotes.bid = roundTick(ceilBid, tick);
      }
      rawQuotes.ask = null;
    }

    // Directional toxic-flow shield (spot micro-momentum + Poly WS lead-lag)
    const shield = this.legacyLongOnly
      ? { direction: null, suppressBid: false, suppressAsk: false, spotReturnBps: 0, leadLagDelta: polymarketLeadLag }
      : this.toxic.directionalShield({
        leadLagDelta: polymarketLeadLag,
        toxicMomentumBps: this.toxicMomentumBps,
        toxicPolyDelta: this.toxicPolyDelta,
        lookbackMs: this.toxicMomentumMs,
        nowTs: now,
      });
    if (shield.suppressBid && !askOnly) {
      rawQuotes.bid = null;
    }
    if (shield.suppressAsk && !bidOnly) {
      rawQuotes.ask = null;
    }
    // Optional: shade ask down when long + downward flow (faster exit)
    if (shield.direction === 'down' && inventory > 0 && Number.isFinite(rawQuotes.ask)) {
      rawQuotes.ask = roundTick(Math.max(tick, rawQuotes.ask - tick), tick);
    }
    if (shield.direction === 'up' && inventory < 0 && Number.isFinite(rawQuotes.bid)) {
      rawQuotes.bid = roundTick(Math.min(1 - tick, rawQuotes.bid + tick), tick);
    }

    // BTC-momentum adverse-selection filter (default OFF) — after toxic shield,
    // before exit-protect so exits still get floor/cap treatment.
    const momFilter = evaluateAdverseSelection({
      enabled: this.momentumFilterEnabled,
      spotReturnBps: shield.spotReturnBps
        ?? this.toxic?.spotReturnBps?.(this.toxicMomentumMs, now)
        ?? 0,
      bookMidDrift: this._bookMidTracker.drift(ticker, this.toxicMomentumMs, now),
      spot,
      floorStrike,
      secondsUntilClose,
      slotDurationSec: (Number.isFinite(totalDurationMs) ? totalDurationMs : DEFAULT_SLOT_DURATION_MS) / 1000,
      momentumBps: this.momentumFilterBps,
      midDriftThreshold: this.momentumFilterMidDrift,
      strikeProximityPct: this.momentumFilterStrikePct,
      widenTicks: this.momentumFilterWidenTicks,
      minSecondsToClose: this.momentumFilterMinSec,
      inventory,
    });
    this._lastMomentumFilter = momFilter;
    if (momFilter.active && momFilter.reason !== 'idle') {
      const filtered = applyAdverseSelectionToQuotes({
        bid: askOnly ? null : rawQuotes.bid,
        ask: bidOnly ? null : rawQuotes.ask,
        inventory,
        tick,
        filter: momFilter,
        roundFn: roundTick,
      });
      // Respect one-sided pre-close windows: never reintroduce a blocked side.
      if (!askOnly) rawQuotes.bid = filtered.bid;
      if (!bidOnly) rawQuotes.ask = filtered.ask;
    }

    // Anti-panic-dump exit guard (before post_only clamp)
    const protectedQuotes = this._applyExitProtect({
      bid: rawQuotes.bid,
      ask: rawQuotes.ask,
      inventory,
      avgEntry: invRow.avgEntry,
      openedAt: invRow.openedAt,
      pFair: fair.probUp,
      secondsUntilClose,
      tick,
      now,
    });
    rawQuotes.bid = protectedQuotes.bid;
    rawQuotes.ask = protectedQuotes.ask;

    // Strict post_only: never cross the live Kalshi BBO (live + DRY_RUN)
    const clamped = clampPostOnlyQuotes({
      bid: askOnly ? null : rawQuotes.bid,
      ask: bidOnly ? null : rawQuotes.ask,
      bestBid,
      bestAsk,
      tick,
      minPrice: bounds.minPrice,
      maxPrice: bounds.maxPrice,
    });
    if (clamped.bid == null && clamped.ask == null) {
      await this.cancelQuotes(ticker);
      return {
        quoted: false,
        reason: clamped.reason || 'post_only_reject',
        bestBid,
        bestAsk,
        fair: fair.probUp,
        shield,
      };
    }

    const quotes = {
      ...rawQuotes,
      bid: clamped.bid,
      ask: clamped.ask,
      bidRejected: clamped.bidRejected,
      askRejected: clamped.askRejected,
      postOnlyReason: clamped.reason,
      halfSpread,
      shield,
      momentumFilter: momFilter,
      regimeAdaptive: this._lastRegimeAdaptive || null,
      exitProtect: protectedQuotes.protectedSide,
    };

    const existing = this.activeQuotes.get(ticker);
    // Entering one-sided pre-close: clear the blocked side
    if (this.dryRun && existing && askOnly && (existing.bid != null || existing.bidRemaining > 0)) {
      existing.bid = null;
      existing.bidRemaining = 0;
      existing.bidSize = 0;
      existing.bidOrderId = null;
      existing.askOnly = true;
      existing.bidOnly = false;
      existing.closeTime = market.closeTime;
      if (this.tradingStore) this.tradingStore.savePaperQuote({ ...existing, mode: this._paperMode() });
    }
    if (this.dryRun && existing && bidOnly && (existing.ask != null || existing.askRemaining > 0)) {
      existing.ask = null;
      existing.askRemaining = 0;
      existing.askSize = 0;
      existing.askOrderId = null;
      existing.bidOnly = true;
      existing.askOnly = false;
      existing.closeTime = market.closeTime;
      if (this.tradingStore) this.tradingStore.savePaperQuote({ ...existing, mode: this._paperMode() });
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
      existing.bidOnly = Boolean(bidOnly);
      existing.quoteCycle = this.metrics.quoteCycles;
      // Replenish a fully-filled side only after cooldown + inventory room
      if (quotes.bid != null && !askOnly) this._maybeReplenishSide(existing, 'bid', quotes.bid, tick);
      if (quotes.ask != null && !bidOnly) this._maybeReplenishSide(existing, 'ask', quotes.ask, tick);
      return {
        quoted: true,
        unchanged: true,
        dryRun: true,
        quotes,
        askOnly: Boolean(askOnly),
        bidOnly: Boolean(bidOnly),
        shield,
      };
    }

    // Preview live sizes for hysteresis / cap enforcement (resting counts against room)
    const previewBidPx = quotes.bid;
    const previewAskPx = quotes.ask;
    const previewBidSize = previewBidPx != null && !askOnly
      ? Math.min(
        inventory >= 0
          ? this._openingSizeCap(previewBidPx, secondsUntilClose)
          : this._maxContractsForPrice(previewBidPx),
        Math.max(0, this._buyRoom(ticker, previewBidPx))
      )
      : 0;
    const previewAskSize = previewAskPx != null && !bidOnly
      ? Math.min(
        inventory <= 0
          ? this._openingSizeCap(previewAskPx, secondsUntilClose)
          : this._maxContractsForPrice(previewAskPx),
        Math.max(0, this._sellRoom(ticker, previewAskPx))
      )
      : 0;

    // LIVE: min re-quote interval (per side) + post-fill cooldown + hysteresis.
    // Cancel/replace when price moved ≥1¢ OR target size changed (esp. cap shrink),
    // or a side is missing — but not in a tight loop after fills.
    if (!this.dryRun && existing && (existing.bidOrderId || existing.askOrderId)) {
      const hyst = this.liveRequoteHysteresis || TICK;
      const bidNear = (quotes.bid == null && existing.bid == null)
        || (quotes.bid != null && existing.bid != null
          && Math.abs(quotes.bid - existing.bid) + 1e-12 < hyst);
      const askNear = (quotes.ask == null && existing.ask == null)
        || (quotes.ask != null && existing.ask != null
          && Math.abs(quotes.ask - existing.ask) + 1e-12 < hyst);
      const needBid = quotes.bid != null && !existing.bidOrderId && previewBidSize > 0;
      const needAsk = quotes.ask != null && !existing.askOrderId && previewAskSize > 0;
      const existingBidSz = Math.max(0, Number(existing.bidRemaining ?? existing.bidSize) || 0);
      const existingAskSz = Math.max(0, Number(existing.askRemaining ?? existing.askSize) || 0);
      const wantBidSz = quotes.bid != null ? previewBidSize : 0;
      const wantAskSz = quotes.ask != null ? previewAskSize : 0;
      const sizeChanged = (existing.bidOrderId && Math.abs(existingBidSz - wantBidSz) > 1e-9)
        || (existing.askOrderId && Math.abs(existingAskSz - wantAskSz) > 1e-9)
        || (existing.bidOrderId && wantBidSz <= 0)
        || (existing.askOrderId && wantAskSz <= 0);
      const mustDropSide = (existing.bidOrderId && wantBidSz <= 0)
        || (existing.askOrderId && wantAskSz <= 0);
      const mustShrink = sizeChanged && (
        wantBidSz < existingBidSz - 1e-9 || wantAskSz < existingAskSz - 1e-9
      );
      const mustDropOrShrink = sizeChanged && (mustDropSide
        || wantBidSz <= 0 || wantAskSz <= 0
        || mustShrink);
      const postFillCool = this._withinPostFillRequoteCooldown(ticker, now);
      const bidCool = this._sideWithinMinRequote(ticker, 'bid', now);
      const askCool = this._sideWithinMinRequote(ticker, 'ask', now);
      const bothSidesCool = (!existing.bidOrderId || bidCool) && (!existing.askOrderId || askCool);
      const inExitUrgency = secondsUntilClose <= exitUrgencyStart;
      // Live: price far-from-touch off a fresh REST book so our own resting
      // orders cannot masquerade as the market touch (Jan 1 1045/exit bug).
      // Throttle REST reads to protect write-path rate limits; always refresh
      // inside exit urgency (still ≥500ms between REST calls per ticker).
      let touchBid = bestBid;
      let touchAsk = bestAsk;
      let touchBookUpdatedAt = bookUpdatedAt;
      if (liveClient?.fetchOrderbook) {
        if (!this._lastTouchRestAt) this._lastTouchRestAt = new Map();
        const lastRest = this._lastTouchRestAt.get(ticker) || 0;
        const restGapMs = inExitUrgency ? 500 : 1000;
        if (now - lastRest >= restGapMs) {
          try {
            const freshTouch = await this._fetchFreshBookBbo(ticker, {
              bestBid, bestAsk,
            });
            this._lastTouchRestAt.set(ticker, now);
            if (Number.isFinite(freshTouch.bestBid)) touchBid = freshTouch.bestBid;
            if (Number.isFinite(freshTouch.bestAsk)) touchAsk = freshTouch.bestAsk;
            if (Number.isFinite(freshTouch.bookUpdatedAt)) {
              touchBookUpdatedAt = freshTouch.bookUpdatedAt;
            }
          } catch (_) { /* keep WS touch */ }
        }
      }
      const farTouch = this._quoteFarFromTouch(existing, touchBid, touchAsk, {
        force: inExitUrgency,
      });
      // Persist book age on the quote for diagnostics
      existing.bookUpdatedAt = touchBookUpdatedAt;
      existing.bookAgeMs = Number.isFinite(touchBookUpdatedAt)
        ? (now - touchBookUpdatedAt)
        : null;
      if (farTouch.far) {
        console.warn(
          `[MakerQuoter] QUOTE_FAR_TOUCH ticker=${ticker} `
          + `bidDist=${farTouch.bidDist?.toFixed?.(3) ?? 'n/a'} `
          + `askDist=${farTouch.askDist?.toFixed?.(3) ?? 'n/a'} `
          + `touch=${touchBid}/${touchAsk} quote=${existing.bid}/${existing.ask} `
          + `bookAgeMs=${existing.bookAgeMs ?? 'n/a'} exitUrgency=${inExitUrgency}`
        );
      }

      // After a fill: hold ALL quote writes for LIVE_POST_FILL_REQUOTE_MS unless
      // the resting quote is far from touch (stranded quotes must reprice).
      // Fill remaining drops look like sizeChanged / wantSz=0 (resting counts
      // against room) and must not bypass this cooldown into cancel/place churn.
      if (postFillCool && !farTouch.far) {
        existing.pFair = fair.probUp;
        existing.inventory = inventory;
        existing.closeTime = market.closeTime;
        existing.updatedAt = now;
        return {
          quoted: true,
          unchanged: true,
          dryRun: false,
          reason: 'live_post_fill_cooldown',
          quotes,
          inventory,
          bookUpdatedAt,
        };
      }

      // Cap hit / side drop / far-from-touch: cancel immediately
      if (mustDropOrShrink || farTouch.far) {
        // fall through to cancel/replace (or amend)
      } else if (bothSidesCool && !needBid && !needAsk && !sizeChanged) {
        existing.pFair = fair.probUp;
        existing.inventory = inventory;
        existing.closeTime = market.closeTime;
        existing.updatedAt = now;
        return {
          quoted: true,
          unchanged: true,
          dryRun: false,
          reason: 'live_min_requote',
          quotes,
          inventory,
          bookUpdatedAt,
        };
      } else if (bidNear && askNear && !needBid && !needAsk && !sizeChanged) {
        existing.pFair = fair.probUp;
        existing.inventory = inventory;
        existing.closeTime = market.closeTime;
        existing.updatedAt = now;
        return {
          quoted: true,
          unchanged: true,
          dryRun: false,
          reason: 'live_hysteresis',
          quotes,
          inventory,
        };
      }

      // Prefer amend (1 write/side) over cancel+place when sides stay resting
      if (liveClient && typeof liveClient.amendOrder === 'function') {
        const amended = await this._tryAmendLiveQuotes({
          ticker,
          existing,
          quotes,
          wantBidSz,
          wantAskSz,
          inventory,
          market,
          fair,
          now,
          client: liveClient,
          tick,
          orderExecutor,
          amendBid: (!bidCool || mustDropSide) && !postFillCool,
          amendAsk: (!askCool || mustDropSide) && !postFillCool,
        });
        if (amended?.ok) {
          return amended.result;
        }
        // Recompute missing sides after 404 clears
        const needBidAfter = quotes.bid != null && !existing.bidOrderId && wantBidSz > 0;
        const needAskAfter = quotes.ask != null && !existing.askOrderId && wantAskSz > 0;
        const holdForCooldown = !mustDropSide && (
          (postFillCool && !needBidAfter && !needAskAfter)
          || (
            (!needBidAfter && !needAskAfter)
            && (!existing.bidOrderId || this._sideWithinMinRequote(ticker, 'bid', now))
            && (!existing.askOrderId || this._sideWithinMinRequote(ticker, 'ask', now))
          )
          || amended?.reason === 'nothing_amended'
        );
        // After fill / per-side cool: do not fall back to cancel+place churn
        if (holdForCooldown && !needBidAfter && !needAskAfter) {
          existing.pFair = fair.probUp;
          existing.inventory = inventory;
          existing.closeTime = market.closeTime;
          existing.updatedAt = now;
          this.activeQuotes.set(ticker, existing);
          return {
            quoted: true,
            unchanged: true,
            dryRun: false,
            reason: postFillCool
              ? 'live_post_fill_cooldown'
              : (amended?.reason || 'live_min_requote'),
            quotes,
            inventory,
          };
        }
        // Missing side after 404 clear during post-fill cool: wait, don't cancel peers
        if (postFillCool && !mustDropSide && (needBidAfter || needAskAfter)) {
          existing.pFair = fair.probUp;
          existing.inventory = inventory;
          existing.closeTime = market.closeTime;
          existing.updatedAt = now;
          this.activeQuotes.set(ticker, existing);
          return {
            quoted: true,
            unchanged: true,
            dryRun: false,
            reason: 'live_post_fill_cooldown',
            quotes,
            inventory,
            missingSide: needBidAfter ? 'bid' : 'ask',
          };
        }
      } else if (!mustDropSide && (postFillCool || bothSidesCool)
        && !needBid && !needAsk) {
        // No amend client: still honor cooldowns before cancel+place fallback
        existing.pFair = fair.probUp;
        existing.inventory = inventory;
        existing.closeTime = market.closeTime;
        existing.updatedAt = now;
        return {
          quoted: true,
          unchanged: true,
          dryRun: false,
          reason: postFillCool ? 'live_post_fill_cooldown' : 'live_min_requote',
          quotes,
          inventory,
        };
      }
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
      existing.bidOnly = Boolean(bidOnly);
      existing.updatedAt = Date.now();
      existing.quoteCycle = this.metrics.quoteCycles;
      if (changed) {
        this.metrics.quotesPlaced += 1;
        this.metrics.lastChangeAt = Date.now();
        if (this.tradingStore) this.tradingStore.savePaperQuote({ ...existing, mode: this._paperMode() });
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
        bidOnly: Boolean(bidOnly),
        shield,
      };
    }

    // Fresh quote (LIVE: cancel must be confirmed before replace; paper first rest)
    if (!this.dryRun) {
      const cancelRes = await this._cancelLiveQuotesConfirmed(ticker);
      if (!cancelRes.ok) {
        return {
          quoted: false,
          reason: cancelRes.reason || 'cancel_unconfirmed',
          cancelRes,
        };
      }
    }

    // After mismatch / fill: refuse to ADD inventory until REST reconcile agrees
    const fillFrozen = !this.dryRun && this._isFillFrozen(ticker);
    const blockAdd = !this.dryRun && (
      (this._liveInventoryBlockedUntil && now < this._liveInventoryBlockedUntil)
      || liveReconcile?.blockAddInventory
      || fillFrozen
    );

    const liveBid = quotes.bid;
    const liveAsk = quotes.ask;
    // Ramp only limits inventory-increasing size; exits use full held inventory.
    // After cancel, exclude active resting so room reflects post-cancel capacity.
    const bidOpeningCap = liveBid != null
      ? (inventory >= 0
        ? this._openingSizeCap(liveBid, secondsUntilClose)
        : this._maxContractsForPrice(liveBid))
      : 0;
    const askOpeningCap = liveAsk != null
      ? (inventory <= 0
        ? this._openingSizeCap(liveAsk, secondsUntilClose)
        : this._maxContractsForPrice(liveAsk))
      : 0;
    // Never floor a zero room up to 1 — that is what blew past MAX_POSITION_SIZE.
    const bidRoom = liveBid != null ? Math.max(0, this._buyRoom(ticker, liveBid)) : 0;
    const askRoom = liveAsk != null ? Math.max(0, this._sellRoom(ticker, liveAsk)) : 0;
    const bidSize = liveBid != null ? Math.min(bidOpeningCap, bidRoom) : 0;
    const askSize = liveAsk != null ? Math.min(askOpeningCap, askRoom) : 0;
    // Two-sided when flat: paper ask size uses short-YES / NO-buy room
    const paperAskSize = this.dryRun
      ? (liveAsk != null ? Math.min(askOpeningCap, askRoom) : 0)
      : askSize;
    const paperBidSize = this.dryRun
      ? (liveBid != null ? Math.min(bidOpeningCap, bidRoom) : 0)
      : bidSize;

    // Live mismatch: only allow reducing/flattening quotes, not new inventory
    let liveBidSize = bidSize;
    let liveAskSize = askSize;
    if (blockAdd && !this.dryRun) {
      if (inventory >= 0) liveBidSize = 0; // no new long
      if (inventory <= 0) liveAskSize = 0; // no new short / NO bid
      // Still allow selling long inventory
      if (inventory > 0) {
        liveAskSize = Math.min(askSize, inventory);
      }
      if (inventory < 0) {
        liveBidSize = Math.min(bidSize, -inventory); // cover only
      }
    }

    if (this.dryRun && paperBidSize <= 0 && paperAskSize <= 0) {
      return { quoted: false, reason: 'no_inventory_room', shield };
    }
    if (!this.dryRun && liveBidSize <= 0 && liveAskSize <= 0) {
      // Cap or room exhausted — ensure no resting increasing-side orders remain
      if (existing && (existing.bidOrderId || existing.askOrderId)) {
        await this._cancelLiveQuotesConfirmed(ticker);
      }
      return {
        quoted: false,
        reason: blockAdd ? 'live_reconcile_mismatch' : 'position_cap_no_room',
        shield,
        liveReconcile,
        inventory,
        hardMax: this._hardMaxContracts(),
      };
    }

    const client = kalshi.getClient();
    const size = this.dryRun
      ? Math.max(paperBidSize, paperAskSize, 1)
      : Math.max(liveBidSize, liveAskSize, 0);
    const restGen = this._marketEventGeneration;

    const bidCount = this.dryRun
      ? Math.max(0, Math.floor(paperBidSize))
      : Math.max(0, Math.floor(liveBidSize));
    const askCount = this.dryRun
      ? Math.max(0, Math.floor(paperAskSize))
      : Math.max(0, Math.floor(liveAskSize));

    const bidIntent = liveBid != null && bidCount > 0
      ? buildCreateOrderV2({
      ticker,
      outcomeSide: 'yes',
      action: 'buy',
      priceDecimal: liveBid,
      count: bidCount,
      clientOrderId: `maker-bid-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    }) : null;
    // LIVE ask when flat/short: post NO bid at (1 - ask) — economically short YES.
    // When long: sell YES at ask. Paper path tracks YES-ask price and fills as NO when flat.
    const askIsNoBid = !this._longOnlyFlat() && inventory <= 0 && liveAsk != null;
    const askIntent = liveAsk != null && askCount > 0
      ? buildCreateOrderV2({
      ticker,
      outcomeSide: askIsNoBid ? 'no' : 'yes',
      action: askIsNoBid ? 'buy' : 'sell',
      priceDecimal: askIsNoBid ? roundTick(1 - liveAsk, tick) : liveAsk,
      count: askCount,
      clientOrderId: `maker-ask-${Date.now()}`,
      postOnly: true,
      timeInForce: 'good_till_canceled',
    }) : null;

    let bidOrder = null;
    let askOrder = null;
    try {
      if (orderExecutor.canSubmitLive()) {
        const stateForCaps = this.context.registry.get('state-manager')?.botState;
        // Hard invariant: ≤1 live order per side (resting + in-flight + unconfirmed cancel)
        if (bidIntent && bidCount > 0) {
          if (!this._sideRegistry.canPlace(ticker, 'bid')) {
            const block = this._sideRegistry.blockReason(ticker, 'bid');
            console.warn(
              `[MakerQuoter] BLOCK place bid ticker=${ticker} — ${block?.reason} `
              + `order=${block?.orderId || '?'}`
            );
            return { quoted: false, reason: 'side_busy', side: 'bid', block, shield };
          }
          // Exposure-increasing YES bid: freeze after fill + worst-case cap
          const bidIncreases = inventory >= 0;
          if (bidIncreases && this._isFillFrozen(ticker)) {
            return {
              quoted: false,
              reason: 'fill_freeze',
              side: 'bid',
              shield,
            };
          }
          if (bidIncreases) {
            const worst = this._assertWorstCaseExposureGate({
              ticker,
              direction: 'long',
              proposedContracts: bidCount,
              localQty: inventory,
            });
            if (!worst.ok) {
              console.warn(
                `[MakerQuoter] BLOCK place bid ticker=${ticker} — ${worst.reason} `
                + `worstCase=${worst.worstCase} max=${worst.max}`
              );
              return { quoted: false, reason: worst.reason, shield, worst };
            }
          }
          const restingLong = this._restingAndInFlightSameDir(ticker, 'long');
          const cap = orderExecutor.enforceLiveOrderCaps?.({
            count: bidCount,
            priceDecimal: liveBid,
            state: stateForCaps,
            action: 'buy',
            outcomeSide: 'yes',
            ticker,
            currentPositionContracts: inventory,
            restingSameDirection: restingLong,
          });
          if (cap?.blocked) {
            return { quoted: false, reason: cap.reason, shield, cap };
          }
          this._sideRegistry.markPlacing(ticker, 'bid', {
            clientOrderId: bidIntent.client_order_id,
            contracts: bidCount,
            price: liveBid,
          });
          try {
            bidOrder = await client.placeOrder(bidIntent);
          } catch (err) {
            this._sideRegistry.clear(ticker, 'bid');
            throw err;
          }
          this._registerLiveMakerOrder({
            order: bidOrder,
            intent: bidIntent,
            ticker,
            side: 'yes',
            action: 'buy',
            priceDecimal: liveBid,
            contracts: bidCount,
            signalType: 'maker_bid',
            closeTime: market.closeTime,
            bookSide: 'bid',
          });
          this._exposureHolds.note({
            orderId: bidOrder.orderId || bidOrder.order_id,
            ticker,
            direction: 'long',
            contracts: bidCount,
            remaining: bidCount,
            status: 'resting',
          });
        }
        if (askIntent && askCount > 0) {
          if (!this._sideRegistry.canPlace(ticker, 'ask')) {
            const block = this._sideRegistry.blockReason(ticker, 'ask');
            console.warn(
              `[MakerQuoter] BLOCK place ask ticker=${ticker} — ${block?.reason} `
              + `order=${block?.orderId || '?'}`
            );
            // Best-effort cancel bid we may have just placed
            if (bidOrder) {
              try {
                await client.cancelOrder(
                  bidOrder.orderId || bidOrder.order_id,
                  { marketTicker: ticker }
                );
                this._sideRegistry.clear(ticker, 'bid');
              } catch (_) { /* ignore */ }
            }
            return { quoted: false, reason: 'side_busy', side: 'ask', block, shield };
          }
          const askPx = askIsNoBid ? roundTick(1 - liveAsk, tick) : liveAsk;
          // Ask that increases short |net| counts resting short; covering long does not
          const askIncreases = inventory <= 0;
          if (askIncreases && this._isFillFrozen(ticker)) {
            if (bidOrder) {
              try {
                await client.cancelOrder(
                  bidOrder.orderId || bidOrder.order_id,
                  { marketTicker: ticker }
                );
                this._sideRegistry.clear(ticker, 'bid');
              } catch (_) { /* ignore */ }
            }
            return {
              quoted: false,
              reason: 'fill_freeze',
              side: 'ask',
              shield,
            };
          }
          if (askIncreases) {
            const worst = this._assertWorstCaseExposureGate({
              ticker,
              direction: 'short',
              proposedContracts: askCount,
              localQty: inventory,
            });
            if (!worst.ok) {
              console.warn(
                `[MakerQuoter] BLOCK place ask ticker=${ticker} — ${worst.reason} `
                + `worstCase=${worst.worstCase} max=${worst.max}`
              );
              if (bidOrder) {
                try {
                  await client.cancelOrder(
                    bidOrder.orderId || bidOrder.order_id,
                    { marketTicker: ticker }
                  );
                  this._sideRegistry.clear(ticker, 'bid');
                } catch (_) { /* ignore */ }
              }
              return { quoted: false, reason: worst.reason, shield, worst };
            }
          }
          const restingShort = inventory <= 0
            ? this._restingAndInFlightSameDir(ticker, 'short')
            : 0;
          const cap = orderExecutor.enforceLiveOrderCaps?.({
            count: askCount,
            priceDecimal: askPx,
            state: stateForCaps,
            action: askIsNoBid ? 'buy' : 'sell',
            outcomeSide: askIsNoBid ? 'no' : 'yes',
            ticker,
            currentPositionContracts: inventory,
            restingSameDirection: restingShort,
          });
          if (cap?.blocked) {
            // Best-effort cancel bid we may have just placed
            if (bidOrder) {
              try {
                await client.cancelOrder(
                  bidOrder.orderId || bidOrder.order_id,
                  { marketTicker: ticker }
                );
                this._sideRegistry.clear(ticker, 'bid');
              } catch (_) { /* ignore */ }
            }
            return { quoted: false, reason: cap.reason, shield, cap };
          }
          this._sideRegistry.markPlacing(ticker, 'ask', {
            clientOrderId: askIntent.client_order_id,
            contracts: askCount,
            price: askPx,
          });
          try {
            askOrder = await client.placeOrder(askIntent);
          } catch (err) {
            this._sideRegistry.clear(ticker, 'ask');
            throw err;
          }
          this._registerLiveMakerOrder({
            order: askOrder,
            intent: askIntent,
            ticker,
            side: askIsNoBid ? 'no' : 'yes',
            action: askIsNoBid ? 'buy' : 'sell',
            priceDecimal: askPx,
            contracts: askCount,
            signalType: askIsNoBid ? 'maker_no_bid' : 'maker_ask',
            closeTime: market.closeTime,
            bookSide: 'ask',
          });
          if (askIncreases) {
            this._exposureHolds.note({
              orderId: askOrder.orderId || askOrder.order_id,
              ticker,
              direction: 'short',
              contracts: askCount,
              remaining: askCount,
              status: 'resting',
            });
          }
        }
      } else {
        bidOrder = paperBidSize > 0 && bidIntent
          ? { orderId: `dry-${bidIntent.client_order_id}`, status: 'resting' }
          : { orderId: null, status: 'skipped' };
        askOrder = paperAskSize > 0 && askIntent
          ? { orderId: `dry-${askIntent.client_order_id}`, status: 'resting' }
          : { orderId: null, status: 'skipped' };
      }

      const quoteId = `paper-${ticker}`;
      const placedAt = Date.now();
      const bidRest = liveBid != null
        ? restSideState({
          price: liveBid,
          size: this.dryRun ? paperBidSize : bidCount,
          side: 'bid',
          bookQuotes,
          now: placedAt,
          orderAckLatencyMs: this.orderAckLatencyMs,
          optimistic: this._optimisticFills(),
          tick,
        })
        : { queueAhead: 0, displayedSize: 0, eligibleAt: null };
      const askRest = liveAsk != null
        ? restSideState({
          price: liveAsk,
          size: this.dryRun ? paperAskSize : askCount,
          side: 'ask',
          bookQuotes,
          now: placedAt,
          orderAckLatencyMs: this.orderAckLatencyMs,
          optimistic: this._optimisticFills(),
          tick,
        })
        : { queueAhead: 0, displayedSize: 0, eligibleAt: null };
      const quoteState = {
        id: quoteId,
        ticker,
        closeTime: market.closeTime,
        bidOrderId: bidOrder?.orderId || bidOrder?.order_id || null,
        askOrderId: askOrder?.orderId || askOrder?.order_id || null,
        bid: liveBid,
        ask: liveAsk,
        bidSize: this.dryRun ? paperBidSize : bidCount,
        askSize: this.dryRun ? paperAskSize : askCount,
        bidRemaining: this.dryRun ? paperBidSize : bidCount,
        askRemaining: this.dryRun ? paperAskSize : askCount,
        bidQueue: bidRest.queueAhead,
        askQueue: askRest.queueAhead,
        bidDisplayedSize: bidRest.displayedSize,
        askDisplayedSize: askRest.displayedSize,
        bidPendingTradeVol: 0,
        askPendingTradeVol: 0,
        bidRestingAt: bidCount > 0 ? placedAt : null,
        askRestingAt: askCount > 0 ? placedAt : null,
        bidEligibleAt: bidCount > 0 ? bidRest.eligibleAt : null,
        askEligibleAt: askCount > 0 ? askRest.eligibleAt : null,
        bidGhost: null,
        askGhost: null,
        bidRestGeneration: restGen,
        askRestGeneration: restGen,
        bidCooldownUntil: 0,
        askCooldownUntil: 0,
        pFair: fair.probUp,
        inventory,
        updatedAt: placedAt,
        quoteCycle: this.metrics.quoteCycles,
        mode: this._paperMode(),
        status: 'resting',
        askOnly: Boolean(askOnly),
        bidOnly: Boolean(bidOnly),
        askIsNoBid: Boolean(askIsNoBid),
      };
      this.activeQuotes.set(ticker, quoteState);
      this.metrics.quotesPlaced += 1;
      this.metrics.lastChangeAt = Date.now();
      if (!this.dryRun) {
        if (quoteState.bidOrderId) this._markLiveQuoteSide(ticker, 'bid', placedAt);
        if (quoteState.askOrderId) this._markLiveQuoteSide(ticker, 'ask', placedAt);
        else this._lastLiveQuoteAt.set(ticker, placedAt);
      }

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
            mode: this._paperMode(),
            signalType: 'maker_bid',
            closeTime: market.closeTime,
          });
        }
        if (quoteState.askOrderId && askIntent) {
          this.tradingStore.saveOrder({
            orderId: quoteState.askOrderId,
            clientOrderId: askIntent.client_order_id,
            ticker,
            side: askIsNoBid ? 'no' : 'yes',
            action: askIsNoBid ? 'buy' : 'sell',
            priceDecimal: askIsNoBid ? roundTick(1 - liveAsk, tick) : liveAsk,
            contracts: paperAskSize,
            status: 'resting',
            postOnly: true,
            mode: this._paperMode(),
            signalType: askIsNoBid ? 'maker_no_bid' : 'maker_ask',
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
        bidOnly: Boolean(bidOnly),
        shield,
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
    const room = isBid
      ? this._buyRoom(quote.ticker, price)
      : this._sellRoom(quote.ticker, price);
    if (room <= 0) return false;
    const bookQuotes = this._quotesWithDepth(quote.ticker);
    this._repostSide(quote, side, price, bookQuotes);
    return true;
  }

  _repostSide(quote, side, price, bookQuotes) {
    const isBid = side === 'bid';
    if (!Number.isFinite(price)) return;
    const now = Date.now();
    // Arm ghost at the prior price before overwriting (cancel-ack latency)
    const priorRemaining = isBid ? quote.bidRemaining : quote.askRemaining;
    if (priorRemaining > 0) {
      this._armGhostCancel(quote, side, now);
    }
    const room = isBid
      ? this._buyRoom(quote.ticker, price)
      : this._sellRoom(quote.ticker, price);
    const invQty = this._inv(quote.ticker).qty;
    const opening = (isBid && invQty >= 0) || (!isBid && invQty <= 0);
    let sizeCap = this._maxContractsForPrice(price);
    if (opening && (this.inventoryRampDownSec || 0) > 0) {
      const closeTime = quote.closeTime ?? this._inv(quote.ticker).closeTime;
      const secs = Number.isFinite(closeTime) ? (closeTime - now) / 1000 : Infinity;
      sizeCap = this._openingSizeCap(price, secs);
    }
    const size = Math.min(sizeCap, room);
    const restGen = this._marketEventGeneration;
    const tick = tickForPrice(price);
    const deep = bookQuotes || this._quotesWithDepth(quote.ticker);
    const rest = restSideState({
      price,
      size,
      side,
      bookQuotes: deep,
      now,
      orderAckLatencyMs: this.orderAckLatencyMs,
      optimistic: this._optimisticFills(),
      tick,
    });
    if (isBid) {
      quote.bid = price;
      quote.bidSize = size;
      quote.bidRemaining = size;
      quote.bidQueue = rest.queueAhead;
      quote.bidDisplayedSize = rest.displayedSize;
      quote.bidPendingTradeVol = 0;
      quote.bidRestingAt = size > 0 ? now : null;
      quote.bidEligibleAt = size > 0 ? rest.eligibleAt : null;
      quote.bidRestGeneration = restGen;
      quote.bidCooldownUntil = 0;
      quote.bidOrderId = size > 0 ? `dry-maker-bid-${now}` : null;
    } else {
      quote.ask = price;
      quote.askSize = size;
      quote.askRemaining = size;
      quote.askQueue = rest.queueAhead;
      quote.askDisplayedSize = rest.displayedSize;
      quote.askPendingTradeVol = 0;
      quote.askRestingAt = size > 0 ? now : null;
      quote.askEligibleAt = size > 0 ? rest.eligibleAt : null;
      quote.askRestGeneration = restGen;
      quote.askCooldownUntil = 0;
      quote.askOrderId = size > 0 ? `dry-maker-ask-${now}` : null;
      quote.askIsNoBid = !this._longOnlyFlat() && this._inv(quote.ticker).qty <= 0;
    }
  }

  async cancelQuotes(ticker) {
    const orderExecutor = this.context.registry.get('order-executor');
    const tickers = ticker
      ? [ticker]
      : [...new Set([
        ...this.activeQuotes.keys(),
        ...((this.context?.registry?.get?.('state-manager')?.botState?.pendingOrders || [])
          .filter((o) => String(o.signalType || '').startsWith('maker'))
          .map((o) => o.ticker)),
      ])];
    let cancelled = 0;
    const failures = [];

    if (tickers.length === 0) return { cancelled: 0, noop: true };

    for (const t of tickers) {
      if (orderExecutor?.canSubmitLive?.() && !this.dryRun) {
        const res = await this._cancelLiveQuotesConfirmed(t);
        if (!res.ok) failures.push({ ticker: t, ...res });
        else cancelled += res.cancelled || 0;
      } else {
        const q = this.activeQuotes.get(t);
        if (!q) continue;
        for (const orderId of [q.bidOrderId, q.askOrderId].filter(Boolean)) {
          cancelled += 1;
        }
        if (this.tradingStore && q.id) this.tradingStore.removePaperQuote(q.id);
        this.activeQuotes.delete(t);
      }
    }
    if (cancelled) this.metrics.lastChangeAt = Date.now();
    return {
      cancelled,
      ok: failures.length === 0,
      failures: failures.length ? failures : undefined,
    };
  }
}

module.exports = MakerQuoter;
module.exports.ticksEqual = ticksEqual;
module.exports.roundTick = roundTick;
module.exports.tickForPrice = tickForPrice;
module.exports.priceBounds = priceBounds;
module.exports.roundMarketTick = roundMarketTick;
module.exports.clampPostOnlyQuotes = clampPostOnlyQuotes;
module.exports.isValidQuoteBook = isValidQuoteBook;
module.exports.DEFAULT_INVENTORY_STOP_LOSS_CENTS = DEFAULT_INVENTORY_STOP_LOSS_CENTS;
module.exports.DEFAULT_TOXIC_POLY_DELTA = DEFAULT_TOXIC_POLY_DELTA;
module.exports.DEFAULT_POLY_LEAD_WEIGHT = DEFAULT_POLY_LEAD_WEIGHT;
module.exports.DEFAULT_FLATTEN_SECS = DEFAULT_FLATTEN_SECS;
module.exports.DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT = DEFAULT_INVENTORY_SKEW_CENTS_PER_CONTRACT;
module.exports.DEFAULT_MAX_INVENTORY_SKEW_CENTS = DEFAULT_MAX_INVENTORY_SKEW_CENTS;
module.exports.DEFAULT_EXIT_URGENCY_START_SEC = DEFAULT_EXIT_URGENCY_START_SEC;
module.exports.DEFAULT_INVENTORY_RAMP_DOWN_SEC = DEFAULT_INVENTORY_RAMP_DOWN_SEC;
module.exports.DEFAULT_MAX_QUOTE_BOOK_SPREAD = DEFAULT_MAX_QUOTE_BOOK_SPREAD;
module.exports.DEFAULT_STALE_BOOK_GAP_MS = DEFAULT_STALE_BOOK_GAP_MS;
module.exports.DEFAULT_QUOTE_TOUCH_MAX_CENTS = DEFAULT_QUOTE_TOUCH_MAX_CENTS_CFG;
module.exports.DEFAULT_ORDER_ACK_LATENCY_MS = DEFAULT_ORDER_ACK_LATENCY_MS;
module.exports.DEFAULT_CANCEL_ACK_LATENCY_MS = DEFAULT_CANCEL_ACK_LATENCY_MS;
module.exports.DEFAULT_CANCEL_AHEAD_FRACTION = DEFAULT_CANCEL_AHEAD_FRACTION;
module.exports.DEFAULT_MAKER_FEE_MULTIPLIER = DEFAULT_MAKER_FEE_MULTIPLIER;
module.exports.DEFAULT_MOMENTUM_FILTER_BPS = DEFAULT_MOMENTUM_FILTER_BPS;
module.exports.DEFAULT_REGIME_MIN_HALF = DEFAULT_REGIME_MIN_HALF;
module.exports.DEFAULT_REGIME_MAX_HALF = DEFAULT_REGIME_MAX_HALF;
module.exports.MIN_TAPERED_PRICE = MIN_TAPERED_PRICE;
module.exports.MAX_TAPERED_PRICE = MAX_TAPERED_PRICE;
