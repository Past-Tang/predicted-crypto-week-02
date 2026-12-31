// Helios Spot-Perp Quant v4.0 Execution, Reconciliation & Flatten Engine (Node 22+, stdlib only).
//   - Smaller-only HTTP 422 volume_cap retry: floorToStep(min(originalQty, 0.88 * venueMaxQty, depthCapQty)).
//   - Fill-confirmed accounting: accepted orders with filled_qty == 0 reserve buying power without counting
//     as filled carry hedges or confirmed flat cash; distinct window fill IDs reconciled monotonically.
//   - Markless & missing-discovery flatten guarantee: closes every held position (qty !== 0 in /v1/positions)
//     using signed qty * price * multiplier and synthetic close metadata fallback when absent from discovery.
//   - Triple-lock protection on the mf1: BTC-USD $1 resting bind order; 100% mf1.<commit8>.<seq> order tags.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  EXIT_CROSS_COLLAR_BPS,
  PERP_L2_PARTICIPATION,
  SPOT_DEPTH_PARTICIPATION,
  collectLiveMarketSnapshot,
  computeBoundedEntryLimitPrice,
  formatLimitPrice,
  formatOrderQty,
  requestJson,
  sumL2DepthWithinPrice,
  synthesizeHeldCloseInstrument,
} from './instruments.mjs';
import { buildDualSleeveTargets, computeAtrPct } from './carry-signals.mjs';
import {
  CARRY_HEDGE_DEADBAND_USD,
  MAX_CHILD_EQUITY_FRAC,
  MAX_PERP_ORDER_SLICE_USD,
  MAX_SPOT_ORDER_SLICE_USD,
  MIN_RETRY_SLICE_USD,
  PERP_INITIAL_MARGIN_RATE,
  REBALANCE_DEADBAND_FRAC,
  detectDirectionalLegStops,
  enforceExposureCaps,
  estimateExecutableExitEquity,
  extractDomainBuyingPowers,
  finalizeConfirmedFlatCooldowns,
  isProtectedBindOrder,
  isSymbolFlipLocked,
  isSymbolIn422Backoff,
  loadPersistentState,
  markPendingCloseCooldown,
  recordSymbol422Backoff,
  savePersistentState,
  updateUtcSplitRatchet,
} from './risk-ratchet.mjs';

const DEFAULT_API_BASE = 'https://api.predicted.gg';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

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

function resolveApiKey(allowDefaultVaultFallback = false) {
  const fromEnv = process.env.CT_API_KEY?.trim() || process.env.PREDICTED_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const configuredVault = process.env.PREDICTED_VAULT_FILE?.trim();
  const vaultFile = configuredVault || (allowDefaultVaultFallback ? resolveDefaultOpsPath('.predicted-crypto-w2-vault.json') : '');
  if (vaultFile && existsSync(vaultFile)) {
    const doc = JSON.parse(readFileSync(vaultFile, 'utf8'));
    if (typeof doc?.api_key === 'string' && doc.api_key.trim()) {
      return doc.api_key.trim();
    }
  }
  throw new Error('Missing CT_API_KEY or PREDICTED_VAULT_FILE environment variable');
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

export function reconcileDistinctWindowFills(state, fillsItems) {
  if (!Array.isArray(state.seenFillIds)) state.seenFillIds = [];
  const known = new Set(state.seenFillIds);
  let newlyAdded = 0;
  for (const f of fillsItems ?? []) {
    const id = String(f?.id ?? f?.fill_id ?? '');
    if (id && !known.has(id)) {
      known.add(id);
      state.seenFillIds.push(id);
      newlyAdded += 1;
    }
  }
  if (state.seenFillIds.length > 1200) {
    state.seenFillIds = state.seenFillIds.slice(-1000);
  }
  state.distinctWindowFills = Math.max(
    (Number(state.distinctWindowFills) || 0) + newlyAdded,
    Array.isArray(fillsItems) ? fillsItems.length : 0,
    Number(state.windowFills) || 0,
  );
  state.windowFills = state.distinctWindowFills;
  return state.distinctWindowFills;
}

/**
 * Computes bounded opening child quantity respecting:
 *   - $8,000 Spot / $20,000 Perp ceiling AND <= 24% of current equity
 *   - Strict 50% Spot touch participation (NEVER bypassed below $250 — skips if < $250 or < minQty!)
 *   - Strict 25% Perp L2 depth participation within limit price when L2 book is present
 */
export function capSliceQtyByTouchAndDollarLimit(desiredDollars, item, side, equity = 100_000) {
  if (!item?.instrument || !(item?.refPrice > 0)) return null;
  const isSpot = item.instrument.instrumentType === 'spot';
  const maxVenueChildUsd = Math.min(
    isSpot ? MAX_SPOT_ORDER_SLICE_USD : MAX_PERP_ORDER_SLICE_USD,
    equity * MAX_CHILD_EQUITY_FRAC,
  );
  const cappedDollars = Math.min(maxVenueChildUsd, Math.abs(desiredDollars));
  if (!(cappedDollars >= MIN_RETRY_SLICE_USD)) return null;

  let rawQty = cappedDollars / item.refPrice;

  if (isSpot) {
    const hasExplicitTouch = side === 'buy' ? item.askSize !== undefined : item.bidSize !== undefined;
    const touchSize = Number(side === 'buy' ? item.askSize : item.bidSize);
    if (hasExplicitTouch) {
      if (!(touchSize > 0)) return null;
      const touchCapQty = touchSize * SPOT_DEPTH_PARTICIPATION;
      rawQty = Math.min(rawQty, touchCapQty);
    }
  } else if (item.l2Book) {
    const levels = side === 'buy' ? item.l2Book.asks : item.l2Book.bids;
    const boundPx = Number(item.entryLimitPrice ?? (side === 'buy' ? item.ask * 1.0006 : item.bid * 0.9994));
    const depthQty = sumL2DepthWithinPrice(levels, boundPx, side);
    if (!(depthQty > 0)) return null;
    rawQty = Math.min(rawQty, depthQty * PERP_L2_PARTICIPATION);
  }

  if (rawQty * item.refPrice < MIN_RETRY_SLICE_USD) return null;
  return formatOrderQty(rawQty, item.instrument);
}

/**
 * Submits a tagged order with:
 *   - Pre-submit client_order_id journaling & ambiguous-network idempotent replay
 *   - Fill-confirmed accounting (filledQty tracked separately from acceptedQty!)
 *   - Smaller-only HTTP 422 volume_cap retry: floorToStep(min(originalQty, 0.88 * venueMaxQty, depthCapQty))
 */
export async function submitOrderWithAdaptiveVolumeCap({
  planned,
  state,
  commit8,
  dryRun = false,
  postOrderFn,
  persistBeforeSubmitFn = null,
  executedLog = null,
  allowRetry = true,
  existingClientOrderId = null,
  nowMs = Date.now(),
}) {
  const clientOrderId = existingClientOrderId || nextTaggedClientOrderId(state, commit8);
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
    if (planned.limitPrice) {
      payload.limit_price = planned.limitPrice;
    } else if (planned.kind === 'close' || planned.kind === 'reduce') {
      const touch = planned.side === 'buy' ? (planned.ask || planned.refPrice) : (planned.bid || planned.refPrice);
      const collar = planned.side === 'buy' ? 1 + EXIT_CROSS_COLLAR_BPS / 10_000 : 1 - EXIT_CROSS_COLLAR_BPS / 10_000;
      payload.limit_price = touch > 0 ? formatLimitPrice(touch * collar, planned.instrument, planned.side, 'protective') : null;
      if (!payload.limit_price) {
        payload.type = 'market';
        delete payload.limit_price;
      }
    } else {
      payload.limit_price = computeBoundedEntryLimitPrice({
        side: planned.side,
        bid: planned.bid || planned.refPrice,
        ask: planned.ask || planned.refPrice,
        mid: planned.refPrice,
        instrument: planned.instrument,
      });
      if (!payload.limit_price) {
        return { ok: false, skippedNoCrossingPrice: true, acceptedQty: 0, filledQty: 0, payload };
      }
    }
  }

  if (dryRun) {
    if (executedLog) executedLog.push({ dryRun: true, ...payload, sleeve: planned.sleeve ?? planned.kind });
    return {
      ok: true,
      dryRun: true,
      acceptedQty: Number(payload.qty),
      filledQty: 0,
      isTerminal: false,
      payload,
    };
  }

  if (!state.pendingOrders) state.pendingOrders = {};
  state.pendingOrders[planned.symbol] = {
    clientOrderId,
    symbol: planned.symbol,
    kind: planned.kind,
    side: planned.side,
    requestedQty: Number(payload.qty),
    estDollars: Number(payload.qty) * (planned.refPrice || 0),
    submittedAtMs: nowMs,
  };
  if (persistBeforeSubmitFn) persistBeforeSubmitFn();

  let res;
  try {
    res = await postOrderFn(payload);
  } catch (err) {
    // Ambiguous transport timeout / 503 signing_unavailable: retry once with IDENTICAL client_order_id (idempotent!)
    const isAmbiguousOr503 = !err?.status || err.status === 503 || err.status === 502 || err.status === 504;
    if (allowRetry && isAmbiguousOr503) {
      try {
        res = await postOrderFn(payload);
      } catch (retryErr) {
        err = retryErr;
      }
    }
    if (!res) {
      delete state.pendingOrders[planned.symbol];
      const reason = err?.details?.reason ?? err?.code;
      const maxQty = Number(err?.details?.max_qty ?? 0);
      const originalQtyNum = Number(planned.qty);

      // Smaller-only 422 volume_cap retry: NEVER exceed originalQtyNum!
      if (allowRetry && err?.status === 422 && planned.kind === 'open' && reason === 'volume_cap' && maxQty > 0 && originalQtyNum > 0) {
        const freshExecCap = Number.isFinite(planned.maxExecutableQty) && planned.maxExecutableQty > 0
          ? planned.maxExecutableQty
          : Infinity;
        const boundedRawQty = Math.min(originalQtyNum, maxQty * 0.88, freshExecCap);
        const retryQty = formatOrderQty(boundedRawQty, planned.instrument);
        const retryQtyNum = retryQty ? Number(retryQty) : 0;
        const retryNotional = retryQtyNum * (planned.refPrice || 0);
        if (retryQty && retryQtyNum > 0 && retryQtyNum <= originalQtyNum + 1e-12 && retryNotional >= MIN_RETRY_SLICE_USD) {
          return submitOrderWithAdaptiveVolumeCap({
            planned: { ...planned, qty: retryQty, estDollars: retryNotional },
            state,
            commit8,
            dryRun,
            postOrderFn,
            persistBeforeSubmitFn,
            executedLog,
            allowRetry: false,
            nowMs,
          });
        }
      }
      if (err?.status === 422 && planned.kind === 'open') {
        recordSymbol422Backoff(state, planned.symbol, nowMs);
      }
      return { ok: false, err, acceptedQty: 0, filledQty: 0, isTerminal: true, payload };
    }
  }

  const orderObj = res?.order ?? {};
  const status = String(orderObj.status ?? 'accepted');
  const acceptedQty = Number(orderObj.qty ?? payload.qty);
  const filledQty = Number(orderObj.filled_qty ?? (status === 'filled' ? acceptedQty : 0));
  const isTerminal = status === 'filled' || status === 'cancelled' || status === 'rejected' || status === 'expired';

  if (isTerminal) {
    delete state.pendingOrders[planned.symbol];
  } else {
    state.pendingOrders[planned.symbol] = {
      ...state.pendingOrders[planned.symbol],
      orderId: res?.receipt?.order_id ?? orderObj.id ?? null,
      acceptedQty,
      filledQty,
      status,
    };
  }

  if (planned.isDirectionalClose) {
    markPendingCloseCooldown(state, planned.symbol);
  }

  if (executedLog) {
    executedLog.push({
      dryRun: false,
      orderId: res?.receipt?.order_id ?? orderObj.id,
      status,
      filledQty,
      ...payload,
    });
  }
  return { ok: true, res, acceptedQty, filledQty, isTerminal, status, payload };
}

/**
 * Normalizes raw /v1/positions items, deriving signed notional STRICTLY from
 * signed qty * unitPrice * multiplier and synthesizing close-only metadata whenever
 * a held symbol is missing from fresh discovery!
 */
export function buildNormalizedPositionsMap(rawPositions, universeBySymbol, assetByBase) {
  const positionsBySymbol = new Map();
  for (const p of rawPositions ?? []) {
    const sym = String(p?.symbol ?? '').trim();
    const qty = Number(p?.qty ?? 0);
    if (!sym || !Number.isFinite(qty) || qty === 0) continue;

    let inst = universeBySymbol.get(sym);
    if (!inst) {
      inst = synthesizeHeldCloseInstrument(p);
      if (inst) universeBySymbol.set(sym, inst);
    }
    const mult = Number(inst?.multiplier ?? p?.multiplier ?? 1) || 1;
    const base = inst?.base ?? sym.split('-')[0];
    const asset = assetByBase?.get?.(base) ?? null;
    const isSpot = inst?.instrumentType === 'spot' || sym.endsWith('-USD');

    const quoteMid = isSpot
      ? asset?.spotQuote?.mid
      : (asset?.perpCtx?.markPx || asset?.perpCtx?.midPx);
    const closeTouch = isSpot
      ? (qty > 0 ? asset?.spotQuote?.bid : asset?.spotQuote?.ask)
      : (qty > 0 ? asset?.perpCtx?.bid : asset?.perpCtx?.ask);

    const rawMark = Number(p?.mark_price ?? NaN);
    const rawAvgCost = Number(p?.avg_cost ?? NaN);
    const unitPrice = (Number.isFinite(rawMark) && rawMark > 0)
      ? rawMark
      : ((Number.isFinite(quoteMid) && quoteMid > 0)
          ? quoteMid
          : ((Number.isFinite(rawAvgCost) && rawAvgCost > 0) ? rawAvgCost : 0));

    // Signed notional ALWAYS has the exact sign of qty (even when mark_price & market_value are absent!)
    const signedNotional = unitPrice > 0 ? qty * unitPrice * mult : Math.sign(qty) * Math.max(1, Math.abs(qty));
    const rawVenueMv = Number(p?.market_value ?? NaN);
    const venueMarketValue = Number.isFinite(rawVenueMv) && rawVenueMv * qty >= 0
      ? rawVenueMv
      : (unitPrice > 0 ? qty * unitPrice * mult : 0);

    positionsBySymbol.set(sym, {
      symbol: sym,
      instrumentType: isSpot ? 'spot' : 'perp',
      multiplier: mult,
      qty,
      qtyText: String(p.qty).trim(),
      avgCost: Number.isFinite(rawAvgCost) && rawAvgCost > 0 ? rawAvgCost : unitPrice,
      markPrice: unitPrice,
      hasLiveQuote: Boolean((isSpot ? asset?.spotQuote?.mid : asset?.perpCtx?.midPx) > 0),
      executablePrice: Number.isFinite(closeTouch) && closeTouch > 0 ? closeTouch : unitPrice,
      venueMarketValue,
      notional: signedNotional,
    });
  }
  return positionsBySymbol;
}

export function planRebalanceOrders({
  cappedTargets,
  holdExistingSymbols,
  positionsBySymbol,
  universeBySymbol,
  openWorkingSymbols = new Set(),
  equity,
  state,
  isFlattenOnly = false,
  allowNewOpens = true,
  isEmergencyStopFlatten = false,
  nowMs = Date.now(),
}) {
  const closeOrders = [];
  const carrySpotOrders = [];
  const carryHedgeAdjustOrders = [];
  const openOrders = [];

  // 1. Evaluate all held positions (qty !== 0) for full closes or reductions
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (Math.abs(pos.qty) <= 0) continue;
    if (openWorkingSymbols.has(symbol)) continue; // never submit overlapping close while cancel is unresolved!
    if (!isFlattenOnly && holdExistingSymbols.has(symbol)) continue;

    const inst = universeBySymbol.get(symbol) ?? synthesizeHeldCloseInstrument({
      symbol,
      qty: pos.qtyText,
      instrument_type: pos.instrumentType,
    });
    if (!inst) continue;

    const targetItem = isFlattenOnly ? null : cappedTargets.get(symbol);
    const isCarryLeg = Boolean(targetItem?.pairBase);
    const targetNotional = targetItem ? targetItem.targetNotional : 0;
    const currentNotional = pos.notional;

    // Full close (or sign flip: close existing leg 100% to flat first; never flip in same step!)
    if (isFlattenOnly || Math.abs(targetNotional) < 50 || currentNotional * targetNotional < 0) {
      const side = pos.qty > 0 ? 'sell' : 'buy';
      const qtyText = formatOrderQty(Math.abs(pos.qty), inst, {
        isFullClose: true,
        heldQtyText: pos.qtyText,
      });
      if (qtyText) {
        const useMarketClose =
          isEmergencyStopFlatten ||
          inst.syntheticCloseFallback === true ||
          !pos.hasLiveQuote ||
          !(pos.executablePrice > 0);
        closeOrders.push({
          kind: 'close',
          isDirectionalClose: !isCarryLeg,
          symbol,
          instrument: inst,
          side,
          type: useMarketClose ? 'market' : 'limit',
          qty: qtyText,
          refPrice: targetItem?.refPrice ?? pos.markPrice,
          bid: targetItem?.bid ?? (pos.qty > 0 ? pos.executablePrice : pos.markPrice),
          ask: targetItem?.ask ?? (pos.qty < 0 ? pos.executablePrice : pos.markPrice),
          reason: isFlattenOnly ? 'ratchet_or_stop_flatten' : 'target_exit_or_flip',
        });
      }
      continue;
    }

    // Partial reduction (exempt from $250 opening minimum)
    const directionalDeadband = Math.max(2_500, Math.abs(targetNotional) * REBALANCE_DEADBAND_FRAC);
    const trimDeadband = isCarryLeg ? CARRY_HEDGE_DEADBAND_USD : directionalDeadband;
    const maxReduceUsd = inst.instrumentType === 'spot' ? MAX_SPOT_ORDER_SLICE_USD : MAX_PERP_ORDER_SLICE_USD;
    if (Math.abs(targetNotional) < Math.abs(currentNotional) - trimDeadband) {
      const reduceDollars = Math.min(maxReduceUsd, Math.abs(currentNotional) - Math.abs(targetNotional));
      const px = targetItem?.refPrice || pos.markPrice;
      if (!(px > 0)) continue;
      const rawReduceQty = Math.min(Math.abs(pos.qty), reduceDollars / (px * (inst.multiplier || 1)));
      const qtyText = formatOrderQty(rawReduceQty, inst);
      // Guard: partial reduction must NEVER exceed |pos.qty| (cannot cross zero into opposite sign!)
      if (qtyText && Number(qtyText) <= Math.abs(pos.qty) + 1e-12) {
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

  if (isFlattenOnly || !allowNewOpens) {
    return { closeOrders, carrySpotOrders: [], carryHedgeAdjustOrders: [], openOrders: [] };
  }

  // 2. Plan additions / fresh entries (one unresolved child per symbol; holdOnly never adds!)
  for (const [symbol, item] of cappedTargets.entries()) {
    if (item.holdOnly) continue;
    if (holdExistingSymbols.has(symbol)) continue;
    if (openWorkingSymbols.has(symbol)) continue;
    if (isSymbolIn422Backoff(state, symbol, nowMs)) continue;

    const isCarrySpot = item.sleeve === 'carry_spot_long';
    const isCarryPerp = item.sleeve === 'carry_perp_short';
    const isDirectional = !item.pairBase;

    const pos = positionsBySymbol.get(symbol);
    const currentNotional = pos ? pos.notional : 0;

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

    const entryLimitPrice = computeBoundedEntryLimitPrice({
      side,
      bid: item.bid || item.refPrice,
      ask: item.ask || item.refPrice,
      mid: item.refPrice,
      instrument: item.instrument,
    });
    if (!entryLimitPrice) continue;

    const itemWithLimit = { ...item, entryLimitPrice };
    const qtyText = capSliceQtyByTouchAndDollarLimit(deltaDollars, itemWithLimit, side, equity);
    if (!qtyText) continue;

    const planned = {
      kind: 'open',
      symbol,
      instrument: item.instrument,
      sleeve: item.sleeve,
      pairBase: item.pairBase,
      side,
      type: 'limit',
      qty: qtyText,
      limitPrice: entryLimitPrice,
      refPrice: item.refPrice,
      bid: item.bid,
      ask: item.ask,
      estDollars: Number(qtyText) * item.refPrice * (item.instrument.multiplier || 1),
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
  const initialOrdersDoc = await venueApi(ctx.baseUrl, ctx.apiKey, '/v1/orders?status=open&limit=100');

  // 1. Cancel stale non-bind resting orders FIRST, then re-fetch account/positions/open-orders after cancel delay!
  const staleOpenOrders = (initialOrdersDoc?.items ?? []).filter(
    (ord) => !isProtectedBindOrder(ord, ctx.bindInfo),
  );
  let cancelledCount = 0;
  if (!ctx.dryRun && staleOpenOrders.length > 0) {
    for (const ord of staleOpenOrders) {
      try {
        await venueApi(ctx.baseUrl, ctx.apiKey, `/v1/orders/${encodeURIComponent(ord.id)}`, {
          method: 'DELETE',
        });
        cancelledCount += 1;
      } catch {
        // Already terminal
      }
    }
    // Crypto cancel delay on predicted.gg is 250 ms; wait 320 ms so reconciled positions & buying power reflect terminal cancels
    await new Promise((r) => setTimeout(r, 320));
  }

  const [account, posDoc, openOrdersDoc, fillsDoc] = await Promise.all([
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
    ctx.dryRun ? Promise.resolve(initialOrdersDoc) : venueApi(ctx.baseUrl, ctx.apiKey, '/v1/orders?status=open&limit=100'),
    venueApi(ctx.baseUrl, ctx.apiKey, '/v1/fills?limit=100'),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  const buyingPower = Number(account.buying_power ?? equity * 2);
  const { spotBuyingPower, perpBuyingPower, domainsValid } = extractDomainBuyingPowers(account, equity, cash);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${String(account.equity)}`);
  }

  const state = loadPersistentState(ctx.stateFile, equity, nowMs);
  reconcileDistinctWindowFills(state, fillsDoc?.items ?? []);

  // Track any still-working non-bind orders (never assume cancel ack = terminal until absent from open list!)
  const remainingNonBindOrders = ctx.dryRun
    ? []
    : (openOrdersDoc?.items ?? []).filter((ord) => !isProtectedBindOrder(ord, ctx.bindInfo));
  const openWorkingSymbols = new Set(remainingNonBindOrders.map((o) => String(o.symbol)).filter(Boolean));
  const pendingOpenNotionalBySymbol = new Map();
  for (const ord of remainingNonBindOrders) {
    const sym = String(ord.symbol ?? '');
    const remQty = Math.max(0, Number(ord.qty ?? 0) - Number(ord.filled_qty ?? 0));
    const px = Number(ord.limit_price ?? 0);
    if (sym && remQty > 0 && px > 0) {
      const signed = (ord.side === 'buy' ? 1 : -1) * remQty * px;
      pendingOpenNotionalBySymbol.set(sym, (pendingOpenNotionalBySymbol.get(sym) ?? 0) + signed);
    }
  }
  // Prune terminal symbols from state.pendingOrders
  if (state.pendingOrders) {
    for (const sym of Object.keys(state.pendingOrders)) {
      if (!openWorkingSymbols.has(sym)) delete state.pendingOrders[sym];
    }
  }

  // 2. Discover market snapshot (never letting discovery/candle failures block emergency close path!)
  const rawPositions = posDoc?.items ?? [];
  const heldSymbols = new Set(rawPositions.map((p) => String(p.symbol)).filter(Boolean));
  let market = {
    universe: { bySymbol: new Map(), spotsByBase: new Map(), perpsByBase: new Map(), matchedPairs: [] },
    assets: [],
    hlOk: false,
    krakenOk: false,
  };
  try {
    market = await collectLiveMarketSnapshot(ctx.baseUrl, ctx.apiKey, heldSymbols);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Market snapshot degraded, running close-safe risk loop: ${err.message}`);
  }

  const assetByBase = new Map(market.assets.map((a) => [a.base, a]));
  const positionsBySymbol = buildNormalizedPositionsMap(rawPositions, market.universe.bySymbol, assetByBase);
  finalizeConfirmedFlatCooldowns(state, positionsBySymbol, nowMs);

  // 3. Compute conservative executable post-close equity & update v4.0 Two-Wave Ratchet
  const { executableEquity, depthUncertain } = estimateExecutableExitEquity(equity, positionsBySymbol, assetByBase);
  const ratchet = updateUtcSplitRatchet(state, equity, nowMs, {
    executableEquity,
    depthUncertain,
    hasExposure: positionsBySymbol.size > 0,
    hasWorkingNonBindOrders: remainingNonBindOrders.length > 0,
  });

  const atrPctBySymbol = new Map();
  for (const a of market.assets) {
    const atrPct = computeAtrPct(a.candles, 14);
    if (atrPct && a.spotInst) atrPctBySymbol.set(a.spotInst.symbol, atrPct);
    if (atrPct && a.perpInst) atrPctBySymbol.set(a.perpInst.symbol, atrPct);
  }

  const evalNowMs = Date.now();
  let dual = {
    targets: new Map(),
    holdExistingSymbols: new Set(),
    verifiedCarriedBases: new Set(),
    diagnostics: { carryPairs: [], directional: [] },
  };
  let cappedTargets = new Map();
  if (!ratchet.shouldFlattenAndRest) {
    dual = buildDualSleeveTargets({
      assets: market.assets,
      positionsBySymbol,
      equity,
      config: { nowMs: evalNowMs },
    });
    const stoppedLegs = detectDirectionalLegStops(
      positionsBySymbol,
      dual.verifiedCarriedBases,
      state,
      evalNowMs,
      atrPctBySymbol,
    );
    for (const stoppedSym of stoppedLegs) {
      dual.targets.delete(stoppedSym);
      dual.holdExistingSymbols.delete(stoppedSym);
    }
    cappedTargets = enforceExposureCaps(
      dual.targets,
      dual.holdExistingSymbols,
      positionsBySymbol,
      equity,
      {
        waveIndex: ratchet.waveIndex,
        remainingLossBudgetDollars: ratchet.remainingLossBudgetDollars,
        pendingOpenNotionalBySymbol,
        positionStops: state.positionStops,
      },
    );
    for (const d of dual.diagnostics.directional) {
      const postCap = cappedTargets.get(d.symbol);
      d.cappedTargetNotional = postCap ? Number(postCap.targetNotional.toFixed(2)) : 0;
    }
  }

  const isEmergencyStopFlatten =
    ratchet.shouldFlattenAndRest &&
    (ratchet.dayReturn <= ratchet.operatingStopReturn + 1e-12 || depthUncertain);

  const plan = planRebalanceOrders({
    cappedTargets,
    holdExistingSymbols: dual.holdExistingSymbols,
    positionsBySymbol,
    universeBySymbol: market.universe.bySymbol,
    openWorkingSymbols,
    equity,
    state,
    isFlattenOnly: ratchet.shouldFlattenAndRest,
    allowNewOpens: ratchet.allowNewOpens && domainsValid,
    isEmergencyStopFlatten,
    nowMs,
  });

  const executed = [];
  const persistFn = () => {
    if (!ctx.dryRun) savePersistentState(ctx.stateFile, state);
  };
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
      persistBeforeSubmitFn: persistFn,
      executedLog: executed,
      nowMs: Date.now(),
    });
    if (!outcome.ok && outcome.err) {
      console.error(`[${new Date().toISOString()}] Order refused (${planned.symbol} ${planned.side} ${planned.qty}): ${outcome.err.message}`);
    }
    return outcome;
  }

  // 4. Execute closes FIRST; if any close fails or remains incomplete, block new opens this cycle!
  let allClosesClean = true;
  for (const ord of plan.closeOrders) {
    const cRes = await sendOrder(ord);
    if (!ctx.dryRun && (!cRes.ok || !(cRes.filledQty >= Number(ord.qty) - 1e-12))) {
      allClosesClean = false;
    }
  }

  // Cumulative domain buying-power tracking across sequential opens in the same cycle
  let availSpotBp = spotBuyingPower;
  let availPerpBp = perpBuyingPower;

  if (allClosesClean && !ratchet.shouldFlattenAndRest && ratchet.allowNewOpens && (domainsValid || ctx.dryRun)) {
    const addedPerpFilledDollarsByBase = new Map();
    for (const hedgeOrd of plan.carryHedgeAdjustOrders) {
      if (!ctx.dryRun && hedgeOrd.estDollars > availPerpBp * 0.90) continue;
      const hRes = await sendOrder(hedgeOrd);
      if (hRes.ok) {
        availPerpBp = Math.max(0, availPerpBp - hedgeOrd.estDollars);
        availSpotBp = Math.max(0, availSpotBp - hedgeOrd.estDollars * PERP_INITIAL_MARGIN_RATE);
        if (hedgeOrd.pairBase && hRes.filledQty > 0) {
          const prev = addedPerpFilledDollarsByBase.get(hedgeOrd.pairBase) ?? 0;
          addedPerpFilledDollarsByBase.set(hedgeOrd.pairBase, prev + hRes.filledQty * (hedgeOrd.refPrice || 0));
        }
      }
    }

    // Spot-First Carry: ONLY actual filledQty (never 0-fill ack!) authorizes matching Perp short!
    for (const spotOrd of plan.carrySpotOrders) {
      if (!ctx.dryRun && spotOrd.estDollars > availSpotBp * 0.94) continue;
      const spotRes = await sendOrder(spotOrd);
      if (!spotRes.ok) continue;
      availSpotBp = Math.max(0, availSpotBp - spotOrd.estDollars);
      availPerpBp = Math.max(0, availPerpBp - spotOrd.estDollars / PERP_INITIAL_MARGIN_RATE);

      const confirmedFilledSpotQty = ctx.dryRun ? spotRes.acceptedQty : spotRes.filledQty;
      if (!(confirmedFilledSpotQty > 0)) continue;

      const perpSym = `${spotOrd.pairBase}-PERP.HYPERLIQUID`;
      const perpInst = market.universe.bySymbol.get(perpSym);
      const asset = assetByBase.get(spotOrd.pairBase);
      if (!perpInst || !asset?.perpCtx) continue;

      const prevSpotDollars = Math.max(0, positionsBySymbol.get(spotOrd.symbol)?.notional ?? 0);
      const prevPerpShortDollars =
        Math.max(0, -(positionsBySymbol.get(perpSym)?.notional ?? 0)) +
        (addedPerpFilledDollarsByBase.get(spotOrd.pairBase) ?? 0);
      const addedSpotDollars = confirmedFilledSpotQty * spotOrd.refPrice;
      const unhedgedDollars = Math.max(0, (prevSpotDollars + addedSpotDollars) - prevPerpShortDollars);
      const perpRefPx = asset.perpCtx.midPx || asset.perpCtx.markPx;
      const perpQty = unhedgedDollars >= MIN_RETRY_SLICE_USD
        ? formatOrderQty(Math.min(MAX_PERP_ORDER_SLICE_USD, unhedgedDollars) / perpRefPx, perpInst)
        : null;

      if (perpQty) {
        const limitPrice = computeBoundedEntryLimitPrice({
          side: 'sell',
          bid: asset.perpCtx.bid || perpRefPx,
          ask: asset.perpCtx.ask || perpRefPx,
          mid: perpRefPx,
          instrument: perpInst,
        });
        if (limitPrice) {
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
            estDollars: Number(perpQty) * perpRefPx,
          });
        }
      }
    }

    for (const ord of plan.openOrders) {
      const isSpot = ord.instrument.instrumentType === 'spot';
      if (!ctx.dryRun && isSpot && ord.side === 'buy' && ord.estDollars > availSpotBp * 0.94) continue;
      if (!ctx.dryRun && !isSpot && ord.estDollars > availPerpBp * 0.90) continue;
      const oRes = await sendOrder(ord);
      if (oRes.ok) {
        if (isSpot) {
          availSpotBp = Math.max(0, availSpotBp - ord.estDollars);
          availPerpBp = Math.max(0, availPerpBp - ord.estDollars / PERP_INITIAL_MARGIN_RATE);
        } else {
          availPerpBp = Math.max(0, availPerpBp - ord.estDollars);
          availSpotBp = Math.max(0, availSpotBp - ord.estDollars * PERP_INITIAL_MARGIN_RATE);
        }
      }
    }
  }

  if (!ctx.dryRun) {
    savePersistentState(ctx.stateFile, state);
  }

  const unresolvedExposureAlert =
    ratchet.shouldFlattenAndRest &&
    positionsBySymbol.size > 0 &&
    (!allClosesClean || openWorkingSymbols.size > 0);

  const summary = {
    ts: new Date().toISOString(),
    dryRun: ctx.dryRun,
    equity,
    executableEquity: Number(executableEquity.toFixed(2)),
    depthUncertain,
    unresolvedExposureAlert,
    cash,
    buyingPower,
    spotBuyingPower,
    perpBuyingPower,
    utcDay: state.utcDay,
    waveIndex: ratchet.waveIndex,
    wavePhase: ratchet.wavePhase,
    dayReturnPct: Number((ratchet.dayReturn * 100).toFixed(4)),
    peakReturnPct: Number((ratchet.peakReturn * 100).toFixed(4)),
    ratchetFloorPct: ratchet.ratchetFloorReturn !== null ? Number((ratchet.ratchetFloorReturn * 100).toFixed(4)) : null,
    durableFloorPct: Number((ratchet.durableFloorReturn * 100).toFixed(4)),
    operatingStopPct: Number((ratchet.operatingStopReturn * 100).toFixed(4)),
    dailyLocked: ratchet.shouldFlattenAndRest,
    lockReason: ratchet.reason,
    windowFills: state.windowFills,
    discoveredSpots: market.universe.spotsByBase.size,
    discoveredPerps: market.universe.perpsByBase.size,
    matchedPairs: market.universe.matchedPairs.length,
    openPositions: positionsBySymbol.size,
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
  return { summary, executed, plan, ratchet };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || process.env.DRY_RUN === '1';
  const runOnce = dryRun || args.has('--once') || process.env.ONCE === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_API_BASE;
  const apiKey = resolveApiKey(dryRun);

  const rawCommit8 = process.env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '');
  if (!COMMIT8_RE.test(rawCommit8)) {
    throw new Error('RACE_COMMIT8 (8 hex chars of submitted commit SHA) is required for live race execution');
  }
  const commit8 = rawCommit8.toLowerCase();
  const stateFile = process.env.BOT_STATE_FILE?.trim() || resolveDefaultOpsPath('.predicted-crypto-week-02-state.json');
  const basePollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC ?? '20') || 20);
  const fastRiskPollSec = Math.max(2, Number(process.env.FAST_RISK_POLL_SEC ?? '5') || 5);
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
    let sleepSec = basePollSec;
    try {
      const cycle = await runSingleCycle(ctx);
      // Fast 2-5s risk revaluation loop whenever exposed or flattening!
      if (cycle.summary.openPositions > 0 || cycle.summary.wavePhase === 'FLATTENING') {
        sleepSec = fastRiskPollSec;
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Cycle failure: ${err.message}`);
      if (dryRun) process.exit(1);
      sleepSec = fastRiskPollSec;
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, sleepSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
