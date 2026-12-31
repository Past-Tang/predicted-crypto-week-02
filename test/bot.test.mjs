import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { ENGINE_BUILD_TAG, validatePredictedPayload } from '../main.ts';
import {
  LIQUID_SPOT_BASES,
  formatLimitPrice,
  normalizeCryptoInstrument,
} from '../src/instruments.mjs';
import {
  buildDualSleeveTargets,
  computeKaufmanER,
  evaluateCarryOpportunity,
  evaluateDirectionalSignal,
} from '../src/carry-signals.mjs';
import {
  MAX_INITIAL_MARGIN_FRAC,
  MAX_PORTFOLIO_GROSS_FRAC,
  PERP_INITIAL_MARGIN_RATE,
  computeRatchetFloor,
  createInitialBotState,
  detectDirectionalLegStops,
  enforceExposureCaps,
  extractDomainBuyingPowers,
  isProtectedBindOrder,
  isSymbolFlipLocked,
  isSymbolIn422Backoff,
  recordSymbolFlipLock,
  updateUtcSplitRatchet,
} from '../src/risk-ratchet.mjs';
import {
  capSliceQtyByTouchAndDollarLimit,
  planRebalanceOrders,
  submitOrderWithAdaptiveVolumeCap,
} from '../src/bot.mjs';

function makeAsset(base, overrides = {}) {
  const spotInst = normalizeCryptoInstrument({
    symbol: `${base}-USD`,
    asset_class: 'crypto',
    instrument_type: 'spot',
    status: 'active',
    tradable: true,
    close_only: false,
    qty_increment: '0.0001',
    min_qty: '0.001',
    price_increment: '0.01',
  });
  const perpInst = normalizeCryptoInstrument({
    symbol: `${base}-PERP.HYPERLIQUID`,
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    close_only: false,
    shortable: true,
    qty_increment: '0.01',
    min_qty: '0.01',
    price_increment: '0.01',
  });
  // Clean ER = 0.50 uptrend with exact RSI = 75 (<= 80) across 48 15m bars and 24 1h bars
  const candles = Array.from({ length: 48 }, (_, idx) => {
    const pull = idx % 2 === 0 ? -0.22 : 0.22;
    const px = 100 + idx * 0.22 + pull;
    return { t: idx * 900_000, o: px - 0.1, h: px + 0.25, l: px - 0.25, c: px, v: 1500 };
  });
  const candles1h = Array.from({ length: 24 }, (_, idx) => {
    const px = 98 + idx * 0.65;
    return { t: idx * 3_600_000, o: px - 0.2, h: px + 0.4, l: px - 0.3, c: px, v: 6000 };
  });
  return {
    base,
    spotInst,
    perpInst,
    spotQuote: spotInst
      ? { bid: 117.99, ask: 118.01, mid: 118.00, bidSize: 120, askSize: 120, spreadBps: 1.69 }
      : null,
    perpCtx: {
      base,
      markPx: 118.06,
      oraclePx: 118.01,
      midPx: 118.06,
      bid: 118.055,
      ask: 118.065,
      spreadBps: 0.85,
      fundingHr: 0.000035,
      dayNtlVlm: 85_000_000,
    },
    candles,
    candles1h,
    ...overrides,
  };
}

test('Liquid Spot filter restricts Spot to 5 deep-liquidity majors while keeping all liquid Hyperliquid Perps', () => {
  for (const major of ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE']) {
    assert.equal(LIQUID_SPOT_BASES.has(major), true);
    const inst = normalizeCryptoInstrument({
      symbol: `${major}-USD`,
      asset_class: 'crypto',
      instrument_type: 'spot',
      status: 'active',
      tradable: true,
      qty_increment: '0.0001',
      min_qty: '0.001',
      price_increment: '0.01',
    });
    assert.ok(inst);
  }
  for (const thinAlt of ['AAVE', 'ZEC', 'NEAR', 'HYPE', 'ADA', 'UNI']) {
    const thinSpot = normalizeCryptoInstrument({
      symbol: `${thinAlt}-USD`,
      asset_class: 'crypto',
      instrument_type: 'spot',
      status: 'active',
      tradable: true,
      qty_increment: '0.0001',
      min_qty: '0.01',
      price_increment: '0.01',
    });
    assert.equal(thinSpot, null);
  }
});

test('v3.0 Conviction Sizing: 0.35x-0.45x per ER >= 0.36 leader (1.10x-1.55x gross, <= 0.78x initial margin)', () => {
  const btc = makeAsset('BTC');
  const eth = makeAsset('ETH');
  const sol = makeAsset('SOL');
  const near = makeAsset('NEAR');
  assert.ok(computeKaufmanER(btc.candles.map((c) => c.c), 16) >= 0.36);

  const dual = buildDualSleeveTargets({
    assets: [btc, eth, sol, near],
    positionsBySymbol: new Map(),
    equity: 100_000,
  });

  // 4 top trend leaders deployed; at most 1 Major Long uses 1x Spot, remaining Majors & Alts use 5x Hyperliquid Perps!
  assert.equal(dual.diagnostics.directional.length, 4);
  const spotTargets = [...dual.targets.values()].filter((t) => t.instrument.instrumentType === 'spot');
  const perpTargets = [...dual.targets.values()].filter((t) => t.instrument.instrumentType === 'perp');
  assert.equal(spotTargets.length, 1, 'At most 1 Major Long uses 1x Spot cash_reserved so Perp margin stays ample');
  assert.equal(perpTargets.length, 3);

  const capped = enforceExposureCaps(dual.targets, dual.holdExistingSymbols, new Map(), 100_000);
  let totalGross = 0;
  let totalInitialMargin = 0;
  for (const item of capped.values()) {
    const absN = Math.abs(item.targetNotional);
    totalGross += absN;
    totalInitialMargin += item.instrument.instrumentType === 'spot' ? absN : absN * PERP_INITIAL_MARGIN_RATE;
  }
  assert.ok(totalGross >= 110_000 && totalGross <= 100_000 * MAX_PORTFOLIO_GROSS_FRAC + 1);
  assert.ok(totalInitialMargin <= 100_000 * MAX_INITIAL_MARGIN_FRAC + 1);
  // Because directional gross >= 0.90x, opportunistic carry stays 0
  assert.equal(dual.diagnostics.carryPairs.length, 0);
});

test('v3.0 Opportunistic 0.40x-0.60x Spot+Perp Carry activates ONLY when directional breakouts leave unused buying power', () => {
  // Choppy flat candles -> ER < 0.36 -> 0 directional breakouts -> 0.50x (0.25x Spot + 0.25x Perp) carry activates!
  const choppyCandles = Array.from({ length: 48 }, (_, i) => {
    const px = 118 + (i % 2 === 0 ? 0.4 : -0.4);
    return { t: i * 900_000, o: px, h: px + 0.5, l: px - 0.5, c: px, v: 1000 };
  });
  const sol = makeAsset('SOL', { candles: choppyCandles });
  assert.equal(evaluateCarryOpportunity(sol, false).eligible, true);

  const dual = buildDualSleeveTargets({
    assets: [sol],
    positionsBySymbol: new Map(),
    equity: 100_000,
  });
  assert.equal(dual.diagnostics.directional.length, 0);
  assert.equal(dual.diagnostics.carryPairs.length, 1);
  assert.equal(dual.targets.get('SOL-USD').targetNotional, 25_000); // 0.25x Spot + 0.25x Perp = 0.50x carry gross
  assert.equal(dual.targets.get('SOL-PERP.HYPERLIQUID').targetNotional, 0); // 0 until Spot fills 1:1!
});

test('v3.0 Bearish Shorts, 7% Anti-Churn Deadband, -0.85% / Runner Trail Per-Position Stops, and 30m Flip-Lock', () => {
  const downCandles = Array.from({ length: 48 }, (_, idx) => {
    const zig = idx % 2 === 0 ? 0.22 : -0.22;
    const basePx = 120 - idx * 0.22 + zig;
    return { t: idx * 900_000, o: basePx + 0.1, h: basePx + 0.25, l: basePx - 0.25, c: basePx, v: 1200 };
  });
  const down1h = Array.from({ length: 24 }, (_, idx) => {
    const px = 122 - idx * 0.65;
    return { t: idx * 3_600_000, o: px + 0.2, h: px + 0.3, l: px - 0.4, c: px, v: 5000 };
  });
  const bearishZec = makeAsset('ZEC', {
    candles: downCandles,
    candles1h: down1h,
    perpCtx: {
      base: 'ZEC',
      markPx: 800,
      oraclePx: 800,
      midPx: 800,
      bid: 799.8,
      ask: 800.2,
      spreadBps: 5.0,
      fundingHr: 0.0000125,
      dayNtlVlm: 35_000_000,
    },
  });
  const shortSig = evaluateDirectionalSignal(bearishZec, 0);
  assert.equal(shortSig.action, 'SHORT');
  assert.equal(shortSig.targetInstrument.symbol, 'ZEC-PERP.HYPERLIQUID');
  assert.ok(shortSig.legFrac >= 0.35);

  // Tight -0.85% structure stop + +1.60% runner trailing stop
  const st = createInitialBotState(100_000, 5_000_000);
  const stoppedHard = detectDirectionalLegStops(
    new Map([
      ['NEAR-PERP.HYPERLIQUID', { symbol: 'NEAR-PERP.HYPERLIQUID', qty: 10_000, avgCost: 2.00, markPrice: 1.982, notional: 19_820 }],
    ]),
    new Set(),
    st,
    5_000_000,
  );
  assert.equal(stoppedHard.has('NEAR-PERP.HYPERLIQUID'), true, '-0.90% adverse move must trigger -0.85% per-leg stop');
  assert.equal(isSymbolFlipLocked(st, 'NEAR-PERP.HYPERLIQUID', 5_000_000 + 15 * 60_000), true);

  // Runner trail: reaches +2.20% unrealized gain, then pulls back to +1.40% (<= 2.20% - 0.70% = +1.50%) -> locks profit!
  detectDirectionalLegStops(
    new Map([['AAVE-PERP.HYPERLIQUID', { symbol: 'AAVE-PERP.HYPERLIQUID', qty: 400, avgCost: 100, markPrice: 102.2, notional: 40_880 }]]),
    new Set(),
    st,
    6_000_000,
  );
  const runnerLocked = detectDirectionalLegStops(
    new Map([['AAVE-PERP.HYPERLIQUID', { symbol: 'AAVE-PERP.HYPERLIQUID', qty: 400, avgCost: 100, markPrice: 101.4, notional: 40_560 }]]),
    new Set(),
    st,
    6_060_000,
  );
  assert.equal(runnerLocked.has('AAVE-PERP.HYPERLIQUID'), true);
});

test('v3.0 High-Scale Daily Trailing Ratchet (+1.45% -> +0.85%, >= +2.00% trails -0.55%, -1.15% stop, NO +0.08% halt)', () => {
  // No premature +0.08% micro-halt below +1.45%!
  assert.equal(computeRatchetFloor(0.0020), null);
  assert.equal(computeRatchetFloor(0.0144), null);
  assert.equal(computeRatchetFloor(0.0145), 0.0085); // +1.45% -> +0.85%
  assert.equal(computeRatchetFloor(0.0199), 0.0085);
  assert.equal(computeRatchetFloor(0.0200), 0.0145); // +2.00% -> +1.45%
  assert.equal(computeRatchetFloor(0.0300), 0.0245); // +3.00% -> +2.45%
  assert.equal(computeRatchetFloor(0.0600), 0.0545); // +6.00% -> +5.45%

  const dayStart = Date.parse('2026-12-31T00:00:05Z');
  const state = createInitialBotState(100_000, dayStart);
  // Simulate upgrading from a legacy v2.1 state that had locked at +0.08% on a +0.20% peak: v3.0 auto-clears it!
  state.dayPeakEquity = 100_200;
  state.ratchetFloorReturn = 0.0008;
  state.dailyLocked = true;
  state.dailyLockReason = 'profit_ratchet_lock_0.08pct';

  let r = updateUtcSplitRatchet(state, 100_120, dayStart + 30_000);
  assert.equal(r.shouldFlattenAndRest, false, 'v3.0 must clear legacy < +1.45% micro-locks and keep compounding');
  assert.equal(r.ratchetFloorReturn, null);

  // Surge to +3.00% ($103,000) -> trails uncapped at +2.45% ($102,450)
  r = updateUtcSplitRatchet(state, 103_000, dayStart + 120_000);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.0245);

  // Pullback to +2.40% ($102,400) locks +$2,400+ daily gain!
  r = updateUtcSplitRatchet(state, 102_400, dayStart + 180_000);
  assert.equal(r.shouldFlattenAndRest, true);

  // Seamless 00:00Z rollover next day + -1.15% hard daily stop check
  const nextDay = Date.parse('2027-01-01T00:00:00Z');
  r = updateUtcSplitRatchet(state, 102_400, nextDay);
  assert.equal(r.shouldFlattenAndRest, false);
  r = updateUtcSplitRatchet(state, 102_400 * (1 - 0.0116), nextDay + 180_000);
  assert.equal(r.shouldFlattenAndRest, true);
  assert.match(r.reason, /hard_daily_stop/);
});

test('Domain Buying Power, Perp ($14k) vs Spot ($6.5k) Slicing, HTTP 422 max_qty*0.88 Retry, and PREDICTED.json v3.0', async () => {
  assert.equal(ENGINE_BUILD_TAG, 'helios-spot-perp-quant/v3.0');
  const predictedBytes = readFileSync(resolve('PREDICTED.json'));
  const parsed = validatePredictedPayload(predictedBytes);
  assert.equal(parsed.handle, 'helios-spot-perp-quant');

  const bp = extractDomainBuyingPowers({
    domains: [
      { domain: 'cash_reserved', buying_power: '52400.50' },
      { domain: 'crypto_perp', buying_power: '262002.50' },
    ],
  }, 100_000, 70_000);
  assert.equal(bp.spotBuyingPower, 52400.5);
  assert.equal(bp.perpBuyingPower, 262002.5);

  const ethSpot = normalizeCryptoInstrument({
    symbol: 'ETH-USD',
    asset_class: 'crypto',
    instrument_type: 'spot',
    status: 'active',
    tradable: true,
    qty_increment: '0.0001',
    min_qty: '0.002',
    price_increment: '0.01',
  });
  const solPerp = normalizeCryptoInstrument({
    symbol: 'SOL-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    shortable: true,
    qty_increment: '0.01',
    min_qty: '0.01',
    price_increment: '0.0001',
  });

  // Perp slices up to $14,000 ($14,000 / $100 = 140 SOL)
  assert.equal(capSliceQtyByTouchAndDollarLimit(40_000, { instrument: solPerp, refPrice: 100 }, 'buy'), '140');
  // Spot respects touchSize * 0.85 (1.0 ETH * 0.85 = 0.85 ETH)
  assert.equal(capSliceQtyByTouchAndDollarLimit(35_000, { instrument: ethSpot, refPrice: 1570, askSize: 1.0 }, 'buy'), '0.85');

  // HTTP 422 volume_cap retry + 90s backoff + triple-lock bind protection
  const st = createInitialBotState(100_000, 2_000_000);
  let calls = 0;
  const retryRes = await submitOrderWithAdaptiveVolumeCap({
    planned: { kind: 'open', symbol: 'ETH-USD', instrument: ethSpot, side: 'buy', type: 'limit', qty: '3.5', limitPrice: '1572', refPrice: 1570 },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async (payload) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('HTTP 422 volume_cap');
        err.status = 422;
        err.details = { reason: 'volume_cap', max_qty: '1.00' };
        throw err;
      }
      return { order: { id: 'ord_ok', qty: payload.qty, status: 'accepted' }, receipt: { order_id: 'ord_ok' } };
    },
    nowMs: 2_000_000,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.acceptedQty, 0.88);
  assert.equal(isSymbolIn422Backoff(st, 'ETH-USD', 2_001_000), false);

  const btcPerp = normalizeCryptoInstrument({
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    shortable: true,
    qty_increment: '0.00001',
    min_qty: '0.00001',
    price_increment: '0.1',
  });
  assert.equal(formatLimitPrice(49985.44, btcPerp, 'buy'), '49986');
  const bindInfo = { orderId: parsed.receipt.order_id, clientOrderId: parsed.order.client_order_id };
  assert.equal(isProtectedBindOrder({ id: parsed.receipt.order_id, symbol: 'BTC-USD', side: 'buy' }, bindInfo), true);
});
