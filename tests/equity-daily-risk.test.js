'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normalizeSettlement,
} = require('../lib/kalshi-v2');
const {
  normalizeFill,
  marketCashFlowPnL,
  dayEquityAwareMarketPnL,
  dayBoundsMs,
  computeEquity,
  reconstructStartOfDayEquity,
  equityDailyPnL,
} = require('../lib/cash-flow-pnl');
const { DailyLossGuard } = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const RiskManager = require('../agents/skills/trading/risk-manager');
const { computeDayRepair } = require('../scripts/repair-settlements-risk-daily');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'equity-risk-'));
  return new TradingStore(path.join(dir, 't.db'));
}

/** 12:15-style market: 25/25 round-trips ending flat ~+$0.50, turnover $24.50 */
function flatRoundTripScenario() {
  const ticker = 'KXBTC15M-27JAN011215-15';
  const fills = [
    // Buy 25 YES @ 0.48 = 12.00
    {
      ticker, action: 'buy', side: 'yes', count: 25,
      yes_price_dollars: '0.4800', fee_cost: '0', created_time: '2027-01-01T18:05:00Z',
    },
    // Sell 25 YES @ 0.49 = 12.25 → +0.25
    {
      ticker, action: 'sell', side: 'yes', count: 25,
      yes_price_dollars: '0.4900', fee_cost: '0', created_time: '2027-01-01T18:08:00Z',
    },
    // Buy 25 NO @ 0.50 = 12.50
    {
      ticker, action: 'buy', side: 'no', count: 25,
      no_price_dollars: '0.5000', fee_cost: '0', created_time: '2027-01-01T18:10:00Z',
    },
    // Sell 25 NO @ 0.51 = 12.75 → +0.25  (total +0.50)
    {
      ticker, action: 'sell', side: 'no', count: 25,
      no_price_dollars: '0.5100', fee_cost: '0', created_time: '2027-01-01T18:12:00Z',
    },
  ];
  const settlement = normalizeSettlement({
    ticker,
    market_result: 'yes',
    yes_count: 0,
    no_count: 0,
    revenue: 0,
    yes_total_cost: 2450, // cents turnover $24.50
    no_total_cost: 0,
    fee_cost: '0',
    settled_time: '2027-01-01T18:15:00Z',
  });
  return { ticker, fills, settlement };
}

describe('normalizeSettlement does not use turnover PnL', () => {
  it('exposes settlementCashIn and null pnl; legacyTurnover shows the bug', () => {
    const { settlement } = flatRoundTripScenario();
    assert.equal(settlement.pnl, null);
    assert.equal(settlement.settlementCashIn, 0);
    assert.ok(Math.abs(settlement.legacyTurnoverPnl - (-24.5)) < 1e-9);
    assert.equal(settlement.cost, 24.5);
  });
});

describe('cash-flow PnL for 25/25 flat market', () => {
  it('shows ~+$0.50 not −$24.50', () => {
    const { fills, settlement } = flatRoundTripScenario();
    const cf = marketCashFlowPnL({
      fills: fills.map(normalizeFill),
      settlement,
    });
    assert.ok(Math.abs(cf.pnl - 0.5) < 1e-9, `got ${cf.pnl}`);
    assert.ok(Math.abs(cf.legacyTurnoverPnl - (-24.5)) < 1e-9);
  });
});

describe('Jan 1 scenario day total ≈ −$1.75', () => {
  it('sums equity-aware per-market PnL without double-counting', () => {
    const tz = 'America/Chicago';
    const day = '2027-01-01';
    const { startMs, endMs } = dayBoundsMs(day, tz);

    const t1215 = flatRoundTripScenario();
    const fills = [
      ...t1215.fills,
      // 12:30: buy 5 NO @ 0.33, settle loss −1.65
      {
        ticker: 'KXBTC15M-27JAN010130-30', action: 'buy', side: 'no', count: 5,
        no_price_dollars: '0.3300', fee_cost: '0', created_time: '2027-01-01T06:20:00Z',
      },
      // 12:45: net −0.75
      {
        ticker: 'KXBTC15M-27JAN010045-45', action: 'buy', side: 'yes', count: 5,
        yes_price_dollars: '0.4000', fee_cost: '0', created_time: '2027-01-01T06:35:00Z',
      },
      {
        ticker: 'KXBTC15M-27JAN010045-45', action: 'sell', side: 'yes', count: 5,
        yes_price_dollars: '0.2500', fee_cost: '0', created_time: '2027-01-01T06:40:00Z',
      },
      // 1:00 round trip +0.15
      {
        ticker: 'KXBTC15M-27JAN010100-00', action: 'buy', side: 'yes', count: 5,
        yes_price_dollars: '0.4000', fee_cost: '0', created_time: '2027-01-01T06:50:00Z',
      },
      {
        ticker: 'KXBTC15M-27JAN010100-00', action: 'sell', side: 'yes', count: 5,
        yes_price_dollars: '0.4300', fee_cost: '0', created_time: '2027-01-01T06:55:00Z',
      },
      // Open 5 YES @ $2.05 still open (no settlement)
      {
        ticker: 'KXBTC15M-27JAN010200-00', action: 'buy', side: 'yes', count: 5,
        yes_price_dollars: '0.4100', fee_cost: '0', created_time: '2027-01-01T07:50:00Z',
      },
    ];
    const settlements = [
      t1215.settlement,
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010130-30',
        market_result: 'yes',
        yes_count: 0,
        no_count: 5,
        revenue_dollars: '0',
        no_total_cost_dollars: '1.6500',
        yes_total_cost_dollars: '0',
        fee_cost: '0',
        settled_time: '2027-01-01T06:30:00Z',
      }),
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010045-45',
        market_result: 'no',
        yes_count: 0,
        no_count: 0,
        revenue: 0,
        yes_total_cost: 200,
        no_total_cost: 0,
        fee_cost: '0',
        settled_time: '2027-01-01T06:45:00Z',
      }),
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010100-00',
        market_result: 'yes',
        yes_count: 0,
        no_count: 0,
        revenue: 0,
        yes_total_cost: 200,
        fee_cost: '0',
        settled_time: '2027-01-01T07:00:00Z',
      }),
    ];

    const report = computeDayRepair({ fills, settlements, day, tz });
    assert.ok(
      Math.abs(report.totalEquityPnl - (-1.75)) < 0.02,
      `day total ${report.totalEquityPnl}`
    );

    const flat = report.markets.find((m) => m.ticker === t1215.ticker);
    assert.ok(flat);
    assert.ok(Math.abs(flat.equityPnl - 0.5) < 1e-9);
    assert.ok(Math.abs(flat.legacyTurnoverPnl - (-24.5)) < 1e-9);

    // Open market at cost → equity PnL ~0 (not −2.05)
    const openM = report.markets.find((m) => m.ticker === 'KXBTC15M-27JAN010200-00');
    assert.ok(openM);
    assert.ok(Math.abs(openM.equityPnl) < 0.02, `open equityPnL ${openM.equityPnl}`);

    // Reconstruct SOD from cash matches midnight balance
    const cashNow = 123.06 + report.totalCashFlowPnl;
    const openCost = 2.05;
    const equityNow = cashNow + openCost;
    const recon = reconstructStartOfDayEquity({
      equityNow,
      cashNow,
      openPositionValue: openCost,
      fills: fills.map(normalizeFill),
      settlements,
      dayKey: day,
      timeZone: tz,
    });
    assert.ok(Math.abs(recon.startEquity - 123.06) < 0.02, `SOD ${recon.startEquity}`);
    assert.ok(
      Math.abs(equityDailyPnL({
        equityNow,
        startOfDayEquity: recon.startEquity,
      }) - (-1.75)) < 0.02
    );

    // Window sanity
    assert.ok(startMs < endMs);
    assert.equal(dayBoundsMs(day, tz).startMs, startMs);
  });
});

describe('equity daily stop trips on drawdown, not fill display', () => {
  it('recordRealized is display-only; syncEquityDailyPnL trips', () => {
    const store = tmpStore();
    const guard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: 'America/Chicago',
      label: 'primary',
      equityBased: true,
    });
    const now = Date.parse('2027-01-01T14:00:00-06:00');
    guard.ensureStartEquity(123.06, { now, force: true });

    // Large fill "loss" must NOT trip
    const disp = guard.recordRealized(-50, { now });
    assert.equal(disp.displayOnly, true);
    assert.equal(disp.newlyTripped, false);
    assert.ok(!guard.isPaused(now));
    assert.ok(Math.abs(guard.getDisplayRealized(now) - (-50)) < 1e-9);

    // Equity drawdown beyond limit trips
    const sync = guard.syncEquityDailyPnL(123.06 - 16, { now });
    assert.equal(sync.tripped, true);
    assert.equal(sync.newlyTripped, true);
    assert.ok(guard.isPaused(now));
    assert.ok(Math.abs(sync.dailyPnL - (-16)) < 1e-9);
  });

  it('RiskManager.syncEquityDailyRisk trips and does not double-count fills', async () => {
    const store = tmpStore();
    const risk = new RiskManager();
    risk.tradingStore = store;
    risk.dailyLossLimit = 15;
    risk.dailyRiskTz = 'America/Chicago';
    risk.dailyGuard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: 'America/Chicago',
      label: 'primary',
      equityBased: true,
    });
    const now = Date.parse('2027-01-01T14:00:00-06:00');
    const state = {
      balance: { total: 107, available: 107 },
      openPositions: [{
        ticker: 'OPEN', side: 'yes', remainingContracts: 5,
        totalCost: 2.05, priceDecimal: 0.41, dryRun: false,
      }],
      stats: { unrealizedPnL: 0 },
      startingBalance: 123.06,
    };
    // equity = 107 + 2.05 = 109.05; vs SOD 123.06 → −14.01 (under limit)
    risk.dailyGuard.ensureStartEquity(123.06, { now, force: true });
    let out = risk.syncEquityDailyRisk(state, { now });
    assert.equal(out.tripped, false);
    assert.ok(Math.abs(out.dailyPnL - (-14.01)) < 0.02);

    // Display fill noise
    risk.recordPnL(-100, state, { now });
    assert.ok(!risk.dailyGuard.isPaused(now));

    // Deeper drawdown trips
    state.balance.total = 100;
    out = risk.syncEquityDailyRisk(state, { now });
    assert.equal(out.tripped, true);
    assert.ok(out.dailyPnL <= -15);
  });
});

describe('computeEquity marks open at cost', () => {
  it('equity = cash + position cost', () => {
    const eq = computeEquity({
      balanceTotal: 119.26,
      openPositions: [{
        ticker: 'T', side: 'yes', remainingContracts: 5,
        totalCost: 2.05, priceDecimal: 0.41,
      }],
      mark: 'cost',
    });
    assert.ok(Math.abs(eq.equity - 121.31) < 1e-9);
  });
});
