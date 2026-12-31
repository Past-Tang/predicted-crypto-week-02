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
import { buildDualSleeveTargets, computeAtrPct } from './carry-signals.mjs';
import {
  CARRY_HEDGE_DEADBAND_USD,
  MAX_PERP_ORDER_SLICE_USD,
  MAX_SPOT_ORDER_SLICE_USD,
  MIN_RETRY_SLICE_USD,
  REBALANCE_DEADBAND_FRAC,
  detectDirectionalLegStops,
  enforceExposureCaps,
  extractDomainBuyingPowers,
  isProtectedBindOrder,
  isSymbolFlipLocked,
  isSymbolIn422Backoff,
  loadPersistentState,
  recordSymbol422Backoff,
  recordSymbolFlipLock,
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

/**
 * Submits a tagged order and handles predicted.gg HTTP 422 volume_cap refusals by retrying once
 * in the same cycle with formatOrderQty(Number(details.max_qty) * 0.88, instrument) when >= $250;
 * otherwise applies a lightweight 90s symbol cooldown (never blacklisting majors for 10m).
 */
export async function submitOrderWithAdaptiveVolumeCap({
  planned,
  state,
  commit8,
  dryRun = false,
  postOrderFn,
  executedLog = null,
  allowRetry = true,
  nowMs = Date.now(),
}) {
  const clientOrderId = nextTaggedClientOrderId(state, commit8);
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

  if (dryRun) {
    if (executedLog) executedLog.push({ dryRun: true, ...payload, sleeve: planned.sleeve ?? planned.kind });
    return { ok: true, dryRun: true, acceptedQty: Number(payload.qty), payload };
  }

  try {
    const res = await postOrderFn(payload);
    if (planned.isDirectionalClose) {
      recordSymbolFlipLock(state, planned.symbol, nowMs);
    }
    const acceptedQty = Number(res?.order?.qty ?? payload.qty);
    if (executedLog) {
      executedLog.push({
        dryRun: false,
        orderId: res?.receipt?.order_id ?? res?.order?.id,
        status: res?.order?.status,
        ...payload,
      });
    }
    return { ok: true, res, acceptedQty, payload };
  } catch (err) {
    const reason = err?.details?.reason ?? err?.code;
    const maxQty = Number(err?.details?.max_qty ?? 0);
    if (allowRetry && err?.status === 422 && planned.kind === 'open' && reason === 'volume_cap' && maxQty > 0) {
      const retryQty = formatOrderQty(maxQty * 0.88, planned.instrument);
      const retryNotional = retryQty ? Number(retryQty) * (planned.refPrice || 0) : 0;
      if (retryQty && retryNotional >= MIN_RETRY_SLICE_USD) {
        return submitOrderWithAdaptiveVolumeCap({
          planned: { ...planned, qty: retryQty, estDollars: retryNotional },
          state,
          commit8,
          dryRun,
          postOrderFn,
          executedLog,
          allowRetry: false,
          nowMs,
        });
      }
    }
    if (err?.status === 422 && planned.kind === 'open') {
      recordSymbol422Backoff(state, planned.symbol, nowMs);
    }
    return { ok: false, err, acceptedQty: 0, payload };
  }
}
export function capSliceQtyByTouchAndDollarLimit(desiredDollars, item, side) {
  const isSpot = item?.instrument?.instrumentType === 'spot';
  const maxSliceUsd = isSpot ? MAX_SPOT_ORDER_SLICE_USD : MAX_PERP_ORDER_SLICE_USD;
  const cappedDollars = Math.min(maxSliceUsd, Math.abs(desiredDollars));
  if (!(item?.refPrice > 0) || !(cappedDollars >= MIN_RETRY_SLICE_USD)) return null;

  let rawQty = cappedDollars / item.refPrice;
  if (isSpot) {
    const touchSize = side === 'buy' ? Number(item.askSize ?? 0) : Number(item.bidSize ?? 0);
    if (touchSize > 0) {
      const touchCapQty = touchSize * 0.85;
      if (touchCapQty * item.refPrice >= MIN_RETRY_SLICE_USD) {
        rawQty = Math.min(rawQty, touchCapQty);
      }
    }
  }
  return formatOrderQty(rawQty, item.instrument);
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
  const carrySpotOrders = [];
  const carryHedgeAdjustOrders = [];
  const openOrders = [];
  const directionalDeadbandDollars = equity * REBALANCE_DEADBAND_FRAC;

  // 1. Check all currently held positions for full closes or reductions
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (Math.abs(pos.qty) <= 0) continue;
    if (!isFlattenOnly && holdExistingSymbols.has(symbol)) continue;

    const inst = universeBySymbol.get(symbol);
    if (!inst) continue;

    const targetItem = isFlattenOnly ? null : cappedTargets.get(symbol);
    const isCarryLeg = Boolean(targetItem?.pairBase);
    const targetNotional = targetItem ? targetItem.targetNotional : 0;
    const currentNotional = pos.notional;

    // Note: for carry_perp_short when heldSpotNotional == 0 (never applies here since pos.qty != 0),
    // if targetNotional == 0 because Spot leg closed/unwound, close Perp short 100%!
    if (Math.abs(targetNotional) < 50 || currentNotional * targetNotional < 0) {
      const side = pos.qty > 0 ? 'sell' : 'buy';
      const qtyText = formatOrderQty(Math.abs(pos.qty), inst, {
        isFullClose: true,
        heldQtyText: pos.qtyText,
      });
      if (qtyText) {
        closeOrders.push({
          kind: 'close',
          isDirectionalClose: !isCarryLeg,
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

    // Partial reduction: use tight $250 deadband for 1:1 carry hedge sync, and 7% target deadband for directional
    const directionalDeadband = Math.max(2_500, Math.abs(targetNotional) * REBALANCE_DEADBAND_FRAC);
    const trimDeadband = isCarryLeg ? CARRY_HEDGE_DEADBAND_USD : directionalDeadband;
    const maxReduceUsd = inst.instrumentType === 'spot' ? MAX_SPOT_ORDER_SLICE_USD : MAX_PERP_ORDER_SLICE_USD;
    if (Math.abs(targetNotional) < Math.abs(currentNotional) - trimDeadband) {
      const reduceDollars = Math.min(maxReduceUsd, Math.abs(currentNotional) - Math.abs(targetNotional));
      const px = targetItem?.refPrice || pos.markPrice;
      if (!(px > 0)) continue;
      const rawReduceQty = Math.min(Math.abs(pos.qty), reduceDollars / px);
      const qtyText = formatOrderQty(rawReduceQty, inst);
      if (qtyText) {
        closeOrders.push({
          kind: 'reduce',
          isDirectionalClose: false,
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
    return { closeOrders, carrySpotOrders: [], carryHedgeAdjustOrders: [], openOrders: [] };
  }

  // 2. Plan additions / fresh entries
  for (const [symbol, item] of cappedTargets.entries()) {
    if (holdExistingSymbols.has(symbol)) continue;
    if (isSymbolIn422Backoff(state, symbol, nowMs)) continue;

    const isCarrySpot = item.sleeve === 'carry_spot_long';
    const isCarryPerp = item.sleeve === 'carry_perp_short';
    const isDirectional = !item.pairBase;

    const pos = positionsBySymbol.get(symbol);
    const currentNotional = pos ? pos.notional : 0;

    // 30m anti-whipsaw flip-lock blocks fresh directional entries after a directional close
    if (isDirectional && Math.abs(currentNotional) < 50 && isSymbolFlipLocked(state, symbol, nowMs)) {
      continue;
    }
    if (currentNotional !== 0 && currentNotional * item.targetNotional < 0) {
      continue;
    }

    const addSign = Math.sign(item.targetNotional);
    if (addSign === 0) continue;

    const deltaDollars = Math.abs(item.targetNotional) - Math.abs(currentNotional);
    const directionalAddDeadband = Math.max(2_500, Math.abs(item.targetNotional) * REBALANCE_DEADBAND_FRAC);
    const requiredDeadband = isCarryPerp
      ? CARRY_HEDGE_DEADBAND_USD
      : (isCarrySpot ? MIN_RETRY_SLICE_USD : directionalAddDeadband);
    if (deltaDollars < requiredDeadband) continue;

    const side = addSign > 0 ? 'buy' : 'sell';
    if (item.instrument.instrumentType === 'spot' && side === 'sell') continue;

    const qtyText = capSliceQtyByTouchAndDollarLimit(deltaDollars, item, side);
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
      refPrice: item.refPrice,
      bid: item.bid,
      ask: item.ask,
      estDollars: Number(qtyText) * item.refPrice,
    };

    if (isCarrySpot) {
      carrySpotOrders.push(planned);
    } else if (isCarryPerp) {
      carryHedgeAdjustOrders.push(planned);
    } else {
      openOrders.push(planned);
    }
  }

  return { closeOrders, carrySpotOrders, carryHedgeAdjustOrders, openOrders };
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
  const buyingPower = Number(account.buying_power ?? equity * 2);
  const { spotBuyingPower, perpBuyingPower } = extractDomainBuyingPowers(account, equity, cash);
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

  // 3. Update MPPM(gamma=10) v3.0 high-scale daily trailing profit-lock & -1.15% daily stop
  const ratchet = updateUtcSplitRatchet(state, equity, nowMs);

  const atrPctBySymbol = new Map();
  for (const a of market.assets) {
    const atrPct = computeAtrPct(a.candles, 14);
    if (atrPct && a.spotInst) atrPctBySymbol.set(a.spotInst.symbol, atrPct);
    if (atrPct && a.perpInst) atrPctBySymbol.set(a.perpInst.symbol, atrPct);
  }

  let dual = { targets: new Map(), holdExistingSymbols: new Set(), diagnostics: { carryPairs: [], directional: [] } };
  let cappedTargets = new Map();
  if (!ratchet.shouldFlattenAndRest) {
    dual = buildDualSleeveTargets({
      assets: market.assets,
      positionsBySymbol,
      equity,
      windowFills: state.windowFills,
    });
    const carriedBases = new Set(dual.diagnostics.carryPairs.map((c) => c.base));
    const stoppedLegs = detectDirectionalLegStops(positionsBySymbol, carriedBases, state, nowMs, atrPctBySymbol);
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
  const postOrderFn = (payload) => venueApi(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  async function sendOrder(planned) {
    const outcome = await submitOrderWithAdaptiveVolumeCap({
      planned,
      state,
      commit8: ctx.commit8,
      dryRun: ctx.dryRun,
      postOrderFn,
      executedLog: executed,
      nowMs: Date.now(),
    });
    if (!outcome.ok && outcome.err) {
      console.error(`[${new Date().toISOString()}] Order refused (${planned.symbol} ${planned.side} ${planned.qty}): ${outcome.err.message}`);
    }
    return outcome;
  }

  // 1. Execute closes first (recording 30m directional flip-lock on directional exits)
  for (const ord of plan.closeOrders) {
    await sendOrder(ord);
  }

  // 2. Execute existing Perp 1:1 catch-up hedges against already-held Spot carry notional
  const addedPerpShortDollarsByBase = new Map();
  for (const hedgeOrd of plan.carryHedgeAdjustOrders) {
    const hRes = await sendOrder(hedgeOrd);
    if (hRes.ok && hedgeOrd.pairBase) {
      const prev = addedPerpShortDollarsByBase.get(hedgeOrd.pairBase) ?? 0;
      addedPerpShortDollarsByBase.set(hedgeOrd.pairBase, prev + hRes.acceptedQty * (hedgeOrd.refPrice || 0));
    }
  }

  // 3. Execute Spot-First 1:1 Delta-Matched Carry slices: buy Spot slice FIRST, then match Perp short 1:1
  for (const spotOrd of plan.carrySpotOrders) {
    if (!ctx.dryRun && spotOrd.estDollars > spotBuyingPower * 0.94) continue;
    const spotRes = await sendOrder(spotOrd);
    if (!spotRes.ok || !(spotRes.acceptedQty > 0)) continue;

    const perpSym = `${spotOrd.pairBase}-PERP.HYPERLIQUID`;
    const perpInst = market.universe.bySymbol.get(perpSym);
    const asset = assetByBase.get(spotOrd.pairBase);
    if (!perpInst || !asset?.perpCtx) continue;

    const prevSpotDollars = Math.max(0, positionsBySymbol.get(spotOrd.symbol)?.notional ?? 0);
    const prevPerpShortDollars =
      Math.max(0, -(positionsBySymbol.get(perpSym)?.notional ?? 0)) +
      (addedPerpShortDollarsByBase.get(spotOrd.pairBase) ?? 0);
    const addedSpotDollars = spotRes.acceptedQty * spotOrd.refPrice;
    const unhedgedDollars = Math.max(0, (prevSpotDollars + addedSpotDollars) - prevPerpShortDollars);
    const perpRefPx = asset.perpCtx.midPx || asset.perpCtx.markPx;
    const perpQty = unhedgedDollars >= MIN_RETRY_SLICE_USD
      ? formatOrderQty(Math.min(MAX_PERP_ORDER_SLICE_USD, unhedgedDollars) / perpRefPx, perpInst)
      : null;

    if (perpQty) {
      const limitPrice = formatLimitPrice((asset.perpCtx.bid || perpRefPx) * (1 - COLLAR_BPS / 10_000), perpInst, 'sell');
      await sendOrder({
        kind: 'open',
        symbol: perpSym,
        instrument: perpInst,
        sleeve: 'carry_perp_short_1to1',
        pairBase: spotOrd.pairBase,
        side: 'sell',
        type: 'limit',
        qty: perpQty,
        limitPrice,
        refPrice: perpRefPx,
        bid: asset.perpCtx.bid,
        ask: asset.perpCtx.ask,
      });
    }
  }

  // 4. Execute High-Conviction Directional Sleeve Slices (checking exact domain buying power)
  for (const ord of plan.openOrders) {
    if (!ctx.dryRun && ord.instrument.instrumentType === 'spot' && ord.side === 'buy' && ord.estDollars > spotBuyingPower * 0.94) {
      continue;
    }
    if (!ctx.dryRun && ord.instrument.instrumentType === 'perp' && ord.estDollars > perpBuyingPower * 0.90) {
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
    buyingPower,
    spotBuyingPower,
    perpBuyingPower,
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
    plannedCarrySpotSlices: plan.carrySpotOrders.length,
    plannedCarryHedgeSyncs: plan.carryHedgeAdjustOrders.length,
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
