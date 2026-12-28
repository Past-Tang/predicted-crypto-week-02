// MPPM(gamma=10) UTC Split Profit-Lock Ratchet, -0.28% Hard Daily Drawdown Shield,
// Portfolio Gross (<= 65%) & Net Beta (<= 22%) Enforcer, 10m HTTP 422 Backoff,
// and Triple-Lock Protection for the mf1: BTC-USD $1 Resting Bind Order.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_PORTFOLIO_GROSS_FRAC = 0.65; // >= 35% free USD margin/cash buffer -> zero liquidation risk
export const MAX_NET_BETA_FRAC = 0.22; // |long - short| <= 22% equity
export const MAX_SINGLE_ORDER_FRAC = 0.10; // <= 10% equity per single order (venue cap is 25%)
export const MIN_REBALANCE_NOTIONAL_FRAC = 0.009; // 0.9% deadband ($900 on $100k)
export const HARD_DAILY_STOP_RETURN = -0.0028; // -0.28% hard daily split stop
export const PER_LEG_DIRECTIONAL_STOP_PCT = -0.0135; // -1.35% single directional leg adverse stop
export const HTTP_422_BACKOFF_MS = 10 * 60 * 1000; // 10-minute per-symbol HTTP 422 backoff
export const STOP_COOLDOWN_MS = 25 * 60 * 1000; // 25-minute cooldown after directional leg stop
export const UTC_NEW_DAY_GRACE_SEC = 5; // rest flat until 00:00:05Z next UTC day

// 4-Tier Profit-Lock Ratchet (peakReturn -> lockedFloorReturn)
export const PROFIT_RATCHET_TIERS = [
  { peak: 0.0125, lock: 0.0090 }, // +1.25% -> lock +0.90%
  { peak: 0.0070, lock: 0.0048 }, // +0.70% -> lock +0.48%
  { peak: 0.0035, lock: 0.0022 }, // +0.35% -> lock +0.22%
  { peak: 0.0015, lock: 0.0007 }, // +0.15% -> lock +0.07%
];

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
  for (const tier of PROFIT_RATCHET_TIERS) {
    if (peakReturn >= tier.peak - 1e-12) {
      return tier.lock;
    }
  }
  return null;
}

/**
 * Evaluates & updates the UTC calendar-day split profit-lock ratchet and -0.28% hard daily stop.
 * Rests flat until 00:00:05Z next UTC day once triggered.
 */
export function updateUtcSplitRatchet(state, equity, nowMs = Date.now()) {
  const { utcDay, secondsIntoDay } = getUtcSplitClock(nowMs);

  if (state.utcDay !== utcDay) {
    if (secondsIntoDay < UTC_NEW_DAY_GRACE_SEC) {
      return {
        shouldFlattenAndRest: true,
        reason: 'awaiting_00:00:05Z_utc_split_boundary',
        dayReturn: 0,
        peakReturn: 0,
        ratchetFloorReturn: state.ratchetFloorReturn,
      };
    }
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

/**
 * Evaluates unhedged directional positions against a -1.35% adverse mark stop so no single
 * Sleeve B trade can erode the -0.28% UTC daily split budget. Delta-neutral carry pairs are exempt.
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
      recordSymbol422Backoff(state, symbol, nowMs, STOP_COOLDOWN_MS);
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

  // 2. Enforce Total Gross Exposure <= 0.65x across all targets + held positions
  const maxGrossDollars = equity * MAX_PORTFOLIO_GROSS_FRAC;
  let targetGross = 0;
  for (const item of capped.values()) {
    targetGross += Math.abs(item.targetNotional);
  }
  if (heldGross + targetGross > maxGrossDollars && targetGross > 0) {
    const availGross = Math.max(0, maxGrossDollars - heldGross);
    const grossScale = Math.min(1, availGross / targetGross);
    for (const item of capped.values()) {
      item.targetNotional *= grossScale;
    }
  }

  return capped;
}
