'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { adaptiveQuoteParams } = require('../lib/regime-adaptive');

describe('regime-adaptive', () => {
  it('defaults OFF and returns base params', () => {
    const a = adaptiveQuoteParams({
      enabled: false,
      realizedVolBps: 40,
      baseHalfSpread: 0.025,
      baseMaxInventory: 15,
    });
    assert.equal(a.active, false);
    assert.equal(a.halfSpread, 0.025);
    assert.equal(a.maxInventory, 15);
  });

  it('widens half-spread under elevated vol within caps', () => {
    const a = adaptiveQuoteParams({
      enabled: true,
      realizedVolBps: 24,
      spotReturnBps: 0,
      baseHalfSpread: 0.025,
      minHalfSpread: 0.025,
      maxHalfSpread: 0.035,
      volRefBps: 8,
      baseMaxInventory: 15,
      minMaxInventory: 5,
      secondsUntilClose: 500,
    });
    assert.equal(a.active, true);
    assert.ok(a.halfSpread > 0.025);
    assert.ok(a.halfSpread <= 0.035 + 1e-12);
    assert.ok(a.maxInventory <= 15);
    assert.ok(a.maxInventory >= 5);
  });

  it('shrinks inventory near exit urgency window', () => {
    const calm = adaptiveQuoteParams({
      enabled: true,
      realizedVolBps: 0,
      secondsUntilClose: 600,
      exitUrgencyStartSec: 180,
      flattenSecs: 90,
      baseMaxInventory: 15,
      minMaxInventory: 5,
    });
    const urgent = adaptiveQuoteParams({
      enabled: true,
      realizedVolBps: 0,
      secondsUntilClose: 100,
      exitUrgencyStartSec: 180,
      flattenSecs: 90,
      baseMaxInventory: 15,
      minMaxInventory: 5,
    });
    assert.ok(urgent.maxInventory < calm.maxInventory);
  });

  it('zeros inventory at flatten', () => {
    const a = adaptiveQuoteParams({
      enabled: true,
      secondsUntilClose: 60,
      flattenSecs: 90,
      baseMaxInventory: 15,
    });
    assert.equal(a.maxInventory, 0);
  });
});
