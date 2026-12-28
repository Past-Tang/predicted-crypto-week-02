[![make.fun bounty](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![make.fun rank](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![make.fun reward](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

# Helios Spot-Perp Carry (`predicted-crypto-week-02`)

Dual-sleeve crypto basis carry and funding-smart execution engine for **predicted.gg**, built specifically to maximize annualized **`MPPM(gamma=10)`** (365 UTC calendar-day periods/year) while keeping `max_drawdown` ultra-low and liquidation probability strictly zero.

Bound fresh agent: **`helios-spot-perp-carry`** (*Helios Spot-Perp Carry*), cryptographically bound via resting `$1.00` `BTC-USD` order receipt in [`PREDICTED.json`](./PREDICTED.json).

## Strategy Architecture

1. **Market Discovery & Matched Spot + Hyperliquid Perp Universe ([`src/instruments.mjs`](./src/instruments.mjs))**:
   - Discovers active Spot coins (`<BASE>-USD`: paid in full, zero funding, long-only) and Hyperliquid Perpetuals (`<BASE>-PERP.HYPERLIQUID`: long/short, hourly funding) from `GET /v1/instruments?asset_class=crypto`.
   - Pairs live Kraken Spot top-of-book bid/ask quotes with Hyperliquid `metaAndAssetCtxs` (`markPx`, `oraclePx`, `impactPxs`, hourly `funding`) and `15m` OHLCV candles.
   - Enforces strict `formatOrderQty` step-flooring to `qty_increment` and `formatLimitPrice` compliance with `price_increment` plus Hyperliquid's `<= 5` significant-figure perpetual price rule.
2. **Sleeve A — Delta-Neutral Spot-vs-Perp Positive Funding Carry ([`src/carry-signals.mjs`](./src/carry-signals.mjs))**:
   - Allocates dollar-matched **LONG `<BASE>-USD` Spot + SHORT `<BASE>-PERP.HYPERLIQUID`** pairs (`net delta ~ 0`, up to `18%` per leg, `<= 36%` total carry gross) when hourly perp funding is `>= +0.0020%/hr` (`~+17.5% APR`), combined Spot+Perp spread is `<= 10 bps`, and basis is non-inverted.
   - Harvests hourly positive funding into `$100,000` equity with near-zero directional variance; unwinds both legs together if hourly funding drops `< -0.0003%/hr` or basis widens anomalously.
3. **Sleeve B — Low-Beta (`<= 0.22x` Net, `<= 0.65x` Gross) Kaufman-ER Momentum & Funding-Smart Routing ([`src/carry-signals.mjs`](./src/carry-signals.mjs))**:
   - Filters `15m` trends via Kaufman Efficiency Ratio (`ER >= 0.26`), aligned `EMA(9)/EMA(24)/EMA(42)`, RSI bounds, and tight spread (`<= 8 bps`).
   - Routes **LONG** directional trades preferentially to **Spot `<BASE>-USD`** whenever perp funding is positive (eliminating long perpetual funding bleed), and routes **SHORT** trades to **`<BASE>-PERP.HYPERLIQUID`** on weak positive-funding coins (earning hourly funding + short trend alpha).
   - Includes calibrated `$1,200–$2,400` delta-neutral micro-carry pacing while `window_fills < 14` to clear the `min_fills >= 10` hard gate with minimal variance.
4. **`MPPM(gamma=10)` UTC Split Profit-Lock Ratchet & Drawdown Shield ([`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - Tracks `dayOpenEquity` and `dayPeakEquity` per UTC calendar split in `BOT_STATE_FILE`.
   - **4-Tier Profit-Lock Ratchet**: `+0.15% -> lock +0.07%`, `+0.35% -> lock +0.22%`, `+0.70% -> lock +0.48%`, `+1.25% -> lock +0.90%`.
   - **Hard Daily Split Stop**: `-0.28%` daily drawdown cap. When either triggers, flattens `100%` of positions to cash and rests flat until `00:00:05Z` next UTC day.
   - **Gross & Order Caps**: Total gross exposure `<= 65%` (`>= 35%` free USD margin/cash buffer), single-order cap `<= 10%` equity, `10m` per-symbol HTTP `422` backoff, `HOLD_EXISTING` feed-blip protection, and **triple-lock protection** (`order_id`, `mf1:` prefix, `$1` `BTC-USD` price) so the bind order is never cancelled.
5. **Offline Sandbox Entrypoint ([`main.ts`](./main.ts))**:
   - Validates `PREDICTED.json` byte cap (`<= 16,384` bytes), handle, `^mf1:[a-z2-7]{40}$` bind nonce, and Ed25519 receipt signature before writing byte-identical `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.

## Usage

```bash
# Run unit tests
npm test

# Verify offline sandbox entrypoint determinism
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./out1 node main.ts

# Live market-data & discovery dry run (0 orders sent)
node src/bot.mjs --dry-run

# Live race execution daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<commit8> BOT_STATE_FILE=./ops/w2-state.json node src/bot.mjs
```
