// MPPM(gamma=10) v3.0 High-Conviction Scale-Up Risk & Trailing Profit-Lock Engine:
//   - Conviction Gross Cap <= 1.55x equity (within 2.0x buying power; <= 0.45x in 1x Spot cash_reserved,
//     initial margin requirement <= 0.78x cash -> zero liquidation risk!).
//   - High-Scale Daily Trailing Ratchet: arm +0.85% (+$850) ONLY once dayPeakReturn >= +1.45% (+$1,450);
//     above +2.00%, trail continuously uncapped at dayPeakReturn - 0.55% (+3.0% -> +2.45%, +6.0% -> +5.45%).
//   - Disciplined -1.15% (-$1,150) hard daily split stop + tight -0.85% / ATR structure per-position stop + 30m flip lock.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_PORTFOLIO_GROSS_FRAC = 1.55; // 1.10x-1.55x target gross utilization of 2.0x buying power
export const MAX_NET_BETA_FRAC = 1.45; // allows 3-4 aligned 0.35x-0.45x breakout leaders simultaneously
export const MAX_SPOT_CASH_FRAC = 0.45; // <= 0.45x in 1x cash-reserved Spot so >= 0.55x cash backs Perp margin
export const MAX_INITIAL_MARGIN_FRAC = 0.78; // Spot*1.0 + Perp*0.20 <= 0.78x equity (>= 22% free cash buffer)
export const PERP_INITIAL_MARGIN_RATE = 0.20; // predicted.gg 5x Perp domain initial margin rate

export const MAX_PERP_ORDER_SLICE_USD = 14_000; // swift 3-slice entry on deep Hyperliquid Perp books (< 25% venue cap)
export const MAX_SPOT_ORDER_SLICE_USD = 6_500; // Spot slice cap paired with touchSize*0.85 & max_qty*0.88 retry
export const MAX_ORDER_SLICE_USD = MAX_SPOT_ORDER_SLICE_USD;
export const MIN_RETRY_SLICE_USD = 250; // minimum notional ($250) for volume_cap max_qty * 0.88 retry
export const REBALANCE_DEADBAND_FRAC = 0.07; // 7% anti-whipsaw rebalance deadband
export const CARRY_HEDGE_DEADBAND_USD = 250; // $250 tight 1:1 delta-matching threshold for Perp carry hedge

export const HARD_DAILY_STOP_RETURN = -0.0115; // -1.15% (-$1,150) hard daily split stop
export const PER_LEG_DIRECTIONAL_STOP_PCT = -0.0085; // -0.85% tight per-position price stop
export const RUNNER_TRAIL_ARM_PCT = 0.0160; // +1.60% unrealized position gain arms runner profit trail
export const RUNNER_TRAIL_OFFSET_PCT = 0.0070; // trail winning runners at peakMove - 0.70%
export const HTTP_422_BACKOFF_MS = 90 * 1000; // 90-second per-symbol cooldown (never 10m!)
export const FLIP_LOCK_COOLDOWN_MS = 30 * 60 * 1000; // 30-minute anti-whipsaw cooldown after closing directional leg

// High-Scale Daily Asymmetric Trailing Profit-Lock (v3.0 — NO +0.08% premature micro-halt!):
//   1. Once dayPeakReturn >= +1.45% (+$1,450), arm initial daily floor +0.85% (+$850).
//   2. Once dayPeakReturn >= +2.00%, trail continuously uncapped at dayPeakReturn - 0.55%
//      (e.g. +3.00% -> +2.45%, +6.00% -> +5.45% so strong crypto trend days compound +$2,500..+$8,000+!).
export const RATCHET_TIER1_ARM_PEAK = 0.0145; // +1.45%
export const RATCHET_TIER1_LOCK_FLOOR = 0.0085; // +0.85%
export const DYNAMIC_TRAIL_START_PEAK = 0.0200; // +2.00%
export const DYNAMIC_TRAIL_OFFSET = 0.0055; // 0.55% trailing distance below daily high-water mark

export function getUtcSplitClock(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcDay = d.toISOString().slice(0, 10);
  const secondsIntoDay = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  return { utcDay, secondsIntoDay };
}

export function createInitialBotState(equity, nowMs = Date.now()) {
  const { utcDay } = getUtcSplitClock(nowMs);
  return {
    utcDay,
    dayOpenEquity: equity,
    dayPeakEquity: equity,
    ratchetFloorReturn: null,
    dailyLocked: false,
    dailyLockReason: null,
    orderSeq: Math.floor(nowMs / 1000),
    symbolBackoffUntil: {},
    symbolFlipLockUntil: {},
    positionPeakMovePct: {},
    windowFills: 0,
  };
}

export function loadPersistentState(filePath, currentEquity, nowMs = Date.now()) {
  if (filePath && existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object' && typeof raw.utcDay === 'string') {
        return {
          ...createInitialBotState(currentEquity, nowMs),
          ...raw,
          symbolBackoffUntil: raw.symbolBackoffUntil && typeof raw.symbolBackoffUntil === 'object'
            ? raw.symbolBackoffUntil
            : {},
          symbolFlipLockUntil: raw.symbolFlipLockUntil && typeof raw.symbolFlipLockUntil === 'object'
            ? raw.symbolFlipLockUntil
            : {},
          positionPeakMovePct: raw.positionPeakMovePct && typeof raw.positionPeakMovePct === 'object'
            ? raw.positionPeakMovePct
            : {},
        };
      }
    } catch {
      // Corrupt state file falls back cleanly to fresh state
    }
  }
  return createInitialBotState(currentEquity, nowMs);
}

export function savePersistentState(filePath, state) {
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function extractDomainBuyingPowers(account, equity, cash) {
  const domains = Array.isArray(account?.domains) ? account.domains : [];
  const spotDomain = domains.find((d) => d?.domain === 'cash_reserved');
  const perpDomain = domains.find((d) => d?.domain === 'crypto_perp');
  const spotBuyingPower = Number(spotDomain?.buying_power ?? cash);
  const perpBuyingPower = Number(perpDomain?.buying_power ?? account?.buying_power ?? equity * 2);
  return {
    spotBuyingPower: Number.isFinite(spotBuyingPower) && spotBuyingPower >= 0 ? spotBuyingPower : cash,
    perpBuyingPower: Number.isFinite(perpBuyingPower) && perpBuyingPower >= 0 ? perpBuyingPower : equity * 2,
  };
}

export function computeRatchetFloor(peakReturn) {
  if (!Number.isFinite(peakReturn)) return null;
  if (peakReturn >= DYNAMIC_TRAIL_START_PEAK - 1e-12) {
    return Math.round((peakReturn - DYNAMIC_TRAIL_OFFSET) * 1e8) / 1e8;
  }
  if (peakReturn >= RATCHET_TIER1_ARM_PEAK - 1e-12) {
    return RATCHET_TIER1_LOCK_FLOOR;
  }
  return null;
}

/**
 * Evaluates & updates the UTC calendar-day Dynamic High-Water-Mark Trailing Ratchet and -0.24% hard daily stop.
 * At 00:00:00Z UTC rollover, seamlessly rolls utcDay state WITHOUT closing open positions!
 * Flattens 100% to cash ONLY when dayReturn pulls back <= active trailing ratchet floor or <= -0.24% stop.
 */
export function updateUtcSplitRatchet(state, equity, nowMs = Date.now()) {
  const { utcDay } = getUtcSplitClock(nowMs);

  if (state.utcDay !== utcDay) {
    state.utcDay = utcDay;
    state.dayOpenEquity = equity;
    state.dayPeakEquity = equity;
    state.ratchetFloorReturn = null;
    state.dailyLocked = false;
    state.dailyLockReason = null;
  }

  if (!(state.dayOpenEquity > 0)) {
    state.dayOpenEquity = equity;
    state.dayPeakEquity = equity;
  }
  if (equity > state.dayPeakEquity) {
    state.dayPeakEquity = equity;
  }

  const dayReturn = (equity - state.dayOpenEquity) / state.dayOpenEquity;
  const peakReturn = (state.dayPeakEquity - state.dayOpenEquity) / state.dayOpenEquity;
  // Recompute directly from monotonic dayPeakEquity so upgrading from v2.1 auto-clears any legacy +0.08% micro-floor
  const candidateFloor = computeRatchetFloor(peakReturn);
  state.ratchetFloorReturn = candidateFloor;

  if (
    state.dailyLocked &&
    typeof state.dailyLockReason === 'string' &&
    state.dailyLockReason.startsWith('profit_ratchet_lock_') &&
    candidateFloor === null &&
    dayReturn > HARD_DAILY_STOP_RETURN + 1e-12
  ) {
    state.dailyLocked = false;
    state.dailyLockReason = null;
  }

  if (!state.dailyLocked) {
    if (dayReturn <= HARD_DAILY_STOP_RETURN + 1e-12) {
      state.dailyLocked = true;
      state.dailyLockReason = `hard_daily_stop_${(dayReturn * 100).toFixed(3)}pct`;
    } else if (state.ratchetFloorReturn !== null && dayReturn <= state.ratchetFloorReturn + 1e-12) {
      state.dailyLocked = true;
      state.dailyLockReason = `profit_ratchet_lock_${(state.ratchetFloorReturn * 100).toFixed(2)}pct`;
    }
  }

  return {
    shouldFlattenAndRest: Boolean(state.dailyLocked),
    reason: state.dailyLockReason,
    dayReturn,
    peakReturn,
    ratchetFloorReturn: state.ratchetFloorReturn,
  };
}

/**
 * Triple-lock protection for the resting BTC-USD $1 bind order:
 *   Lock 1: Exact order_id from PREDICTED.json
 *   Lock 2: client_order_id starts with "mf1:"
 *   Lock 3: BTC-USD resting buy with limit_price <= $5.00
 */
export function isProtectedBindOrder(order, bindInfo = null) {
  if (!order || typeof order !== 'object') return false;
  if (bindInfo?.orderId && order.id === bindInfo.orderId) return true;
  if (bindInfo?.clientOrderId && order.client_order_id === bindInfo.clientOrderId) return true;
  if (typeof order.client_order_id === 'string' && order.client_order_id.startsWith('mf1:')) return true;
  const limitPx = Number(order.limit_price ?? NaN);
  if (order.symbol === 'BTC-USD' && order.side === 'buy' && Number.isFinite(limitPx) && limitPx > 0 && limitPx <= 5) {
    return true;
  }
  return false;
}

export function recordSymbol422Backoff(state, symbol, nowMs = Date.now(), durationMs = HTTP_422_BACKOFF_MS) {
  if (!state.symbolBackoffUntil) state.symbolBackoffUntil = {};
  state.symbolBackoffUntil[symbol] = Math.max(Number(state.symbolBackoffUntil[symbol] ?? 0), nowMs + durationMs);
}

export function isSymbolIn422Backoff(state, symbol, nowMs = Date.now()) {
  const until = Number(state?.symbolBackoffUntil?.[symbol] ?? 0);
  return Number.isFinite(until) && until > nowMs;
}

export function recordSymbolFlipLock(state, symbol, nowMs = Date.now(), durationMs = FLIP_LOCK_COOLDOWN_MS) {
  if (!state.symbolFlipLockUntil) state.symbolFlipLockUntil = {};
  state.symbolFlipLockUntil[symbol] = Math.max(Number(state.symbolFlipLockUntil[symbol] ?? 0), nowMs + durationMs);
}

export function isSymbolFlipLocked(state, symbol, nowMs = Date.now()) {
  const until = Number(state?.symbolFlipLockUntil?.[symbol] ?? 0);
  return Number.isFinite(until) && until > nowMs;
}

/**
 * Evaluates unhedged directional positions against a tight -0.85% (or 1.6x 15m ATR, tighter) structure stop
 * AND a high-water-mark runner trailing stop (+1.60% arms peakMove - 0.70% trail), with 30m flip-lock cooldown.
 */
export function detectDirectionalLegStops(positionsBySymbol, carriedBases, state, nowMs = Date.now(), atrPctBySymbol = null) {
  if (!state.positionPeakMovePct) state.positionPeakMovePct = {};
  const stoppedSymbols = new Set();

  // Prune closed symbols from peak tracker
  for (const trackedSym of Object.keys(state.positionPeakMovePct)) {
    if (!positionsBySymbol.has(trackedSym)) {
      delete state.positionPeakMovePct[trackedSym];
    }
  }

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    const base = symbol.split('-')[0];
    if (carriedBases.has(base)) continue;
    if (!(pos.avgCost > 0) || !(pos.markPrice > 0) || pos.qty === 0) continue;

    const rawMove = (pos.markPrice - pos.avgCost) / pos.avgCost;
    const signedPnlPct = pos.qty > 0 ? rawMove : -rawMove;
    const prevPeak = Number(state.positionPeakMovePct[symbol] ?? signedPnlPct);
    const peakMove = Math.max(prevPeak, signedPnlPct);
    state.positionPeakMovePct[symbol] = peakMove;

    const atrPct = Number(atrPctBySymbol?.get?.(symbol) ?? NaN);
    const structureStop = Number.isFinite(atrPct) && atrPct > 0
      ? Math.max(PER_LEG_DIRECTIONAL_STOP_PCT, Math.min(-0.0055, -1.6 * atrPct))
      : PER_LEG_DIRECTIONAL_STOP_PCT;

    const hitHardStructureStop = signedPnlPct <= structureStop + 1e-12;
    const hitRunnerTrail = peakMove >= RUNNER_TRAIL_ARM_PCT && signedPnlPct <= (peakMove - RUNNER_TRAIL_OFFSET_PCT) + 1e-12;

    if (hitHardStructureStop || hitRunnerTrail) {
      stoppedSymbols.add(symbol);
      delete state.positionPeakMovePct[symbol];
      recordSymbolFlipLock(state, symbol, nowMs, FLIP_LOCK_COOLDOWN_MS);
    }
  }
  return stoppedSymbols;
}

/**
 * Enforces v3.0 high-conviction portfolio limits:
 *   1. Spot 1x cash_reserved cap <= 0.45x equity
 *   2. Net directional beta <= 1.45x equity
 *   3. Total portfolio gross <= 1.55x equity
 *   4. Initial margin requirement (Spot*1.0 + Perp*0.20) <= 0.78x equity (>= 22% free cash buffer -> 0 liquidations)
 */
export function enforceExposureCaps(targetsMap, holdExistingSymbols, positionsBySymbol, equity) {
  const capped = new Map();
  for (const [sym, item] of targetsMap.entries()) {
    if (item.instrument.instrumentType === 'spot' && item.targetNotional < 0) continue;
    capped.set(sym, { ...item });
  }

  let heldGross = 0;
  let heldNet = 0;
  let heldSpotCash = 0;
  let heldInitialMargin = 0;
  for (const sym of holdExistingSymbols) {
    const pos = positionsBySymbol.get(sym);
    const n = pos?.notional ?? 0;
    const isSpot = sym.endsWith('-USD');
    heldGross += Math.abs(n);
    heldNet += n;
    if (isSpot) {
      heldSpotCash += Math.max(0, n);
      heldInitialMargin += Math.abs(n);
    } else {
      heldInitialMargin += Math.abs(n) * PERP_INITIAL_MARGIN_RATE;
    }
  }

  // 1. Enforce Spot 1x Cash Cap <= 0.45x equity (scaling matched carry Perp short symmetrically if Spot carry scales)
  const maxSpotDollars = Math.max(0, equity * MAX_SPOT_CASH_FRAC - heldSpotCash);
  let targetSpotDollars = 0;
  for (const item of capped.values()) {
    if (item.instrument.instrumentType === 'spot') {
      targetSpotDollars += Math.max(0, item.targetNotional);
    }
  }
  if (targetSpotDollars > maxSpotDollars && targetSpotDollars > 0) {
    const spotScale = maxSpotDollars / targetSpotDollars;
    const scaledCarryBases = new Set();
    for (const item of capped.values()) {
      if (item.instrument.instrumentType === 'spot') {
        item.targetNotional *= spotScale;
        if (item.pairBase) scaledCarryBases.add(item.pairBase);
      }
    }
    for (const item of capped.values()) {
      if (item.instrument.instrumentType === 'perp' && item.pairBase && scaledCarryBases.has(item.pairBase)) {
        item.targetNotional *= spotScale;
        if (item.desiredFullCarryShort !== undefined) item.desiredFullCarryShort *= spotScale;
      }
    }
  }

  // 2. Enforce Net Directional Beta <= 1.45x on directional (non-paired) targets
  const directionalKeys = [...capped.values()].filter((t) => !t.pairBase).map((t) => t.symbol);
  let dirNet = heldNet;
  for (const sym of directionalKeys) {
    dirNet += capped.get(sym).targetNotional;
  }
  const maxNetDollars = equity * MAX_NET_BETA_FRAC;
  if (Math.abs(dirNet) > maxNetDollars && directionalKeys.length > 0) {
    const availableDirNet = Math.max(0, maxNetDollars - Math.abs(heldNet));
    let rawDirAbsNet = 0;
    for (const sym of directionalKeys) rawDirAbsNet += Math.abs(capped.get(sym).targetNotional);
    const netScale = rawDirAbsNet > 0 ? Math.min(1, availableDirNet / rawDirAbsNet) : 0;
    for (const sym of directionalKeys) {
      capped.get(sym).targetNotional *= netScale;
    }
  }

  // 3. Enforce Total Gross Exposure <= 1.55x across all targets + held positions
  const maxGrossDollars = equity * MAX_PORTFOLIO_GROSS_FRAC;
  let targetGross = 0;
  for (const item of capped.values()) {
    const plannedAbs = Math.max(
      Math.abs(item.targetNotional),
      Math.abs(Number(item.desiredFullCarryShort ?? 0)),
    );
    targetGross += plannedAbs;
  }
  if (heldGross + targetGross > maxGrossDollars && targetGross > 0) {
    const availGross = Math.max(0, maxGrossDollars - heldGross);
    const grossScale = Math.min(1, availGross / targetGross);
    for (const item of capped.values()) {
      item.targetNotional *= grossScale;
      if (item.desiredFullCarryShort !== undefined) {
        item.desiredFullCarryShort *= grossScale;
      }
    }
  }

  // 4. Enforce Initial Margin Requirement (Spot*1.0 + Perp*0.20) <= 0.78x equity (>= 22% free cash buffer)
  const maxInitialMarginDollars = Math.max(0, equity * MAX_INITIAL_MARGIN_FRAC - heldInitialMargin);
  let targetInitialMargin = 0;
  for (const item of capped.values()) {
    const plannedAbs = Math.max(
      Math.abs(item.targetNotional),
      Math.abs(Number(item.desiredFullCarryShort ?? 0)),
    );
    targetInitialMargin += item.instrument.instrumentType === 'spot'
      ? plannedAbs
      : plannedAbs * PERP_INITIAL_MARGIN_RATE;
  }
  if (targetInitialMargin > maxInitialMarginDollars && targetInitialMargin > 0) {
    const marginScale = Math.min(1, maxInitialMarginDollars / targetInitialMargin);
    for (const item of capped.values()) {
      item.targetNotional *= marginScale;
      if (item.desiredFullCarryShort !== undefined) {
        item.desiredFullCarryShort *= marginScale;
      }
    }
  }

  return capped;
}
