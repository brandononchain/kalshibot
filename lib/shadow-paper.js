'use strict';

/**
 * Multi-config shadow paper helpers.
 *
 * SHADOW_CONFIGS points at a JSON file of strategy variants. Each shadow runs
 * an isolated MakerQuoter + TradingStore on the same live feed (paper only).
 *
 * Refuse when DRY_RUN is false — shadows never place live orders.
 */

const fs = require('fs');
const path = require('path');

function assertShadowPaperOnly(dryRun) {
  if (dryRun === false || dryRun === 'false') {
    const err = new Error(
      'SHADOW_CONFIGS requires DRY_RUN=true (shadow paper refuses live trading)'
    );
    err.code = 'SHADOW_REQUIRES_DRY_RUN';
    throw err;
  }
}

function sanitizeConfigName(name) {
  const raw = String(name || 'unnamed').trim() || 'unnamed';
  return raw
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'unnamed';
}

function ledgerModeFor(name) {
  return `SHADOW:${sanitizeConfigName(name)}`;
}

/**
 * Load shadow config list from JSON file.
 * Accepts `{ "configs": [ ... ] }` or a bare array.
 *
 * @returns {{ name: string, label?: string, options: object }[]}
 */
function loadShadowConfigs(filePath) {
  if (!filePath) return [];
  const resolved = path.resolve(String(filePath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`SHADOW_CONFIGS file not found: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw?.configs;
  if (!Array.isArray(list) || !list.length) {
    throw new Error('SHADOW_CONFIGS must be a non-empty array or { configs: [...] }');
  }
  const seen = new Set();
  return list.map((row, i) => {
    if (!row || typeof row !== 'object') {
      throw new Error(`SHADOW_CONFIGS[${i}] must be an object`);
    }
    const name = sanitizeConfigName(row.name || row.id || `config_${i + 1}`);
    if (seen.has(name)) {
      throw new Error(`Duplicate shadow config name: ${name}`);
    }
    seen.add(name);
    const { name: _n, id: _id, label, ...options } = row;
    return {
      name,
      label: label || row.name || name,
      options: { ...options },
    };
  });
}

/** Map a shadow config options object onto MakerQuoter / harness fields. */
function applyShadowOptions(mq, options = {}, contextConfig = null) {
  if (!mq || !options) return mq;
  const cfg = contextConfig || mq.context?.config || {};

  if (options.baseHalfSpread != null || options.halfSpread != null) {
    const hs = Number(options.baseHalfSpread ?? options.halfSpread);
    if (Number.isFinite(hs) && hs > 0) {
      mq.baseHalfSpread = hs;
      mq.delta = hs;
      cfg.BASE_HALF_SPREAD = hs;
      cfg.AS_DELTA = hs;
    }
  }
  if (options.maxHalfSpread != null) {
    const v = Number(options.maxHalfSpread);
    if (Number.isFinite(v) && v > 0) mq.maxHalfSpread = v;
  }
  if (options.maxInventory != null || options.maxPositionSize != null) {
    const v = Number(options.maxInventory ?? options.maxPositionSize);
    if (Number.isFinite(v) && v > 0) {
      cfg.MAX_POSITION_SIZE = v;
    }
  }
  if (options.entryCutoffSec != null || options.newEntryCutoffSec != null) {
    const v = Number(options.entryCutoffSec ?? options.newEntryCutoffSec);
    if (Number.isFinite(v)) {
      mq.noNewInventorySecs = Math.max(0, v);
      cfg.NEW_ENTRY_CUTOFF_SEC = mq.noNewInventorySecs;
      cfg.NO_NEW_INVENTORY_SECS = mq.noNewInventorySecs;
    }
  }
  if (options.exitUrgencySec != null || options.exitUrgencyStartSec != null) {
    const v = Number(options.exitUrgencySec ?? options.exitUrgencyStartSec);
    if (Number.isFinite(v)) {
      mq.exitUrgencyStartSec = Math.max(0, v);
      cfg.EXIT_URGENCY_START_SEC = mq.exitUrgencyStartSec;
    }
  }
  if (options.flattenSec != null || options.preCloseFlattenSec != null) {
    const v = Number(options.flattenSec ?? options.preCloseFlattenSec);
    if (Number.isFinite(v)) {
      mq.flattenSecs = Math.max(0, v);
      cfg.PRE_CLOSE_FLATTEN_SEC = mq.flattenSecs;
      cfg.FLATTEN_SECS = mq.flattenSecs;
    }
  }
  if (options.inventoryRampDownSec != null) {
    const v = Number(options.inventoryRampDownSec);
    if (Number.isFinite(v)) {
      mq.inventoryRampDownSec = Math.max(0, v);
      cfg.INVENTORY_RAMP_DOWN_SEC = mq.inventoryRampDownSec;
    }
  }
  if (options.momentumFilter != null) {
    mq.momentumFilterEnabled = options.momentumFilter === true
      || options.momentumFilter === 'true';
  }
  if (options.momentumFilterBps != null) {
    const v = Number(options.momentumFilterBps);
    if (Number.isFinite(v)) mq.momentumFilterBps = Math.max(0, v);
  }
  if (options.momentumFilterMidDrift != null) {
    const v = Number(options.momentumFilterMidDrift);
    if (Number.isFinite(v)) mq.momentumFilterMidDrift = Math.max(0, v);
  }
  if (options.momentumFilterStrikePct != null) {
    const v = Number(options.momentumFilterStrikePct);
    if (Number.isFinite(v)) mq.momentumFilterStrikePct = Math.max(0, v);
  }
  if (options.momentumFilterWidenTicks != null) {
    const v = Number(options.momentumFilterWidenTicks);
    if (Number.isFinite(v)) mq.momentumFilterWidenTicks = Math.max(0, Math.floor(v));
  }
  if (options.regimeAdaptive != null) {
    mq.regimeAdaptiveEnabled = options.regimeAdaptive === true
      || options.regimeAdaptive === 'true';
  }
  if (options.regimeMinHalfSpread != null) {
    const v = Number(options.regimeMinHalfSpread);
    if (Number.isFinite(v)) mq.regimeMinHalfSpread = v;
  }
  if (options.regimeMaxHalfSpread != null) {
    const v = Number(options.regimeMaxHalfSpread);
    if (Number.isFinite(v)) mq.regimeMaxHalfSpread = v;
  }
  if (options.regimeMinMaxInventory != null) {
    const v = Number(options.regimeMinMaxInventory);
    if (Number.isFinite(v)) mq.regimeMinMaxInventory = Math.max(1, Math.floor(v));
  }
  if (options.fillModel != null || options.paperFillModel != null) {
    const { parseFillModel } = require('./paper-fill-sim');
    mq.paperFillModel = parseFillModel(options.fillModel ?? options.paperFillModel);
  }
  return mq;
}

module.exports = {
  assertShadowPaperOnly,
  sanitizeConfigName,
  ledgerModeFor,
  loadShadowConfigs,
  applyShadowOptions,
};
