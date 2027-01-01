'use strict';

/**
 * ShadowPaperManager — N isolated MakerQuoter paper ledgers on one live feed.
 * Paper only; refused when DRY_RUN is false.
 */

const path = require('path');
const BaseSkill = require('../../core/base-skill');
const MakerQuoter = require('./maker-quoter');
const TradingStore = require('../../../bot/trading-store');
const {
  assertShadowPaperOnly,
  loadShadowConfigs,
  ledgerModeFor,
  applyShadowOptions,
  sanitizeConfigName,
} = require('../../../lib/shadow-paper');

class ShadowPaperManager extends BaseSkill {
  constructor() {
    super({
      name: 'shadow-paper-manager',
      description: 'Multi-config shadow paper MakerQuoter runners',
      domain: 'trading',
      capabilities: ['shadow-status', 'shadow-fanout'],
      dependencies: ['maker-quoter'],
    });
    /** @type {{ name: string, label: string, mq: MakerQuoter, store: TradingStore }[]} */
    this.runners = [];
    this.enabled = false;
    this.configPath = null;
  }

  async initialize(context) {
    await super.initialize(context);
    const cfgPath = context.config.SHADOW_CONFIGS || null;
    this.configPath = cfgPath;
    if (!cfgPath) {
      this.enabled = false;
      return;
    }

    assertShadowPaperOnly(context.config.DRY_RUN);

    const configs = loadShadowConfigs(cfgPath);
    const dbDir = path.join(__dirname, '..', '..', '..', 'data', 'shadow');
    this.runners = [];

    for (const entry of configs) {
      const mq = new MakerQuoter();
      // Rename skill identity so registry collisions never happen (not registered).
      mq.name = `shadow-quoter:${entry.name}`;
      mq.dryRun = true;
      mq.paperLedgerMode = ledgerModeFor(entry.name);
      mq.shadowConfigName = entry.name;

      const dbPath = path.join(dbDir, `${sanitizeConfigName(entry.name)}.db`);
      const store = new TradingStore(dbPath);

      // Share registry/context shell from primary maker where possible.
      const primary = context.registry.get('maker-quoter');
      const baseConfig = {
        ...(context.config || {}),
        ...(primary?.context?.config || {}),
        DRY_RUN: true,
        LIVE_TRADING_ACK: false,
      };

      mq.context = {
        config: baseConfig,
        registry: context.registry,
        tradingStore: store,
      };
      mq.tradingStore = store;
      mq.paperCash = Number(baseConfig.PAPER_STARTING_CASH) || 300;

      // Copy runtime knobs from primary, then overlay shadow options.
      if (primary) {
        mq.gamma = primary.gamma;
        mq.baseHalfSpread = primary.baseHalfSpread;
        mq.delta = primary.delta;
        mq.maxHalfSpread = primary.maxHalfSpread;
        mq.toxicMomentumBps = primary.toxicMomentumBps;
        mq.toxicPolyDelta = primary.toxicPolyDelta;
        mq.toxicMomentumMs = primary.toxicMomentumMs;
        mq.toxic = primary.toxic; // shared spot history (read-only signals)
        mq.exitProtectSecs = primary.exitProtectSecs;
        mq.exitProtectMinEdge = primary.exitProtectMinEdge;
        mq.stopLossCents = primary.stopLossCents;
        mq.inventoryStopLossCents = primary.inventoryStopLossCents;
        mq.fillsCooldownMs = primary.fillsCooldownMs;
        mq.noNewInventorySecs = primary.noNewInventorySecs;
        mq.flattenSecs = primary.flattenSecs;
        mq.flattenAllowTaker = primary.flattenAllowTaker;
        mq.bookMidWeight = primary.bookMidWeight;
        mq.maxFairMidDev = primary.maxFairMidDev;
        mq.polyLeadWeight = primary.polyLeadWeight;
        mq.inventorySkewCentsPerContract = primary.inventorySkewCentsPerContract;
        mq.maxInventorySkewCents = primary.maxInventorySkewCents;
        mq.exitUrgencyStartSec = primary.exitUrgencyStartSec;
        mq.inventoryRampDownSec = primary.inventoryRampDownSec;
        mq.maxQuoteBookSpread = primary.maxQuoteBookSpread;
        mq.staleBookGapMs = primary.staleBookGapMs;
        mq.paperFillModel = primary.paperFillModel;
        mq.orderAckLatencyMs = primary.orderAckLatencyMs;
        mq.cancelAckLatencyMs = primary.cancelAckLatencyMs;
        mq.cancelAheadFraction = primary.cancelAheadFraction;
        mq.makerFeeMultiplier = primary.makerFeeMultiplier;
        mq.twoSidedFlatQuoting = primary.twoSidedFlatQuoting;
        mq.legacyLongOnly = primary.legacyLongOnly;
        mq.volScaleRefBps = primary.volScaleRefBps;
        mq.momentumFilterEnabled = primary.momentumFilterEnabled;
        mq.momentumFilterBps = primary.momentumFilterBps;
        mq.momentumFilterMidDrift = primary.momentumFilterMidDrift;
        mq.momentumFilterStrikePct = primary.momentumFilterStrikePct;
        mq.momentumFilterWidenTicks = primary.momentumFilterWidenTicks;
        mq.momentumFilterMinSec = primary.momentumFilterMinSec;
        mq.regimeAdaptiveEnabled = primary.regimeAdaptiveEnabled;
        mq.regimeMinHalfSpread = primary.regimeMinHalfSpread;
        mq.regimeMaxHalfSpread = primary.regimeMaxHalfSpread;
        mq.regimeMinMaxInventory = primary.regimeMinMaxInventory;
        mq.regimeVolRefBps = primary.regimeVolRefBps;
        mq.regimeMomentumRefBps = primary.regimeMomentumRefBps;
        mq._bookEventOwnedByMaster = true;
      }

      applyShadowOptions(mq, entry.options, baseConfig);
      mq.summaryLogMs = 1e12;
      mq.metrics.lastSummaryAt = Number.MAX_SAFE_INTEGER;
      mq.enabled = true;
      mq.flattenAllowTaker = primary?.flattenAllowTaker !== false;
      mq.dailyStopFlattenSlippage = primary?.dailyStopFlattenSlippage ?? 0.03;
      mq.dailyStopFlattenRetries = primary?.dailyStopFlattenRetries ?? 3;
      // Isolated daily-loss guard (never shares primary RiskManager ledger)
      const { DailyLossGuard } = require('../../../lib/daily-loss-guard');
      mq._dailyGuard = new DailyLossGuard({
        tradingStore: store,
        dailyLossLimit: Number(baseConfig.DAILY_LOSS_LIMIT) || 24,
        timeZone: baseConfig.DAILY_RISK_TZ || 'UTC',
        label: entry.name,
      });
      mq.dailyRiskTz = baseConfig.DAILY_RISK_TZ || 'UTC';

      // Rebuild cumulative cash / inventory / realized from this shadow's DB.
      mq.restorePaperStateFromStore();

      this.runners.push({
        name: entry.name,
        label: entry.label,
        options: entry.options,
        mq,
        store,
      });
    }

    this.enabled = this.runners.length > 0;
    if (this.enabled) {
      this.log?.(
        `Shadow paper: ${this.runners.length} config(s) from ${cfgPath}`,
        'INFO'
      );
    }
  }

  getStatus() {
    if (!this.enabled) {
      return { enabled: false, configs: [], configPath: this.configPath };
    }
    return {
      enabled: true,
      configPath: this.configPath,
      configs: this.runners.map((r) => {
        const paper = r.mq.getPaperStatus?.() || null;
        const dailyLoss = r.mq._dailyLossStatus?.() || r.mq._dailyGuard?.getStatus?.({
          unrealizedPnL: Number(paper?.unrealizedPnL) || 0,
        }) || null;
        return {
          name: r.name,
          label: r.label,
          ledgerMode: r.mq.paperLedgerMode,
          options: r.options,
          paper,
          dailyLoss,
          pausedUntil: dailyLoss?.pausedUntil ?? null,
          tripAt: dailyLoss?.tripAt ?? dailyLoss?.lastTrip?.at ?? null,
          quotesPaused: Boolean(dailyLoss?.quotesPaused || dailyLoss?.tripped),
          lastTrip: dailyLoss?.lastTrip ?? null,
        };
      }),
    };
  }

  /** Fan-out book event (fill→reprice) to every shadow quoter. */
  async handleBookEvent(evt) {
    if (!this.enabled) return;
    await Promise.all(
      this.runners.map((r) => Promise.resolve(r.mq.handleBookEvent?.(evt)).catch(() => {}))
    );
  }

  onTrade(trade) {
    if (!this.enabled) return;
    for (const r of this.runners) {
      try { r.mq.onTrade?.(trade); } catch (_) { /* ignore */ }
    }
  }

  async quoteAll(params = {}) {
    if (!this.enabled) return [];
    const results = [];
    const ticker = params?.ticker;
    for (const r of this.runners) {
      try {
        // No ticker → full refresh (daily-stop gate + multi-market quote).
        // With ticker → single-market quoteMarket (also gated).
        const out = ticker
          ? await r.mq.quoteMarket({ ticker, ...params })
          : await r.mq.refreshAll();
        results.push({ name: r.name, ...out });
      } catch (err) {
        results.push({ name: r.name, error: err.message });
      }
    }
    return results;
  }

  async cancelAll() {
    if (!this.enabled) return;
    for (const r of this.runners) {
      try { await r.mq.cancelQuotes(); } catch (_) { /* ignore */ }
    }
  }

  async reconcileAll() {
    if (!this.enabled) return [];
    const out = [];
    for (const r of this.runners) {
      try {
        if (typeof r.mq.reconcilePaperSettlements === 'function') {
          out.push({ name: r.name, ...(await r.mq.reconcilePaperSettlements()) });
        }
      } catch (err) {
        out.push({ name: r.name, error: err.message });
      }
    }
    return out;
  }

  /** Settle expired + flatten restored daily trips after startup restore. */
  async ensureDailyStopsAfterRestore() {
    if (!this.enabled) return [];
    const out = [];
    for (const r of this.runners) {
      try {
        out.push({
          name: r.name,
          ...(await r.mq.ensureDailyStopAfterRestore()),
        });
      } catch (err) {
        out.push({ name: r.name, error: err.message });
      }
    }
    return out;
  }

  stop() {
    for (const r of this.runners) {
      try { r.mq.cancelQuotes?.(); } catch (_) { /* ignore */ }
      try { r.store?.close?.(); } catch (_) { /* ignore */ }
    }
    this.runners = [];
    this.enabled = false;
  }
}

module.exports = ShadowPaperManager;
