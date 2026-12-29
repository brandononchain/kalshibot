# Realistic paper-fill model (DRY_RUN + backtest)

Shared logic lives in `lib/paper-fill-sim.js` and is used by:

- Live MakerQuoter DRY_RUN (`agents/skills/trading/maker-quoter.js`)
- Offline replay (`scripts/backtest-maker.js`)

## Why

A 24h optimistic paper run (PR #24 / commit `3702f3f`) showed +$136 realized from ~1,047 fills. Audit found ~89% of `trade_cross` fills were public prints **at** the bot’s resting price that ignored FIFO size already queued ahead. Those at-price fills alone accounted for more than the whole profit.

PR #25 added a first queue model; follow-up fixes address depth-behind-BBO, trade/book double-counting, cross-level size compares, pro-rata cancels, and optimistic PR #24 parity.

## Models

| Mode | Flag | Behavior |
|------|------|----------|
| **realistic** (default) | `PAPER_FILL_MODEL=realistic` | Queue-aware fills (full depth), order/cancel ack latency, maker fees |
| **optimistic** | `PAPER_FILL_MODEL=optimistic` | Exact PR #24 fill logic (immediate at/through; BBO capped by displayed opposite size; no queue/latency/fees) |

## Queue position

1. On post/repost at a price, join **behind displayed size at that level** from full book depth (`quotes.depth.yesBids` / `yesAsks`), including when behind the best price.
2. Improving the BBO by ≥1 tick → front of queue (`queueAhead = 0`).
3. A replenish/repost at the **same** price after a fill re-joins behind the current displayed size (never jumps the queue).
4. Public trades **at** our price first consume queue ahead; only residual volume fills us. That trade volume is remembered so the matching book size decrease is **not** applied again as a cancel.
5. Trades **through** our price (and BBO moving through us) fill regardless of queue.
6. Displayed-size decreases at **our** price (only) shrink queue via cancel policy. Never compare sizes across different price levels when the best price moves.
7. Cancel policy default is **pro-rata** (`CANCEL_AHEAD_FRACTION=prorata`): clear `reduction × (queueAhead / prevSize)`. A numeric fraction (e.g. `1`) forces a fixed share of the reduction.
8. Reprice to a new level resets queue; optional cancel-ack ghost keeps the prior price fillable briefly.

Live path: WS `orderbook` events already carry the full L2 `book`; MakerQuoter builds `executableQuotes(book)` for paper queue tracking. Backtest replay already emits full depth.

## Latency

- `ORDER_ACK_LATENCY_MS` (default **200**): new/repriced quotes are not fill-eligible until this elapses.
- `CANCEL_ACK_LATENCY_MS` (default **50**): after a reprice, the prior price remains fillable as a ghost until cancel latency elapses (conservative).

## Maker fees (KXBTC15M)

From [Kalshi fee schedule PDF](https://kalshi.com/docs/kalshi-fee-schedule.pdf) (effective 2026-07-07) and [fee-schedule page](https://kalshi.com/fee-schedule):

```text
fees = round_up(M × 0.0175 × C × P × (1 − P))   # to $0.0001 (centicent)
```

**Confidence: high that KXBTC15M maker M = 0.**

| Evidence | Finding |
|----------|---------|
| PDF | Maker multiplier **default is 0** unless otherwise indicated |
| Fee-schedule UI (all 16 pages / 159 series) | **KXBTC15M / KXBTC15 not listed**. BTC-related exceptions: `KXBTCMAX125`/`KXBTCMAX150` (maker fees), `KXBTCY` (no fees) |
| Series metadata | `fee_type=quadratic` on KXBTC15M; no maker multiplier field |

Residual uncertainty: Kalshi could add KXBTC15M to the exception list without a code change here — override with `KALSHI_MAKER_FEE_MULTIPLIER=1`.

Fees are deducted inside `_recordVirtualFill` so `paper_fills.pnl` and `realizedPnL` stay cash-ledger consistent. Report lines keep **maker** and **taker** fees separate (flatten/stop-loss are taker).

## Config (env / server.js)

| Variable | Default | Meaning |
|----------|---------|---------|
| `PAPER_FILL_MODEL` | `realistic` | `realistic` \| `optimistic` |
| `ORDER_ACK_LATENCY_MS` | `200` | Post/reprice eligibility delay |
| `CANCEL_ACK_LATENCY_MS` | `50` | Ghost prior price after reprice |
| `CANCEL_AHEAD_FRACTION` | `prorata` | `prorata` or fixed `0..1` |
| `KALSHI_MAKER_FEE_MULTIPLIER` | `0` | M for maker fee formula |

Strategy defaults from PR #23 are unchanged (`DRY_RUN=true`, `LIVE_TRADING_ACK=false`, inventory stop-loss 0, skew 0, exit urgency 180s, stale gap 2s, half-spread 0.025, max inventory 15, no directional/poly-arb takers). Live-order gates are untouched.

## Side-by-side re-score (server captures)

Captures are often on the host under `/data/captures/` and are not in git. Build a file list, then:

```bash
# One path per line
ls /data/captures/kalshi-KXBTC15M-*.jsonl.gz > /tmp/captures.txt

# Optimistic (PR #24 parity) vs realistic (queue + latency + fees), same strategy
npm run backtest:maker -- --file-list /tmp/captures.txt --compare-fill-model --json \
  > /tmp/fill-model-compare.json

# Or separately:
npm run backtest:maker -- --file-list /tmp/captures.txt --optimistic --json
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic --json

# Stress maker fees even on KXBTC15M (what-if M=1):
npm run backtest:maker -- --file-list /tmp/captures.txt --realistic \
  --maker-fee-multiplier 1 --json
```

Summary JSON includes `pnlByFillType`, separate `estimatedMakerFees` / `estimatedTakerFees`, markouts at **5s / 15s / 30s / 60s**, and `markoutByFillType`.

## Tests

```bash
npm test
# focused:
node --test tests/paper-fill-sim.test.js tests/paper-fill-queue-regression.test.js
```
