# Realistic paper-fill model (DRY_RUN + backtest)

Shared logic lives in `lib/paper-fill-sim.js` and is used by:

- Live MakerQuoter DRY_RUN (`agents/skills/trading/maker-quoter.js`)
- Offline replay (`scripts/backtest-maker.js`)

## Why

A 24h optimistic paper run (PR #24 / commit `3702f3f`) showed +$136 realized from ~1,047 fills. Audit found ~89% of `trade_cross` fills were public prints **at** the bot’s resting price that ignored FIFO size already queued ahead.

PR #25–#26 added queue awareness. A follow-up found realistic was still **more** generous than optimistic on BBO-through: it filled the entire resting quote when the opposite book was thin/empty, while optimistic (PR #24) capped by displayed opposite size. That is fixed — both modes share that ceiling.

## Models

| Mode | Flag | Behavior |
|------|------|----------|
| **realistic** (default) | `PAPER_FILL_MODEL=realistic` | Queue-aware fills (full depth), order/cancel ack latency, maker fees |
| **optimistic** | `PAPER_FILL_MODEL=optimistic` | Exact PR #24 fill logic (immediate at/through; BBO capped by displayed opposite size; no queue/latency/fees) |

**Invariant:** on the same resting quote + event tape, realistic contracts filled ≤ optimistic (regression in `tests/paper-fill-queue-regression.test.js`).

## Queue position

1. On post/repost at a price, join **behind displayed size at that level** from full book depth (`quotes.depth.yesBids` / `yesAsks`), including when behind the best price.
2. Improving the BBO by ≥1 tick → front of queue (`queueAhead = 0`).
3. A replenish/repost at the **same** price after a fill re-joins behind the current displayed size.
4. Public trades **at** our price first consume queue ahead; only residual volume fills us. That trade volume is remembered so the matching book size decrease is **not** applied again as a cancel.
5. Trades **through** our price fill via the trade print (size-capped).
6. **BBO-through** fills at most the displayed opposite size (same ceiling as optimistic). Empty opposite book → no BBO fill.
7. Displayed-size decreases at **our** price only shrink queue via cancel policy (default **pro-rata**).
8. Reprice resets queue; optional cancel-ack ghost keeps the prior price fillable briefly.

## Latency

- `ORDER_ACK_LATENCY_MS` (default **200**)
- `CANCEL_ACK_LATENCY_MS` (default **50**)

## Maker fees (KXBTC15M)

**Confidence: high that M = 0** (PDF default; absent from all fee-schedule exception pages; `fee_type=quadratic`). Override with `KALSHI_MAKER_FEE_MULTIPLIER`.

## Near-close inventory controls (end-of-market losses)

Configurable knobs (PR #23 defaults remain unless you opt in):

| Variable / CLI | Default | Proposed for less expiry/flatten bleed |
|----------------|---------|----------------------------------------|
| `NEW_ENTRY_CUTOFF_SEC` / `--entry-cutoff-sec` | 180 | **240** |
| `EXIT_URGENCY_START_SEC` / `--exit-urgency-sec` | 180 | **300** |
| `PRE_CLOSE_FLATTEN_SEC` / `--flatten-sec` | 90 | 90 |
| `INVENTORY_RAMP_DOWN_SEC` / `--inventory-ramp-down-sec` | 0 (off) | **300** |
| `BASE_HALF_SPREAD` / `--half-spread` | 0.025 | try **0.035** |

`INVENTORY_RAMP_DOWN_SEC`: linearly shrinks **opening** quote size from that many seconds-to-close down to 0 at flatten. Exit quoting (ask-only / cover) is not capped by the ramp.

## Side-by-side re-score

```bash
ls /data/captures/kalshi-KXBTC15M-*.jsonl.gz > /tmp/captures.txt

# Fill-model A/B (after BBO-through fix)
npm run backtest:maker -- --file-list /tmp/captures.txt --compare-fill-model --json \
  > /tmp/fill-model-compare.json

# Current defaults vs proposed wind-down (realistic)
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic --json \
  > /tmp/realistic-current.json

npm run backtest:maker -- --file-list /tmp/captures.txt --realistic \
  --entry-cutoff-sec 240 --exit-urgency-sec 300 --inventory-ramp-down-sec 300 --json \
  > /tmp/realistic-winddown.json

# Same wind-down + 3.5¢ half-spread
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic \
  --entry-cutoff-sec 240 --exit-urgency-sec 300 --inventory-ramp-down-sec 300 \
  --half-spread 0.035 --json \
  > /tmp/realistic-winddown-3p5.json
```

Compare `totalNetPnL`, `flattenPnl`, `settlementPnl` / expiry buckets in `pnlByFillType`, and `fills`.

## Tests

```bash
npm test
node --test tests/paper-fill-sim.test.js tests/paper-fill-queue-regression.test.js
```
