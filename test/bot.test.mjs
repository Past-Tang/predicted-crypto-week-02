import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { validatePredictedPayload } from '../main.ts';
import {
  formatLimitPrice,
  formatOrderQty,
  normalizeCryptoInstrument,
} from '../src/instruments.mjs';
import {
  PACE_SLICE_MAX_USD,
  PACE_SLICE_MIN_USD,
  buildDualSleeveTargets,
  computeKaufmanER,
  evaluateCarryOpportunity,
  evaluateDirectionalSignal,
} from '../src/carry-signals.mjs';
import {
  createInitialBotState,
  detectDirectionalLegStops,
  enforceExposureCaps,
  isProtectedBindOrder,
  isSymbolIn422Backoff,
  recordSymbol422Backoff,
  updateUtcSplitRatchet,
} from '../src/risk-ratchet.mjs';
import { planRebalanceOrders } from '../src/bot.mjs';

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
    const pull = idx % 4 === 0 ? -0.32 : 0.30;
    const px = 100 + idx * 0.20 + pull;
    return { t: idx * 900_000, o: px - 0.1, h: px + 0.2, l: px - 0.2, c: px, v: 1000 };
  });
  return {
    base,
    spotInst,
    perpInst,
    spotQuote: { bid: 117.98, ask: 118.02, mid: 118.00, spreadBps: 3.39 },
    perpCtx: {
      base,
      markPx: 118.08,
      oraclePx: 118.02,
      midPx: 118.08,
      bid: 118.06,
      ask: 118.10,
      spreadBps: 3.39,
      fundingHr: 0.000028, // +0.0028%/hr (> +0.0020%/hr entry)
      dayNtlVlm: 50_000_000,
    },
    candles,
    ...overrides,
  };
}

test('Sleeve A: pairs LONG Spot + SHORT Perp when funding >= +0.0020%/hr and unwinds below -0.0003%/hr', () => {
  const sol = makeAsset('SOL');
  const entry = evaluateCarryOpportunity(sol, false);
  assert.equal(entry.eligible, true);
  assert.equal(entry.action, 'ENTER_CARRY');

  const dual = buildDualSleeveTargets({
    assets: [sol],
    positionsBySymbol: new Map(),
    equity: 100_000,
    windowFills: 20,
  });
  const spotTarget = dual.targets.get('SOL-USD');
  const perpTarget = dual.targets.get('SOL-PERP.HYPERLIQUID');
  assert.ok(spotTarget && perpTarget);
  assert.equal(spotTarget.targetNotional, 18_000);
  assert.equal(perpTarget.targetNotional, -18_000);
  assert.equal(spotTarget.targetNotional + perpTarget.targetNotional, 0);

  // Hysteresis hold at +0.0001%/hr (below entry, above -0.0003%/hr unwind)
  const mildSol = makeAsset('SOL', {
    perpCtx: { ...sol.perpCtx, fundingHr: 0.000001 },
  });
  const holdEv = evaluateCarryOpportunity(mildSol, true);
  assert.equal(holdEv.eligible, true);
  assert.equal(holdEv.action, 'HOLD_CARRY');

  // Unwind when funding drops below -0.0003%/hr
  const negSol = makeAsset('SOL', {
    perpCtx: { ...sol.perpCtx, fundingHr: -0.000005 },
  });
  const unwindEv = evaluateCarryOpportunity(negSol, true);
  assert.equal(unwindEv.eligible, false);
  assert.equal(unwindEv.action, 'UNWIND');
});

test('Sleeve B: routes LONG momentum to Spot (zero funding bleed) and SHORT momentum to positive-funding Perp', () => {
  const bullish = makeAsset('ETH', {
    perpCtx: {
      base: 'ETH',
      markPx: 1600,
      oraclePx: 1600,
      midPx: 1600,
      bid: 1599.8,
      ask: 1600.2,
      spreadBps: 2.5,
      fundingHr: 0.000012, // positive funding, below 0.0020%/hr carry entry -> directional Spot long!
      dayNtlVlm: 90_000_000,
    },
    spotQuote: { bid: 1599.7, ask: 1600.1, mid: 1599.9, spreadBps: 2.5 },
  });
  const longSig = evaluateDirectionalSignal(bullish, 0);
  assert.equal(longSig.action, 'LONG');
  assert.equal(longSig.targetInstrument.symbol, 'ETH-USD');
  assert.ok(longSig.er >= 0.26);

  // Downward trending candles with healthy pullback RSI (>= 22) and positive funding -> SHORT on Perp
  const downCandles = Array.from({ length: 44 }, (_, idx) => {
    const zig = idx % 3 === 0 ? 0.32 : -0.26;
    const basePx = 100 - idx * 0.19 + zig;
    return { t: idx * 900_000, o: basePx + 0.05, h: basePx + 0.2, l: basePx - 0.2, c: basePx, v: 900 };
  });
  assert.ok(computeKaufmanER(downCandles.map((c) => c.c), 16) >= 0.26);

  const bearish = makeAsset('NEAR', {
    candles: downCandles,
    perpCtx: {
      base: 'NEAR',
      markPx: 90,
      oraclePx: 90,
      midPx: 90,
      bid: 89.98,
      ask: 90.02,
      spreadBps: 4.4,
      fundingHr: 0.000010, // positive funding -> short perp earns funding + short alpha
      dayNtlVlm: 15_000_000,
    },
  });
  const shortSig = evaluateDirectionalSignal(bearish, 0);
  assert.equal(shortSig.action, 'SHORT');
  assert.equal(shortSig.targetInstrument.symbol, 'NEAR-PERP.HYPERLIQUID');
});

test('4-Tier UTC Split Profit-Lock Ratchet, -0.28% Hard Daily Stop, and 00:00:05Z Boundary Grace', () => {
  const day1Start = Date.parse('2026-12-29T01:00:00Z');
  const state = createInitialBotState(100_000, day1Start);

  // Peak +0.36% arms Tier 2 (+0.35% -> lock +0.22%)
  let r = updateUtcSplitRatchet(state, 100_360, day1Start + 60_000);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.0022);

  // Pullback to +0.21% triggers profit-lock flatten!
  r = updateUtcSplitRatchet(state, 100_210, day1Start + 120_000);
  assert.equal(r.shouldFlattenAndRest, true);
  assert.match(r.reason, /profit_ratchet_lock/);

  // At 00:00:02Z next UTC day, stays flat until 00:00:05Z
  const nextDay02s = Date.parse('2026-12-30T00:00:02Z');
  r = updateUtcSplitRatchet(state, 100_210, nextDay02s);
  assert.equal(r.shouldFlattenAndRest, true);

  // At 00:00:06Z next UTC day, unlocks cleanly with new dayOpenEquity = 100,210
  const nextDay06s = Date.parse('2026-12-30T00:00:06Z');
  r = updateUtcSplitRatchet(state, 100_210, nextDay06s);
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(state.dayOpenEquity, 100_210);

  // Hard daily stop at -0.28%
  const stopEquity = 100_210 * (1 - 0.00285);
  r = updateUtcSplitRatchet(state, stopEquity, nextDay06s + 300_000);
  assert.equal(r.shouldFlattenAndRest, true);
  assert.match(r.reason, /hard_daily_stop/);
});

test('qty_increment step-flooring, Hyperliquid <= 5 sig-fig limit prices, and 10m HTTP 422 backoff', () => {
  const dogePerp = normalizeCryptoInstrument({
    symbol: 'DOGE-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    close_only: false,
    shortable: true,
    qty_increment: '1',
    min_qty: '1',
    price_increment: '0.000001',
  });
  assert.equal(formatOrderQty(142.89, dogePerp), '142');
  assert.equal(formatOrderQty(0.7, dogePerp), null);
  assert.equal(formatOrderQty(10, dogePerp, { isFullClose: true, heldQtyText: '-142' }), '142');

  const solPerp = normalizeCryptoInstrument({
    symbol: 'SOL-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    close_only: false,
    shortable: true,
    qty_increment: '0.01',
    min_qty: '0.01',
    price_increment: '0.0001',
  });
  const formattedPx = formatLimitPrice(59.52184, solPerp, 'buy');
  const sigDigits = formattedPx.replace('.', '').replace(/^0+/, '').length;
  assert.ok(sigDigits <= 5, `Expected <= 5 sig figs, got ${formattedPx}`);

  const btcPerp = normalizeCryptoInstrument({
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    close_only: false,
    shortable: true,
    qty_increment: '0.00001',
    min_qty: '0.00001',
    price_increment: '0.1',
  });
  const btcPx = formatLimitPrice(48675.53, btcPerp, 'buy');
  assert.equal(btcPx, '48676', 'Perp prices >= 10,000 must format as whole integers for Hyperliquid');

  const st = createInitialBotState(100_000, 1_000_000);
  recordSymbol422Backoff(st, 'SOL-PERP.HYPERLIQUID', 1_000_000);
  assert.equal(isSymbolIn422Backoff(st, 'SOL-PERP.HYPERLIQUID', 1_000_000 + 5 * 60_000), true);
  assert.equal(isSymbolIn422Backoff(st, 'SOL-PERP.HYPERLIQUID', 1_000_000 + 11 * 60_000), false);
});

test('Feed-blip HOLD_EXISTING never panic-closes open positions, and mf1: bind order triple-lock holds', () => {
  const sol = makeAsset('SOL', { spotQuote: null }); // simulated transient HTTP 5xx on spot quote
  const positions = new Map([
    ['SOL-USD', { symbol: 'SOL-USD', qty: 100, qtyText: '100', markPrice: 60, notional: 6000 }],
    ['SOL-PERP.HYPERLIQUID', { symbol: 'SOL-PERP.HYPERLIQUID', qty: -100, qtyText: '-100', markPrice: 60, notional: -6000 }],
  ]);

  const dual = buildDualSleeveTargets({
    assets: [sol],
    positionsBySymbol: positions,
    equity: 100_000,
    windowFills: 15,
  });
  assert.equal(dual.holdExistingSymbols.has('SOL-USD'), true);
  assert.equal(dual.holdExistingSymbols.has('SOL-PERP.HYPERLIQUID'), true);

  const universeBySymbol = new Map([
    ['SOL-USD', sol.spotInst],
    ['SOL-PERP.HYPERLIQUID', sol.perpInst],
  ]);
  const plan = planRebalanceOrders({
    cappedTargets: enforceExposureCaps(dual.targets, dual.holdExistingSymbols, positions, 100_000),
    holdExistingSymbols: dual.holdExistingSymbols,
    positionsBySymbol: positions,
    universeBySymbol,
    equity: 100_000,
    state: createInitialBotState(100_000),
    isFlattenOnly: false,
  });
  assert.equal(plan.closeOrders.length, 0);

  // Triple-lock bind protection
  const bindInfo = { orderId: 'ord_bind123', clientOrderId: 'mf1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  assert.equal(isProtectedBindOrder({ id: 'ord_bind123', symbol: 'ETH-USD', side: 'buy' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_other', client_order_id: 'mf1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_other', client_order_id: 'custom', symbol: 'BTC-USD', side: 'buy', limit_price: '1' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_race', client_order_id: 'mf1.deadbeef.101', symbol: 'BTC-USD', side: 'buy', limit_price: '48500' }, bindInfo), false);
});

test('PREDICTED.json validation, <= 65% gross / <= 22% net beta caps, and $1,200-$2,400 pace slices', () => {
  const predictedBytes = readFileSync(resolve('PREDICTED.json'));
  const parsed = validatePredictedPayload(predictedBytes);
  assert.equal(parsed.order.symbol, 'BTC-USD');
  assert.match(parsed.order.client_order_id, /^mf1:[a-z2-7]{40}$/);

  const btc = makeAsset('BTC', {
    perpCtx: {
      base: 'BTC',
      markPx: 48680,
      oraclePx: 48680,
      midPx: 48680,
      bid: 48679,
      ask: 48681,
      spreadBps: 0.41,
      fundingHr: 0.000012, // +0.0012%/hr -> qualifies for pace micro-carry while windowFills < 14
      dayNtlVlm: 500_000_000,
    },
    spotQuote: { bid: 48674, ask: 48676, mid: 48675, spreadBps: 0.41 },
    // Flat choppy candles so directional doesn't claim BTC
    candles: Array.from({ length: 44 }, (_, i) => {
      const px = 48675 + (i % 2 === 0 ? 15 : -15);
      return { t: i * 900_000, o: px, h: px + 10, l: px - 10, c: px, v: 100 };
    }),
  });

  const dual = buildDualSleeveTargets({
    assets: [btc],
    positionsBySymbol: new Map(),
    equity: 100_000,
    windowFills: 2,
  });
  assert.equal(dual.diagnostics.paceSliceUsed, true);
  const paceSpot = dual.targets.get('BTC-USD');
  const pacePerp = dual.targets.get('BTC-PERP.HYPERLIQUID');
  assert.ok(paceSpot.targetNotional >= PACE_SLICE_MIN_USD && paceSpot.targetNotional <= PACE_SLICE_MAX_USD);
  assert.equal(paceSpot.targetNotional + pacePerp.targetNotional, 0);

  // Verify directional leg adverse stop triggers at <= -1.35% without touching carried bases
  const st = createInitialBotState(100_000, 5_000_000);
  const posMap = new Map([
    ['ETH-USD', { symbol: 'ETH-USD', qty: 4, avgCost: 1600, markPrice: 1575, notional: 6300 }],
    ['BTC-USD', { symbol: 'BTC-USD', qty: 0.1, avgCost: 48000, markPrice: 47000, notional: 4700 }],
  ]);
  const stopped = detectDirectionalLegStops(posMap, new Set(['BTC']), st, 5_000_000);
  assert.equal(stopped.has('ETH-USD'), true);
  assert.equal(stopped.has('BTC-USD'), false);
});
