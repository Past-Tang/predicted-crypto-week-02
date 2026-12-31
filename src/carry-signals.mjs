// Dual-Sleeve Helios Spot-Perp Quant v3.0 High-Conviction Signal Engine (MPPM >= 4.0+ Target):
//   Primary Sleeve (Breakout Momentum): Multi-timeframe (15m + 1h) ER >= 0.36 conviction sizing
//     (0.35x-0.45x equity per top leader, up to 4 leaders -> 1.10x-1.55x gross within 2.0x buying power).
//     Routes <= 1 Major Long to 1x Spot (zero funding bleed) and remaining Longs + all Shorts to 5x Hyperliquid Perps.
//   Secondary Sleeve (Opportunistic High-Funding Carry): 0.40x-0.60x Spot+Perp 1:1 delta-neutral carry
//     (fundingHr >= +0.0030%/hr, spread <= 3.0 bps) ONLY when directional breakout slots leave unused buying power.
//   Feed-Blip Protection: Emits HOLD_EXISTING on transient missing quotes/candles.

export const CARRY_ENTRY_FUNDING_HR = 0.000030; // +0.0030%/hr (~+26.28% APR)
export const CARRY_UNWIND_FUNDING_HR = 0.000005; // hold until fundingHr < +0.0005%/hr
export const MAX_CARRY_COMBINED_SPREAD_BPS = 3.0;
export const CARRY_MIN_BASIS_BPS = -3.0;
export const CARRY_MAX_BASIS_BPS = 40.0;
export const CARRY_UNWIND_MIN_BASIS_BPS = -18.0;
export const CARRY_UNWIND_MAX_BASIS_BPS = 60.0;

export const MAX_CARRY_PAIR_LEG_FRAC = 0.25; // 0.25x Spot + 0.25x Perp = 0.50x carry gross (inside 0.40x-0.60x band)
export const MAX_TOTAL_CARRY_GROSS_FRAC = 0.60; // <= 0.60x total carry gross when directional leaves buying power
export const CARRY_MAX_DIRECTIONAL_GROSS_GATE = 0.90; // only deploy carry when directional gross < 0.90x

export const MIN_KAUFMAN_ER_ENTRY = 0.36;
export const MIN_KAUFMAN_ER_HOLD = 0.20;
export const MAX_DIRECTIONAL_SPREAD_BPS = 6.5;
export const MAX_DIRECTIONAL_LEADERS = 4;
export const LEADER_TIER_BASE_FRAC = 0.35; // ER >= 0.36 -> 0.35x equity
export const LEADER_TIER_STRONG_FRAC = 0.40; // ER >= 0.46 + 1h confirmation -> 0.40x equity
export const LEADER_TIER_ELITE_FRAC = 0.45; // ER >= 0.56 + 1h breakout -> 0.45x equity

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

export function computeConvictionLegFrac(er, htfConfirmed = true) {
  if (er >= 0.56 && htfConfirmed) return LEADER_TIER_ELITE_FRAC;
  if (er >= 0.46 && htfConfirmed) return LEADER_TIER_STRONG_FRAC;
  return LEADER_TIER_BASE_FRAC;
}

function evaluateHigherTimeframeConfirmation(candles1h, candles15m) {
  const htfCloses = Array.isArray(candles1h) && candles1h.length >= 18
    ? candles1h.map((c) => c.c)
    : candles15m.filter((_, idx) => (candles15m.length - 1 - idx) % 4 === 0).map((c) => c.c);
  if (htfCloses.length < 10) {
    return { bullOk: true, bearOk: true, htfSpread: 0 };
  }
  const emaFast1h = computeEma(htfCloses, 6);
  const emaSlow1h = computeEma(htfCloses, Math.min(18, htfCloses.length));
  if (!emaFast1h || !emaSlow1h) {
    return { bullOk: true, bearOk: true, htfSpread: 0 };
  }
  const htfSpread = (emaFast1h - emaSlow1h) / emaSlow1h;
  return {
    bullOk: emaFast1h >= emaSlow1h * 0.9992,
    bearOk: emaFast1h <= emaSlow1h * 1.0008,
    htfSpread,
  };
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
  const atrPct = computeAtrPct(candles, 14) ?? 0.0045;
  const volNormSpread = Math.abs(trendSpread) / Math.max(0.0020, atrPct);
  const htf = evaluateHigherTimeframeConfirmation(asset?.candles1h, candles);
  const fundingHr = asset.perpCtx?.fundingHr ?? 0;
  const preferPerp = Boolean(config.preferPerp);

  // Hysteresis hold check for an already open directional position
  if (hasOpen) {
    if (openSymbolDir > 0 && emaFast >= emaSlow * 0.9985 && er >= MIN_KAUFMAN_ER_HOLD) {
      const useSpot = Boolean(
        !preferPerp &&
        asset.spotInst &&
        !asset.spotInst.closeOnly &&
        (fundingHr >= 0 || !asset.perpInst),
      );
      const targetInstrument = useSpot ? asset.spotInst : asset.perpInst;
      if (targetInstrument) {
        return {
          action: 'LONG',
          direction: 1,
          targetInstrument,
          htfConfirmed: htf.bullOk,
          legFrac: computeConvictionLegFrac(Math.max(er, minErEntry), htf.bullOk),
          er,
          rsi,
          atrPct,
          fundingHr,
          score: volNormSpread * er + Math.max(0, htf.htfSpread) * 20,
          reason: 'hold_aligned_long',
        };
      }
    }
    if (openSymbolDir < 0 && emaFast <= emaSlow * 1.0015 && er >= MIN_KAUFMAN_ER_HOLD && fundingHr >= -0.000012) {
      if (asset.perpInst?.shortable) {
        return {
          action: 'SHORT',
          direction: -1,
          targetInstrument: asset.perpInst,
          htfConfirmed: htf.bearOk,
          legFrac: computeConvictionLegFrac(Math.max(er, minErEntry), htf.bearOk),
          er,
          rsi,
          atrPct,
          fundingHr,
          score: volNormSpread * er + Math.max(0, -htf.htfSpread) * 20,
          reason: 'hold_aligned_short',
        };
      }
    }
  }

  // Fresh entry requires ER >= 0.36, aligned 15m + 1h EMAs, and tight spread <= 6.5 bps
  if (er < minErEntry) {
    return { action: 'FLAT', direction: 0, er, rsi, reason: 'er_below_threshold' };
  }

  const bullishAligned = emaFast > emaSlow * 1.0015 && emaSlow >= emaAnchor * 0.9995 && htf.bullOk && rsi <= 80;
  const bearishAligned = emaFast < emaSlow * 0.9985 && emaSlow <= emaAnchor * 1.0005 && htf.bearOk && rsi >= 20;

  if (bullishAligned) {
    const canUseMajorSpot = Boolean(
      !preferPerp &&
      asset.spotInst &&
      !asset.spotInst.closeOnly &&
      asset.spotQuote &&
      (asset.spotQuote.spreadBps ?? 999) <= maxSpreadBps &&
      (fundingHr > -0.000005 || !asset.perpInst),
    );
    if (canUseMajorSpot) {
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: asset.spotInst,
        routeMode: 'spot_zero_funding_bleed',
        htfConfirmed: htf.bullOk,
        legFrac: computeConvictionLegFrac(er, htf.bullOk),
        er,
        rsi,
        atrPct,
        fundingHr,
        spreadBps: asset.spotQuote.spreadBps,
        score: volNormSpread * er + Math.max(0, htf.htfSpread) * 25,
      };
    }
    const perpSpread = asset.perpCtx?.spreadBps ?? 999;
    if (asset.perpInst && !asset.perpInst.closeOnly && perpSpread <= maxSpreadBps && fundingHr <= 0.000035) {
      return {
        action: 'LONG',
        direction: 1,
        targetInstrument: asset.perpInst,
        routeMode: asset.spotInst ? 'major_perp_levered_long' : 'alt_perp_momentum_long',
        htfConfirmed: htf.bullOk,
        legFrac: computeConvictionLegFrac(er, htf.bullOk),
        er,
        rsi,
        atrPct,
        fundingHr,
        spreadBps: perpSpread,
        score: volNormSpread * er + Math.max(0, htf.htfSpread) * 25 - Math.max(0, fundingHr) * 100,
      };
    }
  }

  if (bearishAligned && asset.perpInst?.shortable && !asset.perpInst.closeOnly && asset.perpCtx) {
    const perpSpread = asset.perpCtx.spreadBps ?? 999;
    if (perpSpread <= maxSpreadBps && fundingHr >= -0.000008) {
      return {
        action: 'SHORT',
        direction: -1,
        targetInstrument: asset.perpInst,
        routeMode: 'perp_positive_funding_short',
        htfConfirmed: htf.bearOk,
        legFrac: computeConvictionLegFrac(er, htf.bearOk),
        er,
        rsi,
        atrPct,
        fundingHr,
        spreadBps: perpSpread,
        score: volNormSpread * er + Math.max(0, -htf.htfSpread) * 25 + Math.max(0, fundingHr) * 400,
      };
    }
  }

  return { action: 'FLAT', direction: 0, er, rsi, fundingHr, reason: 'no_aligned_setup' };
}

/**
 * v3.0 High-Conviction Dual-Sleeve Allocator:
 *   1. Evaluates Multi-Timeframe ER >= 0.36 Breakout Leaders FIRST (up to 4 leaders, 0.35x-0.45x each -> 1.10x-1.55x gross).
 *      Allocates at most 1 Major Long to 1x Spot (<= 0.42x cash) and routes all other Longs & Shorts to 5x Hyperliquid Perps.
 *   2. Allocates 0.40x-0.60x Spot+Perp 1:1 High-Funding Carry ONLY when directional breakouts leave unused buying power (< 0.90x gross).
 */
export function buildDualSleeveTargets({ assets, positionsBySymbol, equity, config = {} }) {
  const targets = new Map();
  const holdExistingSymbols = new Set();
  const diagnostics = { carryPairs: [], directional: [] };

  const carriedBases = new Set();
  for (const asset of assets) {
    const spotPos = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpPos = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    if (spotPos >= 200 && perpPos <= -200) {
      carriedBases.add(asset.base);
    }
  }

  // 1. Primary Sleeve: High-Conviction Multi-Timeframe Directional Breakouts (ER >= 0.36)
  const dirCandidates = [];
  for (const asset of assets) {
    if (carriedBases.has(asset.base)) continue;

    const spotHeld = asset.spotInst ? (positionsBySymbol.get(asset.spotInst.symbol)?.notional ?? 0) : 0;
    const perpHeld = asset.perpInst ? (positionsBySymbol.get(asset.perpInst.symbol)?.notional ?? 0) : 0;
    const openDir = (spotHeld + perpHeld) > 200 ? 1 : (perpHeld < -200 ? -1 : 0);
    const heldOnPerp = Math.abs(perpHeld) > Math.abs(spotHeld) && Math.abs(perpHeld) > 200;

    const sig = evaluateDirectionalSignal(asset, openDir, { ...config, preferPerp: heldOnPerp });
    if (sig.action === 'HOLD_EXISTING') {
      if (asset.spotInst && Math.abs(spotHeld) > 0) holdExistingSymbols.add(asset.spotInst.symbol);
      if (asset.perpInst && Math.abs(perpHeld) > 0) holdExistingSymbols.add(asset.perpInst.symbol);
      continue;
    }
    if ((sig.action === 'LONG' || sig.action === 'SHORT') && sig.targetInstrument) {
      dirCandidates.push({ asset, sig, spotHeld, perpHeld });
    }
  }

  dirCandidates.sort((a, b) => b.sig.score - a.sig.score);
  let usedSpotSlot = false;
  let usedSpotFrac = 0;
  let directionalGrossFrac = 0;

  for (const entry of dirCandidates.slice(0, MAX_DIRECTIONAL_LEADERS)) {
    const { asset, sig, spotHeld } = entry;
    let inst = sig.targetInstrument;
    let routeMode = sig.routeMode ?? sig.reason;

    // Preserve 1x cash for Perp margin: assign at most 1 Major Long leader to Spot; route additional Major Longs to Perp!
    if (inst.instrumentType === 'spot') {
      if (usedSpotSlot && !(spotHeld > 200) && asset.perpInst && !asset.perpInst.closeOnly && asset.perpCtx) {
        inst = asset.perpInst;
        routeMode = 'major_perp_levered_long';
      } else {
        usedSpotSlot = true;
      }
    }

    const isSpot = inst.instrumentType === 'spot';
    const quote = isSpot ? asset.spotQuote : asset.perpCtx;
    const refPrice = isSpot ? quote?.mid : (quote?.midPx || quote?.markPx);
    if (!(refPrice > 0)) continue;

    const legFrac = isSpot ? Math.min(0.42, sig.legFrac ?? LEADER_TIER_BASE_FRAC) : (sig.legFrac ?? LEADER_TIER_BASE_FRAC);
    if (isSpot) usedSpotFrac += Math.abs(legFrac);
    const signedNotional = Math.round(sig.direction * equity * legFrac * 100) / 100;
    directionalGrossFrac += Math.abs(legFrac);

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
      legFrac,
      routeMode,
      targetNotional: signedNotional,
    });
  }

  const directionalBases = new Set(diagnostics.directional.map((d) => d.symbol.split('-')[0]));

  // 2. Secondary Sleeve: 0.40x-0.60x Spot+Perp 1:1 High-Funding Carry ONLY when directional leaves unused buying power
  const availSpotForCarry = Math.max(0, 0.45 - usedSpotFrac);
  const availGrossForCarry = Math.min(
    MAX_TOTAL_CARRY_GROSS_FRAC,
    availSpotForCarry * 2,
    Math.max(0, 1.50 - directionalGrossFrac),
  );
  if (directionalGrossFrac < CARRY_MAX_DIRECTIONAL_GROSS_GATE && availGrossForCarry >= 0.40) {
    const carryCandidates = [];
    for (const asset of assets) {
      if (directionalBases.has(asset.base)) continue;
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
    const selectedCarry = carryCandidates.slice(0, 1);

    for (const { asset, ev } of selectedCarry) {
      const perLegFrac = Math.min(0.30, Math.max(0.20, Math.min(MAX_CARRY_PAIR_LEG_FRAC, availGrossForCarry / 2)));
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
  } else {
    // Still preserve HOLD_EXISTING feed-blip safety on any already-open carry pair
    for (const asset of assets) {
      if (!carriedBases.has(asset.base)) continue;
      const ev = evaluateCarryOpportunity(asset, true, config);
      if (ev.action === 'HOLD_EXISTING') {
        if (asset.spotInst && positionsBySymbol.has(asset.spotInst.symbol)) {
          holdExistingSymbols.add(asset.spotInst.symbol);
        }
        if (asset.perpInst && positionsBySymbol.has(asset.perpInst.symbol)) {
          holdExistingSymbols.add(asset.perpInst.symbol);
        }
      }
    }
  }

  return {
    targets,
    holdExistingSymbols,
    diagnostics,
  };
}
