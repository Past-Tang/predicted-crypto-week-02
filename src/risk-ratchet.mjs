// MPPM(gamma=10) Dynamic High-Water-Mark Trailing Ratchet (Seamless 00:00Z Rollover), -0.24% Hard Daily Stop,
// Portfolio Gross (<= 55%) & Net Beta (<= 28%) Enforcer, 90s HTTP 422 Cooldown,
// 30m Anti-Whipsaw Directional Flip-Lock, and Triple-Lock Protection for the mf1: BTC-USD $1 Bind Order.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_PORTFOLIO_GROSS_FRAC = 0.55; // >= 45% free USD margin/cash buffer -> zero liquidation risk
export const MAX_NET_BETA_FRAC = 0.28; // |long - short| <= 28% equity
export const MAX_ORDER_SLICE_USD = 2_200; // <= $2,200 cap per order slice to clear Spot 1m volume_cap
export const MIN_RETRY_SLICE_USD = 250; // minimum notional ($250) for volume_cap max_qty * 0.88 retry
export const REBALANCE_DEADBAND_FRAC = 0.06; // 6% anti-whipsaw rebalance deadband
export const CARRY_HEDGE_DEADBAND_USD = 250; // $250 tight 1:1 delta-matching threshold for Perp carry hedge
export const HARD_DAILY_STOP_RETURN = -0.0024; // -0.24% hard daily split stop
export const PER_LEG_DIRECTIONAL_STOP_PCT = -0.0135; // -1.35% single directional leg adverse stop
export const HTTP_422_BACKOFF_MS = 90 * 1000; // 90-second per-symbol cooldown (never 10m!)
export const FLIP_LOCK_COOLDOWN_MS = 30 * 60 * 1000; // 30-minute anti-whipsaw cooldown after closing directional leg

// Dynamic High-Water-Mark Asymmetric Trailing Ratchet (v2.1):
//   1. Once dayPeakReturn >= +0.18%, arm initial floor +0.08% (only flatten if dayReturn pulls back <= +0.08%).
//   2. Once dayPeakReturn >= +0.35%, trail dynamic lock floor continuously at dayPeakReturn - 0.14%
//      (e.g. +0.50% -> +0.36%, +1.00% -> +0.86%, +1.80% -> +1.66% — uncapped breakout upside!).
export const RATCHET_TIER1_ARM_PEAK = 0.0018; // +0.18%
export const RATCHET_TIER1_LOCK_FLOOR = 0.0008; // +0.08%
export const DYNAMIC_TRAIL_START_PEAK = 0.0035; // +0.35%
export const DYNAMIC_TRAIL_OFFSET = 0.0014; // 0.14% trailing distance below high-water mark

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
  const candidateFloor = computeRatchetFloor(peakReturn);
  if (candidateFloor !== null && (state.ratchetFloorReturn === null || candidateFloor > state.ratchetFloorReturn)) {
    state.ratchetFloorReturn = candidateFloor;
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
 * Evaluates unhedged directional positions against a -1.35% adverse mark stop so no single
 * Sleeve B trade can erode the -0.25% UTC daily split budget. Delta-neutral carry pairs are exempt.
 */
export function detectDirectionalLegStops(positionsBySymbol, carriedBases, state, nowMs = Date.now()) {
  const stoppedSymbols = new Set();
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    const base = symbol.split('-')[0];
    if (carriedBases.has(base)) continue;
    if (!(pos.avgCost > 0) || !(pos.markPrice > 0) || pos.qty === 0) continue;
    const rawMove = (pos.markPrice - pos.avgCost) / pos.avgCost;
    const signedPnlPct = pos.qty > 0 ? rawMove : -rawMove;
    if (signedPnlPct <= PER_LEG_DIRECTIONAL_STOP_PCT) {
      stoppedSymbols.add(symbol);
      recordSymbolFlipLock(state, symbol, nowMs, FLIP_LOCK_COOLDOWN_MS);
    }
  }
  return stoppedSymbols;
}

/**
 * Enforces portfolio-wide net beta (<= 0.22x) and total gross exposure (<= 0.65x),
 * scaling paired carry legs symmetrically so net delta stays ~0.
 */
export function enforceExposureCaps(targetsMap, holdExistingSymbols, positionsBySymbol, equity) {
  const capped = new Map();
  for (const [sym, item] of targetsMap.entries()) {
    // Spot coins cannot be shorted
    if (item.instrument.instrumentType === 'spot' && item.targetNotional < 0) continue;
    capped.set(sym, { ...item });
  }

  let heldGross = 0;
  let heldNet = 0;
  for (const sym of holdExistingSymbols) {
    const n = positionsBySymbol.get(sym)?.notional ?? 0;
    heldGross += Math.abs(n);
    heldNet += n;
  }

  // 1. Enforce Net Directional Beta <= 0.22x on directional (non-paired) targets first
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

  // 2. Enforce Total Gross Exposure <= 0.55x across all targets + held positions
  // Reserve full paired carry gross (desiredFullCarryShort) from slice 1 so multi-slice carry never overshoots 55%.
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

  return capped;
}
