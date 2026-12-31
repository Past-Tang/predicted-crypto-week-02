// Helios Spot-Perp Quant v4.0 Signal & Route Validation Engine (MPPM >= 4.0+ Target):
//   - Closed contiguous 15m (56 bars) + real 1h (36 bars) EMA alignment + 8-bar 0.05*ATR breakout confirmation.
//   - No RSI 100 / <20 veto (monotonic breakouts preserved!).
//   - Conviction sizing: 0.35x / 0.45x / 0.55x for ER(16) >= 0.38 / 0.48 / 0.58 across up to 4 leaders.
//   - Independent route & spot-to-perp fallback validation (spread <= 4 bps Spot / <= 6 bps Perp,
//     d*funding <= +0.0030%/hr, |basis| <= 35 bps, d*basis <= 15 bps, 24h perp volume >= $1.5M, round-trip cost <= 22 bps).
//   - Hold hysteresis (ER >= 0.24) holds existing exposure ONLY (never authorizes additions without full entry gates).
//   - New unverified carry opens disabled by default (ENABLE_NEW_CARRY = false); inherited legs unwind cleanly.

import {
  ASSUMED_TAKER_FEE_BPS,
  MAX_PERP_ENTRY_SPREAD_BPS,
  MAX_ROUND_TRIP_COST_BPS,
  MAX_SPOT_ENTRY_SPREAD_BPS,
  MIN_PERP_DAY_VOLUME_USD,
  isQuoteFresh,
} from './instruments.mjs';

export const ENABLE_NEW_CARRY = false;
export const CARRY_ENTRY_FUNDING_HR = 0.000030;
export const CARRY_UNWIND_FUNDING_HR = 0.000005;
export const MAX_CARRY_COMBINED_SPREAD_BPS = 3.0;
export const CARRY_MIN_BASIS_BPS = -3.0;
export const CARRY_MAX_BASIS_BPS = 40.0;
export const CARRY_UNWIND_MIN_BASIS_BPS = -18.0;
export const CARRY_UNWIND_MAX_BASIS_BPS = 60.0;

export const MAX_CARRY_PAIR_LEG_FRAC = 0.25;
export const MAX_TOTAL_CARRY_GROSS_FRAC = 0.50;
export const CARRY_MAX_DIRECTIONAL_GROSS_GATE = 0.90;

export const MIN_KAUFMAN_ER_ENTRY = 0.38;
export const MIN_KAUFMAN_ER_HOLD = 0.24;
export const MAX_DIRECTIONAL_LEADERS = 4;
export const LEADER_TIER_BASE_FRAC = 0.35; // ER >= 0.38 -> 0.35x equity
export const LEADER_TIER_STRONG_FRAC = 0.45; // ER >= 0.48 -> 0.45x equity
export const LEADER_TIER_ELITE_FRAC = 0.55; // ER >= 0.58 -> 0.55x equity
export const MAX_PERP_PAYER_FUNDING_HR = 0.000030; // d * f <= +0.0030%/hr
export const MAX_ABS_BASIS_BPS = 35.0; // |b| <= 35 bps
export const MAX_ADVERSE_BASIS_BPS = 15.0; // d * b <= 15 bps

export function computeKaufmanER(closes, period = 16) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  const start = closes.length - 1 - period;
  const netMove = Math.abs(closes[closes.length - 1] - closes[start]);
  let pathMove = 0;
  for (let i = start + 1; i < closes.length; i += 1) {
    pathMove += Math.abs(closes[i] - closes[i - 1]);
  }
  if (!(pathMove > 0)) return 0;
  return Math.min(1, netMove / pathMove);
}

export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const alpha = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i += 1) {
    ema = alpha * values[i] + (1 - alpha) * ema;
  }
  return ema;
}

export function computeRsi(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return 50;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff / period;
    else avgLoss -= diff / period;
  }
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss <= 1e-12) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function computeAtrPct(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  let trSum = 0;
  for (let i = candles.length - period; i < candles.length; i += 1) {
    const cur = candles[i];
    const prevClose = candles[i - 1].c;
    const tr = Math.max(
      cur.h - cur.l,
      Math.abs(cur.h - prevClose),
      Math.abs(cur.l - prevClose),
    );
    trSum += tr;
  }
  const lastClose = candles[candles.length - 1].c;
  return lastClose > 0 ? (trSum / period) / lastClose : null;
}

export function computeConvictionLegFrac(er) {
  if (er >= 0.58) return LEADER_TIER_ELITE_FRAC;
  if (er >= 0.48) return LEADER_TIER_STRONG_FRAC;
  return LEADER_TIER_BASE_FRAC;
}

/**
 * Requires real closed 1h bars (>= 18 bars) — never falls back to subsampled 15m data
 * and never passes fresh entries when hourly bars are missing.
 */
export function evaluateRealHourlyStructure(candles1h) {
  if (!Array.isArray(candles1h) || candles1h.length < 18) {
    return { valid: false, htfSpread: 0 };
  }
  const htfCloses = candles1h.map((c) => c.c);
  const ema6 = computeEma(htfCloses, 6);
  const ema18 = computeEma(htfCloses, 18);
  if (!(ema6 > 0) || !(ema18 > 0)) {
    return { valid: false, htfSpread: 0 };
  }
  return {
    valid: true,
    htfSpread: ema6 / ema18 - 1,
  };
}

/**
 * Independently validates a Spot LONG route (spread <= 4 bps, rolling perp/market volume >= $1.5M,
 * round-trip estimated cost <= 22 bps).
 */
export function validateSpotLongRoute(asset, nowMs = Date.now(), maxQuoteAgeMs = 2_000) {
  if (!asset?.spotInst || asset.spotInst.closeOnly || !asset.spotQuote) {
    return { ok: false, reason: 'spot_unavailable' };
  }
  const q = asset.spotQuote;
  if (!isQuoteFresh(q, nowMs, maxQuoteAgeMs)) {
    return { ok: false, reason: 'spot_quote_stale_or_crossed' };
  }
  const spreadBps = q.spreadBps ?? ((q.ask - q.bid) / q.mid) * 10_000;
  if (spreadBps > MAX_SPOT_ENTRY_SPREAD_BPS) {
    return { ok: false, reason: 'spot_spread_exceeds_4bps', spreadBps };
  }
  if (asset.perpCtx && (asset.perpCtx.dayNtlVlm ?? 0) < MIN_PERP_DAY_VOLUME_USD) {
    return { ok: false, reason: 'underlying_24h_volume_below_1.5m' };
  }
  const roundTripCostBps = spreadBps + 2 * ASSUMED_TAKER_FEE_BPS;
  if (roundTripCostBps > MAX_ROUND_TRIP_COST_BPS) {
    return { ok: false, reason: 'spot_roundtrip_cost_above_22bps', roundTripCostBps };
  }
  return { ok: true, spreadBps, roundTripCostBps, basisBps: 0 };
}

/**
 * Independently validates a Perp route (LONG or SHORT), including when a Major Long reroutes
 * from Spot to Perp because the single Spot cash slot is already claimed!
 */
export function validatePerpDirectionalRoute(asset, direction, nowMs = Date.now(), maxQuoteAgeMs = 2_000) {
  if (!asset?.perpInst || asset.perpInst.closeOnly || !asset.perpCtx) {
    return { ok: false, reason: 'perp_unavailable' };
  }
  if (direction < 0 && !asset.perpInst.shortable) {
    return { ok: false, reason: 'perp_not_shortable' };
  }
  const ctx = asset.perpCtx;
  if (!isQuoteFresh(ctx, nowMs, maxQuoteAgeMs) || !(ctx.midPx > 0)) {
    return { ok: false, reason: 'perp_quote_stale_or_crossed' };
  }
  if ((ctx.dayNtlVlm ?? 0) < MIN_PERP_DAY_VOLUME_USD) {
    return { ok: false, reason: 'perp_24h_volume_below_1.5m' };
  }
  if (ctx.fundingTimestampMs !== undefined && nowMs - ctx.fundingTimestampMs > 60_000) {
    return { ok: false, reason: 'funding_timestamp_stale' };
  }
  if (ctx.oracleTimestampMs !== undefined && nowMs - ctx.oracleTimestampMs > 10_000) {
    return { ok: false, reason: 'oracle_timestamp_stale' };
  }
  const spreadBps = ctx.spreadBps ?? ((ctx.ask - ctx.bid) / ctx.midPx) * 10_000;
  if (spreadBps > MAX_PERP_ENTRY_SPREAD_BPS) {
    return { ok: false, reason: 'perp_spread_exceeds_6bps', spreadBps };
  }
  const fundingHr = Number(ctx.fundingHr ?? 0);
  if (!Number.isFinite(fundingHr) || direction * fundingHr > MAX_PERP_PAYER_FUNDING_HR) {
    return { ok: false, reason: 'perp_adverse_funding_exceeds_cap', fundingHr };
  }

  // Reference price: fresh matched Spot mid on majors (within <= 1s sync), labeled perp oraclePx on unmatched alts
  const hasSyncedSpotRef = Boolean(
    asset.spotQuote &&
    isQuoteFresh(asset.spotQuote, nowMs, maxQuoteAgeMs) &&
    asset.spotQuote.mid > 0 &&
    (asset.spotQuote.quotedAtMs === undefined ||
      ctx.quotedAtMs === undefined ||
      Math.abs(ctx.quotedAtMs - asset.spotQuote.quotedAtMs) <= 1_000),
  );
  const refPx = asset.spotInst
    ? (hasSyncedSpotRef ? asset.spotQuote.mid : 0)
    : Number(ctx.oraclePx ?? 0);
  if (!(refPx > 0)) {
    return { ok: false, reason: 'missing_basis_reference' };
  }
  const basisBps = ((ctx.midPx / refPx) - 1) * 10_000;
  if (Math.abs(basisBps) > MAX_ABS_BASIS_BPS || direction * basisBps > MAX_ADVERSE_BASIS_BPS) {
    return { ok: false, reason: 'perp_basis_out_of_bounds', basisBps };
  }

  const twoHourAdverseFundingBps = Math.max(0, direction * fundingHr) * 2 * 10_000;
  const roundTripCostBps = spreadBps + 2 * ASSUMED_TAKER_FEE_BPS + twoHourAdverseFundingBps;
  if (roundTripCostBps > MAX_ROUND_TRIP_COST_BPS) {
    return { ok: false, reason: 'perp_roundtrip_cost_above_22bps', roundTripCostBps };
  }
  return { ok: true, spreadBps, basisBps, fundingHr, roundTripCostBps };
}

export function evaluateCarryOpportunity(asset, isCurrentlyCarried = false, config = {}) {
  const entryFundingHr = config.carryEntryFundingHr ?? CARRY_ENTRY_FUNDING_HR;
  const unwindFundingHr = config.carryUnwindFundingHr ?? CARRY_UNWIND_FUNDING_HR;
  const maxCombinedSpread = config.maxCarryCombinedSpreadBps ?? MAX_CARRY_COMBINED_SPREAD_BPS;

  if (!asset?.spotInst || !asset?.perpInst || !asset.perpInst.shortable) {
    return { eligible: false, action: 'NONE', reason: 'unmatched_pair' };
  }
  if (!asset.spotQuote || !asset.perpCtx) {
    return isCurrentlyCarried
      ? { eligible: false, action: 'HOLD_EXISTING', reason: 'transient_quote_blip' }
      : { eligible: false, action: 'NONE', reason: 'missing_quote' };
  }

  const spotMid = asset.spotQuote.mid;
  const perpMid = asset.perpCtx.midPx || asset.perpCtx.markPx;
  const spotSpreadBps = asset.spotQuote.spreadBps ?? 999;
  const perpSpreadBps = asset.perpCtx.spreadBps ?? 2.0;
  const combinedSpreadBps = spotSpreadBps + perpSpreadBps;
  const basisBps = ((perpMid - spotMid) / spotMid) * 10_000;
  const fundingHr = asset.perpCtx.fundingHr;

  if (isCurrentlyCarried) {
    if (fundingHr < unwindFundingHr) {
      return {
        eligible: false,
        action: 'UNWIND',
        reason: `funding_dropped_${(fundingHr * 100).toFixed(5)}pct_hr`,
        fundingHr,
        basisBps,
        combinedSpreadBps,
      };
    }
    if (basisBps < CARRY_UNWIND_MIN_BASIS_BPS || basisBps > CARRY_UNWIND_MAX_BASIS_BPS) {
      return {
        eligible: false,
        action: 'UNWIND',
        reason: `anomalous_basis_${basisBps.toFixed(1)}bps`,
        fundingHr,
        basisBps,
        combinedSpreadBps,
      };
    }
    return {
      eligible: true,
      action: 'HOLD_CARRY',
      reason: 'carry_intact',
      fundingHr,
      annualizedCarryApr: fundingHr * 24 * 365,
      basisBps,
      combinedSpreadBps,
      score: fundingHr * 10_000 - combinedSpreadBps * 0.002,
    };
  }

  if (fundingHr < entryFundingHr) {
    return { eligible: false, action: 'NONE', reason: 'funding_below_entry', fundingHr, basisBps, combinedSpreadBps };
  }
  if (combinedSpreadBps > maxCombinedSpread) {
    return { eligible: false, action: 'NONE', reason: 'combined_spread_wide', fundingHr, basisBps, combinedSpreadBps };
  }
  if (basisBps < CARRY_MIN_BASIS_BPS || basisBps > CARRY_MAX_BASIS_BPS) {
    return { eligible: false, action: 'NONE', reason: 'basis_inverted_or_stretched', fundingHr, basisBps, combinedSpreadBps };
  }

  return {
    eligible: true,
    action: 'ENTER_CARRY',
    reason: 'positive_funding_tight_basis',
    fundingHr,
    annualizedCarryApr: fundingHr * 24 * 365,
    basisBps,
    combinedSpreadBps,
    score: fundingHr * 10_000 + Math.max(0, basisBps) * 0.004 - combinedSpreadBps * 0.003,
  };
}

export function evaluateDirectionalSignal(asset, openSymbolDir = 0, config = {}) {
  const minErEntry = config.minKaufmanErEntry ?? MIN_KAUFMAN_ER_ENTRY;
  const nowMs = config.nowMs ?? Date.now();
  const preferPerp = Boolean(config.preferPerp);

  const hasOpen = openSymbolDir !== 0;
  const candles = asset?.candles ?? [];
  const candles1h = asset?.candles1h ?? [];
  const hasQuote = Boolean(asset?.spotQuote || asset?.perpCtx);

  if (!hasQuote || candles.length < 42) {
    if (hasOpen) {
      return { action: 'HOLD_EXISTING', holdOnly: true, direction: openSymbolDir, reason: 'feed_blip_hold_existing' };
    }
    return { action: 'FLAT', direction: 0, reason: 'insufficient_15m_bars' };
  }

  const htf = evaluateRealHourlyStructure(candles1h);
  if (!htf.valid) {
    if (hasOpen) {
      return { action: 'HOLD_EXISTING', holdOnly: true, direction: openSymbolDir, reason: 'missing_1h_bars_hold_only' };
    }
    return { action: 'FLAT', direction: 0, reason: 'insufficient_1h_bars' };
  }

  const closes = candles.map((c) => c.c);
  const er = computeKaufmanER(closes, 16);
  const ema9 = computeEma(closes, 9);
  const ema24 = computeEma(closes, 24);
  const ema42 = computeEma(closes, 42);
  const rsi = computeRsi(closes, 14);
  const atrPct = computeAtrPct(candles, 14) ?? 0.0045;
  if (er === null || !(ema9 > 0) || !(ema24 > 0) || !(ema42 > 0)) {
    return hasOpen
      ? { action: 'HOLD_EXISTING', holdOnly: true, direction: openSymbolDir, reason: 'indicator_unavailable' }
      : { action: 'FLAT', direction: 0, reason: 'indicator_unavailable' };
  }

  const fastSlowSpread = ema9 / ema24 - 1;
  const slowAnchorSpread = ema24 / ema42 - 1;
  const lastClose = closes[closes.length - 1];
  const atrAbs = lastClose * atrPct;
  const prior8 = candles.slice(-9, -1);
  const prior8High = prior8.reduce((m, b) => Math.max(m, b.h), -Infinity);
  const prior8Low = prior8.reduce((m, b) => Math.min(m, b.l), Infinity);
  const liveRefMid = asset.spotQuote?.mid ?? asset.perpCtx?.midPx ?? lastClose;
  const fundingHr = asset.perpCtx?.fundingHr ?? 0;

  // Evaluate full fresh-entry gates (also required before any ADDITION to an existing open leg!)
  function checkFreshEntryForDirection(d) {
    if (er < minErEntry) return null;
    if (d * fastSlowSpread < 0.0012) return null;
    if (d * slowAnchorSpread < -0.0005) return null;
    if (d * htf.htfSpread < 0.0005) return null;

    // 8-bar 0.05*ATR breakout + <= 0.60*ATR chase guard (NO RSI 100 / <20 veto!)
    const clearedBreakout = d > 0
      ? lastClose >= prior8High + 0.05 * atrAbs
      : lastClose <= prior8Low - 0.05 * atrAbs;
    if (!clearedBreakout) return null;
    if (d * (liveRefMid - lastClose) > 0.60 * atrAbs) return null;

    if (d > 0 && !preferPerp) {
      const spotCheck = validateSpotLongRoute(asset, nowMs);
      if (spotCheck.ok && (fundingHr > -0.000005 || !asset.perpInst)) {
        const signed15m = d * fastSlowSpread;
        const signed1h = d * htf.htfSpread;
        return {
          action: 'LONG',
          direction: 1,
          holdOnly: false,
          targetInstrument: asset.spotInst,
          routeMode: 'spot_zero_funding_bleed',
          legFrac: computeConvictionLegFrac(er),
          er,
          rsi,
          atrPct,
          fundingHr,
          spreadBps: spotCheck.spreadBps,
          roundTripCostBps: spotCheck.roundTripCostBps,
          score: er * (signed15m / Math.max(0.0020, atrPct)) + 20 * signed1h - spotCheck.roundTripCostBps / 100,
        };
      }
    }

    const perpCheck = validatePerpDirectionalRoute(asset, d, nowMs);
    if (perpCheck.ok) {
      const signed15m = d * fastSlowSpread;
      const signed1h = d * htf.htfSpread;
      return {
        action: d > 0 ? 'LONG' : 'SHORT',
        direction: d,
        holdOnly: false,
        targetInstrument: asset.perpInst,
        routeMode: d > 0
          ? (asset.spotInst ? 'major_perp_validated_long' : 'alt_perp_momentum_long')
          : 'perp_validated_short',
        legFrac: computeConvictionLegFrac(er),
        er,
        rsi,
        atrPct,
        fundingHr,
        spreadBps: perpCheck.spreadBps,
        basisBps: perpCheck.basisBps,
        roundTripCostBps: perpCheck.roundTripCostBps,
        score: er * (signed15m / Math.max(0.0020, atrPct)) + 20 * signed1h - perpCheck.roundTripCostBps / 100,
      };
    }
    return null;
  }

  // If already open, check full entry gate first (permits adding toward target); else check hold-only hysteresis
  if (hasOpen) {
    const fullSameDir = checkFreshEntryForDirection(openSymbolDir);
    if (fullSameDir) return fullSameDir;

    const d = openSymbolDir;
    const holdHysteresisOk =
      er >= MIN_KAUFMAN_ER_HOLD &&
      d * fastSlowSpread >= -0.0005 &&
      d * htf.htfSpread >= -0.0003;
    if (holdHysteresisOk) {
      const heldInst = d > 0
        ? (!preferPerp && asset.spotInst ? asset.spotInst : asset.perpInst)
        : asset.perpInst;
      if (heldInst) {
        return {
          action: d > 0 ? 'LONG' : 'SHORT',
          direction: d,
          holdOnly: true, // prevents adding through weaker hold hysteresis!
          targetInstrument: heldInst,
          routeMode: 'hold_hysteresis_no_add',
          legFrac: LEADER_TIER_BASE_FRAC,
          er,
          rsi,
          atrPct,
          fundingHr,
          score: er * (Math.max(0, d * fastSlowSpread) / Math.max(0.0020, atrPct)),
          reason: 'hold_hysteresis',
        };
      }
    }
    // Never flip directly in the same reconciliation step: return FLAT so open leg closes first
    return { action: 'FLAT', direction: 0, er, rsi, atrPct, fundingHr, reason: 'open_leg_invalidated' };
  }

  const freshLong = checkFreshEntryForDirection(1);
  if (freshLong) return freshLong;
  const freshShort = checkFreshEntryForDirection(-1);
  if (freshShort) return freshShort;

  return { action: 'FLAT', direction: 0, er, rsi, atrPct, fundingHr, reason: 'no_aligned_breakout' };
}

/**
 * v4.0 Dual-Sleeve Target Builder:
 *   - Ranks up to 4 ER >= 0.38 breakout leaders (0.35x / 0.45x / 0.55x).
 *   - Independently re-validates Perp spread/funding/basis whenever a 2nd+ Major Long reroutes from Spot to Perp!
 *   - Keeps holdOnly positions capped at their current held notional (no additions on weaker hysteresis).
 *   - Disables new unverified carry opens by default (ENABLE_NEW_CARRY = false), unwinding inherited legs cleanly.
 */
export function buildDualSleeveTargets({ assets, positionsBySymbol, equity, config = {} }) {
  const nowMs = config.nowMs ?? Date.now();
  const enableNewCarry = config.enableNewCarry ?? ENABLE_NEW_CARRY;
  const targets = new Map();
  const holdExistingSymbols = new Set();
  const diagnostics = { carryPairs: [], directional: [] };

  // Verify genuine matched carry ONLY when filled Spot & Short Perp notionals match within 80%..125%
  const verifiedCarriedBases = new Set();
  for (const asset of assets) {
    const spotNotional = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpNotional = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    if (spotNotional >= 250 && perpNotional <= -250) {
      const ratio = Math.abs(perpNotional) / spotNotional;
      if (ratio >= 0.80 && ratio <= 1.25) {
        verifiedCarriedBases.add(asset.base);
      }
    }
  }

  const dirCandidates = [];
  for (const asset of assets) {
    if (enableNewCarry && verifiedCarriedBases.has(asset.base)) continue;

    const spotHeld = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpHeld = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    // If new carry is disabled and both legs are inherited, leave both out of directional so they unwind cleanly
    if (!enableNewCarry && spotHeld >= 200 && perpHeld <= -200) continue;

    const openDir = (spotHeld + perpHeld) > 200 ? 1 : (perpHeld < -200 ? -1 : 0);
    const heldOnPerp = Math.abs(perpHeld) > Math.abs(spotHeld) && Math.abs(perpHeld) > 200;

    const sig = evaluateDirectionalSignal(asset, openDir, { ...config, nowMs, preferPerp: heldOnPerp });
    if (sig.action === 'HOLD_EXISTING') {
      if (asset.spotInst && Math.abs(spotHeld) > 0) holdExistingSymbols.add(asset.spotInst.symbol);
      if (asset.perpInst && Math.abs(perpHeld) > 0) holdExistingSymbols.add(asset.perpInst.symbol);
      continue;
    }
    if ((sig.action === 'LONG' || sig.action === 'SHORT') && sig.targetInstrument) {
      dirCandidates.push({ asset, sig, spotHeld, perpHeld });
    }
  }

  dirCandidates.sort((a, b) => {
    if (Math.abs(b.sig.score - a.sig.score) > 1e-12) return b.sig.score - a.sig.score;
    return a.sig.targetInstrument.symbol.localeCompare(b.sig.targetInstrument.symbol);
  });

  let usedSpotSlot = false;
  let usedSpotFrac = 0;
  let directionalGrossFrac = 0;

  for (const entry of dirCandidates) {
    if (diagnostics.directional.length >= MAX_DIRECTIONAL_LEADERS) break;
    const { asset, sig, spotHeld, perpHeld } = entry;
    let inst = sig.targetInstrument;
    let routeMode = sig.routeMode ?? sig.reason;
    let activeSig = sig;

    // If a 2nd+ Major Long wants Spot while the single Spot slot is already taken, re-validate Perp independently!
    if (inst.instrumentType === 'spot') {
      if (usedSpotSlot && !(spotHeld > 200)) {
        const rerouted = evaluateDirectionalSignal(asset, 0, { ...config, nowMs, preferPerp: true });
        if (!rerouted || rerouted.action !== 'LONG' || rerouted.targetInstrument?.instrumentType !== 'perp') {
          continue; // Rerouted Perp failed spread/funding/basis/cost checks -> reject!
        }
        activeSig = rerouted;
        inst = rerouted.targetInstrument;
        routeMode = 'major_perp_rerouted_validated';
      } else {
        usedSpotSlot = true;
      }
    }

    const isSpot = inst.instrumentType === 'spot';
    const quote = isSpot ? asset.spotQuote : asset.perpCtx;
    const refPrice = isSpot ? quote?.mid : (quote?.midPx || quote?.markPx);
    if (!(refPrice > 0)) continue;

    const currentInstNotional = isSpot ? spotHeld : perpHeld;
    let signedNotional;
    let legFrac;
    if (activeSig.holdOnly && Math.abs(currentInstNotional) > 0) {
      // Hysteresis hold keeps current exposure without authorizing new additions
      signedNotional = currentInstNotional;
      legFrac = Math.abs(currentInstNotional) / equity;
    } else {
      legFrac = isSpot
        ? Math.min(0.25, activeSig.legFrac ?? LEADER_TIER_BASE_FRAC)
        : (activeSig.legFrac ?? LEADER_TIER_BASE_FRAC);
      signedNotional = Math.round(activeSig.direction * equity * legFrac * 100) / 100;
    }

    if (isSpot) usedSpotFrac += Math.abs(legFrac);
    directionalGrossFrac += Math.abs(legFrac);

    targets.set(inst.symbol, {
      symbol: inst.symbol,
      instrument: inst,
      targetNotional: signedNotional,
      holdOnly: Boolean(activeSig.holdOnly),
      atrPct: activeSig.atrPct ?? 0.005,
      roundTripCostBps: activeSig.roundTripCostBps ?? 14,
      sleeve: isSpot ? 'momentum_spot_long' : (activeSig.direction > 0 ? 'momentum_perp_long' : 'momentum_perp_short'),
      pairBase: null,
      refPrice,
      bid: quote?.bid ?? refPrice,
      ask: quote?.ask ?? refPrice,
      bidSize: isSpot ? (quote?.bidSize ?? 0) : 0,
      askSize: isSpot ? (quote?.askSize ?? 0) : 0,
      l2Book: !isSpot ? (quote?.l2Book ?? null) : null,
    });
    diagnostics.directional.push({
      symbol: inst.symbol,
      direction: activeSig.direction,
      er: activeSig.er,
      legFrac,
      holdOnly: Boolean(activeSig.holdOnly),
      routeMode,
      targetNotional: signedNotional,
    });
  }

  // Optional carry sleeve (disabled by default in v4.0 unless explicitly opted in via config.enableNewCarry)
  if (enableNewCarry) {
    const directionalBases = new Set(diagnostics.directional.map((d) => d.symbol.split('-')[0]));
    const availSpotForCarry = Math.max(0, 0.25 - usedSpotFrac);
    const availGrossForCarry = Math.min(
      MAX_TOTAL_CARRY_GROSS_FRAC,
      availSpotForCarry * 2,
      Math.max(0, 1.50 - directionalGrossFrac),
    );
    if (directionalGrossFrac < CARRY_MAX_DIRECTIONAL_GROSS_GATE && availGrossForCarry >= 0.40) {
      const carryCandidates = [];
      for (const asset of assets) {
        if (directionalBases.has(asset.base)) continue;
        const isCarried = verifiedCarriedBases.has(asset.base);
        const ev = evaluateCarryOpportunity(asset, isCarried, config);
        if (ev.action === 'HOLD_EXISTING') {
          if (asset.spotInst && positionsBySymbol.has(asset.spotInst.symbol)) holdExistingSymbols.add(asset.spotInst.symbol);
          if (asset.perpInst && positionsBySymbol.has(asset.perpInst.symbol)) holdExistingSymbols.add(asset.perpInst.symbol);
          continue;
        }
        if (ev.eligible) carryCandidates.push({ asset, ev });
      }
      carryCandidates.sort((a, b) => b.ev.score - a.ev.score);
      for (const { asset, ev } of carryCandidates.slice(0, 1)) {
        const perLegFrac = Math.min(0.25, availGrossForCarry / 2);
        const desiredSpotLegDollars = Math.round(equity * perLegFrac * 100) / 100;
        const heldSpotNotional = Math.max(0, positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0);
        targets.set(asset.spotInst.symbol, {
          symbol: asset.spotInst.symbol,
          instrument: asset.spotInst,
          targetNotional: desiredSpotLegDollars,
          sleeve: 'carry_spot_long',
          pairBase: asset.base,
          refPrice: asset.spotQuote.mid,
          bid: asset.spotQuote.bid,
          ask: asset.spotQuote.ask,
          bidSize: asset.spotQuote.bidSize ?? 0,
          askSize: asset.spotQuote.askSize ?? 0,
        });
        targets.set(asset.perpInst.symbol, {
          symbol: asset.perpInst.symbol,
          instrument: asset.perpInst,
          targetNotional: heldSpotNotional > 0 ? -heldSpotNotional : 0,
          desiredFullCarryShort: -desiredSpotLegDollars,
          sleeve: 'carry_perp_short',
          pairBase: asset.base,
          refPrice: asset.perpCtx.midPx || asset.perpCtx.markPx,
          bid: asset.perpCtx.bid,
          ask: asset.perpCtx.ask,
          bidSize: 0,
          askSize: 0,
          l2Book: asset.perpCtx.l2Book ?? null,
        });
        diagnostics.carryPairs.push({
          base: asset.base,
          fundingHr: ev.fundingHr,
          basisBps: ev.basisBps,
          combinedSpreadBps: ev.combinedSpreadBps,
          desiredSpotLegDollars,
          heldSpotNotional,
        });
      }
    }
  }

  return {
    targets,
    holdExistingSymbols,
    verifiedCarriedBases,
    diagnostics,
  };
}
