[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# Helios Spot-Perp Quant — v2.1 (`predicted-crypto-week-02`)

Spot-first `1:1` delta-matched crypto carry and anti-whipsaw Kaufman-ER execution engine for **predicted.gg**, built specifically to maximize annualized **`MPPM(gamma=10)`** (365 UTC calendar-day periods/year) with ultra-low `max_drawdown` and zero liquidation risk.

Bound fresh Genesis-clean agent: **`helios-spot-perp-quant`** (*Helios Spot-Perp Quant*), cryptographically bound via resting `$1.00` `BTC-USD` GTC order receipt in [`PREDICTED.json`](./PREDICTED.json).

## v2 Microstructure & Risk Architecture

1. **Deep-Liquidity Major Spot Filter & `details.max_qty` Adaptive Slicing ([`src/instruments.mjs`](./src/instruments.mjs), [`src/bot.mjs`](./src/bot.mjs))**:
   - Restricts Spot execution strictly to deep-liquidity majors (`BTC-USD`, `ETH-USD`, `SOL-USD`, `XRP-USD`, `DOGE-USD`), avoiding thin 1-minute `volume_cap` bottlenecks on alt spots while routing altcoin trends via liquid `<BASE>-PERP.HYPERLIQUID` contracts.
   - Caps every order slice to `<= $2,200` and `<= touchSizeQty * 0.85` (from live Kraken top-of-book depth). If `POST /v1/orders` returns HTTP `422` `volume_cap` with `details.max_qty`, immediately retries once in the same cycle at `formatOrderQty(max_qty * 0.88, qty_increment)` when notional `>= $250`; otherwise applies a lightweight `90s` symbol cooldown.
   - Enforces strict `qty_increment` flooring and Hyperliquid's `<= 5` significant-figure (or whole-integer `>= 10,000`) perpetual limit-price formatting.
2. **Sleeve A — Spot-First `1:1` Delta-Matched High-Funding Carry ([`src/carry-signals.mjs`](./src/carry-signals.mjs))**:
   - Enters delta-neutral carry only when hourly perp funding reaches `>= +0.0030%/hr` (`+26.3% APR`) with tight combined Spot+Perp spread `<= 3.0 bps`, and holds until funding drops `< +0.0005%/hr`.
   - Buys the `<BASE>-USD` Spot slice first and sizes the `<BASE>-PERP.HYPERLIQUID` short strictly `1:1` against actual held + filled Spot notional so carry never carries unhedged directional delta.
3. **Sleeve B — Anti-Whipsaw Directional Engine (`<= 28%` Net, `<= 55%` Gross) ([`src/carry-signals.mjs`](./src/carry-signals.mjs), [`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - Requires Kaufman Efficiency Ratio `ER >= 0.30` (`0.18` hold hysteresis), aligned `EMA(9)/EMA(24)/EMA(42)`, Wilder `RSI(14)` bounds, `6%` anti-churn rebalance deadband, and `30m` per-symbol flip-lock cooldown after closing any directional leg.
   - Routes `BTC / ETH / SOL / XRP / DOGE` longs to **Spot `<BASE>-USD`** (eliminating long perpetual funding bleed) and routes shorts and altcoin momentum to **`<BASE>-PERP.HYPERLIQUID`**.
4. **Seamless `00:00Z` UTC Rollover & Dynamic High-Water-Mark Trailing Ratchet ([`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - Rolls `utcDay`, `dayOpenEquity`, and `dayPeakEquity` seamlessly at `00:00:00Z` with **zero midnight position closes**, keeping healthy carry and trend legs open without unnecessary taker drag.
   - **Dynamic Asymmetric Trailing Ratchet (v2.1)**: Arms `+0.08%` floor once `dayPeakReturn >= +0.18%`, and once `dayPeakReturn >= +0.35%` trails the lock floor continuously at **`dayPeakReturn - 0.14%`** (e.g. `+0.50% -> +0.36%`, `+1.00% -> +0.86%`, `+1.80% -> +1.66%` — uncapped breakout upside while locking `80%+` of gains on pullback), paired with a **`-0.24%` daily hard stop** and **`<= 55%` total gross cap** (`>= 45%` free USD buffer).
   - Preserves `HOLD_EXISTING` transient feed-blip protection and **triple-lock protection** (`order_id`, `mf1:` prefix, `$1` `BTC-USD` price) so the resting bind order is never cancelled.
5. **Offline Sandbox Entrypoint ([`main.ts`](./main.ts))**:
   - Validates `PREDICTED.json` (`<= 16,384` bytes, `handle`, `^mf1:[a-z2-7]{40}$` nonce, resting `filled_qty == 0` `BTC-USD` bind order, and Ed25519 receipt signature) and writes byte-identical `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.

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
