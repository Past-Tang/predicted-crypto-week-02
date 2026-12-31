// Helios Spot-Perp Quant v4.0 Risk, Continuous Profit Trail & Two-Wave Banked-Floor State Machine:
//   - Continuous Wave Profit Trail: +1.20%..+2.40% -> 0.40% + 0.75*(h - 1.20%); >= +2.40% -> h - 1.10% (uncapped!).
//   - Two-Wave Banked-Floor Lifecycle: READY -> ACTIVE -> FLATTENING -> COOLDOWN -> READY / REST.
//     Wave 1 banks only on confirmed flat cash (positions == 0, non-bind open orders == 0 across 2 snapshots),
//     raising durable floor F_new = max(F, 0, 0.70*a, a - 0.50%), and sizing Wave 2 after >= 15m cooldown +
//     new closed 15m bar strictly to W_2 = min(0.35%, 0.50*(a - F_new), a - F_new - 0.10%) (<= 0.75x gross).
//   - Stressed-Stop Portfolio Loss Budget + Pre-Split (5m) & Pre-Contest-Close (2027-01-04T21:45Z) Flatten Guards.
//   - Preserves any existing 2026-12-31 split lock on migration without reopening mid-split!

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { ASSUMED_TAKER_FEE_BPS, estimateBookExecution } from './instruments.mjs';

export const WAVE1_MAX_GROSS_FRAC = 1.85;
export const WAVE1_MAX_NET_BETA_FRAC = 1.25;
export const WAVE1_MAX_BASE_FRAC = 0.55;
export const WAVE2_MAX_GROSS_FRAC = 0.75;
export const WAVE2_MAX_NET_BETA_FRAC = 0.65;
export const WAVE2_MAX_BASE_FRAC = 0.30;

export const MAX_PORTFOLIO_GROSS_FRAC = WAVE1_MAX_GROSS_FRAC;
export const MAX_NET_BETA_FRAC = WAVE1_MAX_NET_BETA_FRAC;
export const MAX_BTC_ETH_BUCKET_FRAC = 0.80; // signed BTC+ETH bucket without opposite-side credit
export const MAX_SPOT_CASH_FRAC = 0.25; // <= 0.25x Spot cash_reserved
export const MAX_INITIAL_MARGIN_FRAC = 0.62; // Spot*1.0 + Perp*0.20 <= 0.62x equity
export const PERP_INITIAL_MARGIN_RATE = 0.20;
export const MAX_CHILD_EQUITY_FRAC = 0.24; // <= 24% current equity per child (< 25% venue cap)

export const MAX_PERP_ORDER_SLICE_USD = 20_000;
export const MAX_SPOT_ORDER_SLICE_USD = 8_000;
export const MAX_ORDER_SLICE_USD = MAX_SPOT_ORDER_SLICE_USD;
export const MIN_RETRY_SLICE_USD = 250;
export const REBALANCE_DEADBAND_FRAC = 0.07;
export const CARRY_HEDGE_DEADBAND_USD = 250;

export const INITIAL_DURABLE_FLOOR = -0.0085; // F = -0.85%
export const EXECUTION_RESERVE_RETURN = 0.0010; // R = 0.10% (10 bps)
export const WAVE1_RISK_BUDGET = 0.0065; // W_1 = 0.65%
export const HARD_SPLIT_LATCH_RETURN = -0.0090; // -0.90% terminal split latch
export const WAVE2_MIN_BANKED_RETURN = 0.0050; // a >= +0.50% required to consider Wave 2
export const WAVE2_MIN_CUSHION_RETURN = 0.0020; // a - F_new >= +0.20%
export const WAVE2_MAX_RISK_BUDGET = 0.0035; // W_2 <= 0.35%
export const WAVE2_COOLDOWN_MS = 15 * 60 * 1000; // 15-minute cooldown after confirmed flat

export const TRAIL_ARM_PEAK_RETURN = 0.0120; // h >= +1.20%
export const TRAIL_MIN_EXCURSION = 0.0040; // h - a >= +0.40%
export const TRAIL_HIGH_SLOPE_KINK = 0.0240; // +2.40% continuous transition point
export const TRAIL_HIGH_OFFSET = 0.0110; // h - 1.10% for h >= +2.40%

export const RUNNER_TRAIL_ARM_PCT = 0.0220; // +2.20% favorable move arms per-leg runner trail
export const STOP_STRESS_BUFFER_PCT = 0.0010; // 10 bps stressed stop slippage
export const HTTP_422_BACKOFF_MS = 90 * 1000; // 90s symbol cooldown
export const FLIP_LOCK_COOLDOWN_MS = 20 * 60 * 1000; // 20m same-base cooldown starting after confirmed flat

export const SPLIT_WAVE1_ENTRY_CUTOFF_SEC = 30 * 60; // block Wave-1 opens in last 30m of UTC split
export const SPLIT_WAVE2_ENTRY_CUTOFF_SEC = 90 * 60; // block Wave-2 opens in last 90m of UTC split
export const SPLIT_FLATTEN_CUTOFF_SEC = 5 * 60; // flatten 5m before UTC split boundary
export const CONTEST_CLOSE_FLATTEN_UTC_MS = Date.parse('2027-01-04T21:45:00Z'); // 9m before 21:54Z race close

export function getUtcSplitClock(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const utcDay = d.toISOString().slice(0, 10);
  const secondsIntoDay = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  const secondsRemainingInDay = Math.max(0, 86_400 - secondsIntoDay);
  return { utcDay, secondsIntoDay, secondsRemainingInDay };
}

export function createInitialBotState(equity, nowMs = Date.now()) {
  const { utcDay } = getUtcSplitClock(nowMs);
  return {
    schemaVersion: 4,
    utcDay,
    dayOpenEquity: equity,
    dayPeakEquity: equity,
    waveIndex: 1,
    wavePhase: 'READY', // READY | ACTIVE | FLATTENING | COOLDOWN | REST
    waveEntryReturn: 0,
    wavePeakReturn: 0,
    waveRiskBudget: WAVE1_RISK_BUDGET,
    durableFloorReturn: INITIAL_DURABLE_FLOOR,
    ratchetFloorReturn: null,
    operatingStopReturn: -WAVE1_RISK_BUDGET,
    consecutiveFlatSnapshots: 0,
    flatConfirmedAtMs: null,
    cooldownUntilMs: null,
    dailyLocked: false,
    dailyLockReason: null,
    stateCorruptAlert: false,
    orderSeq: Math.floor(nowMs / 1000),
    symbolBackoffUntil: {},
    symbolFlipLockUntil: {},
    pendingCloseCooldownSymbols: {},
    positionStops: {},
    pendingOrders: {},
    seenFillIds: [],
    distinctWindowFills: 0,
    windowFills: 0,
  };
}

export function loadPersistentState(filePath, currentEquity, nowMs = Date.now()) {
  const base = createInitialBotState(currentEquity, nowMs);
  if (!filePath || !existsSync(filePath)) return base;

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.utcDay !== 'string') {
      throw new Error('Malformed state root');
    }
    const openEq = Number(raw.dayOpenEquity);
    const peakEq = Number(raw.dayPeakEquity);
    if (!(openEq > 0) || !(peakEq > 0)) {
      throw new Error('Non-positive persisted equity baseline');
    }
    const migratedPhase = raw.wavePhase
      ? String(raw.wavePhase)
      : (raw.dailyLocked ? 'REST' : 'READY');
    const migratedPeakReturn = (Math.max(openEq, peakEq) - openEq) / openEq;

    return {
      ...base,
      ...raw,
      schemaVersion: 4,
      dayOpenEquity: openEq,
      dayPeakEquity: Math.max(openEq, peakEq),
      wavePeakReturn: Number.isFinite(Number(raw.wavePeakReturn))
        ? Number(raw.wavePeakReturn)
        : migratedPeakReturn,
      wavePhase: migratedPhase,
      dailyLocked: Boolean(raw.dailyLocked || migratedPhase === 'REST'),
      durableFloorReturn: Number.isFinite(Number(raw.durableFloorReturn))
        ? Number(raw.durableFloorReturn)
        : (raw.dailyLocked && Number.isFinite(Number(raw.ratchetFloorReturn))
            ? Number(raw.ratchetFloorReturn)
            : INITIAL_DURABLE_FLOOR),
      waveRiskBudget: Number.isFinite(Number(raw.waveRiskBudget)) && Number(raw.waveRiskBudget) > 0
        ? Number(raw.waveRiskBudget)
        : WAVE1_RISK_BUDGET,
      symbolBackoffUntil: raw.symbolBackoffUntil && typeof raw.symbolBackoffUntil === 'object' ? raw.symbolBackoffUntil : {},
      symbolFlipLockUntil: raw.symbolFlipLockUntil && typeof raw.symbolFlipLockUntil === 'object' ? raw.symbolFlipLockUntil : {},
      pendingCloseCooldownSymbols: raw.pendingCloseCooldownSymbols && typeof raw.pendingCloseCooldownSymbols === 'object'
        ? raw.pendingCloseCooldownSymbols
        : {},
      positionStops: raw.positionStops && typeof raw.positionStops === 'object' ? raw.positionStops : {},
      pendingOrders: raw.pendingOrders && typeof raw.pendingOrders === 'object' ? raw.pendingOrders : {},
      seenFillIds: Array.isArray(raw.seenFillIds) ? raw.seenFillIds.slice(-1000) : [],
      distinctWindowFills: Math.max(Number(raw.distinctWindowFills) || 0, Number(raw.windowFills) || 0),
    };
  } catch {
    // Freeze opens conservatively if an existing state file is corrupt instead of silently dropping a lock!
    return {
      ...base,
      wavePhase: 'FLATTENING',
      stateCorruptAlert: true,
      dailyLockReason: 'corrupt_state_file_protective_freeze',
    };
  }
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
  const hasExplicitDomains = domains.length > 0;
  const spotBp = Number(spotDomain?.buying_power ?? (hasExplicitDomains ? NaN : cash));
  const perpBp = Number(perpDomain?.buying_power ?? account?.buying_power ?? NaN);
  const domainsValid = Number.isFinite(spotBp) && spotBp >= 0 && Number.isFinite(perpBp) && perpBp >= 0;
  return {
    spotBuyingPower: domainsValid ? spotBp : 0,
    perpBuyingPower: domainsValid ? perpBp : 0,
    domainsValid,
  };
}

/**
 * Estimates conservative executable post-close equity E_exit from close-side L2 depth,
 * signed quantity * multiplier, and incremental taker exit fees.
 */
export function estimateExecutableExitEquity(venueEquity, positionsBySymbol, assetByBase) {
  let adjustment = 0;
  let depthUncertain = false;

  for (const pos of positionsBySymbol.values()) {
    if (!(Math.abs(pos.qty) > 0)) continue;
    const base = pos.symbol.split('-')[0];
    const asset = assetByBase?.get?.(base) ?? null;
    const isSpot = pos.instrumentType === 'spot' || pos.symbol.endsWith('-USD');
    const mult = Number(pos.multiplier ?? 1) || 1;
    const absQty = Math.abs(pos.qty);

    let closePx = 0;
    if (isSpot) {
      const q = asset?.spotQuote;
      if (q && q.bid > 0 && q.ask >= q.bid) {
        const touchPx = pos.qty > 0 ? q.bid : q.ask;
        const touchSz = pos.qty > 0 ? (q.bidSize ?? 0) : (q.askSize ?? 0);
        closePx = touchPx;
        if (touchSz > 0 && absQty > touchSz * 2) depthUncertain = true;
      } else {
        closePx = pos.markPrice;
        depthUncertain = true;
      }
    } else {
      const l2 = asset?.perpCtx?.l2Book;
      const levels = pos.qty > 0 ? l2?.bids : l2?.asks;
      const fallbackPx = pos.qty > 0 ? (asset?.perpCtx?.bid || pos.markPrice) : (asset?.perpCtx?.ask || pos.markPrice);
      const bookEst = estimateBookExecution(levels, absQty, fallbackPx);
      closePx = bookEst.vwap;
      if (!bookEst.fullDepthAvailable || !(closePx > 0)) depthUncertain = true;
    }

    if (!(closePx > 0)) {
      depthUncertain = true;
      continue;
    }
    const executableValue = pos.qty * closePx * mult;
    const venueValue = Number.isFinite(pos.venueMarketValue) ? pos.venueMarketValue : pos.notional;
    const exitFeeDollars = Math.abs(executableValue) * (ASSUMED_TAKER_FEE_BPS / 10_000);
    adjustment += (executableValue - venueValue) - exitFeeDollars;
  }

  return {
    executableEquity: venueEquity + adjustment,
    depthUncertain,
  };
}

/**
 * Continuous active-wave profit floor P(h):
 *   - Unarmed below +1.20% peak OR when wave excursion (h - a) < +0.40%.
 *   - +1.20% <= h < +2.40%: 0.40% + 0.75 * (h - 1.20%)  (continuous +1.30% at +2.40%!)
 *   - h >= +2.40%: h - 1.10%  (+2.50% at +3.60%, +4.50% at +5.60% — uncapped!)
 */
export function computeRatchetFloor(peakReturn, waveEntryReturn = 0) {
  if (!Number.isFinite(peakReturn)) return null;
  if (peakReturn < TRAIL_ARM_PEAK_RETURN - 1e-12) return null;
  if (peakReturn - waveEntryReturn < TRAIL_MIN_EXCURSION - 1e-12) return null;

  if (peakReturn < TRAIL_HIGH_SLOPE_KINK - 1e-12) {
    const floor = 0.0040 + 0.75 * (peakReturn - 0.0120);
    return Math.round(floor * 1e8) / 1e8;
  }
  return Math.round((peakReturn - TRAIL_HIGH_OFFSET) * 1e8) / 1e8;
}

export function computeMppmGamma10(splitReturns, rfReturns = null, periodsPerYear = 365) {
  if (!Array.isArray(splitReturns) || splitReturns.length === 0) return -100;
  const gamma = 10;
  let sumG = 0;
  for (let i = 0; i < splitReturns.length; i += 1) {
    const r = Number(splitReturns[i]);
    const rf = Array.isArray(rfReturns) ? Number(rfReturns[i] ?? 0) : 0;
    if (!Number.isFinite(r) || 1 + r <= 0 || 1 + rf <= 0) return -100;
    sumG += ((1 + r) / (1 + rf)) ** (1 - gamma);
  }
  const meanG = sumG / splitReturns.length;
  if (!(meanG > 0)) return -100;
  return (periodsPerYear / (1 - gamma)) * Math.log(meanG);
}

export function computeWave2Parameters(confirmedFlatReturn, prevDurableFloor = INITIAL_DURABLE_FLOOR) {
  const fNew = Math.round(
    Math.max(prevDurableFloor, 0, 0.70 * confirmedFlatReturn, confirmedFlatReturn - 0.0050) * 1e8,
  ) / 1e8;
  const cushion = confirmedFlatReturn - fNew;
  const eligible = confirmedFlatReturn >= WAVE2_MIN_BANKED_RETURN - 1e-12 && cushion >= WAVE2_MIN_CUSHION_RETURN - 1e-12;
  const w2 = eligible
    ? Math.round(Math.min(WAVE2_MAX_RISK_BUDGET, 0.50 * cushion, cushion - EXECUTION_RESERVE_RETURN) * 1e8) / 1e8
    : 0;
  return {
    durableFloorReturn: fNew,
    waveRiskBudget: Math.max(0, w2),
    eligible: eligible && w2 > 0,
  };
}

/**
 * Updates the v4.0 Two-Wave Banked-Floor State Machine & Split/Contest-Close Guards.
 */
export function updateUtcSplitRatchet(state, equity, nowMs = Date.now(), execContext = {}) {
  const { utcDay, secondsRemainingInDay } = getUtcSplitClock(nowMs);
  const executableEquity = Number(execContext.executableEquity ?? equity);
  const depthUncertain = Boolean(execContext.depthUncertain);
  const hasExposure = Boolean(execContext.hasExposure);
  const hasWorkingNonBindOrders = Boolean(execContext.hasWorkingNonBindOrders);
  const isFlatAndTerminal = !hasExposure && !hasWorkingNonBindOrders;

  // 1. Pre-contest-close mandatory flatten (2027-01-04T21:45:00Z onwards)
  if (nowMs >= CONTEST_CLOSE_FLATTEN_UTC_MS) {
    state.wavePhase = 'REST';
    state.dailyLocked = true;
    state.dailyLockReason = 'contest_close_cash_flatten';
  }

  // 2. UTC midnight rollover (only reset baseline once new UTC day begins; preserve any unresolved flatten if exposed)
  if (state.utcDay !== utcDay && nowMs < CONTEST_CLOSE_FLATTEN_UTC_MS) {
    const rollBaseline = isFlatAndTerminal ? equity : executableEquity;
    state.utcDay = utcDay;
    state.dayOpenEquity = rollBaseline;
    state.dayPeakEquity = rollBaseline;
    state.waveIndex = 1;
    state.wavePhase = hasExposure ? 'ACTIVE' : 'READY';
    state.waveEntryReturn = 0;
    state.wavePeakReturn = 0;
    state.waveRiskBudget = WAVE1_RISK_BUDGET;
    state.durableFloorReturn = INITIAL_DURABLE_FLOOR;
    state.ratchetFloorReturn = null;
    state.operatingStopReturn = -WAVE1_RISK_BUDGET;
    state.consecutiveFlatSnapshots = isFlatAndTerminal ? 1 : 0;
    state.flatConfirmedAtMs = null;
    state.cooldownUntilMs = null;
    state.dailyLocked = false;
    state.dailyLockReason = null;
    state.stateCorruptAlert = false;
  }

  if (!(state.dayOpenEquity > 0)) {
    state.dayOpenEquity = equity;
    state.dayPeakEquity = equity;
  }

  if (isFlatAndTerminal) {
    state.consecutiveFlatSnapshots = (Number(state.consecutiveFlatSnapshots) || 0) + 1;
  } else {
    state.consecutiveFlatSnapshots = 0;
  }

  const venueDayReturn = (equity - state.dayOpenEquity) / state.dayOpenEquity;
  const execReturn = (executableEquity - state.dayOpenEquity) / state.dayOpenEquity;

  // Corrupt state alert stays frozen in FLATTENING until operator resolves
  if (state.stateCorruptAlert) {
    return {
      shouldFlattenAndRest: true,
      allowNewOpens: false,
      waveIndex: state.waveIndex,
      wavePhase: state.wavePhase,
      reason: state.dailyLockReason,
      dayReturn: execReturn,
      venueDayReturn,
      peakReturn: state.wavePeakReturn,
      ratchetFloorReturn: state.ratchetFloorReturn,
      durableFloorReturn: state.durableFloorReturn,
      operatingStopReturn: state.operatingStopReturn,
      remainingLossBudgetDollars: 0,
    };
  }

  // Track executable peak during active trading (never inflate peak from an uncertain book while exposed)
  if (!depthUncertain || isFlatAndTerminal) {
    if (executableEquity > state.dayPeakEquity) state.dayPeakEquity = executableEquity;
    if (execReturn > (Number(state.wavePeakReturn) || -Infinity)) {
      state.wavePeakReturn = execReturn;
    }
  }
  if (state.wavePhase === 'READY' && hasExposure) {
    state.wavePhase = 'ACTIVE';
  }

  const a = Number(state.waveEntryReturn) || 0;
  const W = Number(state.waveRiskBudget) || WAVE1_RISK_BUDGET;
  const F = Number(state.durableFloorReturn ?? INITIAL_DURABLE_FLOOR);
  const h = Number.isFinite(Number(state.wavePeakReturn)) ? Number(state.wavePeakReturn) : execReturn;
  const dayHighReturn = (state.dayPeakEquity - state.dayOpenEquity) / state.dayOpenEquity;
  const profitFloor = computeRatchetFloor(h, a);
  state.ratchetFloorReturn = profitFloor;

  const operatingStop = Math.round(
    Math.max(
      F + EXECUTION_RESERVE_RETURN,
      a - W,
      profitFloor !== null ? profitFloor + EXECUTION_RESERVE_RETURN : -Infinity,
    ) * 1e8,
  ) / 1e8;
  state.operatingStopReturn = operatingStop;

  // Pre-split 5-minute boundary flatten guard (23:55:00Z..23:59:59Z)
  if (secondsRemainingInDay <= SPLIT_FLATTEN_CUTOFF_SEC && state.wavePhase !== 'REST') {
    state.wavePhase = isFlatAndTerminal ? 'REST' : 'FLATTENING';
    state.dailyLocked = state.wavePhase === 'REST';
    state.dailyLockReason = 'pre_split_5m_cash_flatten';
  }

  // Hard split stop (-0.90%) or banked durable floor breach -> terminal REST latch
  if (state.wavePhase !== 'REST') {
    if (execReturn <= HARD_SPLIT_LATCH_RETURN + 1e-12) {
      state.wavePhase = isFlatAndTerminal ? 'REST' : 'FLATTENING';
      state.dailyLocked = state.wavePhase === 'REST';
      state.dailyLockReason = `hard_daily_stop_${(execReturn * 100).toFixed(3)}pct`;
    } else if (F >= 0 && execReturn <= F + 1e-12) {
      state.wavePhase = isFlatAndTerminal ? 'REST' : 'FLATTENING';
      state.dailyLocked = state.wavePhase === 'REST';
      state.dailyLockReason = `banked_floor_breach_${(F * 100).toFixed(3)}pct`;
    } else if ((state.wavePhase === 'ACTIVE' || state.wavePhase === 'READY') && (hasExposure || profitFloor !== null) && execReturn <= operatingStop + 1e-12) {
      state.wavePhase = 'FLATTENING';
      state.dailyLockReason = profitFloor !== null
        ? `profit_ratchet_lock_${(profitFloor * 100).toFixed(2)}pct`
        : `wave${state.waveIndex}_operating_stop_${(operatingStop * 100).toFixed(2)}pct`;
    }
  }

  // Reconcile FLATTENING completion ONLY from confirmed flat cash (2 consecutive flat snapshots!)
  if (state.wavePhase === 'FLATTENING' && isFlatAndTerminal && !depthUncertain && state.consecutiveFlatSnapshots >= 2) {
    const confirmedFlatReturn = venueDayReturn;
    state.flatConfirmedAtMs = nowMs;

    const hitHardOrCutoff =
      confirmedFlatReturn <= HARD_SPLIT_LATCH_RETURN + 1e-12 ||
      (F >= 0 && confirmedFlatReturn <= F + 1e-12) ||
      secondsRemainingInDay <= SPLIT_WAVE2_ENTRY_CUTOFF_SEC ||
      nowMs >= CONTEST_CLOSE_FLATTEN_UTC_MS ||
      state.waveIndex >= 2;

    if (hitHardOrCutoff) {
      state.wavePhase = 'REST';
      state.dailyLocked = true;
    } else if (confirmedFlatReturn >= WAVE2_MIN_BANKED_RETURN - 1e-12) {
      const w2 = computeWave2Parameters(confirmedFlatReturn, F);
      state.durableFloorReturn = w2.durableFloorReturn;
      if (w2.eligible) {
        state.waveIndex = 2;
        state.wavePhase = 'COOLDOWN';
        state.waveEntryReturn = confirmedFlatReturn;
        state.wavePeakReturn = confirmedFlatReturn;
        state.waveRiskBudget = w2.waveRiskBudget;
        state.ratchetFloorReturn = null;
        state.cooldownUntilMs = nowMs + WAVE2_COOLDOWN_MS;
        state.dailyLocked = false;
      } else {
        state.wavePhase = 'REST';
        state.dailyLocked = true;
      }
    } else {
      state.wavePhase = 'REST';
      state.dailyLocked = true;
    }
  }

  // Transition COOLDOWN -> READY after >= 15m elapsed AND a new 15m bar has closed
  if (state.wavePhase === 'COOLDOWN') {
    if (secondsRemainingInDay <= SPLIT_WAVE2_ENTRY_CUTOFF_SEC) {
      state.wavePhase = 'REST';
      state.dailyLocked = true;
      state.dailyLockReason = 'wave2_cutoff_90m_remaining';
    } else {
      const waited15m = state.cooldownUntilMs && nowMs >= state.cooldownUntilMs;
      const new15mBarClosed = state.flatConfirmedAtMs
        ? Math.floor(nowMs / 900_000) > Math.floor(state.flatConfirmedAtMs / 900_000)
        : true;
      if (waited15m && new15mBarClosed) {
        state.wavePhase = 'READY';
        state.dailyLockReason = null;
      }
    }
  }

  const entryTimeBlocked =
    (state.waveIndex === 1 && !hasExposure && secondsRemainingInDay <= SPLIT_WAVE1_ENTRY_CUTOFF_SEC) ||
    (state.waveIndex === 2 && !hasExposure && secondsRemainingInDay <= SPLIT_WAVE2_ENTRY_CUTOFF_SEC);

  const shouldFlattenAndRest = state.wavePhase === 'FLATTENING' || state.wavePhase === 'REST';
  const allowNewOpens =
    !shouldFlattenAndRest &&
    state.wavePhase !== 'COOLDOWN' &&
    !depthUncertain &&
    !entryTimeBlocked;

  const remainingLossBudgetFrac = Math.max(0, Math.min(W, execReturn - operatingStop));
  const remainingLossBudgetDollars = state.dayOpenEquity * remainingLossBudgetFrac;

  return {
    shouldFlattenAndRest,
    allowNewOpens,
    waveIndex: state.waveIndex,
    wavePhase: state.wavePhase,
    reason: state.dailyLockReason,
    dayReturn: execReturn,
    venueDayReturn,
    peakReturn: Math.max(h, dayHighReturn),
    wavePeakReturn: h,
    ratchetFloorReturn: state.ratchetFloorReturn,
    durableFloorReturn: state.durableFloorReturn,
    operatingStopReturn: operatingStop,
    remainingLossBudgetDollars,
  };
}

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
  const base = String(symbol).split('-')[0];
  const expiry = nowMs + durationMs;
  state.symbolFlipLockUntil[symbol] = Math.max(Number(state.symbolFlipLockUntil[symbol] ?? 0), expiry);
  if (base) {
    state.symbolFlipLockUntil[base] = Math.max(Number(state.symbolFlipLockUntil[base] ?? 0), expiry);
  }
}

export function isSymbolFlipLocked(state, symbol, nowMs = Date.now()) {
  const base = String(symbol).split('-')[0];
  const symUntil = Number(state?.symbolFlipLockUntil?.[symbol] ?? 0);
  const baseUntil = Number(state?.symbolFlipLockUntil?.[base] ?? 0);
  return (Number.isFinite(symUntil) && symUntil > nowMs) || (Number.isFinite(baseUntil) && baseUntil > nowMs);
}

export function markPendingCloseCooldown(state, symbol) {
  if (!state.pendingCloseCooldownSymbols) state.pendingCloseCooldownSymbols = {};
  state.pendingCloseCooldownSymbols[symbol] = true;
}

export function finalizeConfirmedFlatCooldowns(state, positionsBySymbol, nowMs = Date.now()) {
  if (!state.pendingCloseCooldownSymbols) return;
  for (const sym of Object.keys(state.pendingCloseCooldownSymbols)) {
    const pos = positionsBySymbol.get(sym);
    if (!pos || Math.abs(pos.qty) === 0) {
      recordSymbolFlipLock(state, sym, nowMs, FLIP_LOCK_COOLDOWN_MS);
      delete state.pendingCloseCooldownSymbols[sym];
    }
  }
}

export function computeStructuralStopDistance(atrPct) {
  const raw = 1.25 * (Number.isFinite(atrPct) && atrPct > 0 ? atrPct : 0.005);
  return Math.min(0.0090, Math.max(0.0050, raw));
}

export function computeRunnerTrailDistance(atrPct) {
  const raw = 1.50 * (Number.isFinite(atrPct) && atrPct > 0 ? atrPct : 0.006);
  return Math.min(0.0160, Math.max(0.0090, raw));
}

/**
 * Evaluates unhedged directional positions against monotonic-tightening structural ATR stops
 * (clamp(1.25*ATR, 0.50%, 0.90%)) and +2.20% executable runner trails (clamp(1.50*ATR, 0.90%, 1.60%)).
 * Same-base 20m cooldown starts once confirmed flat!
 */
export function detectDirectionalLegStops(positionsBySymbol, verifiedCarriedBases, state, nowMs = Date.now(), atrPctBySymbol = null) {
  if (!state.positionStops) state.positionStops = {};
  const stoppedSymbols = new Set();

  for (const trackedSym of Object.keys(state.positionStops)) {
    if (!positionsBySymbol.has(trackedSym)) {
      delete state.positionStops[trackedSym];
      markPendingCloseCooldown(state, trackedSym);
    }
  }
  finalizeConfirmedFlatCooldowns(state, positionsBySymbol, nowMs);

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    const base = symbol.split('-')[0];
    if (verifiedCarriedBases?.has?.(base)) continue;
    if (!(pos.avgCost > 0) || !(pos.executablePrice > 0 || pos.markPrice > 0) || pos.qty === 0) continue;

    const direction = Math.sign(pos.qty);
    const execPx = pos.executablePrice > 0 ? pos.executablePrice : pos.markPrice;
    const atrPct = Number(atrPctBySymbol?.get?.(symbol) ?? 0.005);
    const stopDist = computeStructuralStopDistance(atrPct);
    const trailDist = computeRunnerTrailDistance(atrPct);

    const prev = state.positionStops[symbol];
    const anchorEntry = prev && prev.direction === direction && prev.anchorEntry > 0
      ? prev.anchorEntry
      : pos.avgCost;
    const rawMove = ((execPx - anchorEntry) / anchorEntry) * direction;
    const peakMove = prev && prev.direction === direction
      ? Math.max(prev.peakMove, rawMove)
      : rawMove;

    let stopReturnFloor = -stopDist;
    if (peakMove >= RUNNER_TRAIL_ARM_PCT) {
      stopReturnFloor = Math.max(stopReturnFloor, peakMove - trailDist);
    }
    if (prev && prev.direction === direction && Number.isFinite(prev.stopReturnFloor)) {
      // A stop can tighten ONLY!
      stopReturnFloor = Math.max(prev.stopReturnFloor, stopReturnFloor);
    }

    state.positionStops[symbol] = {
      direction,
      anchorEntry,
      peakMove,
      stopReturnFloor,
    };

    if (rawMove <= stopReturnFloor + 1e-12) {
      stoppedSymbols.add(symbol);
      markPendingCloseCooldown(state, symbol);
    }
  }
  return stoppedSymbols;
}

/**
 * Enforces Wave-1 / Wave-2 absolute caps (including worst-case pending open orders!) AND
 * the portfolio stressed-stop loss budget: sum_i |notional_i|*(stopDist_i + 10bps + fees) <= E_0*min(W, r-T).
 */
export function enforceExposureCaps(targetsMap, holdExistingSymbols, positionsBySymbol, equity, options = {}) {
  const waveIndex = options.waveIndex === 2 ? 2 : 1;
  const maxGrossFrac = waveIndex === 2 ? WAVE2_MAX_GROSS_FRAC : WAVE1_MAX_GROSS_FRAC;
  const maxNetFrac = waveIndex === 2 ? WAVE2_MAX_NET_BETA_FRAC : WAVE1_MAX_NET_BETA_FRAC;
  const maxBaseFrac = waveIndex === 2 ? WAVE2_MAX_BASE_FRAC : WAVE1_MAX_BASE_FRAC;
  const remainingLossBudgetDollars = Number.isFinite(options.remainingLossBudgetDollars)
    ? Math.max(0, options.remainingLossBudgetDollars)
    : equity * WAVE1_RISK_BUDGET;
  const pendingOpenNotionalBySymbol = options.pendingOpenNotionalBySymbol ?? new Map();

  const capped = new Map();
  for (const [sym, item] of targetsMap.entries()) {
    if (item.instrument.instrumentType === 'spot' && item.targetNotional < 0) continue;
    const sign = Math.sign(item.targetNotional);
    const maxPerBase = equity * maxBaseFrac;
    const clampedAbs = Math.min(maxPerBase, Math.abs(item.targetNotional));
    capped.set(sym, { ...item, targetNotional: sign * clampedAbs });
  }

  // Account for held positions on holdExistingSymbols AND worst-case pending unfilled opens
  let fixedGross = 0;
  let fixedNet = 0;
  let fixedSpotCash = 0;
  let fixedInitialMargin = 0;
  let fixedBtcEthAbs = 0;
  let fixedStressedLoss = 0;

  const accountedFixedSyms = new Set([...holdExistingSymbols]);
  for (const sym of accountedFixedSyms) {
    const n = positionsBySymbol.get(sym)?.notional ?? 0;
    const isSpot = sym.endsWith('-USD');
    const base = sym.split('-')[0];
    fixedGross += Math.abs(n);
    fixedNet += n;
    if (base === 'BTC' || base === 'ETH') fixedBtcEthAbs += Math.abs(n);
    if (isSpot) {
      fixedSpotCash += Math.max(0, n);
      fixedInitialMargin += Math.abs(n);
    } else {
      fixedInitialMargin += Math.abs(n) * PERP_INITIAL_MARGIN_RATE;
    }
    fixedStressedLoss += Math.abs(n) * (0.0075 + STOP_STRESS_BUFFER_PCT + (2 * ASSUMED_TAKER_FEE_BPS) / 10_000);
  }

  for (const [sym, pendingSigned] of pendingOpenNotionalBySymbol.entries()) {
    if (capped.has(sym)) continue; // targetNotional already encompasses desired total on targeted symbols
    const isSpot = sym.endsWith('-USD');
    const base = sym.split('-')[0];
    fixedGross += Math.abs(pendingSigned);
    fixedNet += pendingSigned;
    if (base === 'BTC' || base === 'ETH') fixedBtcEthAbs += Math.abs(pendingSigned);
    if (isSpot) {
      fixedSpotCash += Math.max(0, pendingSigned);
      fixedInitialMargin += Math.abs(pendingSigned);
    } else {
      fixedInitialMargin += Math.abs(pendingSigned) * PERP_INITIAL_MARGIN_RATE;
    }
    fixedStressedLoss += Math.abs(pendingSigned) * (0.0080 + STOP_STRESS_BUFFER_PCT + (2 * ASSUMED_TAKER_FEE_BPS) / 10_000);
  }

  // 1. BTC + ETH combined bucket cap <= 0.80x without opposite-side credit
  const maxBtcEthDollars = Math.max(0, equity * MAX_BTC_ETH_BUCKET_FRAC - fixedBtcEthAbs);
  let targetBtcEthAbs = 0;
  for (const item of capped.values()) {
    const b = item.instrument.base;
    if (!item.pairBase && (b === 'BTC' || b === 'ETH')) targetBtcEthAbs += Math.abs(item.targetNotional);
  }
  if (targetBtcEthAbs > maxBtcEthDollars && targetBtcEthAbs > 0) {
    const s = maxBtcEthDollars / targetBtcEthAbs;
    for (const item of capped.values()) {
      const b = item.instrument.base;
      if (!item.pairBase && (b === 'BTC' || b === 'ETH')) item.targetNotional *= s;
    }
  }

  // 2. Spot 1x Cash Cap <= 0.25x equity
  const maxSpotDollars = Math.max(0, equity * MAX_SPOT_CASH_FRAC - fixedSpotCash);
  let targetSpotDollars = 0;
  for (const item of capped.values()) {
    if (item.instrument.instrumentType === 'spot') targetSpotDollars += Math.max(0, item.targetNotional);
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

  // 3. Net Directional Beta Cap (1.25x Wave 1 / 0.65x Wave 2)
  const directionalKeys = [...capped.values()].filter((t) => !t.pairBase).map((t) => t.symbol);
  let dirNet = fixedNet;
  for (const sym of directionalKeys) dirNet += capped.get(sym).targetNotional;
  const maxNetDollars = equity * maxNetFrac;
  if (Math.abs(dirNet) > maxNetDollars && directionalKeys.length > 0) {
    const availNet = Math.max(0, maxNetDollars - Math.abs(fixedNet));
    let rawDirAbs = 0;
    for (const sym of directionalKeys) rawDirAbs += Math.abs(capped.get(sym).targetNotional);
    const netScale = rawDirAbs > 0 ? Math.min(1, availNet / rawDirAbs) : 0;
    for (const sym of directionalKeys) capped.get(sym).targetNotional *= netScale;
  }

  // 4. Total Gross Cap (1.85x Wave 1 / 0.75x Wave 2)
  const maxGrossDollars = Math.max(0, equity * maxGrossFrac - fixedGross);
  let targetGross = 0;
  for (const item of capped.values()) {
    targetGross += Math.max(Math.abs(item.targetNotional), Math.abs(Number(item.desiredFullCarryShort ?? 0)));
  }
  if (targetGross > maxGrossDollars && targetGross > 0) {
    const grossScale = Math.min(1, maxGrossDollars / targetGross);
    for (const item of capped.values()) {
      item.targetNotional *= grossScale;
      if (item.desiredFullCarryShort !== undefined) item.desiredFullCarryShort *= grossScale;
    }
  }

  // 5. Initial Margin Cap (Spot*1.0 + Perp*0.20 <= 0.62x equity)
  const maxMarginDollars = Math.max(0, equity * MAX_INITIAL_MARGIN_FRAC - fixedInitialMargin);
  let targetMargin = 0;
  for (const item of capped.values()) {
    const absN = Math.max(Math.abs(item.targetNotional), Math.abs(Number(item.desiredFullCarryShort ?? 0)));
    targetMargin += item.instrument.instrumentType === 'spot' ? absN : absN * PERP_INITIAL_MARGIN_RATE;
  }
  if (targetMargin > maxMarginDollars && targetMargin > 0) {
    const marginScale = Math.min(1, maxMarginDollars / targetMargin);
    for (const item of capped.values()) {
      item.targetNotional *= marginScale;
      if (item.desiredFullCarryShort !== undefined) item.desiredFullCarryShort *= marginScale;
    }
  }

  // 6. Portfolio Stressed-Stop Loss Budget (incremental exit costs + 10 bps stress <= E_0 * min(W, r - T))
  const positionStops = options.positionStops ?? {};
  const availLossDollars = Math.max(0, remainingLossBudgetDollars - fixedStressedLoss);
  let modeledTargetLoss = 0;
  for (const item of capped.values()) {
    if (item.pairBase) continue;
    const stopState = positionStops[item.symbol];
    const baseStopDist = computeStructuralStopDistance(item.atrPct ?? 0.005);
    // If an open winning runner has trailed its stop closer/above entry, measure distance from current move to trailed stop
    const effectiveStopDist = stopState && Number.isFinite(stopState.peakMove) && Number.isFinite(stopState.stopReturnFloor)
      ? Math.max(0, Math.min(baseStopDist, (stopState.peakMove - stopState.stopReturnFloor)))
      : baseStopDist;
    const incrementalExitCostFrac = (ASSUMED_TAKER_FEE_BPS + Math.min(3.0, Number(item.roundTripCostBps ?? 12) * 0.25)) / 10_000;
    const unitLossRate = effectiveStopDist + STOP_STRESS_BUFFER_PCT + incrementalExitCostFrac;
    modeledTargetLoss += Math.abs(item.targetNotional) * unitLossRate;
  }
  if (modeledTargetLoss > availLossDollars && modeledTargetLoss > 0) {
    const lossScale = Math.min(1, availLossDollars / modeledTargetLoss);
    for (const item of capped.values()) {
      if (!item.pairBase) item.targetNotional *= lossScale;
    }
  }

  return capped;
}
