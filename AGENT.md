# AGENT.md — Helios Spot-Perp Quant v3.0 (`predicted-crypto-week-02`)

Operational specification for **Helios Spot-Perp Quant v3.0** (`MPPM(gamma=10) >= 4.0+` high-conviction build) in `predicted-crypto-week-02`.

## Sandbox vs. Live Daemon Separation

- **Offline Grader Sandbox (`main.ts`)**: Runs on Node 22 (`env_secrets: false`, zero network). Validates [`PREDICTED.json`](./PREDICTED.json) (`<= 16,384` bytes, `handle`, `mf1:<40-char base32>` bind nonce, `BTC-USD` resting `$1` GTC limit buy with `filled_qty == 0`, and `receipt.signature`) and copies raw bytes deterministically to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- **Live Execution Daemon (`src/bot.mjs`)**: Runs outside the sandbox against `https://api.predicted.gg` using `CT_API_KEY` and `RACE_COMMIT8` (`mf1.<RACE_COMMIT8>.<seq>` tagging on 100% of live orders).

## v3.0 Modules & Conviction Risk Guardrails

- `src/instruments.mjs`: Filters active Spot coins strictly to the 5 deep-liquidity majors (`BTC/ETH/SOL/XRP/DOGE-USD`), discovers all liquid `<BASE>-PERP.HYPERLIQUID` contracts (`24h volume >= $1.5M`), fetches both `15m` (`56` bars) and `1h` (`36` bars) Hyperliquid candles + Kraken top-of-book depth, and formats quantities/prices (`<= 5` sig-fig or whole-integer `>= 10,000` perp limit prices).
- `src/carry-signals.mjs`: Multi-timeframe (`15m` + `1h`) `ER >= 0.36` breakout conviction sizing (`0.35x / 0.40x / 0.45x` per leader, up to 4 leaders -> `1.10x–1.55x` gross) ranked by ATR-normalized Sharpe efficiency (`<= 1` Spot major long slot + remaining longs & shorts on `5x` Hyperliquid Perps), plus opportunistic `0.40x–0.60x` Spot+Perp `1:1` high-funding carry (`>= +0.0030%/hr`, `<= 3.0 bps` spread) when directional gross `< 0.90x`.
- `src/risk-ratchet.mjs`: High-scale daily trailing profit-lock (`+1.45% -> +0.85%` arm; `>= +2.00%` trails continuously at `dayPeakReturn - 0.55%` uncapped), `-1.15%` hard daily split stop, `-0.85%` / `1.6x ATR` per-position structure stop + `+1.60%` runner trail (`peakMove - 0.70%`), `30m` flip-lock cooldown, `1.55x` gross / `0.45x` Spot cash / `0.78x` initial-margin cap (`0` liquidations), seamless `00:00Z` rollover, and triple-lock `mf1:` bind order protection.
- `src/bot.mjs` & `test/bot.test.mjs`: Domain-aware `cash_reserved` & `crypto_perp` buying-power guards, `$14,000` Perp / `$6,500` (`touchSize * 0.85`) Spot slices, immediate HTTP `422` `volume_cap` `details.max_qty * 0.88` retry (`>= $250`), and `node:test` verification suite.
