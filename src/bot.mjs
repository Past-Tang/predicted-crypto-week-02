// Helios Spot-Perp Carry Live Daemon & Dry-Run Verifier (Node 22+, stdlib only).
// Tagging: client_order_id = mf1.<RACE_COMMIT8>.<n> (100% repo-to-tape attribution).
// Protects mf1: BTC-USD $1 resting bind order with triple-lock verification.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  collectLiveMarketSnapshot,
  formatLimitPrice,
  formatOrderQty,
  requestJson,
} from './instruments.mjs';
import {
   PACE_SLICE_MAX_USD,
  PACE_TARGET_WINDOW_FILLS,
  buildDualSleeveTargets,
} from './carry-signals.mjs';
import {
  MAX_SINGLE_ORDER_FRAC,
  MIN_REBALANCE_NOTIONAL_FRAC,
  detectDirectionalLegStops,
  enforceExposureCaps,
  isProtectedBindOrder,
  isSymbolIn422Backoff,
  loadPersistentState,
  recordSymbol422Backoff,
  savePersistentState,
  updateUtcSplitRatchet,
} from './risk-ratchet.mjs';

const DEFAULT_API_BASE = 'https://api.predicted.gg';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const COLLAR_BPS = 12; // 12 bps marketable limit collar

function resolveRepoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function resolveDefaultOpsPath(fileName) {
  return resolve(resolveRepoRoot(), '..', '..', 'ops', fileName);
}

export function loadBindOrderInfo(repoRoot = resolveRepoRoot()) {
  const p = join(repoRoot, 'PREDICTED.json');
  if (!existsSync(p)) return null;
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'));
    return {
      handle: doc.handle ?? null,
      orderId: doc.receipt?.order_id ?? doc.order?.id ?? null,
      clientOrderId: doc.order?.client_order_id ?? doc.receipt?.client_order_id ?? null,
    };
  } catch {
    return null;
  }
}

function resolveApiKey() {
  const fromEnv = process.env.CT_API_KEY?.trim() || process.env.PREDICTED_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const vaultFile = process.env.PREDICTED_VAULT_FILE?.trim() || resolveDefaultOpsPath('.predicted-crypto-w2-vault.json');
  if (existsSync(vaultFile)) {
    const doc = JSON.parse(readFileSync(vaultFile, 'utf8'));
    if (typeof doc?.api_key === 'string' && doc.api_key.trim()) {
      return doc.api_key.trim();
    }
  }
  throw new Error('Missing CT_API_KEY environment variable');
}

async function venueApi(baseUrl, apiKey, path, init = {}) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return requestJson(`${cleanBase}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 25_000);
}

export function nextTaggedClientOrderId(state, commit8) {
  state.orderSeq = Math.max(Number(state.orderSeq) || 0, Math.floor(Date.now() / 1000)) + 1;
  return `mf1.${commit8}.${state.orderSeq}`;
}

export function planRebalanceOrders({
  cappedTargets,
  holdExistingSymbols,
  positionsBySymbol,
  universeBySymbol,
  equity,
  state,
  isFlattenOnly = false,
  nowMs = Date.now(),
}) {
  const closeOrders = [];
  const carryPairGroups = new Map();
  const openOrders = [];
  const maxSingleOrderDollars = (Number(state?.windowFills) || 0) < PACE_TARGET_WINDOW_FILLS
    ? Math.min(equity * MAX_SINGLE_ORDER_FRAC, PACE_SLICE_MAX_USD)
    : equity * MAX_SINGLE_ORDER_FRAC;
  const minDeltaDollars = Math.min(900, equity * MIN_REBALANCE_NOTIONAL_FRAC);

  // 1. Check all currently held positions for full closes or reductions
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (Math.abs(pos.qty) <= 0) continue;
    if (!isFlattenOnly && holdExistingSymbols.has(symbol)) continue;

    const inst = universeBySymbol.get(symbol);
    if (!inst) continue;

    const targetItem = isFlattenOnly ? null : cappedTargets.get(symbol);
    const targetNotional = targetItem ? targetItem.targetNotional : 0;
    const currentNotional = pos.notional;

    // Full close or sign flip (close existing leg first before flipping!)
    if (Math.abs(targetNotional) < 50 || currentNotional * targetNotional < 0) {
      const side = pos.qty > 0 ? 'sell' : 'buy';
      const qtyText = formatOrderQty(Math.abs(pos.qty), inst, {
        isFullClose: true,
        heldQtyText: pos.qtyText,
      });
      if (qtyText) {
        closeOrders.push({
          kind: 'close',
          symbol,
          instrument: inst,
          side,
          type: isFlattenOnly ? 'market' : 'limit',
          qty: qtyText,
          refPrice: targetItem?.refPrice ?? pos.markPrice,
          bid: targetItem?.bid ?? pos.markPrice,
          ask: targetItem?.ask ?? pos.markPrice,
          reason: isFlattenOnly ? 'ratchet_or_stop_flatten' : 'target_exit_or_flip',
        });
      }
      continue;
    }

    // Partial reduction (never blocked by 422 backoff)
    if (Math.abs(targetNotional) < Math.abs(currentNotional) - minDeltaDollars) {
      const reduceDollars = Math.min(maxSingleOrderDollars, Math.abs(currentNotional) - Math.abs(targetNotional));
      const px = targetItem?.refPrice || pos.markPrice;
      if (!(px > 0)) continue;
      const rawReduceQty = Math.min(Math.abs(pos.qty), reduceDollars / px);
      const qtyText = formatOrderQty(rawReduceQty, inst);
      if (qtyText) {
        closeOrders.push({
          kind: 'reduce',
          symbol,
          instrument: inst,
          side: pos.qty > 0 ? 'sell' : 'buy',
          type: 'limit',
          qty: qtyText,
          refPrice: px,
          bid: targetItem?.bid ?? px,
          ask: targetItem?.ask ?? px,
          reason: 'trim_exposure',
        });
      }
    }
  }

  if (isFlattenOnly) {
    return { closeOrders, carryPairs: [], openOrders: [] };
  }

  // 2. Plan additions / fresh entries (respecting 10m HTTP 422 backoff & <= 10% single-order cap)
  for (const [symbol, item] of cappedTargets.entries()) {
    if (holdExistingSymbols.has(symbol)) continue;
    if (isSymbolIn422Backoff(state, symbol, nowMs)) continue;

    const pos = positionsBySymbol.get(symbol);
    const currentNotional = pos ? pos.notional : 0;
    if (currentNotional !== 0 && currentNotional * item.targetNotional < 0) {
      // Closing leg already scheduled this tick; wait for next tick to open opposite side
      continue;
    }
    const addSign = Math.sign(item.targetNotional);
    const currentSameSide = Math.abs(currentNotional);
    const desiredSameSide = Math.abs(item.targetNotional);
    const deltaDollars = desiredSameSide - currentSameSide;
    if (deltaDollars < minDeltaDollars) continue;

    const clippedDollars = Math.min(maxSingleOrderDollars, deltaDollars);
    const side = addSign > 0 ? 'buy' : 'sell';
    if (item.instrument.instrumentType === 'spot' && side === 'sell') continue;

    const rawQty = clippedDollars / item.refPrice;
    const qtyText = formatOrderQty(rawQty, item.instrument);
    if (!qtyText) continue;

    const collarMult = side === 'buy' ? 1 + COLLAR_BPS / 10_000 : 1 - COLLAR_BPS / 10_000;
    const touchPx = side === 'buy' ? (item.ask || item.refPrice) : (item.bid || item.refPrice);
    const limitPrice = formatLimitPrice(touchPx * collarMult, item.instrument, side);
    if (!limitPrice) continue;

    const planned = {
      kind: 'open',
      symbol,
      instrument: item.instrument,
      sleeve: item.sleeve,
      pairBase: item.pairBase,
      side,
      type: 'limit',
      qty: qtyText,
      limitPrice,
      estDollars: Number(qtyText) * item.refPrice,
    };

    if (item.pairBase) {
      const grp = carryPairGroups.get(item.pairBase) ?? [];
      grp.push(planned);
      carryPairGroups.set(item.pairBase, grp);
    } else {
      openOrders.push(planned);
    }
  }

  // Only enter a fresh carry pair if BOTH matched legs (Spot Long + Perp Short) are executable (or one leg is already open)
  const carryPairs = [];
  for (const [base, legs] of carryPairGroups.entries()) {
    const hasOpenLeg = [...positionsBySymbol.keys()].some((s) => s.startsWith(`${base}-`));
    if (legs.length === 2 || hasOpenLeg) {
      // Balance fresh 2-leg dollar notionals tightly and skip if either leg backed off
      if (legs.length === 2) {
        const spotLeg = legs.find((l) => l.instrument.instrumentType === 'spot');
        const perpLeg = legs.find((l) => l.instrument.instrumentType === 'perp');
        if (spotLeg && perpLeg) {
          carryPairs.push({ base, spotLeg, perpLeg });
        }
      } else {
        openOrders.push(...legs);
      }
    }
  }

  return { closeOrders, carryPairs, openOrders };
}

export async function runSingleCycle(ctx) {
  const nowMs = Date.now();
  const [account, posDoc, openOrdersDoc, fillsDoc] = await Promise.all([
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/orders?status=open&limit=100'),
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/fills?limit=100'),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${String(account.equity)}`);
  }

  const state = loadPersistentState(ctx.stateFile, equity, nowMs);
  const observedFills = Array.isArray(fillsDoc?.items) ? fillsDoc.items.length : 0;
  state.windowFills = Math.max(Number(state.windowFills) || 0, observedFills);

  // 1. Cancel stale non-bind resting orders (triple-lock protects the mf1: BTC-USD $1 bind order!)
  const staleOpenOrders = (openOrdersDoc?.items ?? []).filter(
    (ord) => !isProtectedBindOrder(ord, ctx.bindInfo),
  );
  let cancelledCount = 0;
  if (!ctx.dryRun) {
    for (const ord of staleOpenOrders) {
      try {
        await venueApi(ctx.baseUrl, ctx.apiKey, `/v1/orders/${encodeURIComponent(ord.id)}`, {
          method: 'DELETE',
        });
        cancelledCount += 1;
      } catch {
        // Already filled or cancelled
      }
    }
  }

  // 2. Map open positions
  const rawPositions = posDoc?.items ?? [];
  const heldSymbols = new Set(rawPositions.map((p) => String(p.symbol)).filter(Boolean));
  const market = await collectLiveMarketSnapshot(ctx.baseUrl, ctx.apiKey, heldSymbols);

  const assetByBase = new Map(market.assets.map((a) => [a.base, a]));
  const positionsBySymbol = new Map();
  for (const p of rawPositions) {
    const sym = String(p.symbol);
    const qty = Number(p.qty ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    const inst = market.universe.bySymbol.get(sym);
    const asset = inst ? assetByBase.get(inst.base) : null;
    const fallbackPx = inst?.instrumentType === 'spot'
      ? asset?.spotQuote?.mid
      : (asset?.perpCtx?.markPx || asset?.perpCtx?.midPx);
    const markPrice = Number(p.mark_price ?? fallbackPx ?? p.avg_cost ?? 0);
    const notional = Number.isFinite(Number(p.market_value))
      ? Number(p.market_value)
      : qty * markPrice;
    positionsBySymbol.set(sym, {
      symbol: sym,
      qty,
      qtyText: String(p.qty),
      avgCost: Number(p.avg_cost ?? markPrice),
      markPrice,
      notional,
    });
  }

  // 3. Update MPPM(gamma=10) UTC split profit-lock ratchet & -0.28% daily stop
  const ratchet = updateUtcSplitRatchet(state, equity, nowMs);

  let dual = { targets: new Map(), holdExistingSymbols: new Set(), diagnostics: { carryPairs: [], directional: [], paceSliceUsed: false } };
  let cappedTargets = new Map();
  if (!ratchet.shouldFlattenAndRest) {
    dual = buildDualSleeveTargets({
      assets: market.assets,
      positionsBySymbol,
      equity,
      windowFills: state.windowFills,
    });
    const carriedBases = new Set(dual.diagnostics.carryPairs.map((c) => c.base));
    const stoppedLegs = detectDirectionalLegStops(positionsBySymbol, carriedBases, state, nowMs);
    for (const stoppedSym of stoppedLegs) {
      dual.targets.delete(stoppedSym);
      dual.holdExistingSymbols.delete(stoppedSym);
    }
    cappedTargets = enforceExposureCaps(
      dual.targets,
      dual.holdExistingSymbols,
      positionsBySymbol,
      equity,
    );
  }

  const plan = planRebalanceOrders({
    cappedTargets,
    holdExistingSymbols: dual.holdExistingSymbols,
    positionsBySymbol,
    universeBySymbol: market.universe.bySymbol,
    equity,
    state,
    isFlattenOnly: ratchet.shouldFlattenAndRest,
    nowMs,
  });

  const executed = [];
  async function sendOrder(planned) {
    const clientOrderId = nextTaggedClientOrderId(state, ctx.commit8);
    const payload = {
      client_order_id: clientOrderId,
      symbol: planned.symbol,
      asset_class: 'crypto',
      side: planned.side,
      type: planned.type,
      qty: planned.qty,
      time_in_force: 'gtc',
    };
    if (planned.type === 'limit') {
      const collarMult = planned.side === 'buy' ? 1 + COLLAR_BPS / 10_000 : 1 - COLLAR_BPS / 10_000;
      const touch = planned.side === 'buy' ? (planned.ask || planned.refPrice) : (planned.bid || planned.refPrice);
      payload.limit_price = planned.limitPrice ?? formatLimitPrice((touch || 1) * collarMult, planned.instrument, planned.side);
      if (!payload.limit_price) {
        payload.type = 'market';
        delete payload.limit_price;
      }
    }

    if (ctx.dryRun) {
      executed.push({ dryRun: true, ...payload, sleeve: planned.sleeve ?? planned.kind });
      return { ok: true, dryRun: true, payload };
    }

    try {
      const res = await venueApi(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      executed.push({
        dryRun: false,
        orderId: res.receipt?.order_id ?? res.order?.id,
        status: res.order?.status,
        ...payload,
      });
      return { ok: true, res, payload };
    } catch (err) {
      if (err.status === 422 && planned.kind === 'open') {
        recordSymbol422Backoff(state, planned.symbol, Date.now());
      }
      console.error(`[${new Date().toISOString()}] Order refused (${planned.symbol} ${planned.side} ${planned.qty}): ${err.message}`);
      return { ok: false, err, payload };
    }
  }

  // Execute closes first, then paired delta-neutral carry legs, then directional opens
  for (const ord of plan.closeOrders) {
    await sendOrder(ord);
  }
  for (const pair of plan.carryPairs) {
    // Require sufficient cash for the 1x Spot leg
    if (!ctx.dryRun && pair.spotLeg.estDollars > cash * 0.92) continue;
    const spotRes = await sendOrder(pair.spotLeg);
    if (!spotRes.ok) continue;
    const perpRes = await sendOrder(pair.perpLeg);
    // If perp hedge fails live, immediately unwind spot leg to preserve net delta ~ 0
    if (!ctx.dryRun && !perpRes.ok) {
      await sendOrder({
        kind: 'close',
        symbol: pair.spotLeg.symbol,
        instrument: pair.spotLeg.instrument,
        side: 'sell',
        type: 'market',
        qty: pair.spotLeg.qty,
      });
    }
  }
  for (const ord of plan.openOrders) {
    if (!ctx.dryRun && ord.instrument.instrumentType === 'spot' && ord.side === 'buy' && ord.estDollars > cash * 0.92) {
      continue;
    }
    await sendOrder(ord);
  }

  if (!ctx.dryRun) {
    savePersistentState(ctx.stateFile, state);
  }

  const summary = {
    ts: new Date().toISOString(),
    dryRun: ctx.dryRun,
    equity,
    cash,
    utcDay: state.utcDay,
    dayReturnPct: Number((ratchet.dayReturn * 100).toFixed(4)),
    ratchetFloorPct: ratchet.ratchetFloorReturn !== null ? Number((ratchet.ratchetFloorReturn * 100).toFixed(4)) : null,
    dailyLocked: ratchet.shouldFlattenAndRest,
    windowFills: state.windowFills,
    discoveredSpots: market.universe.spotsByBase.size,
    discoveredPerps: market.universe.perpsByBase.size,
    matchedPairs: market.universe.matchedPairs.length,
    protectedBindOrders: (openOrdersDoc?.items ?? []).filter((o) => isProtectedBindOrder(o, ctx.bindInfo)).length,
    staleOrdersCancelled: cancelledCount,
    holdExistingCount: dual.holdExistingSymbols.size,
    plannedCloses: plan.closeOrders.length,
    plannedCarryPairs: plan.carryPairs.length,
    plannedDirectional: plan.openOrders.length,
    ordersHandled: executed.length,
    diagnostics: dual.diagnostics,
  };
  console.log(JSON.stringify(summary));
  return { summary, executed, plan };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || process.env.DRY_RUN === '1';
  const runOnce = dryRun || args.has('--once') || process.env.ONCE === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_API_BASE;
  const apiKey = resolveApiKey();

  const rawCommit8 = process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '');
  if (!COMMIT8_RE.test(rawCommit8)) {
    throw new Error('RACE_COMMIT8 (8 hex chars of submitted commit SHA) is required for live race execution');
  }
  const commit8 = rawCommit8.toLowerCase();
  const stateFile = process.env.BOT_STATE_FILE?.trim() || resolveDefaultOpsPath('.predicted-crypto-week-02-state.json');
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '45') || 45);
  const bindInfo = loadBindOrderInfo();

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    stateFile,
    dryRun,
    bindInfo,
  };

  while (true) {
    try {
      await runSingleCycle(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Cycle failure: ${err.message}`);
      if (dryRun) process.exit(1);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
