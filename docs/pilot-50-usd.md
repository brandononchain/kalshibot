# $50-at-risk live pilot preset (Sun/Mon)

Hard safety for a tiny live pilot. **This doc does not enable live trading.**
`DRY_RUN` defaults to `true` and `LIVE_TRADING_ACK` defaults to `false` in code.
You must flip both deliberately, with caps set, after paper validation.

## Recommended env (≈$50 at risk)

```bash
# Safety gates (keep false until go-live checklist is green)
DRY_RUN=true
LIVE_TRADING_ACK=false

# Daily hard stop (US Central calendar day)
DAILY_LOSS_LIMIT=15
DAILY_RISK_TZ=America/Chicago
DAILY_STOP_FLATTEN_SLIPPAGE=0.03
DAILY_STOP_FLATTEN_RETRIES=3

# Inventory / size
MAX_POSITION_SIZE=5
MAX_NET_INVENTORY=15
MAX_CONTRACTS_PER_ORDER=5
MAX_TOTAL_EXPOSURE_USD=50

# Optional wind-down (reduces late inventory bleed)
NEW_ENTRY_CUTOFF_SEC=240
EXIT_URGENCY_START_SEC=300
INVENTORY_RAMP_DOWN_SEC=300
BASE_HALF_SPREAD=0.035

# Keep maker on; directional taker off
MAKER_QUOTING=true
ENABLE_DIRECTIONAL_TAKER=false
ENABLE_POLY_ARB_TAKER=false

# Shadow paper (optional A/B) — requires DRY_RUN=true
# SHADOW_CONFIGS=./configs/shadow-configs.sample.json
```

| Var | Pilot value | Role |
|-----|-------------|------|
| `DAILY_LOSS_LIMIT` | `15` | Hard stop when realized + MTM ≤ −$15 that risk-day |
| `DAILY_RISK_TZ` | `America/Chicago` | Day boundary for the stop (UTC if unset) |
| `MAX_POSITION_SIZE` | `5` | Per-market contract / notional ceiling |
| `MAX_CONTRACTS_PER_ORDER` | `5` | **Required for live** — per-order contract cap |
| `MAX_TOTAL_EXPOSURE_USD` | `50` | **Required for live** — gross open cost-basis cap |
| `MAX_NET_INVENTORY` | `15` | Aggregate abs inventory dollars |

Live mode is **refused** (forced back to DRY_RUN) if `MAX_CONTRACTS_PER_ORDER` or
`MAX_TOTAL_EXPOSURE_USD` is unset, even with `LIVE_TRADING_ACK=true`.

## What the hard daily stop does

1. Records **all** maker realized P&L (fills, flattens, expiry/settlement) and fees into
   `risk_daily` (primary RiskManager) or each shadow’s own SQLite ledger.
2. When **realized + mark-to-mid unrealized** ≤ `−DAILY_LOSS_LIMIT` for the risk-day:
   - Cancels resting quotes
   - Flattens open inventory (paper: BBO taker; live: marketable IOC limits with slippage/retries)
   - Blocks new quotes until the next calendar day in `DAILY_RISK_TZ`
3. Logs `[DAILY_LOSS_STOP]` loudly and exposes state on `/api/status` → `risk` / `dailyLoss`
   (and per-config under `/api/shadow`).

## Go-live checklist

1. Paper-run ≥1 full risk-day with these env values; confirm `/api/status.risk` updates on fills.
2. Force a paper daily stop (temporarily set `DAILY_LOSS_LIMIT` low) — confirm cancel + flatten + quote block.
3. Confirm next-day auto-clear (or advance `DAILY_RISK_TZ` day in a test).
4. Set `MAX_CONTRACTS_PER_ORDER=5` and `MAX_TOTAL_EXPOSURE_USD=50`.
5. Set `DRY_RUN=false` **and** `LIVE_TRADING_ACK=true` only after the above.
6. Watch `/api/status` for `risk.quotesPaused` / `risk.halted`.
7. Keep session under ~$50 gross exposure; stop if daily loss approaches the limit.

## Rollback checklist

1. Set `DRY_RUN=true` (and/or `LIVE_TRADING_ACK=false`) and restart.
2. Confirm `OrderExecutor` logs `DRY_RUN (paper)`.
3. Cancel any resting live orders (dashboard stop or Kalshi UI).
4. Flatten residual inventory manually if needed.
5. Capture logs + `/api/status` snapshot for postmortem.

## Shadow mode

Each `SHADOW_CONFIGS` entry has its **own** daily P&L and stop. Tripping one config does
**not** halt the others or the primary RiskManager ledger.
