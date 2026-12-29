// Dual-Sleeve Helios Spot-Perp Quant v2 Signal Engine:
//   Sleeve A: Spot-First 1:1 Delta-Matched High-Funding Carry (fundingHr >= +0.0030%/hr, spread <= 3.0 bps)
//   Sleeve B: Anti-Whipsaw Kaufman-ER (ER >= 0.30) Momentum with Major Spot Longs & Hyperliquid Perps
//   Feed-Blip Protection: Emits HOLD_EXISTING on transient missing quotes/candles.

export const CARRY_ENTRY_FUNDING_HR = 0.000030; // +0.0030%/hr (~+26.28% APR)
export const CARRY_UNWIND_FUNDING_HR = 0.000005; // hold until fundingHr < +0.0005%/hr
export const MAX_CARRY_COMBINED_SPREAD_BPS = 3.0;
export const CARRY_MIN_BASIS_BPS = -3.0;
export const CARRY_MAX_BASIS_BPS = 40.0;
export const CARRY_UNWIND_MIN_BASIS_BPS = -18.0;
export const CARRY_UNWIND_MAX_BASIS_BPS = 60.0;

export const MAX_CARRY_PAIR_LEG_FRAC = 0.14; // up to 14% spot + 14% 1:1 matched short perp per pair
export const MAX_TOTAL_CARRY_GROSS_FRAC = 0.28; // <= 28% total carry gross inside <= 55% portfolio gross

export const MIN_KAUFMAN_ER_ENTRY = 0.30;
export const MIN_KAUFMAN_ER_HOLD = 0.18;
export const MAX_DIRECTIONAL_SPREAD_BPS = 6.5;
export const DIRECTIONAL_TARGET_LEG_FRAC = 0.13; // steady 13% target per aligned signal (max 2 -> 26% <= 28% net)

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
  const maxSpreadBps = config.maxDirectionalSpreadBps ?? MAX_DIRECTIONAL_SPREAD_BPS;

  const hasOpen = openSymbolDir !== 0;
  const candles = asset?.candles ?? [];
  const hasQuote = Boolean(asset?.spotQuote || asset?.perpCtx);

  if (!hasQuote || candles.length < 26) {
    if (hasOpen) {
      return { action: 'HOLD_EXISTING', direction: openSymbolDir, reason: 'feed_blip_hold_existing' };
    }
    return { action: 'FLAT', direction: 0, reason: 'insufficient_market_data' };
  }

  const closes = candles.map((c) => c.c);
  const er = computeKaufmanER(closes, 16);
  const emaFast = computeEma(closes, 9);
  const emaSlow = computeEma(closes, 24);
  const emaAnchor = computeEma(closes, 42);
  const rsi = computeRsi(closes, 14);
  if (er === null || !emaFast || !emaSlow || !emaAnchor) {
    return hasOpen
      ? { action: 'HOLD_EXISTING', direction: openSymbolDir, reason: 'indicator_unavailable' }
      : { action: 'FLAT', direction: 0, reason: 'indicator_unavailable' };
  }

  const trendSpread = (emaFast - emaSlow) / emaSlow;
  const anchorSpread = (emaSlow - emaAnchor) / emaAnchor;
  const fundingHr = asset.perpCtx?.fundingHr ?? 0;

  // Hysteresis hold check for an already open directional position
  if (hasOpen) {
    if (openSymbolDir > 0 && emaFast >= emaSlow * 0.9985 && er >= MIN_KAUFMAN_ER_HOLD) {
      const routeSpot = Boolean(asset.spotInst && (fundingHr >= 0 || !asset.perpInst));
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: routeSpot ? asset.spotInst : asset.perpInst,
        er,
        rsi,
        fundingHr,
        score: Math.abs(trendSpread) * 100 * er,
        reason: 'hold_aligned_long',
      };
    }
    if (openSymbolDir < 0 && emaFast <= emaSlow * 1.0015 && er >= MIN_KAUFMAN_ER_HOLD && fundingHr >= -0.000010) {
      if (asset.perpInst?.shortable) {
        return {
          action: 'SHORT',
          direction: -1,
          targetInstrument: asset.perpInst,
          er,
          rsi,
          fundingHr,
          score: Math.abs(trendSpread) * 100 * er,
          reason: 'hold_aligned_short',
        };
      }
    }
  }

  // Fresh entry requires ER >= 0.26, aligned fast/slow/anchor EMAs, and tight spread <= 8 bps
  if (er < minErEntry) {
    return { action: 'FLAT', direction: 0, er, rsi, reason: 'er_below_threshold' };
  }

  const bullishAligned = emaFast > emaSlow * 1.0015 && emaSlow >= emaAnchor * 0.9995 && rsi <= 78;
  const bearishAligned = emaFast < emaSlow * 0.9985 && emaSlow <= emaAnchor * 1.0005 && rsi >= 22;

  if (bullishAligned) {
    // Route BTC/ETH/SOL/XRP/DOGE longs to deep-liquidity Spot <BASE>-USD (zero long funding!)
    const canUseMajorSpot = Boolean(
      asset.spotInst &&
      !asset.spotInst.closeOnly &&
      asset.spotQuote &&
      (asset.spotQuote.spreadBps ?? 999) <= maxSpreadBps,
    );
    if (canUseMajorSpot) {
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: asset.spotInst,
        routeMode: 'spot_zero_funding_bleed',
        er,
        rsi,
        fundingHr,
        spreadBps: asset.spotQuote.spreadBps,
        score: trendSpread * 100 * er,
      };
    }
    // Altcoin longs (where thin Spot is excluded) route via liquid Hyperliquid Perps when funding is moderate
    const perpSpread = asset.perpCtx?.spreadBps ?? 999;
    if (asset.perpInst && !asset.perpInst.closeOnly && perpSpread <= maxSpreadBps && fundingHr <= 0.000020) {
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: asset.perpInst,
        routeMode: 'alt_perp_momentum_long',
        er,
        rsi,
        fundingHr,
        spreadBps: perpSpread,
        score: trendSpread * 100 * er - Math.max(0, fundingHr) * 200,
      };
    }
  }

  if (bearishAligned && asset.perpInst?.shortable && !asset.perpInst.closeOnly && asset.perpCtx) {
    const perpSpread = asset.perpCtx.spreadBps ?? 999;
    // Route SHORT signals to <BASE>-PERP.HYPERLIQUID on non-negative / mild funding coins
    if (perpSpread <= maxSpreadBps && fundingHr >= -0.000005) {
      return {
        action: 'SHORT',
        direction: -1,
        targetInstrument: asset.perpInst,
        routeMode: 'perp_positive_funding_short',
        er,
        rsi,
        fundingHr,
        spreadBps: perpSpread,
        score: Math.abs(trendSpread) * 100 * er + Math.max(0, fundingHr) * 500,
      };
    }
  }

  return { action: 'FLAT', direction: 0, er, rsi, fundingHr, reason: 'no_aligned_setup' };
}

/**
 * Builds combined Sleeve A (delta-neutral Spot+Perp carry) + Sleeve B (funding-smart Kaufman-ER)
 * target notional map across symbols, plus calibrated $1,200-$2,400 slice pacing while windowFills < 14.
 */
export function buildDualSleeveTargets({ assets, positionsBySymbol, equity, config = {} }) {
  const targets = new Map();
  const holdExistingSymbols = new Set();
  const diagnostics = { carryPairs: [], directional: [] };

  // Detect existing open carry pairs (including 1st-slice $250+ pairs)
  const carriedBases = new Set();
  for (const asset of assets) {
    const spotPos = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpPos = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    if (spotPos >= 200 && perpPos <= -200) {
      carriedBases.add(asset.base);
    }
  }

  // 1. Evaluate Sleeve A: Spot-First 1:1 Delta-Matched High-Funding Carry
  const carryCandidates = [];
  for (const asset of assets) {
    const isCarried = carriedBases.has(asset.base);
    const ev = evaluateCarryOpportunity(asset, isCarried, config);
    if (ev.action === 'HOLD_EXISTING') {
      if (asset.spotInst && positionsBySymbol.has(asset.spotInst.symbol)) {
        holdExistingSymbols.add(asset.spotInst.symbol);
      }
      if (asset.perpInst && positionsBySymbol.has(asset.perpInst.symbol)) {
        holdExistingSymbols.add(asset.perpInst.symbol);
      }
      continue;
    }
    if (ev.eligible) {
      carryCandidates.push({ asset, ev });
    }
  }

  carryCandidates.sort((a, b) => b.ev.score - a.ev.score);
  const selectedCarry = carryCandidates.slice(0, 2);
  let usedCarryGrossFrac = 0;

  for (const { asset, ev } of selectedCarry) {
    const pairCount = selectedCarry.length;
    const perLegFrac = Math.min(
      MAX_CARRY_PAIR_LEG_FRAC,
      (MAX_TOTAL_CARRY_GROSS_FRAC / 2) / pairCount,
    );
    if (usedCarryGrossFrac + 2 * perLegFrac > MAX_TOTAL_CARRY_GROSS_FRAC + 1e-9) break;
    const desiredSpotLegDollars = Math.round(equity * perLegFrac * 100) / 100;
    const heldSpotNotional = Math.max(0, positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0);

    // Spot builds first in <= $2,200 slices; Perp short targets 1:1 against ACTUAL held Spot notional
    // (plus bot.mjs immediately hedges any newly filled Spot carry slice 1:1 in the same cycle).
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
    });

    usedCarryGrossFrac += 2 * perLegFrac;
    diagnostics.carryPairs.push({
      base: asset.base,
      fundingHr: ev.fundingHr,
      basisBps: ev.basisBps,
      combinedSpreadBps: ev.combinedSpreadBps,
      desiredSpotLegDollars,
      heldSpotNotional,
    });
  }

  const carryUsedBases = new Set(diagnostics.carryPairs.map((p) => p.base));

  // 2. Evaluate Sleeve B: Anti-Whipsaw Kaufman-ER (ER >= 0.30) Momentum
  const dirCandidates = [];
  for (const asset of assets) {
    if (carryUsedBases.has(asset.base)) continue;

    const spotHeld = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpHeld = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    const openDir = (spotHeld + perpHeld) > 200 ? 1 : (perpHeld < -200 ? -1 : 0);

    const sig = evaluateDirectionalSignal(asset, openDir, config);
    if (sig.action === 'HOLD_EXISTING') {
      if (asset.spotInst && Math.abs(spotHeld) > 0) holdExistingSymbols.add(asset.spotInst.symbol);
      if (asset.perpInst && Math.abs(perpHeld) > 0) holdExistingSymbols.add(asset.perpInst.symbol);
      continue;
    }
    if ((sig.action === 'LONG' || sig.action === 'SHORT') && sig.targetInstrument) {
      dirCandidates.push({ asset, sig });
    }
  }

  dirCandidates.sort((a, b) => b.sig.score - a.sig.score);
  for (const { asset, sig } of dirCandidates.slice(0, 2)) {
    const inst = sig.targetInstrument;
    const isSpot = inst.instrumentType === 'spot';
    const quote = isSpot ? asset.spotQuote : asset.perpCtx;
    const refPrice = isSpot ? quote?.mid : (quote?.midPx || quote?.markPx);
    if (!(refPrice > 0)) continue;

    // Stationary target weight per conviction signal avoids continuous ER-jiggle rebalance churn
    const signedNotional = sig.direction * equity * DIRECTIONAL_TARGET_LEG_FRAC;

    targets.set(inst.symbol, {
      symbol: inst.symbol,
      instrument: inst,
      targetNotional: signedNotional,
      sleeve: isSpot ? 'momentum_spot_long' : (sig.direction > 0 ? 'momentum_perp_long' : 'momentum_perp_short'),
      pairBase: null,
      refPrice,
      bid: quote?.bid ?? refPrice,
      ask: quote?.ask ?? refPrice,
      bidSize: isSpot ? (quote?.bidSize ?? 0) : 0,
      askSize: isSpot ? (quote?.askSize ?? 0) : 0,
    });
    diagnostics.directional.push({
      symbol: inst.symbol,
      direction: sig.direction,
      er: sig.er,
      routeMode: sig.routeMode ?? sig.reason,
      targetNotional: signedNotional,
    });
  }

  return {
    targets,
    holdExistingSymbols,
    diagnostics,
  };
}
