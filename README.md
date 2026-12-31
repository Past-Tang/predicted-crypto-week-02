[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# Helios Spot-Perp Quant — v3.0 (`predicted-crypto-week-02`)

High-conviction multi-timeframe crypto breakout and Spot-vs-Perp carry execution engine for **predicted.gg**, calibrated to target **`MPPM(gamma=10) >= 4.0+`** (365 UTC calendar-day periods/year) while keeping liquidation probability strictly zero.

Bound Genesis-clean agent: **`helios-spot-perp-quant`** (*Helios Spot-Perp Quant*), cryptographically bound via resting `$1.00` `BTC-USD` GTC order receipt in [`PREDICTED.json`](./PREDICTED.json).

## v3.0 High-Conviction Architecture

1. **Multi-Timeframe (`15m` + `1h`) Breakout Sizing (`1.10x–1.55x` Gross Utilization) ([`src/carry-signals.mjs`](./src/carry-signals.mjs), [`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - Ranks liquid crypto breakouts by volatility-normalized (`ATR(14)`) trend efficiency requiring Kaufman `ER >= 0.36` (`0.20` hold hysteresis) and aligned `15m` + `1h` EMAs.
   - Scales top trend leaders (both Long & Short) across `0.35x` (`ER >= 0.36`), `0.40x` (`ER >= 0.46`), and `0.45x` (`ER >= 0.56`) equity tiers up to `1.10x–1.55x` total portfolio gross exposure.
   - Routes at most one Major Long (`<= 0.42x`) to `1x` Spot (`BTC/ETH/SOL/XRP/DOGE-USD` — zero long funding bleed) and routes remaining Major/Alt Longs and all Shorts across liquid `5x` `<BASE>-PERP.HYPERLIQUID` contracts while enforcing `Spot*1.0 + Perp*0.20 <= 0.78x` initial margin (`>= 22%` unencumbered free cash buffer -> `0` liquidations).
2. **Opportunistic `0.40x–0.60x` Spot+Perp `1:1` High-Funding Carry ([`src/carry-signals.mjs`](./src/carry-signals.mjs))**:
   - Deploys `0.40x–0.60x` delta-neutral carry (`0.20x–0.30x` Major Spot Long + `1:1` matched Perp Short) when hourly perp funding reaches `>= +0.0030%/hr` (`+26.3% APR`) with combined spread `<= 3.0 bps` **only** when directional breakout slots leave unused buying power (`< 0.90x` directional gross).
3. **High-Scale Daily Trailing Profit-Lock & Tight Structure Stops ([`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - **Uncapped Daily Trailing Ratchet**: Arms `+0.85%` (`+$850`) floor only once `dayPeakReturn >= +1.45%` (`+$1,450`); above `+2.00%`, trails continuously uncapped at **`dayPeakReturn - 0.55%`** (`+3.0% -> +2.45%`, `+6.0% -> +5.45%`).
   - **Disciplined Loss & Runner Controls**: `-1.15%` (`-$1,150`) hard daily split stop, tight `-0.85%` (or `1.6x 15m ATR`) per-position structure stop, `+1.60%` runner high-water-mark profit trail (`peakMove - 0.70%`), `30m` symbol flip-lock cooldown, `7%` anti-churn deadband, and seamless `00:00:00Z` UTC rollover.
4. **Domain-Aware Buying Power & Adaptive `volume_cap` Slicing ([`src/instruments.mjs`](./src/instruments.mjs), [`src/bot.mjs`](./src/bot.mjs))**:
   - Reads exact `cash_reserved` and `crypto_perp` domain buying power from `/v1/account`, slices Perps up to `$14,000` and Major Spots up to `$6,500` (`<= touchSizeQty * 0.85`), and automatically retries HTTP `422` `volume_cap` refusals in-cycle at `details.max_qty * 0.88` (`>= $250`, else `90s` cooldown).
   - Preserves `HOLD_EXISTING` transient blip safety and **triple-lock protection** (`order_id`, `mf1:` prefix, `$1` `BTC-USD` price) for the resting bind order.
5. **Offline Sandbox Entrypoint ([`main.ts`](./main.ts))**:
   - Validates `PREDICTED.json` (`<= 16,384` bytes, `handle`, `^mf1:[a-z2-7]{40}$` nonce, resting `BTC-USD` bind order, and Ed25519 receipt signature) and writes byte-identical `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.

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
