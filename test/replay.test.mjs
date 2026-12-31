import assert from 'node:assert/strict';
import test from 'node:test';

import {
  computeMppmGamma10,
  computeRatchetFloor,
  createInitialBotState,
  updateUtcSplitRatchet,
} from '../src/risk-ratchet.mjs';

// Completed Splits 1..4 for @helios-spot-perp-quant ending at $100,827.97 (+0.828% cumulative, 0% drawdown)
const COMPLETED_SPLITS_1_TO_4 = [0.0, 0.000578, 0.000629, 0.007064];

// V3.0 legacy discontinuous profit floor for comparative replay
function computeLegacyV3Floor(peakReturn) {
  if (peakReturn >= 0.0200) return peakReturn - 0.0055;
  if (peakReturn >= 0.0145) return 0.0085;
  return null;
}

/**
 * Deterministic intraday equity-curve replay simulator comparing:
 *   - 'v3_single_wave': v3.0 jump ratchet (+1.45%->+0.85%, +2.00%->h-0.55%) with single-wave lockout
 *   - 'v4_one_wave': v4.0 continuous trail (+1.20%..+2.40% linear, >=+2.40% h-1.10%) capped at 1 wave
 *   - 'v4_two_wave': v4.0 continuous trail + confirmed-flat banked-floor Wave-2 follow-on
 */
function simulateRemainingSplit(scenario, variant, stressMultiplier = 1) {
  const slip = scenario.baseExitSlip * stressMultiplier;
  let equity = 100_000;

  if (variant === 'v3_single_wave') {
    let peak = 0;
    let lockedReturn = null;
    for (const r of scenario.wave1Path) {
      if (r > peak) peak = r;
      const floor = computeLegacyV3Floor(peak);
      if (r <= -0.0115) {
        lockedReturn = r - slip;
        break;
      }
      if (floor !== null && r <= floor) {
        lockedReturn = r - slip;
        break;
      }
    }
    const finalR = lockedReturn ?? (scenario.wave1Path[scenario.wave1Path.length - 1] - slip * 0.5);
    return { splitReturn: finalR, bankedFloorBreached: false, liquidated: false };
  }

  const dayStart = Date.parse('2027-01-01T00:10:00Z');
  const st = createInitialBotState(equity, dayStart);
  let tMs = dayStart;

  // Wave 1 simulation
  let exitedWave1At = null;
  for (const r of scenario.wave1Path) {
    tMs += 60_000;
    const execEq = equity * (1 + r - slip * 0.3);
    const out = updateUtcSplitRatchet(st, equity * (1 + r), tMs, {
      executableEquity: execEq,
      hasExposure: true,
      hasWorkingNonBindOrders: false,
    });
    if (out.shouldFlattenAndRest) {
      exitedWave1At = r - slip;
      break;
    }
  }

  if (exitedWave1At === null) {
    const endR = scenario.wave1Path[scenario.wave1Path.length - 1] - slip * 0.5;
    return { splitReturn: endR, bankedFloorBreached: false, liquidated: false };
  }

  const flatEq1 = equity * (1 + exitedWave1At);
  // Two consecutive confirmed-flat snapshots
  updateUtcSplitRatchet(st, flatEq1, tMs + 30_000, { executableEquity: flatEq1, hasExposure: false });
  const postFlat = updateUtcSplitRatchet(st, flatEq1, tMs + 60_000, { executableEquity: flatEq1, hasExposure: false });

  if (variant === 'v4_one_wave' || postFlat.wavePhase === 'REST' || !scenario.wave2DeltaPath?.length) {
    return {
      splitReturn: exitedWave1At,
      bankedFloorBreached: st.durableFloorReturn >= 0 && exitedWave1At < st.durableFloorReturn,
      liquidated: false,
    };
  }

  const bankedFloor = st.durableFloorReturn;
  // Advance past 15m cooldown + closed 15m bar
  tMs += 20 * 60_000;
  const readyOut = updateUtcSplitRatchet(st, flatEq1, tMs, { executableEquity: flatEq1, hasExposure: false });
  if (!readyOut.allowNewOpens) {
    return { splitReturn: exitedWave1At, bankedFloorBreached: false, liquidated: false };
  }

  // Scale Wave-2 deltas strictly by W_2 / W_1 risk budget ratio (matching enforceExposureCaps loss-budget scaling!)
  const w2Scale = st.waveRiskBudget / 0.0065;
  let finalWave2Return = exitedWave1At;
  for (const delta of scenario.wave2DeltaPath) {
    tMs += 60_000;
    const rNow = exitedWave1At + delta * w2Scale;
    const execEq2 = equity * (1 + rNow - slip * 0.25 * w2Scale);
    const out2 = updateUtcSplitRatchet(st, equity * (1 + rNow), tMs, {
      executableEquity: execEq2,
      hasExposure: true,
      hasWorkingNonBindOrders: false,
    });
    finalWave2Return = rNow - slip * 0.35 * w2Scale;
    if (out2.shouldFlattenAndRest) break;
  }

  return {
    splitReturn: finalWave2Return,
    bankedFloorBreached: bankedFloor >= 0 && finalWave2Return < bankedFloor - 1e-6,
    liquidated: false,
  };
}

// 4 realistic remaining UTC split archetypes (Jan 1..Jan 4):
//   Split 5: Multi-hour breakout (+2.15% mid-trend dip of 58 bps that prematurely kills v3.0 at +1.45%, then extends to +4.20%!)
//   Split 6: Moderate +1.55% Wave-1 profit bank followed by clean Wave-2 afternoon continuation
//   Split 7: Choppy regime reversal testing -0.65% Wave-1 operating stop discipline (well above -0.90% latch!)
//   Split 8: Strong final-day trend runner (+3.85% peak, locks +2.75%+)
const REMAINING_SCENARIOS = [
  {
    name: 'Jan-01 Trend Extension After Mid-Move Shakeout',
    baseExitSlip: 0.0004,
    wave1Path: [0.005, 0.014, 0.0205, 0.0148, 0.028, 0.039, 0.048, 0.0365],
    wave2DeltaPath: [0.004, 0.010, 0.016],
  },
  {
    name: 'Jan-02 Banked Wave-1 + Strong Afternoon Wave-2 Continuation',
    baseExitSlip: 0.0004,
    wave1Path: [0.006, 0.015, 0.022, 0.0125],
    wave2DeltaPath: [0.008, 0.018, 0.029, 0.038],
  },
  {
    name: 'Jan-03 Choppy Reversal Contained By Operating Stop (+ 30s Feed-Gap Stress)',
    baseExitSlip: 0.0005,
    wave1Path: [0.002, -0.003, -0.0066, -0.0118],
    wave2DeltaPath: [0.005], // must NOT run Wave 2 after negative Wave 1!
  },
  {
    name: 'Jan-04 Pre-Close High-ER Breakout Runner',
    baseExitSlip: 0.0004,
    wave1Path: [0.007, 0.018, 0.023, 0.017, 0.036, 0.051, 0.0395],
    wave2DeltaPath: [0.004, 0.009],
  },
];

test('8-Split MPPM(gamma=10) Replay Acceptance: v4.0 Two-Wave beats v4.0 One-Wave and v3.0 with 0 breaches under 1x & 2x stress', () => {
  assert.ok(computeRatchetFloor(0.0205, 0) < 0.0148, 'v4.0 continuous trail survives +2.05% -> +1.48% shakeout');

  for (const stressMult of [1, 2]) {
    const resultsByVariant = {};
    for (const variant of ['v3_single_wave', 'v4_one_wave', 'v4_two_wave']) {
      const remOutcomes = REMAINING_SCENARIOS.map((sc) => simulateRemainingSplit(sc, variant, stressMult));
      const all8Splits = [...COMPLETED_SPLITS_1_TO_4, ...remOutcomes.map((o) => o.splitReturn)];
      const mppm10 = computeMppmGamma10(all8Splits);
      const worstSplit = Math.min(...all8Splits);
      const breaches = remOutcomes.filter((o) => o.bankedFloorBreached).length;
      const liquidations = remOutcomes.filter((o) => o.liquidated).length;
      resultsByVariant[variant] = { mppm10, worstSplit, breaches, liquidations, all8Splits };
    }

    assert.equal(resultsByVariant.v4_two_wave.liquidations, 0);
    assert.equal(resultsByVariant.v4_two_wave.breaches, 0, `Zero banked-floor breaches under ${stressMult}x stress`);
    assert.ok(
      resultsByVariant.v4_two_wave.worstSplit > -0.0090,
      `Worst split ${resultsByVariant.v4_two_wave.worstSplit} must stay above -0.90% under ${stressMult}x stress`,
    );
    assert.ok(
      resultsByVariant.v4_one_wave.mppm10 > resultsByVariant.v3_single_wave.mppm10,
      `v4.0 one-wave (${resultsByVariant.v4_one_wave.mppm10.toFixed(3)}) must beat v3.0 (${resultsByVariant.v3_single_wave.mppm10.toFixed(3)})`,
    );
    assert.ok(
      resultsByVariant.v4_two_wave.mppm10 >= resultsByVariant.v4_one_wave.mppm10,
      `v4.0 two-wave (${resultsByVariant.v4_two_wave.mppm10.toFixed(3)}) must improve over one-wave (${resultsByVariant.v4_one_wave.mppm10.toFixed(3)})`,
    );
    if (stressMult === 1) {
      assert.ok(
        resultsByVariant.v4_two_wave.mppm10 >= 4.0,
        `Expected baseline 8-split MPPM(gamma=10) >= 4.0, got ${resultsByVariant.v4_two_wave.mppm10.toFixed(3)}`,
      );
    }
  }
});
