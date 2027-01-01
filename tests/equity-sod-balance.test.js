'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normalizeFill,
  resolveFillIntent,
  applyYesNoNetting,
  marketCashFlowPnL,
  resolveStartEquity,
  equityDailyPnL,
  buildOrderHintMap,
} = require('../lib/cash-flow-pnl');
const { DailyLossGuard } = require('../lib/daily-loss-guard');
const TradingStore = require('../bot/trading-store');
const RiskManager = require('../agents/skills/trading/risk-manager');
const { computeDayRepair } = require('../scripts/repair-settlements-risk-daily');
const { normalizeSettlement } = require('../lib/kalshi-v2');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sod-bal-'));
  return new TradingStore(path.join(dir, 't.db'));
}

describe('balance-based day PnL (exchange truth)', () => {
  it('Jan 1: 124.26 − 123.06 = +1.20', () => {
    assert.ok(Math.abs(equityDailyPnL({
      equityNow: 124.26,
      startOfDayEquity: 123.06,
    }) - 1.20) < 1e-9);
  });

  it('Dec 31: 123.06 − 117.83 = +5.23', () => {
    assert.ok(Math.abs(equityDailyPnL({
      equityNow: 123.06,
      startOfDayEquity: 117.83,
    }) - 5.23) < 1e-9);
  });
});

describe('resolveStartEquity priority', () => {
  it('prefers persisted, then env, then fill reconstruct (logged)', () => {
    const logs = [];
    const a = resolveStartEquity({
      persistedStartEquity: 123.06,
      envStartEquity: 999,
      equityNow: 124.26,
      dayKey: '2027-01-01',
      log: { error: (m) => logs.push(m) },
    });
    assert.equal(a.source, 'persisted');
    assert.equal(a.startEquity, 123.06);
    assert.equal(logs.length, 0);

    const b = resolveStartEquity({
      persistedStartEquity: null,
      envStartEquity: 123.06,
      equityNow: 124.26,
      dayKey: '2027-01-01',
      log: { error: (m) => logs.push(m) },
    });
    assert.equal(b.source, 'env');
    assert.equal(b.startEquity, 123.06);

    const c = resolveStartEquity({
      persistedStartEquity: null,
      envStartEquity: null,
      cashNow: 124.26,
      fills: [],
      settlements: [],
      dayKey: '2027-01-01',
      log: { error: (m) => logs.push(m) },
    });
    assert.equal(c.source, 'fill_reconstruct');
    assert.ok(logs.some((m) => String(m).includes('LAST-RESORT')));
  });

  it('never overwrites persisted start_equity on restart', async () => {
    const store = tmpStore();
    const guard = new DailyLossGuard({
      tradingStore: store,
      dailyLossLimit: 15,
      timeZone: 'America/Chicago',
      equityBased: true,
    });
    const now = Date.parse('2027-01-01T14:00:00-06:00');
    guard.ensureStartEquity(123.06, { now, force: true });
    // Restart attempt with wrong provisional equity must not clobber
    const again = guard.ensureStartEquity(999, { now, force: false });
    assert.equal(again.set, false);
    assert.equal(again.startEquity, 123.06);
    assert.equal(guard.getStartEquity(now), 123.06);

    const risk = new RiskManager();
    risk.tradingStore = store;
    risk.dailyLossLimit = 15;
    risk.dailyRiskTz = 'America/Chicago';
    risk.dailyGuard = guard;
    const out = risk.syncEquityDailyRisk({
      balance: { total: 124.26, available: 124.26 },
      openPositions: [],
      stats: {},
    }, { now });
    assert.equal(out.sodSource, 'persisted');
    assert.ok(Math.abs(out.dailyPnL - 1.20) < 1e-9);
    assert.equal(guard.getStartEquity(now), 123.06);
  });
});

describe('fill intent: sell YES vs buy NO ambiguity', () => {
  const ambiguousShape = {
    ticker: 'T',
    side: 'no',
    action: 'sell',
    book_side: 'ask',
    outcome_side: 'no',
    count: 5,
    yes_price_dollars: '0.6000',
    no_price_dollars: '0.4000',
    fee_cost: '0',
  };

  it('maker_ask hint → sell YES cash in at yes price', () => {
    const f = normalizeFill(ambiguousShape, {
      purchasedSide: 'yes',
      action: 'sell',
      source: 'order_hint:maker_ask',
    });
    assert.equal(f.side, 'yes');
    assert.equal(f.action, 'sell');
    assert.ok(Math.abs(f.cashFlow - 5 * 0.60) < 1e-9, f.cashFlow);
    assert.equal(f.ambiguous, false);
  });

  it('maker_no_bid hint → buy NO cash out at no price', () => {
    const f = normalizeFill(ambiguousShape, {
      purchasedSide: 'no',
      action: 'buy',
      source: 'order_hint:maker_no_bid',
    });
    assert.equal(f.side, 'no');
    assert.equal(f.action, 'buy');
    assert.ok(Math.abs(f.cashFlow - (-5 * 0.40)) < 1e-9, f.cashFlow);
  });

  it('purchased_side wins over ambiguous legacy fields', () => {
    const f = normalizeFill({
      ...ambiguousShape,
      purchased_side: 'yes',
      action: 'sell',
    });
    assert.equal(f.intentSource, 'purchased_side');
    assert.ok(Math.abs(f.cashFlow - 3) < 1e-9); // 5*0.6
  });

  it('without hints marks ambiguous_no_ask_sell', () => {
    const intent = resolveFillIntent(ambiguousShape);
    assert.equal(intent.ambiguous, true);
    assert.equal(intent.source, 'ambiguous_no_ask_sell');
  });
});

describe('YES+NO auto-net credits $1/pair', () => {
  it('buy YES + buy NO nets to +$1 cash per pair', () => {
    const fills = [
      normalizeFill({
        ticker: 'T', purchased_side: 'yes', action: 'buy', count: 5,
        yes_price_dollars: '0.4800', no_price_dollars: '0.5200', fee_cost: '0',
        created_time: '2027-01-01T18:00:00Z',
      }),
      normalizeFill({
        ticker: 'T', purchased_side: 'no', action: 'buy', count: 5,
        yes_price_dollars: '0.4900', no_price_dollars: '0.5100', fee_cost: '0',
        created_time: '2027-01-01T18:01:00Z',
      }),
    ];
    const net = applyYesNoNetting(fills);
    assert.equal(net.nettingPairs, 5);
    assert.ok(Math.abs(net.nettingCash - 5) < 1e-9);
    const m = marketCashFlowPnL({ fills });
    // -0.48*5 -0.51*5 + 5 = 0.05
    assert.ok(Math.abs(m.pnl - 0.05) < 1e-9, m.pnl);
    assert.ok(Math.abs(m.nettingCash - 5) < 1e-9);
  });
});

describe('Jan 1 per-market actuals + day +1.20', () => {
  it('repair dayTotal uses balance delta; markets match actuals', () => {
    const tz = 'America/Chicago';
    const day = '2027-01-01';

    // 12:15: flat round-trip ~+$0.50 (with correct buy/sell + netting as needed)
    const t1215 = 'KXBTC15M-27JAN011215-15';
    const fills1215 = [
      {
        ticker: t1215, purchased_side: 'yes', action: 'buy', count: 25,
        yes_price_dollars: '0.4800', fee_cost: '0', created_time: '2027-01-01T18:05:00Z',
      },
      {
        ticker: t1215, purchased_side: 'yes', action: 'sell', count: 25,
        yes_price_dollars: '0.4900', fee_cost: '0', created_time: '2027-01-01T18:08:00Z',
      },
      {
        ticker: t1215, purchased_side: 'no', action: 'buy', count: 25,
        no_price_dollars: '0.5000', fee_cost: '0', created_time: '2027-01-01T18:10:00Z',
      },
      {
        ticker: t1215, purchased_side: 'no', action: 'sell', count: 25,
        no_price_dollars: '0.5100', fee_cost: '0', created_time: '2027-01-01T18:12:00Z',
      },
    ];
    // Ambiguous Kalshi-shaped buy-NO that would have been counted as cash-in without hints
    const ambiguousBuyNo = {
      ticker: t1215,
      order_id: 'ord-no-1',
      side: 'no',
      action: 'sell',
      book_side: 'ask',
      outcome_side: 'no',
      count: 1,
      yes_price_dollars: '0.5500',
      no_price_dollars: '0.4500',
      fee_cost: '0',
      created_time: '2027-01-01T18:11:00Z',
    };
    // Not included in market PnL fixture below — separate assertion
    const hintMap = buildOrderHintMap([{
      order_id: 'ord-no-1',
      signal_type: 'maker_no_bid',
      client_order_id: 'maker-no-bid-1',
      side: 'no',
      action: 'buy',
    }]);
    const fixedAmbiguous = normalizeFill(ambiguousBuyNo, hintMap.get('ord-no-1'));
    assert.equal(fixedAmbiguous.action, 'buy');
    assert.ok(fixedAmbiguous.cashFlow < 0);

    const fills = [
      ...fills1215,
      // 12:30 −1.65
      {
        ticker: 'KXBTC15M-27JAN010130-30', purchased_side: 'no', action: 'buy', count: 5,
        no_price_dollars: '0.3300', fee_cost: '0', created_time: '2027-01-01T06:20:00Z',
      },
      // 12:45 −0.75
      {
        ticker: 'KXBTC15M-27JAN010045-45', purchased_side: 'yes', action: 'buy', count: 5,
        yes_price_dollars: '0.4000', fee_cost: '0', created_time: '2027-01-01T06:35:00Z',
      },
      {
        ticker: 'KXBTC15M-27JAN010045-45', purchased_side: 'yes', action: 'sell', count: 5,
        yes_price_dollars: '0.2500', fee_cost: '0', created_time: '2027-01-01T06:40:00Z',
      },
      // 1:00 +3.10 (settled win): buy 5 @ 0.38, settle revenue $5 → +3.10
      {
        ticker: 'KXBTC15M-27JAN010100-00', purchased_side: 'yes', action: 'buy', count: 5,
        yes_price_dollars: '0.3800', fee_cost: '0', created_time: '2027-01-01T06:50:00Z',
      },
    ];

    const settlements = [
      normalizeSettlement({
        ticker: t1215, market_result: 'yes', yes_count: 0, no_count: 0,
        revenue: 0, yes_total_cost: 2450, fee_cost: '0',
        settled_time: '2027-01-01T18:15:00Z',
      }),
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010130-30', market_result: 'yes',
        yes_count: 0, no_count: 5, revenue_dollars: '0',
        no_total_cost_dollars: '1.6500', fee_cost: '0',
        settled_time: '2027-01-01T06:30:00Z',
      }),
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010045-45', market_result: 'no',
        yes_count: 0, no_count: 0, revenue: 0, yes_total_cost: 200, fee_cost: '0',
        settled_time: '2027-01-01T06:45:00Z',
      }),
      normalizeSettlement({
        ticker: 'KXBTC15M-27JAN010100-00', market_result: 'yes',
        yes_count: 5, no_count: 0, revenue: 500, yes_total_cost: 190, fee_cost: '0',
        settled_time: '2027-01-01T07:00:00Z',
      }),
    ];

    const report = computeDayRepair({
      fills,
      settlements,
      day,
      tz,
      persistedStartEquity: 123.06,
      endEquity: 124.26,
    });

    assert.equal(report.sodSource, 'persisted');
    assert.ok(Math.abs(report.dayTotal - 1.20) < 1e-9, `dayTotal ${report.dayTotal}`);
    assert.ok(Math.abs(report.balanceDayPnl - 1.20) < 1e-9);

    const by = Object.fromEntries(report.markets.map((m) => [m.ticker, m.equityPnl]));
    assert.ok(Math.abs(by[t1215] - 0.50) < 1e-9, `12:15 ${by[t1215]}`);
    assert.ok(Math.abs(by['KXBTC15M-27JAN010130-30'] - (-1.65)) < 1e-9, `12:30 ${by['KXBTC15M-27JAN010130-30']}`);
    assert.ok(Math.abs(by['KXBTC15M-27JAN010045-45'] - (-0.75)) < 1e-9, `12:45 ${by['KXBTC15M-27JAN010045-45']}`);
    assert.ok(Math.abs(by['KXBTC15M-27JAN010100-00'] - 3.10) < 1e-9, `1:00 ${by['KXBTC15M-27JAN010100-00']}`);

    // Wrong ambiguous parse must NOT be used for day total when SOD known
    assert.ok(Math.abs(report.dayTotal - (-8.30)) > 1);
  });

  it('Dec 31 repair dayTotal +5.23 from balances', () => {
    const report = computeDayRepair({
      fills: [],
      settlements: [],
      day: '2026-12-31',
      tz: 'America/Chicago',
      persistedStartEquity: 117.83,
      endEquity: 123.06,
    });
    assert.ok(Math.abs(report.dayTotal - 5.23) < 1e-9, report.dayTotal);
    assert.equal(report.sodSource, 'persisted');
  });
});
