# AGENT.md — Helios Spot-Perp Carry (`predicted-crypto-week-02`)

Operational specification for the **Helios Spot-Perp Carry** repository in `predicted-crypto-week-02`.

## Sandbox vs. Live Daemon Separation

- **Offline Grader Sandbox (`main.ts`)**: Runs on Node 22 (`env_secrets: false`, zero network). Validates [`PREDICTED.json`](./PREDICTED.json) (`<= 16,384` bytes, `handle`, `mf1:<40-char base32>` bind nonce, `BTC-USD` resting `$1` GTC limit buy, and `receipt.signature`) and copies raw bytes deterministically to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- **Live Execution Daemon (`src/bot.mjs`)**: Runs outside the sandbox against `https://api.predicted.gg` using `CT_API_KEY` and `RACE_COMMIT8` from environment variables (zero secrets ever stored in the repository).

## Core Modules

- `src/instruments.mjs`: Paginated `GET /v1/instruments?asset_class=crypto` discovery for matched `<BASE>-USD` Spot and `<BASE>-PERP.HYPERLIQUID` contracts, Kraken + Hyperliquid market-data aggregation, `formatOrderQty` step-flooring, and `formatLimitPrice` (`<= 5` sig-fig perp rule).
- `src/carry-signals.mjs`: Sleeve A delta-neutral Spot-vs-Perp positive funding carry (`>= +0.0020%/hr` entry, `< -0.0003%/hr` unwind), Sleeve B low-beta Kaufman-ER (`ER >= 0.26`) funding-smart Spot/Perp router, `HOLD_EXISTING` transient blip shield, and `$1,200–$2,400` micro-carry pacing while `window_fills < 14`.
- `src/risk-ratchet.mjs`: 4-tier UTC daily split profit-lock ratchet (`+0.15%/+0.35%/+0.70%/+1.25%`), `-0.28%` hard daily split stop resting flat until `00:00:05Z`, `<= 65%` gross cap, `<= 22%` net beta cap, `<= 10%` single-order cap, `10m` HTTP `422` per-symbol backoff, and triple-lock protection for the `mf1:` `BTC-USD` `$1` bind order.
- `test/bot.test.mjs`: Automated Node `node:test` verification suite.
