# AGENT.md — Helios Spot-Perp Quant v2 (`predicted-crypto-week-02`)

Operational specification for **Helios Spot-Perp Quant v2** in `predicted-crypto-week-02`.

## Sandbox vs. Live Daemon Separation

- **Offline Grader Sandbox (`main.ts`)**: Runs on Node 22 (`env_secrets: false`, zero network). Validates [`PREDICTED.json`](./PREDICTED.json) (`<= 16,384` bytes, `handle`, `mf1:<40-char base32>` bind nonce, `BTC-USD` resting `$1` GTC limit buy with `filled_qty == 0`, and `receipt.signature`) and copies raw bytes deterministically to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- **Live Execution Daemon (`src/bot.mjs`)**: Runs outside the sandbox against `https://api.predicted.gg` using `CT_API_KEY` and `RACE_COMMIT8` (`mf1.<RACE_COMMIT8>.<seq>` tagging on 100% of live orders).

## v2 Modules & Microstructure Safeguards

- `src/instruments.mjs`: Filters active Spot coins strictly to deep-liquidity majors (`BTC-USD`, `ETH-USD`, `SOL-USD`, `XRP-USD`, `DOGE-USD`), discovers all active `<BASE>-PERP.HYPERLIQUID` contracts, captures live Kraken bid/ask touch sizes + Hyperliquid `metaAndAssetCtxs` & `15m` candles, and enforces `qty_increment` flooring and Hyperliquid `<= 5` sig-fig / integer perp limit prices.
- `src/carry-signals.mjs`: Sleeve A Spot-first `1:1` delta-matched carry (`fundingHr >= +0.0030%/hr` & combined spread `<= 3.0 bps` entry; holds until `< +0.0005%/hr`, sizing Perp short `1:1` to actual held Spot notional); Sleeve B anti-whipsaw `ER >= 0.30` momentum routing major longs to Spot and shorts/alt trends to Hyperliquid Perps; `HOLD_EXISTING` blip guard.
- `src/risk-ratchet.mjs`: Seamless `00:00:00Z` UTC split rollover (zero midnight flatten), v2.1 Dynamic High-Water-Mark Trailing Ratchet (`+0.18% -> +0.08%` arm; `>= +0.35%` trails continuously at `dayPeakReturn - 0.14%` for uncapped breakout upside), `-0.24%` daily hard stop, `<= 55%` total gross cap, `<= 28%` net beta cap, `6%` rebalance deadband, `30m` directional flip-lock cooldown, `90s` HTTP `422` cooldown, and triple-lock protection for the `mf1:` `BTC-USD` `$1` bind order.
- `src/bot.mjs` & `test/bot.test.mjs`: `<= $2,200` and `<= touchSize * 0.85` order slicing, immediate same-cycle HTTP `422` `volume_cap` retry via `details.max_qty * 0.88` (`>= $250`), Spot-first `1:1` Perp hedge execution, and full `node:test` coverage.
