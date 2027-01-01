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
        taker_fees_cents INTEGER DEFAULT 0,
        mode TEXT DEFAULT 'LIVE'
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
        trip_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_quotes (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'DRY_RUN',
        ticker TEXT NOT NULL,
        bid REAL,
        ask REAL,
        bid_size REAL,
        ask_size REAL,
        bid_order_id TEXT,
        ask_order_id TEXT,
        p_fair REAL,
        inventory REAL,
        status TEXT,
        quote_cycle INTEGER DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_fills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL DEFAULT 'DRY_RUN',
        ticker TEXT NOT NULL,
        side TEXT NOT NULL,
        action TEXT,
        price REAL,
        size REAL,
        pnl REAL DEFAULT 0,
        quote_id TEXT,
        reason TEXT,
        filled_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_orders_status ON bot_orders(status);
      CREATE INDEX IF NOT EXISTS idx_bot_positions_ticker ON bot_positions(ticker);
      CREATE INDEX IF NOT EXISTS idx_settlements_ticker ON settlements(ticker);
      CREATE INDEX IF NOT EXISTS idx_paper_quotes_ticker ON paper_quotes(ticker);
      CREATE INDEX IF NOT EXISTS idx_paper_fills_ticker ON paper_fills(ticker);
    `);

    // Soft-add mode column on bot_orders for older DBs
    try {
      const cols = this.db.prepare('PRAGMA table_info(bot_orders)').all();
      if (!cols.some((c) => c.name === 'mode')) {
        this.db.exec(`ALTER TABLE bot_orders ADD COLUMN mode TEXT DEFAULT 'LIVE'`);
      }
    } catch (_) { /* ignore */ }

    // Soft-add trip_at / start_equity / display_realized on risk_daily
    try {
      const riskCols = this.db.prepare('PRAGMA table_info(risk_daily)').all();
      if (!riskCols.some((c) => c.name === 'trip_at')) {
        this.db.exec(`ALTER TABLE risk_daily ADD COLUMN trip_at INTEGER`);
      }
      if (!riskCols.some((c) => c.name === 'start_equity')) {
        this.db.exec(`ALTER TABLE risk_daily ADD COLUMN start_equity REAL`);
      }
      if (!riskCols.some((c) => c.name === 'display_realized_pnl')) {
        this.db.exec(`ALTER TABLE risk_daily ADD COLUMN display_realized_pnl REAL DEFAULT 0`);
      }
    } catch (_) { /* ignore */ }

    // Historical paper orders used dry-% ids before mode was tracked — backfill
    try {
      this.db.exec(`
        UPDATE bot_orders
        SET mode = 'DRY_RUN'
        WHERE order_id LIKE 'dry-%'
          AND (mode IS NULL OR mode = '' OR mode = 'LIVE')
      `);
    } catch (_) { /* ignore */ }
  }

  _prepare() {
    this._upsertOrder = this.db.prepare(`
      INSERT INTO bot_orders (
        order_id, client_order_id, ticker, side, action, price_dollars, count,
        fill_count, remaining_count, status, post_only, reserved_cost, edge,
        model_prob, signal_type, close_time, placed_at, updated_at, bot_owned,
        exit_of_order_id, taker_fill_cost_cents, taker_fees_cents, mode
      ) VALUES (
        @order_id, @client_order_id, @ticker, @side, @action, @price_dollars, @count,
        @fill_count, @remaining_count, @status, @post_only, @reserved_cost, @edge,
        @model_prob, @signal_type, @close_time, @placed_at, @updated_at, @bot_owned,
        @exit_of_order_id, @taker_fill_cost_cents, @taker_fees_cents, @mode
      )
      ON CONFLICT(order_id) DO UPDATE SET
        client_order_id=COALESCE(excluded.client_order_id, bot_orders.client_order_id),
        price_dollars=COALESCE(excluded.price_dollars, bot_orders.price_dollars),
        count=COALESCE(excluded.count, bot_orders.count),
        fill_count=excluded.fill_count,
        remaining_count=excluded.remaining_count,
        status=excluded.status,
        signal_type=COALESCE(excluded.signal_type, bot_orders.signal_type),
        taker_fill_cost_cents=excluded.taker_fill_cost_cents,
        taker_fees_cents=excluded.taker_fees_cents,
        mode=COALESCE(excluded.mode, bot_orders.mode),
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
    this._getOrder = this.db.prepare('SELECT * FROM bot_orders WHERE order_id = ?');
    this._listOrdersByTicker = this.db.prepare(`
      SELECT * FROM bot_orders WHERE ticker = ? ORDER BY placed_at ASC
    `);
    this._listAllOrders = this.db.prepare(`
      SELECT * FROM bot_orders ORDER BY placed_at ASC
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
      INSERT INTO risk_daily (
        day_utc, realized_pnl, peak_equity, halted, halt_reason, trip_at,
        start_equity, display_realized_pnl, updated_at
      ) VALUES (
        @day_utc, @realized_pnl, @peak_equity, @halted, @halt_reason, @trip_at,
        @start_equity, @display_realized_pnl, @updated_at
      )
      ON CONFLICT(day_utc) DO UPDATE SET
        realized_pnl=excluded.realized_pnl,
        peak_equity=excluded.peak_equity,
        halted=excluded.halted,
        halt_reason=excluded.halt_reason,
        trip_at=COALESCE(excluded.trip_at, risk_daily.trip_at),
        start_equity=COALESCE(excluded.start_equity, risk_daily.start_equity),
        display_realized_pnl=excluded.display_realized_pnl,
        updated_at=excluded.updated_at
    `);
    this._getDaily = this.db.prepare('SELECT * FROM risk_daily WHERE day_utc = ?');
    this._upsertPaperQuote = this.db.prepare(`
      INSERT INTO paper_quotes (
        id, mode, ticker, bid, ask, bid_size, ask_size, bid_order_id, ask_order_id,
        p_fair, inventory, status, quote_cycle, updated_at
      ) VALUES (
        @id, @mode, @ticker, @bid, @ask, @bid_size, @ask_size, @bid_order_id, @ask_order_id,
        @p_fair, @inventory, @status, @quote_cycle, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        bid=excluded.bid,
        ask=excluded.ask,
        bid_size=excluded.bid_size,
        ask_size=excluded.ask_size,
        bid_order_id=excluded.bid_order_id,
        ask_order_id=excluded.ask_order_id,
        p_fair=excluded.p_fair,
        inventory=excluded.inventory,
        status=excluded.status,
        quote_cycle=excluded.quote_cycle,
        updated_at=excluded.updated_at
    `);
    this._listPaperQuotes = this.db.prepare(`
      SELECT * FROM paper_quotes WHERE status = 'resting' AND mode = ?
    `);
    this._deletePaperQuote = this.db.prepare('DELETE FROM paper_quotes WHERE id = ?');
    this._insertPaperFill = this.db.prepare(`
      INSERT INTO paper_fills
        (mode, ticker, side, action, price, size, pnl, quote_id, reason, filled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this._paperFillStats = this.db.prepare(`
      SELECT COUNT(*) AS fills, COALESCE(SUM(pnl), 0) AS pnl
      FROM paper_fills WHERE mode = ?
    `);
    this._listPaperFills = this.db.prepare(`
      SELECT * FROM paper_fills WHERE mode = ? ORDER BY filled_at ASC, id ASC
    `);
  }

  saveOrder(order) {
    const now = Date.now();
    const orderId = order.orderId || order.order_id;
    const inferredMode = order.mode
      || (orderId && String(orderId).startsWith('dry-') ? 'DRY_RUN' : 'LIVE');
    this._upsertOrder.run({
      order_id: orderId,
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
      mode: inferredMode,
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

  getOrder(orderId) {
    if (!orderId) return null;
    return this._getOrder.get(orderId) || null;
  }

  listOrdersByTicker(ticker) {
    if (!ticker) return [];
    return this._listOrdersByTicker.all(ticker);
  }

  listAllOrders() {
    return this._listAllOrders.all();
  }

  recordSettlement({
    orderId, ticker, side, filled, won, pnl, payout, cost, result, settledAt,
  }) {
    this._insertSettlement.run(
      orderId,
      ticker,
      side,
      filled,
      won ? 1 : 0,
      pnl,
      payout,
      cost,
      result,
      Number.isFinite(settledAt) ? settledAt : Date.now()
    );
    this.removePosition(orderId);
  }

  getSettlement(orderId) {
    return this._getSettlement.get(orderId) || null;
  }

  listSettlements() {
    return this.db.prepare('SELECT * FROM settlements ORDER BY settled_at ASC').all();
  }

  deleteSettlement(orderId) {
    this.db.prepare('DELETE FROM settlements WHERE order_id = ?').run(orderId);
  }

  deleteSettlementsForTicker(ticker) {
    return this.db.prepare('DELETE FROM settlements WHERE ticker = ?').run(ticker);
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
      trip_at: null,
      start_equity: null,
      display_realized_pnl: 0,
    };
  }

  saveDailyRisk(row) {
    const existing = this.getDailyRisk(row.day_utc);
    this._upsertDaily.run({
      day_utc: row.day_utc,
      realized_pnl: row.realized_pnl ?? existing.realized_pnl ?? 0,
      peak_equity: row.peak_equity ?? existing.peak_equity ?? 0,
      halted: row.halted ? 1 : 0,
      halt_reason: row.halt_reason || null,
      trip_at: row.trip_at ?? null,
      start_equity: row.start_equity !== undefined
        ? row.start_equity
        : (existing.start_equity ?? null),
      display_realized_pnl: row.display_realized_pnl !== undefined
        ? row.display_realized_pnl
        : (existing.display_realized_pnl ?? 0),
      updated_at: Date.now(),
    });
  }

  savePaperQuote(quote) {
    const now = Date.now();
    this._upsertPaperQuote.run({
      id: quote.id || `paper-${quote.ticker}`,
      mode: quote.mode || 'DRY_RUN',
      ticker: quote.ticker,
      bid: quote.bid ?? null,
      ask: quote.ask ?? null,
      bid_size: quote.bidSize ?? quote.bid_size ?? null,
      ask_size: quote.askSize ?? quote.ask_size ?? null,
      bid_order_id: quote.bidOrderId || quote.bid_order_id || null,
      ask_order_id: quote.askOrderId || quote.ask_order_id || null,
      p_fair: quote.pFair ?? quote.p_fair ?? null,
      inventory: quote.inventory ?? 0,
      status: quote.status || 'resting',
      quote_cycle: quote.quoteCycle ?? quote.quote_cycle ?? 0,
      updated_at: now,
    });
  }

  listPaperQuotes(mode = 'DRY_RUN') {
    return this._listPaperQuotes.all(mode);
  }

  removePaperQuote(id) {
    this._deletePaperQuote.run(id);
  }

  recordPaperFill(fill) {
    this._insertPaperFill.run(
      fill.mode || 'DRY_RUN',
      fill.ticker,
      fill.side,
      fill.action || 'buy',
      fill.price,
      fill.size,
      fill.pnl || 0,
      fill.quoteId || fill.quote_id || null,
      fill.reason || 'bbo_cross',
      fill.filledAt || Date.now()
    );
  }

  paperFillStats(mode = 'DRY_RUN') {
    return this._paperFillStats.get(mode) || { fills: 0, pnl: 0 };
  }

  listPaperFills(mode = 'DRY_RUN') {
    return this._listPaperFills.all(mode);
  }

  close() {
    try { this.db.close(); } catch (_) { /* ignore */ }
  }
}

module.exports = TradingStore;
