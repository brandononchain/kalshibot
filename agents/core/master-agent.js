/**
 * MasterAgent — Top-level agent lifecycle (Phases 1–3 wired).
 */

const EventEmitter = require('events');
const SkillRegistry = require('./skill-registry');
const Orchestrator = require('./orchestrator');
const TradingStore = require('../../bot/trading-store');

const BinancePriceFeed = require('../skills/market-data/binance-price-feed');
const CoinbasePriceFeed = require('../skills/market-data/coinbase-price-feed');
const PolymarketPriceFeed = require('../skills/market-data/polymarket-price-feed');
const RedstonePriceFeed = require('../skills/market-data/redstone-price-feed');
const KalshiMarketData = require('../skills/market-data/kalshi-market-data');

const ProbabilityModel = require('../skills/analysis/probability-model');
const TrendAnalysis = require('../skills/analysis/trend-analysis');
const SignalGenerator = require('../skills/analysis/signal-generator');
const MLSignalScorer = require('../skills/analysis/ml-signal-scorer');

const RiskManager = require('../skills/trading/risk-manager');
const OrderExecutor = require('../skills/trading/order-executor');
const PositionManager = require('../skills/trading/position-manager');
const MakerQuoter = require('../skills/trading/maker-quoter');
const ShadowPaperManager = require('../skills/trading/shadow-paper-manager');

const StateManager = require('../skills/infrastructure/state-manager');
const AnalyticsRecorder = require('../skills/infrastructure/analytics-recorder');

class MasterAgent extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.registry = new SkillRegistry();
    this.orchestrator = new Orchestrator(this.registry);
    this.tradingStore = new TradingStore();

    this.running = false;
    this._scanInterval = null;
    this._takeProfitInterval = null;
    this._discoveryInterval = null;
    this._balanceInterval = null;
    this._makerInterval = null;
    this._settlementInterval = null;
    this._makerCoalesceTimer = null;
    this._toxicCoalesceTimer = null;
    this._eventHooksWired = false;
    this._coalesceMs = Number(config.QUOTE_COALESCE_MS) || 50;

    this._registerSkills();
    this._configureRoutes();
    this._configureWorkflows();
  }

  get state() {
    const sm = this.registry.get('state-manager');
    return sm ? sm.botState : null;
  }

  _registerSkills() {
    this.registry.register(new StateManager());
    this.registry.register(new AnalyticsRecorder());

    this.registry.register(new BinancePriceFeed());
    this.registry.register(new CoinbasePriceFeed());
    this.registry.register(new PolymarketPriceFeed());
    this.registry.register(new RedstonePriceFeed());
    this.registry.register(new KalshiMarketData());

    this.registry.register(new TrendAnalysis());
    this.registry.register(new ProbabilityModel());
    this.registry.register(new SignalGenerator());
    this.registry.register(new MLSignalScorer());

    this.registry.register(new RiskManager());
    this.registry.register(new OrderExecutor());
    this.registry.register(new PositionManager());
    this.registry.register(new MakerQuoter());
    this.registry.register(new ShadowPaperManager());
  }

  _configureRoutes() {
    const o = this.orchestrator;

    o.route('fetch-balance', 'kalshi-market-data');
    o.route('discover-markets', 'kalshi-market-data');
    o.route('refresh-markets', 'kalshi-market-data');
    o.route('fetch-market', 'kalshi-market-data');
    o.route('reconcile-positions', 'kalshi-market-data');

    o.route('get-binance-price', 'binance-price-feed');
    o.route('get-volatility', 'binance-price-feed');
    o.route('get-coinbase-price', 'coinbase-price-feed');
    o.route('get-polymarket-price', 'polymarket-price-feed');
    o.route('get-redstone-price', 'redstone-price-feed');

    o.route('calculate-probability', 'probability-model');
    o.route('get-trend', 'trend-analysis');
    o.route('generate-signals', 'signal-generator');
    o.route('generate-take-profit-signals', 'signal-generator');

    o.route('score-signal', 'ml-signal-scorer');
    o.route('score-signals', 'ml-signal-scorer');
    o.route('train-model', 'ml-signal-scorer');
    o.route('get-ml-status', 'ml-signal-scorer');

    o.route('check-risk', 'risk-manager');
    o.route('check-position-limits', 'risk-manager');
    o.route('check-balance', 'risk-manager');
    o.route('check-circuit-breakers', 'risk-manager');

    o.route('place-order', 'order-executor');
    o.route('cancel-order', 'order-executor');
    o.route('check-order-status', 'order-executor');
    o.route('cancel-stale-open-orders', 'order-executor');

    o.route('take-profit', 'position-manager');
    o.route('settle-position', 'position-manager');
    o.route('reconcile-settlements', 'position-manager');

    o.route('quote-market', 'maker-quoter');
    o.route('refresh-quotes', 'maker-quoter');
    o.route('cancel-quotes', 'maker-quoter');
    o.route('reconcile-paper-settlements', 'maker-quoter');
    o.route('settle-paper', 'maker-quoter');

    o.route('save-state', 'state-manager');
    o.route('get-snapshot', 'state-manager');
    o.route('log-signal', 'analytics-recorder');
    o.route('log-order', 'analytics-recorder');
    o.route('log-market-snapshot', 'analytics-recorder');

    o.parallel('refresh-all-prices', [
      'binance-price-feed',
      'coinbase-price-feed',
      'polymarket-price-feed',
      'redstone-price-feed',
    ]);
  }

  _configureWorkflows() {
    const o = this.orchestrator;

    o.workflow('scan-and-trade', {
      steps: [
        { action: 'refresh-markets', skill: 'kalshi-market-data' },
        { action: 'generate-signals', skill: 'signal-generator' },
        {
          action: 'score-signals',
          skill: 'ml-signal-scorer',
          condition: (ctx) => ctx.signals && ctx.signals.length > 0,
        },
        {
          action: 'evaluate-signals',
          skill: 'risk-manager',
          condition: (ctx) => {
            const sigs = ctx.scoredSignals || ctx.signals;
            return sigs && sigs.length > 0;
          },
        },
        {
          action: 'execute-signals',
          skill: 'order-executor',
          condition: (ctx) => ctx.approvedSignals && ctx.approvedSignals.length > 0,
        },
      ],
    });

    o.workflow('check-take-profit', {
      steps: [
        { action: 'generate-take-profit-signals', skill: 'signal-generator' },
        {
          action: 'execute-take-profit',
          skill: 'position-manager',
          condition: (ctx) => ctx.takeProfitSignals && ctx.takeProfitSignals.length > 0,
        },
      ],
    });

    o.workflow('startup', {
      steps: [
        { action: 'fetch-balance', skill: 'kalshi-market-data' },
        { action: 'reconcile-positions', skill: 'kalshi-market-data' },
        { action: 'discover-markets', skill: 'kalshi-market-data' },
        { action: 'reconcile-settlements', skill: 'position-manager' },
      ],
    });
  }

  async start() {
    if (this.running) return this.state;
    this.running = true;
    this.log('MasterAgent starting — initializing skills');
    this.log(`Trading mode: ${this.config.DRY_RUN !== false ? 'DRY_RUN' : 'LIVE'} (ACK=${this.config.LIVE_TRADING_ACK === true || this.config.LIVE_TRADING_ACK === 'true'})`);

    try {
      const stateManager = this.registry.get('state-manager');
      stateManager.botState.updateIntent({
        status: 'initializing',
        message: 'Initializing agent skills...',
      });

      const context = {
        config: this.config,
        registry: this.registry,
        orchestrator: this.orchestrator,
        tradingStore: this.tradingStore,
      };

      const initOrder = this.registry.getInitOrder();
      this.log(`Init order: ${initOrder.join(' → ')}`);

      for (const skillName of initOrder) {
        const skill = this.registry.get(skillName);
        try {
          await skill.initialize(context);
          this.log(`  initialized ${skillName}`);
        } catch (err) {
          this.log(`  ${skillName} failed: ${err.message}`, 'ERROR');
          throw err;
        }
      }

      for (const skillName of initOrder) {
        const skill = this.registry.get(skillName);
        try {
          await skill.start();
        } catch (err) {
          this.log(`  ${skillName} start failed: ${err.message}`, 'ERROR');
        }
      }

      this.log('All skills started');
      this._wireEventDrivenHooks();

      stateManager.botState.updateIntent({
        status: 'initializing',
        message: 'Connecting to Kalshi...',
      });

      const startupResult = await this.orchestrator.dispatch({
        action: 'startup',
        workflow: 'startup',
        params: {},
      });

      if (!startupResult.success) {
        this.log(`Startup workflow failed: ${JSON.stringify(startupResult)}`, 'WARN');
        this.log('Continuing anyway — periodic refresh will retry Kalshi connection', 'WARN');
      } else {
        const balance = stateManager.botState.balance;
        if (!stateManager.botState.startingBalance) {
          stateManager.botState.startingBalance = balance.total;
        }
        this.log(`Kalshi connected. Balance: $${balance.total.toFixed(2)}`);
        this.log(`Tracking ${stateManager.botState.activeMarkets.length} markets (${this.config.SERIES_TICKER})`);
      }

      // After portfolio reconcile: settle expired paper + flatten restored daily trips.
      try {
        const maker = this.registry.get('maker-quoter');
        if (maker?.ensureDailyStopAfterRestore) {
          const primaryStop = await maker.ensureDailyStopAfterRestore();
          if (primaryStop?.gated) {
            this.log(
              `Primary daily stop after restore: hasOpen=${Boolean(primaryStop.hasOpen)} `
              + `reason=${primaryStop.stop?.reason || 'paused'}`,
              'WARN'
            );
          }
        }
        const shadow = this.registry.get('shadow-paper-manager');
        if (shadow?.ensureDailyStopsAfterRestore) {
          const shadowStops = await shadow.ensureDailyStopsAfterRestore();
          for (const row of shadowStops || []) {
            if (row?.gated) {
              this.log(
                `Shadow ${row.name} daily stop after restore: hasOpen=${Boolean(row.hasOpen)}`,
                'WARN'
              );
            }
          }
        }
      } catch (err) {
        this.log(`Post-restore daily stop failed: ${err.message}`, 'WARN');
      }

      stateManager.botState.updateIntent({
        status: 'waiting',
        message: 'Waiting for Binance price feed...',
      });

      await this._waitForPrice();

      // Event-driven maker/toxic path is primary; intervals are fallback only.
      // When MAKER_QUOTING=true, hard-disable scan-and-trade (DIRECTIONAL_* taker)
      // unless ENABLE_DIRECTIONAL_TAKER=true — otherwise IOC takers hit bot_orders
      // and would fire live when DRY_RUN=false.
      const makerQuoting = this.config.MAKER_QUOTING !== false
        && this.config.MAKER_QUOTING !== 'false';
      const enableDirectionalTaker = this.config.ENABLE_DIRECTIONAL_TAKER === true
        || this.config.ENABLE_DIRECTIONAL_TAKER === 'true';
      if (!makerQuoting || enableDirectionalTaker) {
        this._scanInterval = setInterval(() => this._runScan(), 2000);
      }
      this._takeProfitInterval = setInterval(() => this._runTakeProfit(), 3000);
      this._discoveryInterval = setInterval(() => this._runDiscovery(), 15000);
      this._balanceInterval = setInterval(() => this._runBalanceRefresh(), 15000);
      this._makerInterval = setInterval(() => this._runMakerQuotes(), 5000);
      // 15s: paper expiry settlement + taker position reconcile
      this._settlementInterval = setInterval(() => this._runSettlementReconcile(), 15000);

      stateManager.botState.updateIntent({
        status: 'scanning',
        message: 'Scanning for opportunities...',
      });

      this.log('Engine running. All systems active.');
      return stateManager.botState;
    } catch (err) {
      this.log(`Start failed — rolling back: ${err.message}`, 'ERROR');
      try { this.stop(); } catch (_) { /* ignore */ }
      this.running = false;
      throw err;
    }
  }

  _wireEventDrivenHooks() {
    if (this._eventHooksWired) return;
    this._eventHooksWired = true;

    const kalshi = this.registry.get('kalshi-market-data');
    const coinbase = this.registry.get('coinbase-price-feed');
    const maker = this.registry.get('maker-quoter');
    const shadow = this.registry.get('shadow-paper-manager');
    // Claim book-event ownership so kalshi-market-data skips its fill fallback
    if (maker) maker._bookEventOwnedByMaster = true;

    if (kalshi?.getWs) {
      const ws = kalshi.getWs();
      if (ws) {
        ws.on('orderbook', (evt) => {
          if (!this.running) return;
          // Fill-match BEFORE reprice (parity with backtest-maker.js).
          // Stale-gap invalidation runs first inside handleBookEvent; post_only
          // clamp on the subsequent quoteMarket prevents same-book self-fill.
          // Fire-and-forget keeps the WS listener non-blocking.
          // kalshi-market-data updates market state first; skip its fill path when
          // this hook owns fill→reprice ordering (see MakerQuoter.handleBookEvent).
          const ticker = evt?.ticker;
          if (maker?.handleBookEvent && ticker) {
            Promise.resolve(maker.handleBookEvent(evt)).catch(() => {});
          } else {
            if (maker?.onBookUpdate) maker.onBookUpdate(evt);
            if (ticker && maker?.quoteMarket) {
              Promise.resolve(maker.quoteMarket({ ticker })).catch(() => {});
            }
          }
          if (shadow?.enabled) {
            Promise.resolve(shadow.handleBookEvent(evt)).catch(() => {});
          }
          this._scheduleToxicCheck();
        });
        ws.on('trade', (trade) => {
          if (!this.running) return;
          const ticker = trade?.market_ticker || trade?.ticker;
          // Pass raw WS trade (yes_price_dollars / count_fp); onTrade normalizes.
          if (maker?.onTrade) maker.onTrade({ ticker, ...trade });
          if (shadow?.enabled) shadow.onTrade({ ticker, ...trade });
          this._scheduleMakerEval('trade');
        });
      }
    }

    if (coinbase?.getFeed) {
      const feed = coinbase.getFeed();
      if (feed?.on) {
        feed.on('tick', () => {
          if (!this.running) return;
          this._scheduleToxicCheck();
          this._scheduleMakerEval('coinbase');
        });
      }
    }
  }

  _scheduleMakerEval(_reason) {
    if (!this.running || this.config.MAKER_QUOTING === false) return;
    if (this._makerCoalesceTimer) return;
    this._makerCoalesceTimer = setTimeout(() => {
      this._makerCoalesceTimer = null;
      this._runMakerQuotes();
    }, this._coalesceMs);
  }

  _scheduleToxicCheck() {
    if (!this.running || this.config.MAKER_QUOTING === false) return;
    if (this._toxicCoalesceTimer) return;
    this._toxicCoalesceTimer = setTimeout(async () => {
      this._toxicCoalesceTimer = null;
      try {
        const maker = this.registry.get('maker-quoter');
        const check = maker?.toxicCheck?.();
        if (!check?.shouldCancel) return;
        const result = typeof maker.handleToxicCancel === 'function'
          ? await maker.handleToxicCancel()
          : await this.orchestrator.dispatch({ action: 'cancel-quotes', params: {} });
        // One log per incident: actual cancel or clear→active cooldown transition
        if (result?.shouldLog !== false && !result?.suppressed) {
          this.log(`Toxic jump-cancel: ${JSON.stringify(check.jump || {})}`, 'WARN');
        }
      } catch (err) {
        this.log(`Toxic check error: ${err.message}`, 'WARN');
      }
    }, this._coalesceMs);
  }

  async _waitForPrice() {
    const stateManager = this.registry.get('state-manager');
    return new Promise((resolve) => {
      if (stateManager.botState.btcPrice.binance) return resolve();
      const check = setInterval(() => {
        if (stateManager.botState.btcPrice.binance) {
          clearInterval(check);
          this.log(`BTC price: $${stateManager.botState.btcPrice.binance.toFixed(2)}`);
          resolve();
        }
      }, 500);
      setTimeout(() => { clearInterval(check); resolve(); }, 15000);
    });
  }

  _scanRunning = false;

  async _runScan() {
    if (this._scanRunning || !this.running) return;
    // Belt-and-suspenders: never emit DIRECTIONAL_* when maker owns the book
    // unless ENABLE_DIRECTIONAL_TAKER is explicitly on.
    const makerQuoting = this.config.MAKER_QUOTING !== false
      && this.config.MAKER_QUOTING !== 'false';
    const enableDirectionalTaker = this.config.ENABLE_DIRECTIONAL_TAKER === true
      || this.config.ENABLE_DIRECTIONAL_TAKER === 'true';
    if (makerQuoting && !enableDirectionalTaker) return;
    this._scanRunning = true;
    const state = this.state;

    try {
      const risk = this.registry.get('risk-manager');
      const breakers = risk._checkCircuitBreakers(state);
      if (!breakers.ok && breakers.shouldCancelQuotes) {
        await this.orchestrator.dispatch({ action: 'cancel-quotes', params: {} });
        state.updateIntent({
          status: 'halted',
          message: `Risk halt: ${breakers.reason}`,
        });
        return;
      }

      const result = await this.orchestrator.dispatch({
        action: 'scan-and-trade',
        workflow: 'scan-and-trade',
        params: {},
      });

      if (!result.success) {
        if (result.failedStep) {
          this.log(`Scan workflow failed at step '${result.failedStep}'`, 'ERROR');
        }
        return;
      }

      const ctx = result.context || {};
      const signals = ctx.signals || [];
      const executedSignals = ctx.executedSignals || [];
      const totalExecuted = ctx.totalExecuted || 0;

      if (signals.length > 0) {
        const best = signals[0];
        state.updateIntent({
          status: totalExecuted > 0 ? 'executing' : 'signal_detected',
          message: totalExecuted > 0
            ? `Executed ${totalExecuted} trade(s)`
            : `${best.type}: ${best.reason}`,
          lastSignal: best,
          modelProbability: best.modelProb,
          currentEdge: best.edge,
          action: `BUY ${best.side.toUpperCase()} @ ${best.priceCents}c`,
        });
      } else {
        state.updateIntent({
          status: 'scanning',
          message: 'Scanning for opportunities...',
          currentEdge: null,
          action: null,
        });
      }

      for (const exec of executedSignals) {
        if (exec.status === 'executed' || exec.status === 'dry_run') {
          this.log(`${exec.status}: ${exec.signal} → order ${exec.orderId}`, 'SUCCESS');
        } else if (exec.status === 'blocked') {
          this.log(`Blocked: ${exec.signal} (${exec.reason})`, 'WARN');
        } else if (exec.status === 'error') {
          this.log(`Execution error: ${exec.signal} — ${exec.error}`, 'ERROR');
        }
      }
    } catch (err) {
      this.log(`Scan error: ${err.message}`, 'ERROR');
    } finally {
      this._scanRunning = false;
    }
  }

  async _runTakeProfit() {
    if (!this.running) return;
    const state = this.state;
    if (!state || state.openPositions.length === 0) return;

    try {
      await this.orchestrator.dispatch({
        action: 'check-take-profit',
        workflow: 'check-take-profit',
        params: {},
      });
    } catch (err) {
      this.log(`Take profit error: ${err.message}`, 'ERROR');
    }
  }

  async _runMakerQuotes() {
    if (!this.running || this.config.MAKER_QUOTING === false) return;
    try {
      const result = await this.orchestrator.dispatch({
        action: 'refresh-quotes',
        params: {},
      });
      if (result?.cancelled && result?.shouldLog !== false) {
        this.log(`Maker quotes cancelled: ${result.reason}`, 'WARN');
      }
      const shadow = this.registry.get('shadow-paper-manager');
      if (shadow?.enabled) {
        await shadow.quoteAll({});
      }
    } catch (err) {
      this.log(`Maker quote error: ${err.message}`, 'WARN');
    }
  }

  async _runSettlementReconcile() {
    if (!this.running) return;
    try {
      await this.orchestrator.dispatch({ action: 'reconcile-settlements', params: {} });
    } catch (err) {
      this.log(`Settlement reconcile error: ${err.message}`, 'WARN');
    }
    // DRY_RUN paper maker inventory — settle expired markets so caps unlock
    try {
      await this.orchestrator.dispatch({ action: 'reconcile-paper-settlements', params: {} });
    } catch (err) {
      this.log(`Paper settlement reconcile error: ${err.message}`, 'WARN');
    }
    const shadow = this.registry.get('shadow-paper-manager');
    if (shadow?.enabled) {
      try { await shadow.reconcileAll(); } catch (_) { /* ignore */ }
    }
  }

  async _runDiscovery() {
    if (!this.running) return;
    try {
      const result = await this.orchestrator.dispatch({ action: 'discover-markets', params: {} });
      if (result.success && result.count > 0) {
        this.log(`Tracking ${result.count} markets (${this.config.SERIES_TICKER})`);
      }
    } catch (err) {
      this.log(`Discovery error: ${err.message}`, 'ERROR');
    }
  }

  async _runBalanceRefresh() {
    if (!this.running) return;
    try {
      await this.orchestrator.dispatch({ action: 'fetch-balance', params: {} });
    } catch (err) {
      this.log(`Balance refresh error: ${err.message}`, 'WARN');
    }
  }

  stop() {
    this.running = false;

    if (this._scanInterval) clearInterval(this._scanInterval);
    if (this._takeProfitInterval) clearInterval(this._takeProfitInterval);
    if (this._discoveryInterval) clearInterval(this._discoveryInterval);
    if (this._balanceInterval) clearInterval(this._balanceInterval);
    if (this._makerInterval) clearInterval(this._makerInterval);
    if (this._settlementInterval) clearInterval(this._settlementInterval);
    if (this._makerCoalesceTimer) clearTimeout(this._makerCoalesceTimer);
    if (this._toxicCoalesceTimer) clearTimeout(this._toxicCoalesceTimer);
    this._makerCoalesceTimer = null;
    this._toxicCoalesceTimer = null;

    try {
      const maker = this.registry.get('maker-quoter');
      if (maker) maker.cancelQuotes();
    } catch (_) { /* ignore */ }
    try {
      const shadow = this.registry.get('shadow-paper-manager');
      if (shadow?.enabled) shadow.cancelAll();
    } catch (_) { /* ignore */ }

    const initOrder = this.registry.getInitOrder();
    for (const skillName of [...initOrder].reverse()) {
      try {
        this.registry.get(skillName).stop();
      } catch (_) { /* ignore */ }
    }

    const stateManager = this.registry.get('state-manager');
    if (stateManager) {
      stateManager.botState.updateIntent({ status: 'stopped', message: 'Bot stopped' });
      const stats = stateManager.botState.stats;
      this.log(`Shutdown. Trades: ${stats.totalTrades} | P&L: $${stats.totalPnL.toFixed(2)}`);
    }
  }

  log(msg, level = 'INFO') {
    const ts = new Date().toISOString();
    const colors = { INFO: '\x1b[36m', SUCCESS: '\x1b[32m', ERROR: '\x1b[31m', WARN: '\x1b[33m' };
    console.log(`${colors[level] || ''}[${ts}] [MasterAgent] [${level}]\x1b[0m ${msg}`);

    const stateManager = this.registry.get('state-manager');
    if (stateManager && stateManager.botState) {
      stateManager.botState.logTrade({
        type: 'LOG',
        level,
        message: `[MasterAgent] ${msg}`,
      });
    }
  }
}

module.exports = MasterAgent;
