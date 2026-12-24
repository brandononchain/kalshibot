'use strict';

/**
 * SQLite-persisted trading state for positions, orders, and settlement recovery.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DB_DIR, 'trading.db');

class TradingStore {
  constructor(dbPath = DB_PATH) {
    if (!fs.existsSync(path.dirname(dbPath))) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this._migrate();
    this._prepare();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_orders (
        order_id TEXT PRIMARY KEY,
        client_order_id TEXT,
        ticker TEXT NOT NULL,
        side TEXT NOT NULL,
        action TEXT NOT NULL,
        price_dollars REAL,
        count REAL,
        fill_count REAL DEFAULT 0,
        remaining_count REAL,
        status TEXT,
        post_only INTEGER DEFAULT 0,
        reserved_cost REAL DEFAULT 0,
        edge REAL,
        model_prob REAL,
        signal_type TEXT,
        close_time INTEGER,
        placed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        bot_owned INTEGER DEFAULT 1,
        exit_of_order_id TEXT,
        taker_fill_cost_cents INTEGER DEFAULT 0,
        taker_fees_cents INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS bot_positions (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        ticker TEXT NOT NULL,
        side TEXT NOT NULL,
        contracts REAL NOT NULL,
        filled_contracts REAL NOT NULL,
        price_dollars REAL,
        total_cost REAL,
        edge REAL,
        model_prob REAL,
        entry_time INTEGER,
        close_time INTEGER,
        status TEXT,
        exit_order_id TEXT,
        remaining_contracts REAL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        ticker TEXT NOT NULL,
        side TEXT,
        filled REAL,
        won INTEGER,
        pnl REAL,
        payout REAL,
        cost REAL,
        result TEXT,
        settled_at INTEGER NOT NULL,
        UNIQUE(order_id)
      );

      CREATE TABLE IF NOT EXISTS risk_daily (
        day_utc TEXT PRIMARY KEY,
        realized_pnl REAL DEFAULT 0,
        peak_equity REAL DEFAULT 0,
        halted INTEGER DEFAULT 0,
        halt_reason TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_orders_status ON bot_orders(status);
      CREATE INDEX IF NOT EXISTS idx_bot_positions_ticker ON bot_positions(ticker);
      CREATE INDEX IF NOT EXISTS idx_settlements_ticker ON settlements(ticker);
    `);
  }

  _prepare() {
    this._upsertOrder = this.db.prepare(`
      INSERT INTO bot_orders (
        order_id, client_order_id, ticker, side, action, price_dollars, count,
        fill_count, remaining_count, status, post_only, reserved_cost, edge,
        model_prob, signal_type, close_time, placed_at, updated_at, bot_owned,
        exit_of_order_id, taker_fill_cost_cents, taker_fees_cents
      ) VALUES (
        @order_id, @client_order_id, @ticker, @side, @action, @price_dollars, @count,
        @fill_count, @remaining_count, @status, @post_only, @reserved_cost, @edge,
        @model_prob, @signal_type, @close_time, @placed_at, @updated_at, @bot_owned,
        @exit_of_order_id, @taker_fill_cost_cents, @taker_fees_cents
      )
      ON CONFLICT(order_id) DO UPDATE SET
        fill_count=excluded.fill_count,
        remaining_count=excluded.remaining_count,
        status=excluded.status,
        taker_fill_cost_cents=excluded.taker_fill_cost_cents,
        taker_fees_cents=excluded.taker_fees_cents,
        updated_at=excluded.updated_at
    `);

    this._upsertPosition = this.db.prepare(`
      INSERT INTO bot_positions (
        id, order_id, ticker, side, contracts, filled_contracts, price_dollars,
        total_cost, edge, model_prob, entry_time, close_time, status,
        exit_order_id, remaining_contracts, updated_at
      ) VALUES (
        @id, @order_id, @ticker, @side, @contracts, @filled_contracts, @price_dollars,
        @total_cost, @edge, @model_prob, @entry_time, @close_time, @status,
        @exit_order_id, @remaining_contracts, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        filled_contracts=excluded.filled_contracts,
        remaining_contracts=excluded.remaining_contracts,
        total_cost=excluded.total_cost,
        status=excluded.status,
        exit_order_id=excluded.exit_order_id,
        updated_at=excluded.updated_at
    `);

    this._deletePosition = this.db.prepare('DELETE FROM bot_positions WHERE id = ?');
    this._listOpenPositions = this.db.prepare(`
      SELECT * FROM bot_positions WHERE status IN ('open', 'filled', 'partial', 'exit_pending')
    `);
    this._listOpenOrders = this.db.prepare(`
      SELECT * FROM bot_orders WHERE status IN ('resting', 'pending', 'partial', 'exit_pending')
    `);
    this._insertSettlement = this.db.prepare(`
      INSERT OR IGNORE INTO settlements
        (order_id, ticker, side, filled, won, pnl, payout, cost, result, settled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this._getSettlement = this.db.prepare('SELECT * FROM settlements WHERE order_id = ?');
    this._pendingSettlement = this.db.prepare(`
      SELECT * FROM bot_positions
      WHERE status IN ('open', 'filled', 'partial')
        AND close_time > 0 AND close_time <= ?
    `);
    this._upsertDaily = this.db.prepare(`
      INSERT INTO risk_daily (day_utc, realized_pnl, peak_equity, halted, halt_reason, updated_at)
      VALUES (@day_utc, @realized_pnl, @peak_equity, @halted, @halt_reason, @updated_at)
      ON CONFLICT(day_utc) DO UPDATE SET
        realized_pnl=excluded.realized_pnl,
        peak_equity=excluded.peak_equity,
        halted=excluded.halted,
        halt_reason=excluded.halt_reason,
        updated_at=excluded.updated_at
    `);
    this._getDaily = this.db.prepare('SELECT * FROM risk_daily WHERE day_utc = ?');
  }

  saveOrder(order) {
    const now = Date.now();
    this._upsertOrder.run({
      order_id: order.orderId || order.order_id,
      client_order_id: order.clientOrderId || order.client_order_id || null,
      ticker: order.ticker,
      side: order.side,
      action: order.action || 'buy',
      price_dollars: order.priceDecimal ?? order.price_dollars ?? null,
      count: order.contracts ?? order.count ?? 0,
      fill_count: order.fillCount ?? order.fill_count ?? 0,
      remaining_count: order.remainingCount ?? order.remaining_count ?? null,
      status: order.orderStatus || order.status || 'pending',
      post_only: order.postOnly || order.post_only ? 1 : 0,
      reserved_cost: order.reservedCost || 0,
      edge: order.edge ?? null,
      model_prob: order.modelProb ?? null,
      signal_type: order.signalType || order.type || null,
      close_time: order.closeTime || null,
      placed_at: order.placedAt || now,
      updated_at: now,
      bot_owned: order.botOwned === false ? 0 : 1,
      exit_of_order_id: order.exitOfOrderId || null,
      taker_fill_cost_cents: order.takerFillCostCents || 0,
      taker_fees_cents: order.takerFeesCents || 0,
    });
  }

  savePosition(pos) {
    const now = Date.now();
    const id = pos.id || pos.orderId;
    this._upsertPosition.run({
      id,
      order_id: pos.orderId || null,
      ticker: pos.ticker,
      side: pos.side,
      contracts: pos.contracts,
      filled_contracts: pos.filledContracts ?? pos.contracts,
      price_dollars: pos.priceDecimal ?? null,
      total_cost: pos.totalCost ?? null,
      edge: pos.edge ?? null,
      model_prob: pos.modelProb ?? null,
      entry_time: pos.entryTime || now,
      close_time: pos.closeTime || 0,
      status: pos.status || 'open',
      exit_order_id: pos.exitOrderId || null,
      remaining_contracts: pos.remainingContracts
        ?? ((pos.filledContracts ?? pos.contracts) - (pos.exitedContracts || 0)),
      updated_at: now,
    });
  }

  removePosition(id) {
    this._deletePosition.run(id);
  }

  listOpenPositions() {
    return this._listOpenPositions.all();
  }

  listOpenOrders() {
    return this._listOpenOrders.all();
  }

  recordSettlement({ orderId, ticker, side, filled, won, pnl, payout, cost, result }) {
    this._insertSettlement.run(
      orderId, ticker, side, filled, won ? 1 : 0, pnl, payout, cost, result, Date.now()
    );
    this.removePosition(orderId);
  }

  getSettlement(orderId) {
    return this._getSettlement.get(orderId) || null;
  }

  positionsDueForSettlement(now = Date.now()) {
    return this._pendingSettlement.all(now);
  }

  getDailyRisk(dayUtc = new Date().toISOString().slice(0, 10)) {
    return this._getDaily.get(dayUtc) || {
      day_utc: dayUtc,
      realized_pnl: 0,
      peak_equity: 0,
      halted: 0,
      halt_reason: null,
    };
  }

  saveDailyRisk(row) {
    this._upsertDaily.run({
      day_utc: row.day_utc,
      realized_pnl: row.realized_pnl || 0,
      peak_equity: row.peak_equity || 0,
      halted: row.halted ? 1 : 0,
      halt_reason: row.halt_reason || null,
      updated_at: Date.now(),
    });
  }

  close() {
    try { this.db.close(); } catch (_) { /* ignore */ }
  }
}

module.exports = TradingStore;
