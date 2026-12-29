import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { validatePredictedPayload } from '../main.ts';
import {
  LIQUID_SPOT_BASES,
  formatLimitPrice,
  formatOrderQty,
  normalizeCryptoInstrument,
} from '../src/instruments.mjs';
import {
  buildDualSleeveTargets,
  computeKaufmanER,
  evaluateCarryOpportunity,
  evaluateDirectionalSignal,
} from '../src/carry-signals.mjs';
import {
  computeRatchetFloor,
  createInitialBotState,
  detectDirectionalLegStops,
  enforceExposureCaps,
  isProtectedBindOrder,
  isSymbolFlipLocked,
  isSymbolIn422Backoff,
  recordSymbol422Backoff,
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
  const candles = Array.from({ length: 44 }, (_, idx) => {
    const pull = idx % 3 === 0 ? -0.26 : 0.28;
    const px = 100 + idx * 0.23 + pull;
    return { t: idx * 900_000, o: px - 0.1, h: px + 0.2, l: px - 0.2, c: px, v: 1000 };
  });
  return {
    base,
    spotInst,
    perpInst,
    spotQuote: spotInst
      ? { bid: 117.99, ask: 118.01, mid: 118.00, bidSize: 80, askSize: 80, spreadBps: 1.69 }
      : null,
    perpCtx: {
      base,
      markPx: 118.06,
      oraclePx: 118.01,
      midPx: 118.06,
      bid: 118.055,
      ask: 118.065,
      spreadBps: 0.85,
      fundingHr: 0.000035, // +0.0035%/hr (>= +0.0030%/hr entry, combined spread 2.54 <= 3.0 bps)
      dayNtlVlm: 85_000_000,
    },
    candles,
    ...overrides,
  };
}

test('Liquid Spot filter excludes thin alt spots (AAVE/ZEC/NEAR) while keeping Major Spots and Alt Perps', () => {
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
  for (const thinAlt of ['AAVE', 'ZEC', 'NEAR', 'HYPE']) {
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
    assert.equal(thinSpot, null, `${thinAlt}-USD must be excluded from active Spot trading`);
    const altPerp = normalizeCryptoInstrument({
      symbol: `${thinAlt}-PERP.HYPERLIQUID`,
      asset_class: 'crypto',
      instrument_type: 'perp',
      status: 'active',
      tradable: true,
      shortable: true,
      qty_increment: '0.01',
      min_qty: '0.01',
      price_increment: '0.01',
    });
    assert.ok(altPerp, `${thinAlt}-PERP.HYPERLIQUID must remain active`);
  }
});

test('Sleeve A v2: Spot-First 1:1 Delta-Matched Carry requires funding >= +0.0030%/hr & spread <= 3.0 bps', () => {
  const sol = makeAsset('SOL');
  // Baseline 0.00125%/hr must NOT trigger carry entry
  const lowFundingSol = makeAsset('SOL', {
    perpCtx: { ...sol.perpCtx, fundingHr: 0.0000125 },
  });
  assert.equal(evaluateCarryOpportunity(lowFundingSol, false).eligible, false);

  // High funding (+0.0035%/hr) + 2.54 bps combined spread enters carry
  const entry = evaluateCarryOpportunity(sol, false);
  assert.equal(entry.eligible, true);
  assert.equal(entry.action, 'ENTER_CARRY');

  // With 0 Spot held yet, Perp targetNotional is 0 (never runs ahead of Spot!); once $2,200 Spot held, Perp targets -$2,200 1:1
  const dualBeforeFill = buildDualSleeveTargets({
    assets: [sol],
    positionsBySymbol: new Map(),
    equity: 100_000,
  });
  assert.equal(dualBeforeFill.targets.get('SOL-USD').targetNotional, 14_000);
  assert.equal(dualBeforeFill.targets.get('SOL-PERP.HYPERLIQUID').targetNotional, 0);

  const heldAfterSlice1 = new Map([
    ['SOL-USD', { symbol: 'SOL-USD', qty: 18.64, qtyText: '18.64', markPrice: 118, notional: 2_200 }],
    ['SOL-PERP.HYPERLIQUID', { symbol: 'SOL-PERP.HYPERLIQUID', qty: -10, qtyText: '-10', markPrice: 118, notional: -1_180 }],
  ]);
  const dualAfterSlice1 = buildDualSleeveTargets({
    assets: [sol],
    positionsBySymbol: heldAfterSlice1,
    equity: 100_000,
  });
  assert.equal(dualAfterSlice1.targets.get('SOL-PERP.HYPERLIQUID').targetNotional, -2_200);

  // Hold while funding >= +0.0005%/hr; unwind when funding < +0.0005%/hr
  assert.equal(
    evaluateCarryOpportunity(makeAsset('SOL', { perpCtx: { ...sol.perpCtx, fundingHr: 0.000008 } }), true).action,
    'HOLD_CARRY',
  );
  assert.equal(
    evaluateCarryOpportunity(makeAsset('SOL', { perpCtx: { ...sol.perpCtx, fundingHr: 0.000003 } }), true).action,
    'UNWIND',
  );
});

test('Sleeve B v2: ER >= 0.30 routes Major Longs to Spot, Alt Longs & Shorts to Perps, plus 30m Flip-Lock & 6% Deadband', () => {
  const bullishEth = makeAsset('ETH', {
    perpCtx: {
      base: 'ETH',
      markPx: 1580,
      oraclePx: 1580,
      midPx: 1580,
      bid: 1579.9,
      ask: 1580.1,
      spreadBps: 1.26,
      fundingHr: 0.0000125,
      dayNtlVlm: 120_000_000,
    },
    spotQuote: { bid: 1579.8, ask: 1580.0, mid: 1579.9, bidSize: 15, askSize: 15, spreadBps: 1.27 },
  });
  const ethSig = evaluateDirectionalSignal(bullishEth, 0);
  assert.equal(ethSig.action, 'LONG');
  assert.equal(ethSig.targetInstrument.symbol, 'ETH-USD');
  assert.ok(ethSig.er >= 0.30);

  // Altcoin NEAR (no active Spot) routes LONG momentum to NEAR-PERP.HYPERLIQUID
  const bullishNear = makeAsset('NEAR', {
    perpCtx: {
      base: 'NEAR',
      markPx: 2.25,
      oraclePx: 2.25,
      midPx: 2.25,
      bid: 2.2495,
      ask: 2.2505,
      spreadBps: 4.44,
      fundingHr: 0.000010,
      dayNtlVlm: 25_000_000,
    },
  });
  assert.equal(bullishNear.spotInst, null);
  const nearLongSig = evaluateDirectionalSignal(bullishNear, 0);
  assert.equal(nearLongSig.action, 'LONG');
  assert.equal(nearLongSig.targetInstrument.symbol, 'NEAR-PERP.HYPERLIQUID');

  // Bearish candles route SHORT to Perp
  const downCandles = Array.from({ length: 44 }, (_, idx) => {
    const zig = idx % 3 === 0 ? 0.26 : -0.28;
    const basePx = 100 - idx * 0.23 + zig;
    return { t: idx * 900_000, o: basePx + 0.05, h: basePx + 0.2, l: basePx - 0.2, c: basePx, v: 900 };
  });
  assert.ok(computeKaufmanER(downCandles.map((c) => c.c), 16) >= 0.30);
  const bearishZec = makeAsset('ZEC', {
    candles: downCandles,
    perpCtx: {
      base: 'ZEC',
      markPx: 800,
      oraclePx: 800,
      midPx: 800,
      bid: 799.8,
      ask: 800.2,
      spreadBps: 5.0,
      fundingHr: 0.0000125,
      dayNtlVlm: 30_000_000,
    },
  });
  const shortSig = evaluateDirectionalSignal(bearishZec, 0);
  assert.equal(shortSig.action, 'SHORT');
  assert.equal(shortSig.targetInstrument.symbol, 'ZEC-PERP.HYPERLIQUID');

  // Verify 6% rebalance deadband & 30m flip-lock cooldown prevent churn
  const state = createInitialBotState(100_000, 10_000_000);
  const dual = buildDualSleeveTargets({
    assets: [bullishEth],
    positionsBySymbol: new Map([
      // Already held $9,000 ETH-USD vs $13,000 target -> $4,000 gap < $6,000 (6% deadband) -> 0 churn orders!
      ['ETH-USD', { symbol: 'ETH-USD', qty: 5.7, qtyText: '5.7', markPrice: 1580, notional: 9_006 }],
    ]),
    equity: 100_000,
  });
  const universe = new Map([['ETH-USD', bullishEth.spotInst]]);
  const planSteady = planRebalanceOrders({
    cappedTargets: enforceExposureCaps(dual.targets, dual.holdExistingSymbols, new Map(), 100_000),
    holdExistingSymbols: new Set(),
    positionsBySymbol: new Map([
      ['ETH-USD', { symbol: 'ETH-USD', qty: 5.7, qtyText: '5.7', markPrice: 1580, notional: 9_006 }],
    ]),
    universeBySymbol: universe,
    equity: 100_000,
    state,
    nowMs: 10_000_000,
  });
  assert.equal(planSteady.openOrders.length, 0);
  assert.equal(planSteady.closeOrders.length, 0);

  // 30m flip-lock blocks fresh entry until 30m expires
  recordSymbolFlipLock(state, 'ETH-USD', 10_000_000);
  assert.equal(isSymbolFlipLocked(state, 'ETH-USD', 10_000_000 + 20 * 60_000), true);
  assert.equal(isSymbolFlipLocked(state, 'ETH-USD', 10_000_000 + 31 * 60_000), false);
});

test('Seamless 00:00Z UTC Rollover, Dynamic High-Water-Mark Trailing Ratchet (v2.1), and -0.24% Hard Stop', () => {
  // Direct curve checks on computeRatchetFloor
  assert.equal(computeRatchetFloor(0.0017), null);
  assert.equal(computeRatchetFloor(0.0018), 0.0008); // +0.18% -> arm +0.08%
  assert.equal(computeRatchetFloor(0.0034), 0.0008);
  assert.equal(computeRatchetFloor(0.0035), 0.0021); // +0.35% -> +0.21% continuous trail begins
  assert.equal(computeRatchetFloor(0.0050), 0.0036); // +0.50% -> +0.36%
  assert.equal(computeRatchetFloor(0.0100), 0.0086); // +1.00% -> +0.86%
  assert.equal(computeRatchetFloor(0.0180), 0.0166); // +1.80% -> +1.66%

  const day1 = Date.parse('2026-12-28T23:50:00Z');
  const state = createInitialBotState(100_000, day1);

  // Healthy +0.10% open positions crossing 00:00:01Z MUST NOT flatten at midnight!
  const midnight01s = Date.parse('2026-12-29T00:00:01Z');
  let r = updateUtcSplitRatchet(state, 100_100, midnight01s);
  assert.equal(r.shouldFlattenAndRest, false, 'Healthy open positions must never flatten on 00:00Z rollover');
  assert.equal(state.utcDay, '2026-12-29');
  assert.equal(state.dayOpenEquity, 100_100);

  // Reaching +0.19% arms initial +0.08% floor WITHOUT flattening while trend continues!
  r = updateUtcSplitRatchet(state, 100_100 * 1.0019, midnight01s + 60_000);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.0008);

  // Trend extends uncapped to +0.50% -> trailing floor rises to +0.36% (still running!)
  r = updateUtcSplitRatchet(state, 100_100 * 1.0050, midnight01s + 120_000);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.0036);

  // Trend surges to +1.80% -> trailing floor rises to +1.66% (still running!)
  r = updateUtcSplitRatchet(state, 100_100 * 1.0180, midnight01s + 180_000);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.0166);

  // Minor dip to +1.70% (> +1.66% floor) keeps riding the breakout!
  r = updateUtcSplitRatchet(state, 100_100 * 1.0170, midnight01s + 210_000);
  assert.equal(r.shouldFlattenAndRest, false);

  // Pullback through +1.66% floor (to +1.65%) locks >91% of peak gain!
  r = updateUtcSplitRatchet(state, 100_100 * 1.0165, midnight01s + 240_000);
  assert.equal(r.shouldFlattenAndRest, true);
  assert.match(r.reason, /profit_ratchet_lock/);

  // Next day 00:00:00Z rolls seamlessly and unlocks
  const day3Midnight = Date.parse('2026-12-30T00:00:00Z');
  r = updateUtcSplitRatchet(state, 101_751.65, day3Midnight);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(state.dayOpenEquity, 101_751.65);

  // -0.24% hard daily stop triggers flatten
  r = updateUtcSplitRatchet(state, 101_751.65 * (1 - 0.00245), day3Midnight + 180_000);
  assert.equal(r.shouldFlattenAndRest, true);
  assert.match(r.reason, /hard_daily_stop/);
});

test('<= $2,200 & touchSize*0.85 slicing, HTTP 422 volume_cap details.max_qty*0.88 retry, and 90s cooldown', async () => {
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

  // Touch size = 1.0 ETH ($1,570) -> touchSize * 0.85 = 0.85 ETH ($1,334.50 <= $2,200)
  const cappedByTouch = capSliceQtyByTouchAndDollarLimit(8_000, {
    instrument: ethSpot,
    refPrice: 1570,
    askSize: 1.0,
  }, 'buy');
  assert.equal(cappedByTouch, '0.85');

  // HTTP 422 volume_cap with details.max_qty = "0.50" ($785 * 0.88 = $690.80 >= $250) retries immediately in same cycle!
  const st = createInitialBotState(100_000, 2_000_000);
  const attempts = [];
  const retryResult = await submitOrderWithAdaptiveVolumeCap({
    planned: {
      kind: 'open',
      symbol: 'ETH-USD',
      instrument: ethSpot,
      side: 'buy',
      type: 'limit',
      qty: '1.4',
      limitPrice: '1572',
      refPrice: 1570,
    },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async (payload) => {
      attempts.push(payload);
      if (attempts.length === 1) {
        const err = new Error('HTTP 422 volume_cap');
        err.status = 422;
        err.details = { reason: 'volume_cap', max_qty: '0.50' };
        throw err;
      }
      return { order: { id: 'ord_retry_ok', qty: payload.qty, status: 'accepted' }, receipt: { order_id: 'ord_retry_ok' } };
    },
    nowMs: 2_000_000,
  });
  assert.equal(retryResult.ok, true);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].qty, '0.44'); // 0.50 * 0.88 = 0.44 ETH
  assert.equal(isSymbolIn422Backoff(st, 'ETH-USD', 2_000_000 + 1000), false);

  // When details.max_qty * 0.88 notional < $250 (e.g. 0.05 ETH = $69), skips retry and sets ONLY 90s cooldown!
  const failResult = await submitOrderWithAdaptiveVolumeCap({
    planned: {
      kind: 'open',
      symbol: 'ETH-USD',
      instrument: ethSpot,
      side: 'buy',
      type: 'limit',
      qty: '1.4',
      limitPrice: '1572',
      refPrice: 1570,
    },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async () => {
      const err = new Error('HTTP 422 volume_cap');
      err.status = 422;
      err.details = { reason: 'volume_cap', max_qty: '0.05' };
      throw err;
    },
    nowMs: 3_000_000,
  });
  assert.equal(failResult.ok, false);
  assert.equal(isSymbolIn422Backoff(st, 'ETH-USD', 3_000_000 + 60_000), true);
  assert.equal(isSymbolIn422Backoff(st, 'ETH-USD', 3_000_000 + 95_000), false, 'Cooldown must expire after 90s, never 10m');
});

test('PREDICTED.json v2 schema, Hyperliquid <= 5 sig-fig / integer perp prices, HOLD_EXISTING, and Triple-Lock Bind', () => {
  const predictedBytes = readFileSync(resolve('PREDICTED.json'));
  const parsed = validatePredictedPayload(predictedBytes);
  assert.equal(parsed.handle, 'helios-spot-perp-quant');
  assert.equal(parsed.order.symbol, 'BTC-USD');
  assert.match(parsed.order.client_order_id, /^mf1:[a-z2-7]{40}$/);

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
  assert.equal(formatLimitPrice(48675.53, btcPerp, 'buy'), '48676');

  // HOLD_EXISTING on transient quote blip
  const blipSol = makeAsset('SOL', { spotQuote: null });
  const positions = new Map([
    ['SOL-USD', { symbol: 'SOL-USD', qty: 20, qtyText: '20', avgCost: 60, markPrice: 60, notional: 1200 }],
    ['SOL-PERP.HYPERLIQUID', { symbol: 'SOL-PERP.HYPERLIQUID', qty: -20, qtyText: '-20', avgCost: 60, markPrice: 60, notional: -1200 }],
  ]);
  const dual = buildDualSleeveTargets({ assets: [blipSol], positionsBySymbol: positions, equity: 100_000 });
  assert.equal(dual.holdExistingSymbols.has('SOL-USD'), true);
  assert.equal(dual.holdExistingSymbols.has('SOL-PERP.HYPERLIQUID'), true);

  // Directional -1.35% stop spares carry pairs
  const st = createInitialBotState(100_000, 5_000_000);
  const stopped = detectDirectionalLegStops(
    new Map([
      ['ETH-USD', { symbol: 'ETH-USD', qty: 4, avgCost: 1600, markPrice: 1575, notional: 6300 }],
      ['SOL-USD', { symbol: 'SOL-USD', qty: 20, avgCost: 60, markPrice: 58, notional: 1160 }],
    ]),
    new Set(['SOL']),
    st,
    5_000_000,
  );
  assert.equal(stopped.has('ETH-USD'), true);
  assert.equal(stopped.has('SOL-USD'), false);

  // Triple-lock bind protection
  const bindInfo = { orderId: parsed.receipt.order_id, clientOrderId: parsed.order.client_order_id };
  assert.equal(isProtectedBindOrder({ id: parsed.receipt.order_id, symbol: 'ETH-USD', side: 'buy' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_x', client_order_id: 'mf1:zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_x', client_order_id: 'x', symbol: 'BTC-USD', side: 'buy', limit_price: '1' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_race', client_order_id: 'mf1.deadbeef.1', symbol: 'BTC-USD', side: 'buy', limit_price: '48500' }, bindInfo), false);
});
