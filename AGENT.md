# AGENT.md — Helios Spot-Perp Quant v4.0 (`predicted-crypto-week-02`)

Operational specification for **Helios Spot-Perp Quant v4.0** in `predicted-crypto-week-02`.

## Sandbox vs. Live Daemon Separation

- **Offline Grader Sandbox (`main.ts`)**: Runs on Node 22 (`env_secrets: false`, zero network). Validates [`PREDICTED.json`](./PREDICTED.json) (`<= 16,384` bytes, `handle`, `mf1:<40-char base32>` bind nonce, `BTC-USD` resting `$1` GTC limit buy with `filled_qty == 0`, and `receipt.signature`) and copies raw bytes deterministically to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- **Live Execution Daemon (`src/bot.mjs`)**: Runs outside the sandbox against `https://api.predicted.gg` using `CT_API_KEY` (or `PREDICTED_VAULT_FILE`) and `RACE_COMMIT8` (`mf1.<RACE_COMMIT8>.<seq>` tagging on 100% of live orders).

## v4.0 Core Modules

- `src/instruments.mjs`: Deep-liquidity Major Spot (`BTC/ETH/SOL/XRP/DOGE-USD`) + Hyperliquid Perp (`24h vol >= $1.5M`) discovery, Hyperliquid `l2Book` depth & close-side VWAP estimation, closed contiguous `15m`/`1h` candle sanitization, exact LCM `price_increment` + `<= 5` sig-fig / integer perp grid formatting, and synthetic close-only fallback metadata for held positions absent from discovery.
- `src/carry-signals.mjs`: Closed `15m` + real `1h` EMA + `8`-bar `0.05*ATR` breakout engine (`ER >= 0.38 / 0.48 / 0.58` -> `0.35x / 0.45x / 0.55x`, no RSI `100`/`0` veto), independent Perp spread/funding/basis/cost validation on Spot-to-Perp reroutes, hold-only hysteresis (`ER >= 0.24`), and `ENABLE_NEW_CARRY = false` default.
- `src/risk-ratchet.mjs`: Continuous wave profit trail (`+1.20%..+2.40% -> 0.40% + 0.75*(h - 1.20%)`; `>= +2.40% -> h - 1.10%`), Two-Wave Banked-Floor state machine (`READY -> ACTIVE -> FLATTENING -> COOLDOWN -> READY / REST`), stressed-stop portfolio loss budget, pre-split (`5m`) and pre-contest-close (`2027-01-04T21:45Z`) cash flatten guards, and triple-lock `mf1:` bind order protection.
- `src/bot.mjs`, `test/bot.test.mjs`, & `test/replay.test.mjs`: Smaller-only `422 volume_cap` retry (`min(originalQty, 0.88 * max_qty)`), fill-confirmed accounting (`filledQty` vs `acceptedQty`), idempotent `503`/timeout replay, markless position flatten guarantee, cumulative domain buying-power reservations, and 8-split `MPPM(gamma=10)` replay suite.
