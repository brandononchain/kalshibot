'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createHarness,
  parseArgs,
} = require('../scripts/backtest-maker');

describe('maker momentum + regime adaptive wiring', () => {
  it('parseArgs accepts momentum and regime flags', () => {
    const args = parseArgs([
      '/tmp/x.jsonl',
      '--momentum-filter',
      '--momentum-filter-bps', '10',
      '--regime-adaptive',
      '--regime-max-half-spread', '0.04',
      '--shadow-configs', '/tmp/cfg.json',
      '--compare-configs',
    ]);
    assert.equal(args.momentumFilter, true);
    assert.equal(args.momentumFilterBps, 10);
    assert.equal(args.regimeAdaptive, true);
    assert.equal(args.regimeMaxHalfSpread, 0.04);
    assert.equal(args.compareConfigs, true);
    assert.ok(args.shadowConfigs.endsWith('cfg.json'));
  });

  it('createHarness enables momentum filter + regime adaptive', () => {
    const h = createHarness({
      options: {
        momentumFilter: true,
        momentumFilterBps: 9,
        regimeAdaptive: true,
        regimeMinHalfSpread: 0.025,
        regimeMaxHalfSpread: 0.035,
        baseHalfSpread: 0.025,
        maxInventory: 15,
      },
    });
    assert.equal(h.mq.momentumFilterEnabled, true);
    assert.equal(h.mq.momentumFilterBps, 9);
    assert.equal(h.mq.regimeAdaptiveEnabled, true);
    assert.equal(h.mq.regimeMaxHalfSpread, 0.035);
    assert.equal(h.mq.context.config.MOMENTUM_FILTER, true);
    assert.equal(h.mq.context.config.REGIME_ADAPTIVE, true);
  });

  it('regime adaptive _scaledHalfSpread sets adaptive max inventory', () => {
    const h = createHarness({
      options: {
        regimeAdaptive: true,
        baseHalfSpread: 0.025,
        maxInventory: 15,
        regimeMaxHalfSpread: 0.035,
        regimeMinMaxInventory: 5,
      },
    });
    // Seed toxic spot history so vol/mom can move
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) {
      h.mq.toxic.updateSpot(now - 4000 + i * 200, 100000 + i * 50);
    }
    const hs = h.mq._scaledHalfSpread(now, { secondsUntilClose: 500 });
    assert.ok(hs >= 0.025);
    assert.ok(hs <= 0.035 + 1e-12);
    assert.ok(Number.isFinite(h.mq._adaptiveMaxInventory));
  });
});
