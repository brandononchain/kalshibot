# KALSHIBOT (Quant Modernization)

Autonomous research/trading stack for Kalshi `KXBTC15M` Bitcoin 15-minute binary markets.

**Default mode is paper (`DRY_RUN=true`). Live orders require `DRY_RUN=false` and `LIVE_TRADING_ACK=true`.**

This codebase was modernized for Kalshi Trade API V2 (dollar / fixed-point schemas, `/portfolio/events/orders`, WebSocket orderbooks) plus a passive maker research path with BRTI/`floor_strike` fair value.

---

## Architecture

```
server.js → MasterAgent → Orchestrator → Skills
  Market data: Binance, Coinbase, Polymarket US, RedStone, Kalshi REST+WS
  Analysis:    BRTI/floor_strike probability, trend, signals, ML scorer
  Trading:     Risk guardrails, V2 order executor, position/settlement store,
               Avellaneda–Stoikov post_only maker quoter + toxic-flow cancel
  Infra:       State manager, SQLite analytics + trading.db persistence
```

### Phase summary

| Phase | What shipped |
|-------|----------------|
| **1** | V2 order payloads (`side` bid/ask, dollar `price`, string `count`, TIF, STP, `post_only`); `*_dollars` / `*_size_fp` / `position_fp` / `fill_count_fp` parsing; WS orderbook+fill streaming with REST fallback; HTTP 429 backoff + `Retry-After` |
| **2** | Official `floor_strike` reference; 60s BRTI averaging `tau_eff` (~τ/3 in final minute); AS inventory skew maker quotes; Coinbase jump cancel; Polymarket US gateway prior |
| **3** | `DRY_RUN` default + `LIVE_TRADING_ACK`; $300 pilot risk limits; SQLite position/order/settlement store; cancel stale bot orders on startup; tracked take-profit (no double-fire); dashboard bind `127.0.0.1` + control-route auth |
| **4** | Capture records V2 books/`floor_strike`/Coinbase/BRTI-proxy/Polymarket US; queue-aware maker replay + 70/30 report; unit/integration tests; this README |

---

## Settlement model (KXBTC15M)

Yes pays $1 if the average of the **last 60 one-second CF Benchmarks BRTI prints before close** is **≥ `floor_strike`** (official open-window average from the market response).

Fair value uses:

- Reference: `floor_strike` (not a Binance-at-open proxy)
- Remaining variance: `effectiveTau` — full `t` outside the last 60s; inside the window, arithmetic-average shrinkage (~`τ/3`, further reduced as prints lock in)
- Empirical `sigma` from recent spot returns with a volatility floor

---

## Maker quoting

On `KXBTC15M`, maker fee is **$0** by schedule (PDF maker M defaults to 0; series absent from fee-schedule exceptions; `fee_type` quadratic) — `KALSHI_MAKER_FEE_MULTIPLIER` defaults to `0`. Formula when M>0: `round_up(M × 0.0175 × C × P × (1−P))`. See `docs/kalshi-paper-fill-model.md`. The `maker-quoter` skill:

1. Computes fair YES prob from floor_strike + spot
2. Quotes both sides with Avellaneda–Stoikov reservation  
   `r = p_fair − γ · q · σ_p² · τ`, half-spread buffer `δ` (`AS_DELTA`)
3. Places **`post_only`** resting orders
4. Cancels immediately on Coinbase 1s jumps beyond `TOXIC_SIGMA_THRESHOLD · σ`, stale feeds, or risk circuit breakers

---

## Risk defaults ($300 pilot)

| Limit | Default |
|-------|---------|
| Max $ / 15m market | `$15` |
| Max net inventory | `$45` |
| Daily loss stop (UTC) | `$24` (cancels quotes until next UTC day) |
| Drawdown circuit breaker | `15%` from peak equity (halt until manual review) |
| Stale feed kill switch | `15s` without fresh spot |

Scale via env for a $3k bankroll (`MAX_POSITION_SIZE`, `MAX_NET_INVENTORY`, `DAILY_LOSS_LIMIT`, …).

---

## Safety & dashboard

- **`DRY_RUN=true` by default** — no live submits without explicit ack
- Control routes (`POST /api/bot/start`, `/api/bot/stop`, `/api/save`) require `DASHBOARD_TOKEN` or basic auth
- Server binds **`127.0.0.1`** by default (`BIND_HOST`)
- Socket.io CORS restricted to `SOCKET_CORS_ORIGIN`

---

## Getting started

```bash
npm install
cp .env.example .env
# Fill KALSHI_API_KEY + private key path, DASHBOARD_TOKEN
npm start
# Open http://127.0.0.1:3333
```

Legacy monolith: `npm run legacy` (not maintained for V2).

### Live trading (explicit)

```bash
DRY_RUN=false
LIVE_TRADING_ACK=true
```

Without both, the executor stays in paper mode.

---

## Capture / replay / maker simulation

```bash
# Data-only capture (V2 books, floor_strike, Coinbase, Binance.US, Polymarket US)
npm run capture:markets

# Reconstruct L2 quotes from a JSONL or .jsonl.gz capture
npm run capture:replay -- data/captures/kalshi-KXBTC15M-....jsonl.gz

# Offline taker paper sim (existing)
npm run capture:simulate -- data/captures/...

# Queue-aware post_only maker replay + 70/30 report
npm run capture:maker -- data/captures/...

# MakerQuoter backtest (realistic paper fills by default)
npm run backtest:maker -- --file-list /data/captures/list.txt --json

# Side-by-side optimistic vs queue+latency+fees
npm run backtest:maker -- --file-list /data/captures/list.txt --compare-fill-model --json
```

Paper fill realism (queue, latency, fees): `docs/kalshi-paper-fill-model.md`.

Capture defaults: gzip (`.jsonl.gz`), lean `derived_quote` (BBO + top-3, throttled), directory cap `CAPTURE_MAX_DIR_MB=2048`, and US spot feeds (Coinbase + Binance.US; set `CAPTURE_BINANCE_GLOBAL=true` only if you need global Binance). Capture never places or cancels orders.

In `DRY_RUN`, maker paper quotes and virtual fills persist to SQLite (`mode='DRY_RUN'`) and are exposed on `GET /api/status`. That status payload also includes a live `polymarket` object (`connected`, `transport` `ws`|`rest`|`none`, BBO, `rateLimitHits`).

Polymarket US is **read-only**: when `POLYMARKET_US_KEY_ID` + `POLYMARKET_US_SECRET_KEY` are set, the bot and capture prefer the markets WebSocket for sub-second BBO and fall back to polite REST polling (with 429 backoff) if the socket is down.

---

## Tests

```bash
npm test
```

Coverage includes V2 payloads, dollar/`position_fp` parsing, 429 backoff, BRTI `tau_eff`, AS quotes, toxic cancel, risk caps, SQLite restart/settlement, dashboard auth, and queue-aware maker replay.

---

## Configuration reference

See `.env.example` for the full list. Important knobs:

| Variable | Default | Notes |
|----------|---------|-------|
| `DRY_RUN` | `true` | Paper unless false |
| `LIVE_TRADING_ACK` | unset/false | Required for live |
| `MAX_POSITION_SIZE` | `15` | $ per market |
| `MAX_NET_INVENTORY` | `45` | Across open markets |
| `DAILY_LOSS_LIMIT` | `24` | UTC day stop |
| `AS_GAMMA` / `AS_DELTA` | `0.1` / `0.02` | Maker skew / half-spread |
| `TOXIC_CANCEL_COOLDOWN_MS` | `2000` | Suppress duplicate toxic jump-cancel / re-quote |
| `POLYMARKET_US_GATEWAY` | `https://gateway.polymarket.us` | Cross-venue prior (5m UTC CPC slug) |
| `POLYMARKET_US_KEY_ID` | — | Polymarket US API key id (enables read-only WS) |
| `POLYMARKET_US_SECRET_KEY` | — | Ed25519 secret (base64 seed/key or PKCS#8 PEM) |
| `POLYMARKET_US_WS_URL` | `wss://api.polymarket.us/v1/ws/markets` | Read-only markets WebSocket |
| `POLYMARKET_POLL_MS` | `5000` | Bot REST fallback BBO poll interval |
| `CAPTURE_POLYMARKET_POLL_MS` | `10000` | Capture REST fallback poll interval |
| `PAPER_SUMMARY_LOG_MS` | `30000` | Min interval between DRY_RUN summary logs |
| `QUOTE_COALESCE_MS` | `50` | Event-driven maker/toxic micro-batch |
| `CAPTURE_GZIP` | `true` | Write `.jsonl.gz` captures |
| `CAPTURE_MAX_DIR_MB` | `2048` | Auto-prune oldest captures |
| `CAPTURE_DERIVED_THROTTLE_MS` | `250` | Max derived_quote cadence |
| `CAPTURE_BINANCE_GLOBAL` | `false` | Opt-in global Binance (often 451 in US) |
| `REDSTONE_ENABLED` | `true` | Set `false` to skip dead oracle polls |
| `DASHBOARD_TOKEN` | — | Required for control APIs |
| `BIND_HOST` | `127.0.0.1` | Dashboard bind |

---

## Disclaimer

This software is for research and education. Prediction-market trading involves substantial risk of loss. Past or simulated performance does not guarantee future results. You are solely responsible for compliance with Kalshi, CFTC, and local rules. Never commit API secrets.
