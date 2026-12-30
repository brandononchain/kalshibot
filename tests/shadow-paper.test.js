'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  assertShadowPaperOnly,
  loadShadowConfigs,
  ledgerModeFor,
  sanitizeConfigName,
  applyShadowOptions,
} = require('../lib/shadow-paper');
const MakerQuoter = require('../agents/skills/trading/maker-quoter');

describe('shadow-paper', () => {
  it('refuses when DRY_RUN is false', () => {
    assert.throws(() => assertShadowPaperOnly(false), /DRY_RUN/);
    assert.throws(() => assertShadowPaperOnly('false'), /DRY_RUN/);
    assert.doesNotThrow(() => assertShadowPaperOnly(true));
  });

  it('loads sample configs with unique names', () => {
    const sample = path.join(__dirname, '../configs/shadow-configs.sample.json');
    const configs = loadShadowConfigs(sample);
    assert.ok(configs.length >= 6);
    const names = new Set(configs.map((c) => c.name));
    assert.equal(names.size, configs.length);
    assert.ok(names.has('defaults'));
    assert.ok(names.has('momentum_filter'));
    assert.equal(
      configs.find((c) => c.name === 'momentum_filter').options.momentumFilter,
      true
    );
  });

  it('ledgerModeFor tags SHADOW:name', () => {
    assert.equal(ledgerModeFor('hs035'), 'SHADOW:hs035');
    assert.equal(sanitizeConfigName('wind down!!'), 'wind_down');
  });

  it('applyShadowOptions overlays half-spread and momentum filter', () => {
    const mq = new MakerQuoter();
    mq.context = { config: { MAX_POSITION_SIZE: 15 } };
    applyShadowOptions(mq, {
      baseHalfSpread: 0.035,
      maxInventory: 5,
      momentumFilter: true,
      momentumFilterBps: 10,
      entryCutoffSec: 240,
    }, mq.context.config);
    assert.equal(mq.baseHalfSpread, 0.035);
    assert.equal(mq.context.config.MAX_POSITION_SIZE, 5);
    assert.equal(mq.momentumFilterEnabled, true);
    assert.equal(mq.momentumFilterBps, 10);
    assert.equal(mq.noNewInventorySecs, 240);
  });

  it('rejects missing or empty config file', () => {
    assert.throws(() => loadShadowConfigs('/tmp/does-not-exist-shadow.json'), /not found/);
    const empty = path.join(os.tmpdir(), `shadow-empty-${process.pid}.json`);
    fs.writeFileSync(empty, JSON.stringify({ configs: [] }));
    assert.throws(() => loadShadowConfigs(empty), /non-empty/);
    fs.unlinkSync(empty);
  });
});
