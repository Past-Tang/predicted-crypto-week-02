import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { ENGINE_BUILD_TAG, verifyPredictedFileAt } from '../main.ts';
import {
  computeBoundedEntryLimitPrice,
  formatLimitPrice,
  normalizeCryptoInstrument,
  sanitizeClosedCandles,
} from '../src/instruments.mjs';
import {
  ENABLE_NEW_CARRY,
  buildDualSleeveTargets,
  evaluateDirectionalSignal,
  validatePerpDirectionalRoute,
} from '../src/carry-signals.mjs';
import {
  CONTEST_CLOSE_FLATTEN_UTC_MS,
  computeRatchetFloor,
  computeWave2Parameters,
  createInitialBotState,
  detectDirectionalLegStops,
  enforceExposureCaps,
  isProtectedBindOrder,
  isSymbolFlipLocked,
  loadPersistentState,
  updateUtcSplitRatchet,
} from '../src/risk-ratchet.mjs';
import {
  buildNormalizedPositionsMap,
  capSliceQtyByTouchAndDollarLimit,
  planRebalanceOrders,
  submitOrderWithAdaptiveVolumeCap,
} from '../src/bot.mjs';

const NOW_MS = Date.parse('2027-01-01T04:00:00Z');

function buildClosedBars({ count, intervalMs, startPx, stepPerBar, nowMs = NOW_MS }) {
  // Align last closed bar end strictly <= nowMs
  const alignedEnd = Math.floor(nowMs / intervalMs) * intervalMs;
  const firstOpen = alignedEnd - count * intervalMs;
  return Array.from({ length: count }, (_, idx) => {
    const o = startPx + idx * stepPerBar;
    const c = o + stepPerBar;
    const high = Math.max(o, c) + Math.abs(stepPerBar) * 0.25;
    const low = Math.min(o, c) - Math.abs(stepPerBar) * 0.25;
    return { t: firstOpen + idx * intervalMs, o, h: high, l: low, c, v: 2500 };
  });
}

function makeV4Asset(base, direction = 1, overrides = {}) {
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
  const step15m = direction > 0 ? 0.35 : -0.35;
  const step1h = direction > 0 ? 1.20 : -1.20;
  const candles = buildClosedBars({
    count: 56,
    intervalMs: 15 * 60 * 1000,
    startPx: direction > 0 ? 100 : 140,
    stepPerBar: step15m,
  });
  const candles1h = buildClosedBars({
    count: 36,
    intervalMs: 60 * 60 * 1000,
    startPx: direction > 0 ? 80 : 165,
    stepPerBar: step1h,
  });
  const lastClose = candles[candles.length - 1].c;
  const l2Bids = [{ px: lastClose - 0.01, sz: 1200 }, { px: lastClose - 0.03, sz: 2500 }];
  const l2Asks = [{ px: lastClose + 0.01, sz: 1200 }, { px: lastClose + 0.03, sz: 2500 }];

  return {
    base,
    spotInst,
    perpInst,
    spotQuote: spotInst
      ? {
          bid: lastClose - 0.01,
          ask: lastClose + 0.01,
          mid: lastClose,
          bidSize: 500,
          askSize: 500,
          spreadBps: (0.02 / lastClose) * 10_000,
          quotedAtMs: NOW_MS,
        }
      : null,
    perpCtx: {
      base,
      markPx: lastClose,
      oraclePx: lastClose,
      midPx: lastClose,
      bid: lastClose - 0.01,
      ask: lastClose + 0.01,
      spreadBps: (0.02 / lastClose) * 10_000,
      fundingHr: 0.000010,
      dayNtlVlm: 95_000_000,
      quotedAtMs: NOW_MS,
      fundingTimestampMs: NOW_MS,
      oracleTimestampMs: NOW_MS,
      l2Book: {
        base,
        bid: lastClose - 0.01,
        ask: lastClose + 0.01,
        mid: lastClose,
        spreadBps: (0.02 / lastClose) * 10_000,
        bids: l2Bids,
        asks: l2Asks,
      },
    },
    candles,
    candles1h,
    ...overrides,
  };
}

test('v4.0 Continuous Profit Trail, Wave-2 Banked Floor (+0.7064% -> +0.49448% floor / +0.60044% stop), No Wave 3, & Migration Lock', () => {
  // 1. Exact continuous profit floor curve P(h)
  assert.equal(computeRatchetFloor(0.0119, 0), null);
  assert.equal(computeRatchetFloor(0.0120, 0.0090), null, 'Requires >= +0.40% excursion above wave entry');
  assert.equal(computeRatchetFloor(0.0120, 0), 0.0040); // +0.40% at +1.20%
  assert.equal(computeRatchetFloor(0.0240, 0), 0.0130); // +1.30% at +2.40% (100% continuous!)
  assert.equal(computeRatchetFloor(0.0360, 0), 0.0250); // +2.50% at +3.60%
  assert.equal(computeRatchetFloor(0.0560, 0), 0.0450); // +4.50% at +5.60%

  // 2. Exact audit Wave-2 derivation at confirmed flat +0.7064%
  const w2Params = computeWave2Parameters(0.007064, -0.0085);
  assert.equal(w2Params.eligible, true);
  assert.equal(w2Params.durableFloorReturn, 0.0049448);
  assert.equal(w2Params.waveRiskBudget, 0.0010596);

  // 3. Migration of v3.0 2026-12-31 locked state ($100,120.77 open -> $101,578.76 peak -> $100,827.97 locked) stays REST!
  const tmpDir = mkdtempSync(join(tmpdir(), 'helios-v4-state-'));
  try {
    const stateFile = join(tmpDir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({
      utcDay: '2026-12-31',
      dayOpenEquity: 100_120.765123,
      dayPeakEquity: 101_578.764146,
      ratchetFloorReturn: 0.0085,
      dailyLocked: true,
      dailyLockReason: 'profit_ratchet_lock_0.85pct',
      windowFills: 173,
    }));
    const dec31Afternoon = Date.parse('2026-12-31T17:00:00Z');
    const migrated = loadPersistentState(stateFile, 100_827.97, dec31Afternoon);
    const rDec31 = updateUtcSplitRatchet(migrated, 100_827.97, dec31Afternoon, {
      executableEquity: 100_827.97,
      hasExposure: false,
      hasWorkingNonBindOrders: false,
    });
    assert.equal(rDec31.wavePhase, 'REST');
    assert.equal(rDec31.shouldFlattenAndRest, true);
    assert.equal(rDec31.allowNewOpens, false);

    // Corrupt state file freezes in FLATTENING instead of dropping lock
    writeFileSync(stateFile, '{corrupt json');
    const corrupt = loadPersistentState(stateFile, 100_827.97, dec31Afternoon);
    const rCorrupt = updateUtcSplitRatchet(corrupt, 100_827.97, dec31Afternoon);
    assert.equal(rCorrupt.shouldFlattenAndRest, true);
    assert.equal(rCorrupt.allowNewOpens, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Full Two-Wave lifecycle on 2027-01-01 -> Wave 1 -> Confirmed Flat -> 15m Cooldown -> Wave 2 -> REST (no Wave 3)
  const jan1Start = Date.parse('2027-01-01T01:00:00Z');
  const st = createInitialBotState(100_000, jan1Start);
  let r = updateUtcSplitRatchet(st, 100_000, jan1Start, { executableEquity: 100_000, hasExposure: true });
  assert.equal(r.wavePhase, 'ACTIVE');
  assert.equal(r.operatingStopReturn, -0.0065);

  // Peak +1.45% -> P(h) = 0.0040 + 0.75*(0.0025) = +0.5875%, T = +0.6875%
  r = updateUtcSplitRatchet(st, 101_450, jan1Start + 60_000, { executableEquity: 101_450, hasExposure: true });
  assert.equal(r.shouldFlattenAndRest, false);
  assert.equal(r.ratchetFloorReturn, 0.005875);

  // Pullback to +0.68% (<= T = +0.6875%) triggers FLATTENING; rebound while still exposed does NOT cancel exit!
  r = updateUtcSplitRatchet(st, 100_680, jan1Start + 120_000, { executableEquity: 100_680, hasExposure: true });
  assert.equal(r.wavePhase, 'FLATTENING');
  r = updateUtcSplitRatchet(st, 101_100, jan1Start + 130_000, { executableEquity: 101_100, hasExposure: true });
  assert.equal(r.wavePhase, 'FLATTENING', 'Rebound must not clear FLATTENING before flat confirmation');

  // Snapshot 1 flat at +0.7064% ($100,706.40) -> still FLATTENING (requires 2 consecutive flat snapshots)
  r = updateUtcSplitRatchet(st, 100_706.40, jan1Start + 180_000, {
    executableEquity: 100_706.40,
    hasExposure: false,
    hasWorkingNonBindOrders: false,
  });
  assert.equal(r.wavePhase, 'FLATTENING');

  // Snapshot 2 confirmed flat -> banks F_new = +0.49448%, enters COOLDOWN for Wave 2 with T = +0.60044%
  r = updateUtcSplitRatchet(st, 100_706.40, jan1Start + 200_000, {
    executableEquity: 100_706.40,
    hasExposure: false,
    hasWorkingNonBindOrders: false,
  });
  assert.equal(r.waveIndex, 2);
  assert.equal(r.wavePhase, 'COOLDOWN');
  assert.equal(r.allowNewOpens, false);
  assert.equal(st.durableFloorReturn, 0.0049448);

  // After >= 15m and next closed 15m bar -> READY for Wave 2 with operating stop +0.60044%!
  const afterCooldown = jan1Start + 200_000 + 16 * 60_000;
  r = updateUtcSplitRatchet(st, 100_706.40, afterCooldown, {
    executableEquity: 100_706.40,
    hasExposure: false,
    hasWorkingNonBindOrders: false,
  });
  assert.equal(r.wavePhase, 'READY');
  assert.equal(r.allowNewOpens, true);
  assert.equal(r.operatingStopReturn, 0.0060044);

  // Wave 2 takes small trade, hits Wave-2 operating stop at +0.595% -> flattens -> transitions to REST (no Wave 3!)
  updateUtcSplitRatchet(st, 100_595, afterCooldown + 60_000, { executableEquity: 100_595, hasExposure: true });
  updateUtcSplitRatchet(st, 100_590, afterCooldown + 90_000, { executableEquity: 100_590, hasExposure: false });
  r = updateUtcSplitRatchet(st, 100_590, afterCooldown + 100_000, { executableEquity: 100_590, hasExposure: false });
  assert.equal(r.wavePhase, 'REST');
  assert.equal(r.dailyLocked, undefined);
  assert.equal(st.dailyLocked, true);

  // Pre-contest-close guard at 2027-01-04T21:46Z forces REST cash flatten
  const closeSt = createInitialBotState(105_000, CONTEST_CLOSE_FLATTEN_UTC_MS - 600_000);
  const rClose = updateUtcSplitRatchet(closeSt, 105_000, CONTEST_CLOSE_FLATTEN_UTC_MS + 60_000);
  assert.equal(rClose.wavePhase, 'REST');
  assert.equal(rClose.shouldFlattenAndRest, true);
});

test('v4.0 Signal Hygiene: Closed Bars Only, Monotonic RSI 100/0 Breakouts, Reroute Validation, & Disabled New Carry', () => {
  assert.equal(ENABLE_NEW_CARRY, false);

  // 1. sanitizeClosedCandles drops open unclosed bar and non-contiguous gap prefix
  const interval15m = 15 * 60 * 1000;
  const rawBars = [
    { t: NOW_MS - 5 * interval15m, o: 100, h: 101, l: 99, c: 100.5, v: 10 }, // gap after this bar!
    { t: NOW_MS - 3 * interval15m, o: 101, h: 102, l: 100, c: 101.5, v: 10 },
    { t: NOW_MS - 2 * interval15m, o: 101.5, h: 103, l: 101, c: 102.5, v: 10 },
    { t: NOW_MS - 1 * interval15m, o: 102.5, h: 104, l: 102, c: 103.5, v: 10 },
    { t: NOW_MS - 60_000, o: 103.5, h: 105, l: 103, c: 104.5, v: 10 }, // OPEN BAR (t + 15m > NOW_MS) -> dropped!
  ];
  const cleanBars = sanitizeClosedCandles(rawBars, interval15m, NOW_MS);
  assert.equal(cleanBars.length, 3);
  assert.equal(cleanBars[cleanBars.length - 1].c, 103.5);

  // 2. Pure monotonic uptrend (RSI = 100, ER = 1.0) and monotonic downtrend (RSI = 0, ER = 1.0) BOTH PASS!
  const bullBtc = makeV4Asset('BTC', 1);
  const longSig = evaluateDirectionalSignal(bullBtc, 0, { nowMs: NOW_MS });
  assert.equal(longSig.action, 'LONG');
  assert.equal(longSig.rsi, 100);
  assert.equal(longSig.legFrac, 0.55);
  assert.equal(longSig.targetInstrument.symbol, 'BTC-USD');

  const bearNear = makeV4Asset('NEAR', -1);
  const shortSig = evaluateDirectionalSignal(bearNear, 0, { nowMs: NOW_MS });
  assert.equal(shortSig.action, 'SHORT');
  assert.equal(shortSig.legFrac, 0.55);
  assert.equal(shortSig.targetInstrument.symbol, 'NEAR-PERP.HYPERLIQUID');

  // 3. Missing 1h bars block fresh opens (FLAT) while holding existing positions without adding (HOLD_EXISTING)
  const noHourly = makeV4Asset('ETH', 1, { candles1h: [] });
  assert.equal(evaluateDirectionalSignal(noHourly, 0, { nowMs: NOW_MS }).action, 'FLAT');
  assert.equal(evaluateDirectionalSignal(noHourly, 1, { nowMs: NOW_MS }).action, 'HOLD_EXISTING');

  // 4. Spot-to-Perp Reroute Validation: ETH is 2nd Major Long after BTC takes the single Spot slot.
  //    When ETH-PERP has a wide 33.9 bps spread or high +0.0045%/hr funding, reroute MUST BE REJECTED!
  const badPerpEth = makeV4Asset('ETH', 1);
  badPerpEth.perpCtx = {
    ...badPerpEth.perpCtx,
    bid: badPerpEth.spotQuote.mid * (1 - 0.0017),
    ask: badPerpEth.spotQuote.mid * (1 + 0.0017),
    spreadBps: 33.9,
    fundingHr: 0.000045,
    l2Book: null,
  };
  assert.equal(validatePerpDirectionalRoute(badPerpEth, 1, NOW_MS).ok, false);

  const dualRejectedReroute = buildDualSleeveTargets({
    assets: [bullBtc, badPerpEth],
    positionsBySymbol: new Map(),
    equity: 100_000,
    config: { nowMs: NOW_MS },
  });
  assert.equal(dualRejectedReroute.targets.has('BTC-USD'), true);
  assert.equal(dualRejectedReroute.targets.has('ETH-PERP.HYPERLIQUID'), false, '33.9 bps Perp reroute must be rejected');
  assert.equal(dualRejectedReroute.targets.has('ETH-USD'), false);

  // When SOL-PERP has tight 1.5 bps spread & +0.0010%/hr funding, reroute succeeds cleanly!
  const goodRerouteSol = makeV4Asset('SOL', 1);
  const dualValidReroute = buildDualSleeveTargets({
    assets: [bullBtc, goodRerouteSol],
    positionsBySymbol: new Map(),
    equity: 100_000,
    config: { nowMs: NOW_MS },
  });
  assert.equal(dualValidReroute.targets.has('BTC-USD'), true);
  assert.equal(dualValidReroute.targets.has('SOL-PERP.HYPERLIQUID'), true);
  assert.equal(dualValidReroute.diagnostics.carryPairs.length, 0);
});

test('v4.0 LCM Tick-Grid & Precision Formatting + Thin-Touch Skip (No <$250 Bypass) + Stale Quote Rejection', () => {
  // Instrument where price_increment = 0.0025 and 5-sig-fig step at ~59.5 is 0.001 -> LCM grid = 0.005!
  const customPerp = normalizeCryptoInstrument({
    symbol: 'SOL-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    shortable: true,
    qty_increment: '0.01',
    min_qty: '0.01',
    price_increment: '0.0025',
  });
  const buyCapPx = formatLimitPrice(59.5089, customPerp, 'buy', 'protective');
  assert.equal(buyCapPx, '59.505', 'Buy cap must floor onto LCM(0.0025, 0.001)=0.005 grid with <= 5 sig figs');
  assert.ok(Math.abs(Math.round(Number(buyCapPx) / 0.0025) - Number(buyCapPx) / 0.0025) < 1e-9);

  const sellFloorPx = formatLimitPrice(59.5011, customPerp, 'sell', 'protective');
  assert.equal(sellFloorPx, '59.505', 'Sell floor must ceil onto LCM(0.0025, 0.001)=0.005 grid');

  // Thin Spot touch: 1 unit at $120 ($120 * 50% = $60 < $250) MUST return null (never bypass to 10 units!)
  const solSpot = makeV4Asset('SOL', 1).spotInst;
  const thinQty = capSliceQtyByTouchAndDollarLimit(5_000, {
    instrument: solSpot,
    refPrice: 120,
    askSize: 1.0,
  }, 'buy', 100_000);
  assert.equal(thinQty, null, 'Depth-capped Spot slice below $250 must skip, never bypass touch cap');

  // Stale quote (> 2s old) rejected on fresh entry
  const staleSol = makeV4Asset('SOL', 1);
  staleSol.perpCtx.quotedAtMs = NOW_MS - 5_000;
  staleSol.spotQuote.quotedAtMs = NOW_MS - 5_000;
  assert.equal(evaluateDirectionalSignal(staleSol, 0, { nowMs: NOW_MS }).action, 'FLAT');

  // Bounded crossing limit returns null if legal grid price cannot cross touch
  const tightStepPerp = normalizeCryptoInstrument({
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    instrument_type: 'perp',
    status: 'active',
    tradable: true,
    shortable: true,
    qty_increment: '0.00001',
    min_qty: '0.00001',
    price_increment: '50', // huge $50 tick > 6 bps collar at $50,000 -> cannot cross $50,010 ask without violating collar!
  });
  assert.equal(
    computeBoundedEntryLimitPrice({ side: 'buy', bid: 50_000, ask: 50_010, mid: 50_005, instrument: tightStepPerp }),
    null,
  );
});

test('v4.0 Execution Bugfixes: Smaller-Only 422 Retry, 0-Fill Ack Accounting, Idempotent Replay, & Markless Short Flatten', async () => {
  const solPerp = makeV4Asset('SOL', 1).perpInst;
  const st = createInitialBotState(100_000, NOW_MS);

  // 1. Smaller-only 422 volume_cap retry: requested 10 units, venue returns max_qty = 100 -> retry MUST NOT exceed 10!
  const seenQtys = [];
  const resOversizedCap = await submitOrderWithAdaptiveVolumeCap({
    planned: {
      kind: 'open',
      symbol: 'SOL-PERP.HYPERLIQUID',
      instrument: solPerp,
      side: 'buy',
      type: 'limit',
      qty: '10',
      limitPrice: '120',
      refPrice: 120,
    },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async (payload) => {
      seenQtys.push(Number(payload.qty));
      if (seenQtys.length === 1) {
        const err = new Error('HTTP 422 volume_cap');
        err.status = 422;
        err.details = { reason: 'volume_cap', max_qty: '100' };
        throw err;
      }
      return { order: { id: 'ord_1', qty: payload.qty, filled_qty: '0', status: 'accepted' }, receipt: { order_id: 'ord_1' } };
    },
    nowMs: NOW_MS,
  });
  assert.equal(resOversizedCap.ok, true);
  assert.deepEqual(seenQtys, [10, 10], '422 retry must never inflate 10 units to 88 when max_qty=100');
  // Accepted with filled_qty='0' reports filledQty === 0 and tracks pending order!
  assert.equal(resOversizedCap.filledQty, 0);
  assert.equal(resOversizedCap.isTerminal, false);
  assert.ok(st.pendingOrders['SOL-PERP.HYPERLIQUID']);

  // Smaller max_qty = 6 downsizes to floorToStep(6 * 0.88) = 5.28
  let callCount2 = 0;
  const resSmaller = await submitOrderWithAdaptiveVolumeCap({
    planned: {
      kind: 'open',
      symbol: 'SOL-PERP.HYPERLIQUID',
      instrument: solPerp,
      side: 'buy',
      type: 'limit',
      qty: '10',
      limitPrice: '120',
      refPrice: 120,
    },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async (payload) => {
      callCount2 += 1;
      if (callCount2 === 1) {
        const err = new Error('HTTP 422 volume_cap');
        err.status = 422;
        err.details = { reason: 'volume_cap', max_qty: '6' };
        throw err;
      }
      return { order: { id: 'ord_2', qty: payload.qty, filled_qty: payload.qty, status: 'filled' }, receipt: { order_id: 'ord_2' } };
    },
    nowMs: NOW_MS,
  });
  assert.equal(resSmaller.filledQty, 5.28);
  assert.equal(resSmaller.isTerminal, true);

  // 2. Ambiguous network / 503 error replays with IDENTICAL client_order_id (idempotency!)
  const seenIds = [];
  await submitOrderWithAdaptiveVolumeCap({
    planned: {
      kind: 'open',
      symbol: 'SOL-PERP.HYPERLIQUID',
      instrument: solPerp,
      side: 'buy',
      type: 'limit',
      qty: '5',
      limitPrice: '120',
      refPrice: 120,
    },
    state: st,
    commit8: 'deadbeef',
    postOrderFn: async (payload) => {
      seenIds.push(payload.client_order_id);
      if (seenIds.length === 1) {
        const err = new Error('HTTP 503 signing_unavailable');
        err.status = 503;
        throw err;
      }
      return { order: { id: 'ord_3', qty: payload.qty, filled_qty: payload.qty, status: 'filled' }, receipt: { order_id: 'ord_3' } };
    },
    nowMs: NOW_MS,
  });
  assert.equal(seenIds.length, 2);
  assert.equal(seenIds[0], seenIds[1], 'Ambiguous 503 retry must reuse identical client_order_id');

  // 3. Markless Held Short Missing from Discovery MUST still flatten 100% with exact buy market order!
  const emptyUniverse = new Map();
  const rawMarklessPositions = [
    {
      symbol: 'MYSTERY-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      instrument_type: 'perp',
      qty: '-42.75',
      avg_cost: '15.20',
      // mark_price & market_value deliberately absent, and symbol absent from discovery!
    },
  ];
  const normPositions = buildNormalizedPositionsMap(rawMarklessPositions, emptyUniverse, new Map());
  const mysteryPos = normPositions.get('MYSTERY-PERP.HYPERLIQUID');
  assert.ok(mysteryPos);
  assert.ok(mysteryPos.notional < 0, 'Short position notional must strictly carry negative sign');

  const flattenPlan = planRebalanceOrders({
    cappedTargets: new Map(),
    holdExistingSymbols: new Set(),
    positionsBySymbol: normPositions,
    universeBySymbol: emptyUniverse,
    equity: 100_000,
    state: st,
    isFlattenOnly: true,
    allowNewOpens: false,
    isEmergencyStopFlatten: true,
    nowMs: NOW_MS,
  });
  assert.equal(flattenPlan.closeOrders.length, 1);
  assert.equal(flattenPlan.closeOrders[0].symbol, 'MYSTERY-PERP.HYPERLIQUID');
  assert.equal(flattenPlan.closeOrders[0].side, 'buy');
  assert.equal(flattenPlan.closeOrders[0].type, 'market');
  assert.equal(flattenPlan.closeOrders[0].qty, '42.75');
});

test('v4.0 Stressed-Stop Loss Budget, Same-Base Confirmed-Flat Cooldown, & PREDICTED.json Integrity', () => {
  assert.equal(ENGINE_BUILD_TAG, 'helios-spot-perp-quant/v4.0');
  const bindDoc = verifyPredictedFileAt(resolve('.'));
  assert.equal(bindDoc.handle, 'helios-spot-perp-quant');
  const bindInfo = { orderId: bindDoc.receipt.order_id, clientOrderId: bindDoc.order.client_order_id };
  assert.equal(isProtectedBindOrder({ id: bindDoc.receipt.order_id, symbol: 'BTC-USD', side: 'buy' }, bindInfo), true);
  assert.equal(isProtectedBindOrder({ id: 'ord_race', client_order_id: 'mf1.deadbeef.9', symbol: 'BTC-USD', side: 'buy', limit_price: '49000' }, bindInfo), false);

  // Stressed-stop loss budget scales 4 simultaneous positions so total stressed stop loss <= remainingLossBudgetDollars
  const a1 = makeV4Asset('BTC', 1);
  const a2 = makeV4Asset('SOL', 1);
  const a3 = makeV4Asset('NEAR', -1); // opposite side receives ZERO diversification credit in stressed loss budget!
  const dual = buildDualSleeveTargets({
    assets: [a1, a2, a3],
    positionsBySymbol: new Map(),
    equity: 100_000,
    config: { nowMs: NOW_MS },
  });
  const tightBudgetCapped = enforceExposureCaps(dual.targets, new Set(), new Map(), 100_000, {
    waveIndex: 2,
    remainingLossBudgetDollars: 106, // ~$106 worked Wave-2 budget -> ~0.13x-0.16x gross!
  });
  let wave2Gross = 0;
  for (const item of tightBudgetCapped.values()) wave2Gross += Math.abs(item.targetNotional);
  assert.ok(wave2Gross > 5_000 && wave2Gross <= 20_000, `Expected tight Wave-2 gross ~13-16k, got ${wave2Gross}`);

  // Same-base cooldown starts AFTER confirmed flat, blocking both Spot and Perp on that base for 20m
  const st = createInitialBotState(100_000, NOW_MS);
  const openMap = new Map([
    ['SOL-PERP.HYPERLIQUID', { symbol: 'SOL-PERP.HYPERLIQUID', qty: 100, avgCost: 120, markPrice: 118.5, executablePrice: 118.5, notional: 11_850 }],
  ]);
  const stopped = detectDirectionalLegStops(openMap, new Set(), st, NOW_MS, new Map([['SOL-PERP.HYPERLIQUID', 0.005]]));
  assert.equal(stopped.has('SOL-PERP.HYPERLIQUID'), true);
  // While still open (not yet confirmed flat), flip-lock hasn't started ticking down yet
  assert.equal(isSymbolFlipLocked(st, 'SOL-PERP.HYPERLIQUID', NOW_MS + 1000), false);
  // Once position disappears (confirmed flat), 20m base cooldown activates across BOTH SOL-PERP and SOL-USD!
  detectDirectionalLegStops(new Map(), new Set(), st, NOW_MS + 5_000);
  assert.equal(isSymbolFlipLocked(st, 'SOL-PERP.HYPERLIQUID', NOW_MS + 10 * 60_000), true);
  assert.equal(isSymbolFlipLocked(st, 'SOL-USD', NOW_MS + 10 * 60_000), true);
  assert.equal(isSymbolFlipLocked(st, 'SOL-PERP.HYPERLIQUID', NOW_MS + 21 * 60_000), false);
});
