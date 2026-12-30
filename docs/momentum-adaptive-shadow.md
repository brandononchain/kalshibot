# Momentum filter, regime adaptive, shadow paper

Stacked on the realistic paper-fill queue (PR #26). **No live-order paths.**
`DRY_RUN` / `LIVE_TRADING_ACK` safety unchanged. Shadow paper refuses if `DRY_RUN=false`.

## 1. BTC-momentum adverse-selection filter

Default **OFF**.

Uses Coinbase/Binance spot micro-momentum (`ToxicFlowGuard.spotReturnBps`) plus
Kalshi book mid drift (`BookMidTracker`) and distance-to-strike vs time-to-close.

| Env | CLI / backtest option | Default |
|-----|----------------------|---------|
| `MOMENTUM_FILTER` | `--momentum-filter` / `momentumFilter` | `false` |
| `MOMENTUM_FILTER_BPS` | `--momentum-filter-bps` / `momentumFilterBps` | `8` |
| `MOMENTUM_FILTER_MID_DRIFT` | `--momentum-filter-mid-drift` / `momentumFilterMidDrift` | `0.01` |
| `MOMENTUM_FILTER_STRIKE_PCT` | `--momentum-filter-strike-pct` / `momentumFilterStrikePct` | `0.0015` |
| `MOMENTUM_FILTER_WIDEN_TICKS` | `--momentum-filter-widen-ticks` / `momentumFilterWidenTicks` | `1` |
| `MOMENTUM_FILTER_MIN_SEC` | `--momentum-filter-min-sec` / `momentumFilterMinSec` | `45` |

Behavior: pull or widen the adverse quote side; skip adding long when BTC/mid is
falling or strike favors NO; skip adding short when rising / YES-favored. Exit
quotes (reducing inventory) are preserved.

## 2. Regime-adaptive spread / size

Default **OFF**.

| Env | CLI / backtest option | Default |
|-----|----------------------|---------|
| `REGIME_ADAPTIVE` | `--regime-adaptive` / `regimeAdaptive` | `false` |
| `REGIME_MIN_HALF_SPREAD` | `--regime-min-half-spread` / `regimeMinHalfSpread` | `0.025` |
| `REGIME_MAX_HALF_SPREAD` | `--regime-max-half-spread` / `regimeMaxHalfSpread` | `0.035` |
| `REGIME_MIN_MAX_INVENTORY` | `--regime-min-max-inventory` / `regimeMinMaxInventory` | `5` |
| `REGIME_VOL_REF_BPS` | `--regime-vol-ref-bps` / `regimeVolRefBps` | `8` |
| `REGIME_MOMENTUM_REF_BPS` | `--regime-momentum-ref-bps` / `regimeMomentumRefBps` | `10` |

Chooses half-spread in `[min, max]` and shrinks max inventory from realized vol,
\|momentum\|, and time-to-close.

## 3. Multi-config shadow paper

| Env | Meaning |
|-----|---------|
| `SHADOW_CONFIGS` | Path to JSON (`configs/shadow-configs.sample.json`) |

One process fans the live feed to N `MakerQuoter` instances, each with:

- Isolated SQLite under `data/shadow/<name>.db`
- Ledger mode tag `SHADOW:<name>` on paper quotes/fills
- Independent queue simulation / inventory

Dashboard: `/api/status` → `shadow`, `/api/shadow`, `/api/shadow/:name`.

Backtest:

```bash
node scripts/backtest-maker.js --file-list captures.txt --compare-configs \
  --shadow-configs configs/shadow-configs.sample.json --json
```

Sample configs: defaults, hs035, wind-down, wind-down+hs035, wind-down+hs035+maxInv5,
plus `momentum_filter`.
