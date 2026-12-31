[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Past-Tang/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# Helios Spot-Perp Quant — v4.0 (`predicted-crypto-week-02`)

Fill-reconciled, L2-depth-aware multi-timeframe crypto breakout engine with a **Continuous Profit Trail & Two-Wave Banked-Floor State Machine** for **predicted.gg**, engineered to maximize 8-split annualized **`MPPM(gamma=10)`** (365 UTC calendar-day periods/year) while keeping `liquidations === 0`.

Bound Genesis-clean agent: **`helios-spot-perp-quant`** (*Helios Spot-Perp Quant*), cryptographically bound via resting `$1.00` `BTC-USD` GTC order receipt in [`PREDICTED.json`](./PREDICTED.json).

## v4.0 Architecture, Caps & Execution Safeguards

1. **Continuous Profit Trail & Two-Wave Banked-Floor State Machine ([`src/risk-ratchet.mjs`](./src/risk-ratchet.mjs))**:
   - **Lifecycle**: `READY -> ACTIVE -> FLATTENING -> COOLDOWN -> READY` (at most 2 waves per UTC split) and `FLATTENING -> REST` on hard stop (`-0.90%`), banked-floor breach, split time cutoff, or Wave-2 completion.
   - **Executable Exit Valuation**: Adjusts venue equity to conservative post-close equity `E_exit` using signed `qty * closeVwap * multiplier` from close-side L2 depth minus incremental taker exit fees.
   - **Continuous Wave Profit Trail**: Unarmed until `h >= +1.20%` and wave excursion `h - a >= +0.40%`; between `+1.20%` and `+2.40%`, `P(h) = 0.40% + 0.75 * (h - 1.20%)` (continuous `+1.30%` at `+2.40%`); at or above `+2.40%`, trails continuously uncapped at **`P(h) = h - 1.10%`** (`+2.50%` at `+3.60%`, `+4.50%` at `+5.60%`).
   - **Confirmed-Flat Wave-2 Banking**: Banks Wave 1 **only** from reconciled flat cash (`positions === 0` and `0` working non-bind orders across 2 consecutive snapshots) when flat return `a >= +0.50%`, raising durable floor `F_new = max(F, 0, 0.70*a, a - 0.50%)` and sizing Wave 2 after `>= 15m` cooldown + a newly closed `15m` bar strictly to `W_2 = min(0.35%, 0.50*(a - F_new), a - F_new - 0.10%)`.
   - **Absolute & Stressed-Stop Loss Caps**:
     - Wave 1: `<= 1.85x` gross, `<= 1.25x` `|net|`, `<= 0.55x` per base, `<= 0.80x` `BTC+ETH` bucket (no opposite-side credit), `<= 0.25x` Spot cash, `<= 0.62x` initial margin (`Spot*1.0 + Perp*0.20`), and stressed-stop portfolio loss budget `<= E_0 * min(W, r - T)`.
     - Wave 2: `<= 0.75x` gross, `<= 0.65x` `|net|`, `<= 0.30x` per base, plus the tight `W_2` stressed-stop budget.
   - ** Deliberate Split & Contest-Close Boundaries**: Blocks Wave-1 entries in the final `30m` of a UTC split (Wave-2 in final `90m`), flattens to cash `5m` before each `00:00Z` UTC split boundary and at `2027-01-04T21:45:00Z` ahead of the `21:54:00Z` race close, and preserves existing split locks across restarts/migrations.
2. **Closed-Bar Multi-Timeframe Breakouts & Independent Route/Reroute Validation ([`src/carry-signals.mjs`](./src/carry-signals.mjs))**:
   - Deduplicates and sanitizes **56 closed contiguous `15m` bars** and **36 closed contiguous `1h` bars** (dropping open bars). Requires `ER(16) >= 0.38`, `15m` + real `1h` EMA alignment, and an `8`-bar `0.05 * ATR(14)` price breakout (`<= 0.60 * ATR` chase cap), with no RSI `100`/`0` veto on monotonic breakouts (`0.35x / 0.45x / 0.55x` at `ER >= 0.38 / 0.48 / 0.58`).
   - Independently validates every Spot (`spread <= 4 bps`) and Perp (`spread <= 6 bps`, `d * funding <= +0.0030%/hr`, `|basis| <= 35 bps`, `d * basis <= 15 bps`, `24h vol >= $1.5M`, all-in round-trip cost `<= 22 bps`) route — **including when a 2nd+ Major Long reroutes from Spot to Perp**.
   - Hold hysteresis (`ER >= 0.24`) holds existing size only without authorizing additions; structural stops (`clamp(1.25*ATR, 0.50%, 0.90%)`) and `+2.20%` runner trails (`clamp(1.50*ATR, 0.90%, 1.60%)`) tighten monotonically; `20m` same-base cooldown begins after confirmed flat; new unverified carry opens are disabled (`ENABLE_NEW_CARRY = false`).
3. **Fill-Confirmed Execution, LCM Price Grid & Markless Flatten Guarantee ([`src/instruments.mjs`](./src/instruments.mjs), [`src/bot.mjs`](./src/bot.mjs))**:
   - Formats limit prices onto the exact LCM intersection of `price_increment` and Hyperliquid `<= 5` sig-fig / integer `>= 10,000` precision, rounding protective bounds inward (`<= $8,000` & `50%` touch on Spot without `< $250` bypass; `<= $20,000` & `25%` L2 depth on Perps; `<= 24%` equity per child).
   - Separates order acceptance from `filled_qty` (zero-fill acks reserve buying power without faking hedged carry or flat cash), caps `422 volume_cap` retries strictly to `floorToStep(min(originalQty, 0.88 * max_qty))` (never inflating!), replays ambiguous `503`/timeout submits idempotently with the same `client_order_id`, closes markless or discovery-missing positions (`qty !== 0`) via synthetic close metadata, and triple-locks the resting `mf1:` `BTC-USD` `$1` bind order.

## Remaining Gap Risk & Replay Assumptions

Market gaps, venue fill/cancel delays (`250 ms` on crypto), thin L2 books during flash moves, or transient external feed outages can still cause realized exit proceeds to overshoot modeled operating stops. Settled cash while flat is the only banked return. Offline replay tests ([`test/replay.test.mjs`](./test/replay.test.mjs)) stress `1x` and `2x` exit slippage across the 8-split `MPPM(gamma=10)` formula.

## Usage

```bash
# Run unit & 8-split MPPM replay tests
npm test

# Verify offline sandbox entrypoint determinism
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./out1 node main.ts

# Live market-data & discovery dry run (0 orders sent)
node src/bot.mjs --dry-run

# Live race execution daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<commit8> BOT_STATE_FILE=./ops/w2-state.json node src/bot.mjs
```
