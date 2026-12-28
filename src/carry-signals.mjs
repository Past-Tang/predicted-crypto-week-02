// Dual-Sleeve Helios Spot-Perp Carry & Funding-Smart Kaufman-ER Signal Engine:
//   Sleeve A: Delta-Neutral Spot-vs-Perp Positive Funding Carry (net delta ~ 0)
//   Sleeve B: Low-Beta Kaufman-ER (ER >= 0.26) Momentum with Funding-Smart Spot/Perp Routing
//   Feed-Blip Protection: Emits HOLD_EXISTING on transient missing quotes/candles.

export const CARRY_ENTRY_FUNDING_HR = 0.000020; // +0.0020%/hr (~+17.52% APR)
export const CARRY_UNWIND_FUNDING_HR = -0.000003; // -0.0003%/hr unwind threshold
export const MAX_CARRY_COMBINED_SPREAD_BPS = 10.0;
export const CARRY_MIN_BASIS_BPS = -4.0;
export const CARRY_MAX_BASIS_BPS = 45.0;
export const CARRY_UNWIND_MIN_BASIS_BPS = -22.0;
export const CARRY_UNWIND_MAX_BASIS_BPS = 65.0;

export const MAX_CARRY_PAIR_LEG_FRAC = 0.18; // up to 18% spot + 18% short perp per pair
export const MAX_TOTAL_CARRY_GROSS_FRAC = 0.36; // <= 36% total carry gross

export const MIN_KAUFMAN_ER_ENTRY = 0.26;
export const MIN_KAUFMAN_ER_HOLD = 0.16;
export const MAX_DIRECTIONAL_SPREAD_BPS = 8.0;
export const PACE_TARGET_WINDOW_FILLS = 14;
export const PACE_SLICE_MIN_USD = 1_200;
export const PACE_SLICE_MAX_USD = 2_400;
const PACE_MAJOR_BASES = new Set(['BTC', 'ETH', 'SOL']);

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
    // Preferentially route LONG to Spot <BASE>-USD whenever perp funding > 0 (eliminates long funding bleed!)
    const preferSpot = Boolean(
      asset.spotInst &&
      asset.spotQuote &&
      (asset.spotQuote.spreadBps ?? 999) <= maxSpreadBps &&
      (fundingHr > -0.000005 || !asset.perpInst),
    );
    if (preferSpot) {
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
    const perpSpread = asset.perpCtx?.spreadBps ?? 999;
    if (asset.perpInst && perpSpread <= maxSpreadBps && fundingHr <= 0) {
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: asset.perpInst,
        routeMode: 'perp_negative_funding_rebate',
        er,
        rsi,
        fundingHr,
        spreadBps: perpSpread,
        score: trendSpread * 100 * er,
      };
    }
  }

  if (bearishAligned && asset.perpInst?.shortable && asset.perpCtx) {
    const perpSpread = asset.perpCtx.spreadBps ?? 999;
    // Route SHORT to <BASE>-PERP.HYPERLIQUID on weak positive-funding coins (earns funding + short alpha!)
    if (perpSpread <= maxSpreadBps && fundingHr >= 0) {
      return {
        action: 'SHORT',
        direction: -1,
        targetInstrument: asset.perpInst,
        routeMode: 'perp_positive_funding_short',
        er,
        rsi,
        fundingHr,
        spreadBps: perpSpread,
        score: Math.abs(trendSpread) * 100 * er + fundingHr * 500,
      };
    }
  }

  return { action: 'FLAT', direction: 0, er, rsi, fundingHr, reason: 'no_aligned_setup' };
}

/**
 * Builds combined Sleeve A (delta-neutral Spot+Perp carry) + Sleeve B (funding-smart Kaufman-ER)
 * target notional map across symbols, plus calibrated $1,200-$2,400 slice pacing while windowFills < 14.
 */
export function buildDualSleeveTargets({ assets, positionsBySymbol, equity, windowFills = 0, config = {} }) {
  const targets = new Map(); // symbol -> { targetNotional, sleeve, holdExisting, price, instrument, pairBase }
  const holdExistingSymbols = new Set();
  const diagnostics = { carryPairs: [], directional: [], paceSliceUsed: false };

  // Detect existing open legs per base
  const carriedBases = new Set();
  for (const asset of assets) {
    const spotPos = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpPos = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    if (spotPos > equity * 0.008 && perpPos < -equity * 0.008) {
      carriedBases.add(asset.base);
    }
  }

  // 1. Evaluate Sleeve A: Delta-Neutral Spot + Perp Carry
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
    const legDollars = equity * perLegFrac;

    targets.set(asset.spotInst.symbol, {
      symbol: asset.spotInst.symbol,
      instrument: asset.spotInst,
      targetNotional: legDollars,
      sleeve: 'carry_spot_long',
      pairBase: asset.base,
      refPrice: asset.spotQuote.mid,
      bid: asset.spotQuote.bid,
      ask: asset.spotQuote.ask,
    });
    targets.set(asset.perpInst.symbol, {
      symbol: asset.perpInst.symbol,
      instrument: asset.perpInst,
      targetNotional: -legDollars,
      sleeve: 'carry_perp_short',
      pairBase: asset.base,
      refPrice: asset.perpCtx.midPx || asset.perpCtx.markPx,
      bid: asset.perpCtx.bid,
      ask: asset.perpCtx.ask,
    });

    usedCarryGrossFrac += 2 * perLegFrac;
    diagnostics.carryPairs.push({
      base: asset.base,
      fundingHr: ev.fundingHr,
      basisBps: ev.basisBps,
      combinedSpreadBps: ev.combinedSpreadBps,
      legDollars,
    });
  }

  const carryUsedBases = new Set(diagnostics.carryPairs.map((p) => p.base));

  // 2. Evaluate Sleeve B: Low-Beta Kaufman-ER Momentum & Funding-Smart Routing
  const dirCandidates = [];
  for (const asset of assets) {
    if (carryUsedBases.has(asset.base)) continue;

    const spotHeld = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpHeld = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    const openDir = (spotHeld + perpHeld) > equity * 0.005 ? 1 : (perpHeld < -equity * 0.005 ? -1 : 0);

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

    // Conservative 9% to 11% sizing scaled by ER for low MPPM(gamma=10) daily variance
    const baseFrac = Math.min(0.11, 0.075 + (sig.er - 0.26) * 0.08);
    const signedNotional = sig.direction * equity * baseFrac;

    targets.set(inst.symbol, {
      symbol: inst.symbol,
      instrument: inst,
      targetNotional: signedNotional,
      sleeve: isSpot ? 'momentum_spot_long' : (sig.direction > 0 ? 'momentum_perp_long' : 'momentum_perp_short'),
      pairBase: null,
      refPrice,
      bid: quote?.bid ?? refPrice,
      ask: quote?.ask ?? refPrice,
    });
    diagnostics.directional.push({
      symbol: inst.symbol,
      direction: sig.direction,
      er: sig.er,
      routeMode: sig.routeMode ?? sig.reason,
      targetNotional: signedNotional,
    });
  }

  // 3. Calibrated $1,200-$2,400 collared-limit delta-neutral carry slice pacing while windowFills < 14
  if (usedCarryGrossFrac === 0 && holdExistingSymbols.size === 0 && windowFills < PACE_TARGET_WINDOW_FILLS) {
    const directionalBases = new Set(
      [...targets.keys()].map((s) => s.split('-')[0]),
    );
    const pacePair = assets
      .filter(
        (a) =>
          PACE_MAJOR_BASES.has(a.base) &&
          !directionalBases.has(a.base) &&
          a.spotInst &&
          a.perpInst?.shortable &&
          a.spotQuote &&
          a.perpCtx &&
          (a.spotQuote.spreadBps ?? 99) + (a.perpCtx.spreadBps ?? 99) <= 5.0 &&
          ((a.perpCtx.midPx || a.perpCtx.markPx) - a.spotQuote.mid) / a.spotQuote.mid * 10_000 >= -3.0 &&
          a.perpCtx.fundingHr >= 0.000005, // >= +0.0005%/hr positive carry micro-pair
      )
      .sort((a, b) => b.perpCtx.fundingHr - a.perpCtx.fundingHr)[0];

    if (pacePair) {
      const sliceUsd = Math.min(
        PACE_SLICE_MAX_USD,
        Math.max(PACE_SLICE_MIN_USD, Math.round(equity * (windowFills % 4 < 2 ? 0.016 : 0.022))),
      );
      targets.set(pacePair.spotInst.symbol, {
        symbol: pacePair.spotInst.symbol,
        instrument: pacePair.spotInst,
        targetNotional: sliceUsd,
        sleeve: 'pace_carry_spot_long',
        pairBase: pacePair.base,
        refPrice: pacePair.spotQuote.mid,
        bid: pacePair.spotQuote.bid,
        ask: pacePair.spotQuote.ask,
      });
      targets.set(pacePair.perpInst.symbol, {
        symbol: pacePair.perpInst.symbol,
        instrument: pacePair.perpInst,
        targetNotional: -sliceUsd,
        sleeve: 'pace_carry_perp_short',
        pairBase: pacePair.base,
        refPrice: pacePair.perpCtx.midPx || pacePair.perpCtx.markPx,
        bid: pacePair.perpCtx.bid,
        ask: pacePair.perpCtx.ask,
      });
      diagnostics.paceSliceUsed = true;
    }
  }

  return {
    targets,
    holdExistingSymbols,
    diagnostics,
  };
}
