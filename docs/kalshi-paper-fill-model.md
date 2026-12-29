# Realistic paper-fill model (DRY_RUN + backtest)

Shared logic lives in `lib/paper-fill-sim.js` and is used by:

- Live MakerQuoter DRY_RUN (`agents/skills/trading/maker-quoter.js`)
- Offline replay (`scripts/backtest-maker.js`)

## Why

A 24h optimistic paper run (PR #24 / commit `3702f3f`) showed +$136 realized from ~1,047 fills. Audit found ~89% of `trade_cross` fills were public prints **at** the bot’s resting price that ignored FIFO size already queued ahead. Those at-price fills alone accounted for more than the whole profit.

## Models

| Mode | Flag | Behavior |
|------|------|----------|
| **realistic** (default) | `PAPER_FILL_MODEL=realistic` | Queue-aware fills, order/cancel ack latency, maker fees |
| **optimistic** | `PAPER_FILL_MODEL=optimistic` | Legacy immediate at-price fills, no queue/latency, $0 maker fees |

## Queue position

1. On post/repost at a price, join **behind** displayed size at that level (`bidQueue` / `askQueue`).
2. Improving the BBO by ≥1 tick → front of queue (`queueAhead = 0`).
3. Public trades **at** our price first consume queue ahead; only residual volume fills us.
4. Trades **through** our price (and BBO moving through us) fill regardless of queue.
5. Displayed-size decreases at our level shrink queue ahead by `CANCEL_AHEAD_FRACTION` (default `1.0` = cancels clear ahead first).
6. Reprice to a new level resets queue; optional cancel-ack ghost keeps the prior price fillable briefly.

## Latency

- `ORDER_ACK_LATENCY_MS` (default **200**): new/repriced quotes are not fill-eligible until this elapses.
- `CANCEL_ACK_LATENCY_MS` (default **50**): after a reprice, the prior price remains fillable as a ghost until cancel latency elapses (conservative).

## Maker fees

From [Kalshi fee schedule PDF](https://kalshi.com/docs/kalshi-fee-schedule.pdf) and [fee-schedule page](https://kalshi.com/fee-schedule):

```text
fees = round_up(M × 0.0175 × C × P × (1 − P))   # to $0.0001 (centicent)
```

- Most markets (including **KXBTC15M**) are **not** on the maker-fee exception list → **M = 0** (no maker fee).
- Listed exceptions use **M = 1**.
- Series metadata: `fee_type=quadratic` on KXBTC15M; no maker multiplier override observed.
- Override with `KALSHI_MAKER_FEE_MULTIPLIER` (also CLI `--maker-fee-multiplier`).

Fees are deducted inside `_recordVirtualFill` so `paper_fills.pnl` and `realizedPnL` stay cash-ledger consistent. `totalNetPnL` does **not** subtract fees again.

## Config (env / server.js)

| Variable | Default | Meaning |
|----------|---------|---------|
| `PAPER_FILL_MODEL` | `realistic` | `realistic` \| `optimistic` |
| `ORDER_ACK_LATENCY_MS` | `200` | Post/reprice eligibility delay |
| `CANCEL_ACK_LATENCY_MS` | `50` | Ghost prior price after reprice |
| `CANCEL_AHEAD_FRACTION` | `1` | Fraction of size decrease attributed to cancels ahead |
| `KALSHI_MAKER_FEE_MULTIPLIER` | `0` | M for maker fee formula |

Strategy defaults from PR #23 are unchanged (`DRY_RUN=true`, `LIVE_TRADING_ACK=false`, inventory stop-loss 0, skew 0, exit urgency 180s, stale gap 2s, half-spread 0.025, max inventory 15, no directional/poly-arb takers).

## Side-by-side re-score (server captures)

Captures are often on the host under `/data/captures/` and are not in git. Build a file list, then:

```bash
# One path per line
ls /data/captures/kalshi-KXBTC15M-*.jsonl.gz > /tmp/captures.txt

# Optimistic vs realistic (queue + latency + fees), same strategy
npm run backtest:maker -- --file-list /tmp/captures.txt --compare-fill-model --json \
  > /tmp/fill-model-compare.json

# Or separately:
npm run backtest:maker -- --file-list /tmp/captures.txt --optimistic --json
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic --json

# Stress maker fees even on KXBTC15M (what-if M=1):
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic \
  --maker-fee-multiplier 1 --json
```

Summary JSON includes `pnlByFillType` (trade_cross at-price vs through, bbo_cross, flatten, expiry) and markouts at **5s / 15s / 30s / 60s**.

## Tests

```bash
npm test
# focused:
node --test tests/paper-fill-sim.test.js tests/kalshi-economics.test.js
```
