'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  BookMidTracker,
  evaluateAdverseSelection,
  applyAdverseSelectionToQuotes,
  parseEnabled,
} = require('../lib/momentum-filter');

describe('momentum-filter', () => {
  it('defaults OFF', () => {
    const f = evaluateAdverseSelection({
      enabled: false,
      spotReturnBps: 50,
      inventory: 0,
    });
    assert.equal(f.active, false);
    assert.equal(f.suppressBid, false);
    assert.equal(f.suppressAsk, false);
  });

  it('parseEnabled only true for true/1/true-string', () => {
    assert.equal(parseEnabled(true), true);
    assert.equal(parseEnabled('true'), true);
    assert.equal(parseEnabled('1'), true);
    assert.equal(parseEnabled(false), false);
    assert.equal(parseEnabled(undefined), false);
    assert.equal(parseEnabled('false'), false);
  });

  it('suppresses bid / skips long when BTC momentum down', () => {
    const f = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: -12,
      momentumBps: 8,
      inventory: 0,
    });
    assert.equal(f.active, true);
    assert.equal(f.direction, 'down');
    assert.equal(f.suppressBid, true);
    assert.equal(f.skipAddLong, true);
    assert.equal(f.suppressAsk, false);
  });

  it('suppresses ask / skips short when BTC momentum up', () => {
    const f = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: 12,
      momentumBps: 8,
      inventory: 0,
    });
    assert.equal(f.direction, 'up');
    assert.equal(f.suppressAsk, true);
    assert.equal(f.skipAddShort, true);
  });

  it('allows exit side when inventory is long', () => {
    const f = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: 20,
      momentumBps: 8,
      inventory: 5,
    });
    // Up momentum would suppress ask for flats, but long inventory keeps ask for exit
    assert.equal(f.suppressAsk, false);
    assert.equal(f.skipAddShort, false);
  });

  it('strike bias near close skips short when spot above strike', () => {
    const f = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: 0,
      spot: 100_000,
      floorStrike: 99_500,
      secondsUntilClose: 60,
      slotDurationSec: 900,
      strikeProximityPct: 0.001,
      inventory: 0,
    });
    assert.equal(f.strikeBias, 'yes_favored');
    assert.equal(f.skipAddShort, true);
  });

  it('BookMidTracker reports mid drift', () => {
    const t = new BookMidTracker({ lookbackMs: 2000 });
    t.update('MKT', 0.40, 1000);
    t.update('MKT', 0.45, 2500);
    assert.ok(t.drift('MKT', 2000, 2500) > 0.04);
  });

  it('applyAdverseSelectionToQuotes pulls flat bid on down move', () => {
    const filter = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: -15,
      momentumBps: 8,
      inventory: 0,
      widenTicks: 1,
    });
    const out = applyAdverseSelectionToQuotes({
      bid: 0.40,
      ask: 0.50,
      inventory: 0,
      tick: 0.01,
      filter,
    });
    assert.equal(out.bid, null);
    assert.equal(out.ask, 0.50);
  });

  it('widens rather than pulls when only widen path (inventory short covering)', () => {
    // Short inventory + down momentum: bid kept for cover, may widen ask for adds — ask suppressed for flat adds only
    const filter = evaluateAdverseSelection({
      enabled: true,
      spotReturnBps: -15,
      momentumBps: 8,
      inventory: -3,
      widenTicks: 2,
    });
    assert.equal(filter.suppressBid, false); // exit/cover bid kept
    const out = applyAdverseSelectionToQuotes({
      bid: 0.40,
      ask: 0.50,
      inventory: -3,
      tick: 0.01,
      filter,
    });
    assert.equal(out.bid, 0.40);
  });
});
