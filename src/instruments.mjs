// Crypto instrument discovery (Spot <BASE>-USD + Hyperliquid <BASE>-PERP.HYPERLIQUID),
// live Spot/Perp quotes & hourly funding feed assembly, and venue-compliant step formatting.
// Zero third-party dependencies (Node 22+ built-in fetch).

export const HYPERLIQUID_API_URL = 'https://api.hyperliquid.xyz/info';
export const KRAKEN_TICKER_URL = 'https://api.kraken.com/0/public/Ticker';
export const KRAKEN_PAIRS_URL = 'https://api.kraken.com/0/public/AssetPairs?assetVersion=1';

const SPOT_SYMBOL_RE = /^([A-Z0-9]+)-USD$/;
const PERP_SYMBOL_RE = /^([A-Z0-9]+)-PERP\.HYPERLIQUID$/;
const STABLE_OR_SYNTHETIC_SKIP = new Set(['EURC', 'USDT', 'USDC']);
// Restrict active Spot trading strictly to deep-liquidity majors to avoid 1m volume_cap bottlenecks;
// altcoin trends route via liquid <BASE>-PERP.HYPERLIQUID perpetuals instead.
export const LIQUID_SPOT_BASES = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE']);
export const MIN_PERP_DAY_VOLUME_USD = 1_500_000; // minimum 24h Hyperliquid notional volume for new entries
export const MAX_SPOT_ENTRY_SPREAD_BPS = 4.0;
export const MAX_PERP_ENTRY_SPREAD_BPS = 6.0;
export const SPOT_TOUCH_COLLAR_BPS = 4.0;
export const SPOT_MID_COLLAR_BPS = 8.0;
export const PERP_TOUCH_COLLAR_BPS = 6.0;
export const PERP_MID_COLLAR_BPS = 10.0;
export const EXIT_CROSS_COLLAR_BPS = 15.0;
export const SPOT_DEPTH_PARTICIPATION = 0.50;
export const PERP_L2_PARTICIPATION = 0.25;
export const MAX_ROUND_TRIP_COST_BPS = 22.0;
export const ASSUMED_TAKER_FEE_BPS = 4.5; // conservative per-leg taker fee assumption (9 bps round-trip)

let cachedKrakenUsdPairs = null;
let cachedKrakenPairsAt = 0;

export function parseSpotBase(symbol) {
  if (typeof symbol !== 'string') return null;
  const m = SPOT_SYMBOL_RE.exec(symbol.trim());
  return m ? m[1] : null;
}

export function parsePerpBase(symbol) {
  if (typeof symbol !== 'string') return null;
  const m = PERP_SYMBOL_RE.exec(symbol.trim());
  return m ? m[1] : null;
}

export function inferDecimals(incrementText) {
  const clean = String(incrementText ?? '').trim();
  const dotIdx = clean.indexOf('.');
  if (dotIdx < 0) return 0;
  return clean.slice(dotIdx + 1).replace(/0+$/, '').length;
}

/**
 * Synthesizes a safe close-only instrument descriptor from a raw /v1/positions entry whenever
 * fresh /v1/instruments discovery omits a held symbol, guaranteeing emergency/wave flattening
 * never skips any open long or short exposure.
 */
export function synthesizeHeldCloseInstrument(rawPosition) {
  if (!rawPosition || typeof rawPosition.symbol !== 'string') return null;
  const sym = rawPosition.symbol.trim();
  if (!sym) return null;
  const isSpot = rawPosition.instrument_type === 'spot' || (SPOT_SYMBOL_RE.test(sym) && !PERP_SYMBOL_RE.test(sym));
  const base = (isSpot ? parseSpotBase(sym) : parsePerpBase(sym)) ?? sym.split('-')[0];
  const qtyText = String(rawPosition.qty ?? '0').trim().replace(/^-/, '');
  const qtyDecs = inferDecimals(qtyText);
  const step = qtyDecs > 0 ? 10 ** (-qtyDecs) : 1;
  return {
    symbol: sym,
    base,
    instrumentType: isSpot ? 'spot' : 'perp',
    qtyIncrement: step,
    qtyDecimals: qtyDecs,
    minQty: step,
    priceIncrement: isSpot ? 0.01 : 0.0001,
    priceDecimals: isSpot ? 2 : 4,
    shortable: !isSpot,
    closeOnly: true,
    syntheticCloseFallback: true,
    multiplier: Number(rawPosition.multiplier ?? 1) || 1,
  };
}

export function normalizeCryptoInstrument(raw, allowCloseOnly = false) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.asset_class !== 'crypto') return null;
  const isSpot = raw.instrument_type === 'spot';
  const isPerp = raw.instrument_type === 'perp';
  if (!isSpot && !isPerp) return null;
  if (raw.status !== 'active' || raw.tradable !== true) return null;
  if (!allowCloseOnly && raw.close_only === true) return null;

  const base = isSpot ? parseSpotBase(raw.symbol) : parsePerpBase(raw.symbol);
  if (!base || STABLE_OR_SYNTHETIC_SKIP.has(base)) return null;
  if (isSpot && !allowCloseOnly && !LIQUID_SPOT_BASES.has(base)) return null;

  const qtyIncrement = Number(raw.qty_increment ?? 0);
  const minQty = Number(raw.min_qty ?? 0);
  const priceIncrement = Number(raw.price_increment ?? 0);
  if (!(qtyIncrement > 0) || !(minQty > 0)) return null;

  return {
    symbol: String(raw.symbol),
    base,
    instrumentType: isSpot ? 'spot' : 'perp',
    qtyIncrement,
    qtyDecimals: inferDecimals(raw.qty_increment),
    minQty,
    priceIncrement: priceIncrement > 0 ? priceIncrement : 0.0001,
    priceDecimals: inferDecimals(raw.price_increment),
    shortable: isPerp && raw.shortable !== false,
    closeOnly: raw.close_only === true,
    multiplier: Number(raw.multiplier ?? 1) || 1,
  };
}

export async function requestJson(url, options = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    let parsedErr = null;
    try {
      parsedErr = body ? JSON.parse(body) : null;
    } catch {
      parsedErr = null;
    }
    const err = new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${body.slice(0, 280)}`);
    err.status = res.status;
    err.body = body;
    err.code = parsedErr?.code ?? null;
    err.details = parsedErr?.details ?? null;
    throw err;
  }
  return body ? JSON.parse(body) : {};
}

export async function discoverCryptoUniverse(baseUrl, apiKey, heldSymbols = new Set()) {
  const spotsByBase = new Map();
  const perpsByBase = new Map();
  const bySymbol = new Map();

  let cursor = '';
  for (let pageNo = 0; pageNo < 10; pageNo += 1) {
    const params = new URLSearchParams({ asset_class: 'crypto', limit: '200' });
    if (cursor) params.set('cursor', cursor);
    const url = `${baseUrl.replace(/\/+$/, '')}/v1/instruments?${params.toString()}`;
    const page = await requestJson(url, {
      headers: { authorization: `Bearer ${apiKey}` },
    }, 20_000);

    for (const item of page.items ?? []) {
      const isHeld = heldSymbols.has(item?.symbol);
      const norm = normalizeCryptoInstrument(item, isHeld);
      if (!norm) continue;
      bySymbol.set(norm.symbol, norm);
      if (norm.instrumentType === 'spot') {
        spotsByBase.set(norm.base, norm);
      } else {
        perpsByBase.set(norm.base, norm);
      }
    }
    if (!page.next_cursor) break;
    cursor = String(page.next_cursor);
  }

  const matchedPairs = [];
  for (const [base, perp] of perpsByBase.entries()) {
    const spot = spotsByBase.get(base);
    if (spot) {
      matchedPairs.push({ base, spot, perp });
    }
  }
  matchedPairs.sort((a, b) => a.base.localeCompare(b.base));

  return {
    bySymbol,
    spotsByBase,
    perpsByBase,
    matchedPairs,
  };
}

/**
 * Floors raw order quantity strictly to instrument.qtyIncrement.
 * When closing an entire open leg, preserves exact heldQtyText to avoid fractional dust.
 */
export function formatOrderQty(rawQty, instrument, opts = {}) {
  if (!instrument) return null;
  if (opts.isFullClose && typeof opts.heldQtyText === 'string') {
    const exactAbs = opts.heldQtyText.trim().replace(/^-/, '');
    if (Number(exactAbs) > 0) return exactAbs;
  }
  const absQty = Math.abs(Number(rawQty));
  if (!Number.isFinite(absQty) || absQty <= 0) return null;

  const step = instrument.qtyIncrement;
  const steps = Math.floor((absQty + 1e-12) / step);
  const floored = steps * step;
  if (floored + 1e-12 < instrument.minQty) return null;

  const fixed = floored.toFixed(Math.min(12, Math.max(0, instrument.qtyDecimals)));
  return instrument.qtyDecimals > 0 ? fixed.replace(/\.?0+$/, '') || '0' : String(Math.round(floored));
}

export function isLiquidSpotSymbol(symbol) {
  const base = parseSpotBase(symbol);
  return base !== null && LIQUID_SPOT_BASES.has(base);
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function computeLeastCommonStep(stepA, stepB) {
  const SCALE = 1_000_000_000_000n; // 1e12 integer grid avoids IEEE-754 drift
  const a = BigInt(Math.max(1, Math.round(stepA * Number(SCALE))));
  const b = BigInt(Math.max(1, Math.round(stepB * Number(SCALE))));
  const g = gcdBigInt(a, b);
  const lcm = (a / g) * b;
  return Number(lcm) / Number(SCALE);
}

function countSignificantDigits(numText) {
  const digits = String(numText).replace('-', '').replace('.', '').replace(/^0+/, '');
  return digits.length || 1;
}

/**
 * Formats a limit price onto the exact LCM intersection of instrument.priceIncrement and
 * Hyperliquid's <= 5 significant-figure (or whole-integer >= 10,000) rule.
 * By default ('protective'), rounds buy upper caps DOWN and sell lower floors UP so an order
 * never violates its maximum adverse collar; pass boundMode='aggressive' only when rounding outward.
 */
export function formatLimitPrice(rawPrice, instrument, side = 'buy', boundMode = 'protective') {
  const px = Number(rawPrice);
  if (!instrument || !Number.isFinite(px) || px <= 0) return null;
  const step = instrument.priceIncrement > 0 ? instrument.priceIncrement : 0.0001;

  // Protective bound: a buy ceiling rounds DOWN (floor); a sell floor rounds UP (ceil).
  const useFloor = boundMode === 'aggressive' ? side === 'sell' : side === 'buy';
  const roundFn = useFloor ? Math.floor : Math.ceil;
  const eps = useFloor ? 1e-11 : -1e-11;

  let effectiveGrid = step;
  if (instrument.instrumentType === 'perp') {
    if (px >= 10_000) {
      effectiveGrid = computeLeastCommonStep(step, 1.0);
    } else {
      const magnitude = Math.floor(Math.log10(px));
      const sigStep = 10 ** (magnitude - 4);
      effectiveGrid = computeLeastCommonStep(step, sigStep);
    }
  }

  let adjusted = roundFn((px + eps) / effectiveGrid) * effectiveGrid;
  if (instrument.instrumentType === 'perp' && adjusted >= 10_000) {
    const intGrid = computeLeastCommonStep(step, 1.0);
    adjusted = roundFn((adjusted + eps) / intGrid) * intGrid;
  } else if (instrument.instrumentType === 'perp' && adjusted > 0 && adjusted < 10_000) {
    // Re-verify sig-fig count if rounding crossed a power-of-10 boundary
    const decsCheck = Math.min(10, Math.max(0, inferDecimals(effectiveGrid.toFixed(10))));
    if (countSignificantDigits(adjusted.toFixed(decsCheck).replace(/\.?0+$/, '')) > 5) {
      const mag2 = Math.floor(Math.log10(adjusted));
      const grid2 = computeLeastCommonStep(step, 10 ** (mag2 - 4));
      adjusted = roundFn((px + eps) / grid2) * grid2;
      effectiveGrid = grid2;
    }
  }

  if (!(adjusted > 0)) return null;
  if (instrument.instrumentType === 'perp' && adjusted >= 10_000 && Number.isInteger(Math.round(effectiveGrid * 1e8) / 1e8)) {
    return String(Math.round(adjusted));
  }
  const gridDecs = inferDecimals(effectiveGrid.toFixed(10));
  const decs = Math.min(10, Math.max(instrument.priceDecimals ?? 0, gridDecs));
  const text = adjusted.toFixed(decs);
  return decs > 0 ? text.replace(/\.?0+$/, '') : String(Math.round(adjusted));
}

export function isQuoteFresh(quote, nowMs = Date.now(), maxAgeMs = 2_000) {
  if (!quote || !(quote.bid > 0) || !(quote.ask >= quote.bid)) return false;
  if (quote.quotedAtMs === undefined || quote.quotedAtMs === null) return true;
  const age = nowMs - Number(quote.quotedAtMs);
  return Number.isFinite(age) && age >= -500 && age <= maxAgeMs;
}

/**
 * Computes bounded crossing limit price using the tighter of touch collar and mid collar,
 * rounded protectively onto the legal price grid, and verifies it still crosses touch.
 */
export function computeBoundedEntryLimitPrice({ side, bid, ask, mid, instrument }) {
  if (!instrument || !(bid > 0) || !(ask >= bid)) return null;
  const refMid = mid > 0 ? mid : (bid + ask) / 2;
  const isSpot = instrument.instrumentType === 'spot';
  const touchBps = isSpot ? SPOT_TOUCH_COLLAR_BPS : PERP_TOUCH_COLLAR_BPS;
  const midBps = isSpot ? SPOT_MID_COLLAR_BPS : PERP_MID_COLLAR_BPS;

  if (side === 'buy') {
    const rawBound = Math.min(ask * (1 + touchBps / 10_000), refMid * (1 + midBps / 10_000));
    const formatted = formatLimitPrice(rawBound, instrument, 'buy', 'protective');
    if (!formatted || Number(formatted) + 1e-12 < ask) return null;
    return formatted;
  }
  const rawBound = Math.max(bid * (1 - touchBps / 10_000), refMid * (1 - midBps / 10_000));
  const formatted = formatLimitPrice(rawBound, instrument, 'sell', 'protective');
  if (!formatted || Number(formatted) - 1e-12 > bid) return null;
  return formatted;
}

async function getKnownKrakenUsdPairs(nowMs = Date.now()) {
  if (cachedKrakenUsdPairs && nowMs - cachedKrakenPairsAt < 30 * 60 * 1000) {
    return cachedKrakenUsdPairs;
  }
  try {
    const doc = await requestJson(KRAKEN_PAIRS_URL, {}, 12_000);
    const set = new Set(Object.keys(doc?.result ?? {}).filter((k) => k.endsWith('/USD')));
    if (set.size > 0) {
      cachedKrakenUsdPairs = set;
      cachedKrakenPairsAt = nowMs;
      return set;
    }
  } catch {
    // Fallback to direct query if AssetPairs metadata has a transient blip
  }
  return cachedKrakenUsdPairs;
}

export async function fetchKrakenSpotQuotes(bases) {
  const quotes = new Map();
  if (!Array.isArray(bases) || bases.length === 0) return quotes;

  const known = await getKnownKrakenUsdPairs();
  const pairs = bases
    .map((b) => `${b}/USD`)
    .filter((p) => !known || known.has(p));
  if (pairs.length === 0) return quotes;

  const url = `${KRAKEN_TICKER_URL}?assetVersion=1&pair=${pairs.join(',')}`;
  const doc = await requestJson(url, {}, 12_000);
  const result = doc?.result ?? {};
  for (const base of bases) {
    const ticker = result[`${base}/USD`];
    if (!ticker) continue;
    const ask = Number(ticker.a?.[0]);
    const bid = Number(ticker.b?.[0]);
    const askSize = Number(ticker.a?.[2] ?? ticker.a?.[1] ?? 0);
    const bidSize = Number(ticker.b?.[2] ?? ticker.b?.[1] ?? 0);
    if (bid > 0 && ask >= bid) {
      const mid = (ask + bid) / 2;
      const spreadBps = ((ask - bid) / mid) * 10_000;
      quotes.set(base, {
        bid,
        ask,
        mid,
        bidSize: Number.isFinite(bidSize) && bidSize > 0 ? bidSize : 0,
        askSize: Number.isFinite(askSize) && askSize > 0 ? askSize : 0,
        spreadBps,
        source: 'kraken',
      });
    }
  }
  return quotes;
}

export function extractHyperliquidContexts(payload) {
  if (!Array.isArray(payload) || payload.length < 2) {
    throw new Error('Malformed Hyperliquid metaAndAssetCtxs response');
  }
  const universe = payload[0]?.universe ?? [];
  const ctxList = payload[1] ?? [];
  const out = new Map();

  for (let i = 0; i < Math.min(universe.length, ctxList.length); i += 1) {
    const base = String(universe[i]?.name ?? '');
    const ctx = ctxList[i] ?? {};
    const markPx = Number(ctx.markPx);
    const oraclePx = Number(ctx.oraclePx ?? markPx);
    const midPx = Number(ctx.midPx ?? markPx);
    const fundingHr = Number(ctx.funding ?? 0);
    const dayNtlVlm = Number(ctx.dayNtlVlm ?? 0);
    if (!base || !(markPx > 0) || !Number.isFinite(fundingHr)) continue;

    let bid = midPx;
    let ask = midPx;
    let spreadBps = null;
    if (Array.isArray(ctx.impactPxs) && ctx.impactPxs.length >= 2) {
      const b = Number(ctx.impactPxs[0]);
      const a = Number(ctx.impactPxs[1]);
      if (b > 0 && a >= b) {
        bid = b;
        ask = a;
        const ref = midPx > 0 ? midPx : (a + b) / 2;
        spreadBps = ((a - b) / ref) * 10_000;
      }
    }

    out.set(base, {
      base,
      markPx,
      oraclePx,
      midPx,
      bid,
      ask,
      spreadBps,
      fundingHr,
      dayNtlVlm,
      openInterest: Number(ctx.openInterest ?? 0),
    });
  }
  return out;
}

/**
 * Deduplicates candle timestamps, drops any open/incomplete bar (t + intervalMs > nowMs),
 * validates OHLC integrity, and returns the longest trailing contiguous closed bar series.
 */
export function sanitizeClosedCandles(rows, intervalMs, nowMs = Date.now()) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const byTs = new Map();
  for (const r of rows) {
    const t = Number(r?.t);
    const o = Number(r?.o);
    const h = Number(r?.h);
    const l = Number(r?.l);
    const c = Number(r?.c);
    const v = Number(r?.v ?? 0);
    if (!Number.isFinite(t) || t + intervalMs > nowMs) continue; // exclude open bar
    if (!(c > 0) || !(o > 0) || !(l > 0) || !(h >= l)) continue;
    if (h + 1e-9 < Math.max(o, c) || l - 1e-9 > Math.min(o, c)) continue;
    byTs.set(t, { t, o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : 0 });
  }
  const sorted = [...byTs.values()].sort((a, b) => a.t - b.t);
  if (sorted.length <= 1) return sorted;

  // Keep longest trailing contiguous segment (exact intervalMs spacing)
  let startIdx = 0;
  for (let i = sorted.length - 1; i > 0; i -= 1) {
    if (sorted[i].t - sorted[i - 1].t !== intervalMs) {
      startIdx = i;
      break;
    }
  }
  return sorted.slice(startIdx);
}

export async function fetchPerpL2Book(base, timeoutMs = 8_000) {
  const fetchedAtMs = Date.now();
  const doc = await requestJson(HYPERLIQUID_API_URL, {
    method: 'POST',
    body: JSON.stringify({ type: 'l2Book', coin: base }),
  }, timeoutMs);
  const rawBids = doc?.levels?.[0] ?? [];
  const rawAsks = doc?.levels?.[1] ?? [];
  const bids = rawBids
    .map((lvl) => ({ px: Number(lvl?.px), sz: Number(lvl?.sz) }))
    .filter((lvl) => lvl.px > 0 && lvl.sz > 0);
  const asks = rawAsks
    .map((lvl) => ({ px: Number(lvl?.px), sz: Number(lvl?.sz) }))
    .filter((lvl) => lvl.px > 0 && lvl.sz > 0);
  if (bids.length === 0 || asks.length === 0 || asks[0].px < bids[0].px) {
    return null;
  }
  const mid = (bids[0].px + asks[0].px) / 2;
  const spreadBps = ((asks[0].px - bids[0].px) / mid) * 10_000;
  return {
    base,
    bookTimeMs: Number(doc?.time ?? fetchedAtMs),
    fetchedAtMs,
    bid: bids[0].px,
    ask: asks[0].px,
    mid,
    spreadBps,
    bids,
    asks,
  };
}

/**
 * Estimates conservative close-side VWAP and available executable depth across L2 levels.
 * Long positions sell into bids; short positions buy from asks.
 */
export function estimateBookExecution(levels, targetQty, fallbackTouchPx = 0) {
  const absQty = Math.abs(Number(targetQty));
  if (!(absQty > 0)) return { vwap: fallbackTouchPx, filledQty: 0, fullDepthAvailable: true };
  if (!Array.isArray(levels) || levels.length === 0) {
    return {
      vwap: fallbackTouchPx > 0 ? fallbackTouchPx : 0,
      filledQty: 0,
      fullDepthAvailable: false,
    };
  }
  let rem = absQty;
  let notional = 0;
  let filled = 0;
  for (const lvl of levels) {
    if (!(lvl?.px > 0) || !(lvl?.sz > 0)) continue;
    const take = Math.min(rem, lvl.sz);
    notional += take * lvl.px;
    filled += take;
    rem -= take;
    if (rem <= 1e-12) break;
  }
  const fullDepthAvailable = rem <= 1e-9;
  const lastPx = levels[levels.length - 1]?.px || fallbackTouchPx;
  if (!fullDepthAvailable && lastPx > 0) {
    notional += rem * lastPx;
  }
  const vwap = (filled > 0 || lastPx > 0) ? notional / absQty : fallbackTouchPx;
  return { vwap, filledQty: filled, fullDepthAvailable };
}

export function sumL2DepthWithinPrice(levels, limitPx, side) {
  if (!Array.isArray(levels) || !(limitPx > 0)) return 0;
  let total = 0;
  for (const lvl of levels) {
    if (!(lvl?.px > 0) || !(lvl?.sz > 0)) continue;
    if (side === 'buy' && lvl.px <= limitPx + 1e-12) total += lvl.sz;
    if (side === 'sell' && lvl.px >= limitPx - 1e-12) total += lvl.sz;
  }
  return total;
}

export async function fetchCandlesForBase(base, interval = '15m', barCount = 56, nowMs = Date.now()) {
  const intervalMs = interval === '1h' ? 60 * 60 * 1000 : 15 * 60 * 1000;
  // Request +3 extra intervals so dropping the currently open bar still leaves >= barCount closed bars
  const startTime = nowMs - (barCount + 5) * intervalMs;
  let rows = null;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      rows = await requestJson(HYPERLIQUID_API_URL, {
        method: 'POST',
        body: JSON.stringify({
          type: 'candleSnapshot',
          req: { coin: base, interval, startTime, endTime: nowMs },
        }),
      }, 14_000);
      if (Array.isArray(rows) && rows.length >= Math.min(20, barCount - 8)) break;
    } catch (err) {
      lastError = err;
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!Array.isArray(rows)) {
    if (lastError) throw lastError;
    return [];
  }
  return sanitizeClosedCandles(rows, intervalMs, nowMs).slice(-barCount);
}

export async function fetchCandles15mForBase(base, barCount = 56, nowMs = Date.now()) {
  return fetchCandlesForBase(base, '15m', barCount, nowMs);
}

export async function fetchCandles1hForBase(base, barCount = 36, nowMs = Date.now()) {
  return fetchCandlesForBase(base, '1h', barCount, nowMs);
}

export async function collectLiveMarketSnapshot(baseUrl, apiKey, heldSymbols = new Set(), maxTrackedBases = 16) {
  const universe = await discoverCryptoUniverse(baseUrl, apiKey, heldSymbols);
  const allBases = new Set([
    ...universe.spotsByBase.keys(),
    ...universe.perpsByBase.keys(),
  ]);

  const [hlRes, krakenRes] = await Promise.allSettled([
    requestJson(HYPERLIQUID_API_URL, {
      method: 'POST',
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    }, 15_000).then(extractHyperliquidContexts),
    fetchKrakenSpotQuotes([...universe.spotsByBase.keys()]),
  ]);

  const hlMap = hlRes.status === 'fulfilled' ? hlRes.value : new Map();
  const krakenMap = krakenRes.status === 'fulfilled' ? krakenRes.value : new Map();

  const heldBases = new Set();
  for (const sym of heldSymbols) {
    const b = parseSpotBase(sym) ?? parsePerpBase(sym);
    if (b) heldBases.add(b);
  }

  const candidateBases = [...allBases]
    .filter((b) => {
      if (heldBases.has(b) || universe.spotsByBase.has(b)) return true;
      const dayVol = hlMap.get(b)?.dayNtlVlm ?? 0;
      return !hlMap.has(b) || dayVol >= MIN_PERP_DAY_VOLUME_USD;
    })
    .sort((a, b) => {
      const aHeld = heldBases.has(a) ? 1 : 0;
      const bHeld = heldBases.has(b) ? 1 : 0;
      if (aHeld !== bHeld) return bHeld - aHeld;
      const aMatched = universe.spotsByBase.has(a) && universe.perpsByBase.has(a) ? 1 : 0;
      const bMatched = universe.spotsByBase.has(b) && universe.perpsByBase.has(b) ? 1 : 0;
      if (aMatched !== bMatched) return bMatched - aMatched;
      return (hlMap.get(b)?.dayNtlVlm ?? 0) - (hlMap.get(a)?.dayNtlVlm ?? 0);
    })
    .slice(0, Math.max(maxTrackedBases, heldBases.size));

  const snapshotFetchedAtMs = Date.now();
  const [candle15mSettled, candle1hSettled, l2Settled] = await Promise.all([
    Promise.allSettled(candidateBases.map((base) => fetchCandles15mForBase(base, 56, snapshotFetchedAtMs))),
    Promise.allSettled(candidateBases.map((base) => fetchCandles1hForBase(base, 36, snapshotFetchedAtMs))),
    Promise.allSettled(candidateBases.map((base) => (
      universe.perpsByBase.has(base) ? fetchPerpL2Book(base) : Promise.resolve(null)
    ))),
  ]);

  const quotesReadyAtMs = Date.now();
  const assets = [];
  for (let idx = 0; idx < candidateBases.length; idx += 1) {
    const base = candidateBases[idx];
    const spotInst = universe.spotsByBase.get(base) ?? null;
    const perpInst = universe.perpsByBase.get(base) ?? null;
    const rawHlCtx = hlMap.get(base) ?? null;
    const spotQuoteRaw = krakenMap.get(base) ?? null;
    const spotQuote = spotQuoteRaw ? { ...spotQuoteRaw, quotedAtMs: quotesReadyAtMs } : null;
    const l2Res = l2Settled[idx];
    const l2Book = l2Res.status === 'fulfilled' ? l2Res.value : null;
    const hlCtx = rawHlCtx
      ? {
          ...rawHlCtx,
          bid: l2Book?.bid ?? rawHlCtx.bid,
          ask: l2Book?.ask ?? rawHlCtx.ask,
          midPx: l2Book?.mid ?? rawHlCtx.midPx,
          spreadBps: l2Book?.spreadBps ?? rawHlCtx.spreadBps,
          l2Book,
          quotedAtMs: quotesReadyAtMs,
          fundingTimestampMs: quotesReadyAtMs,
          oracleTimestampMs: quotesReadyAtMs,
        }
      : null;
    const c15Res = candle15mSettled[idx];
    const c1hRes = candle1hSettled[idx];

    assets.push({
      base,
      spotInst,
      perpInst,
      spotQuote,
      perpCtx: hlCtx,
      candles: c15Res.status === 'fulfilled' ? c15Res.value : [],
      candles1h: c1hRes.status === 'fulfilled' ? c1hRes.value : [],
      feedError:
        (perpInst && hlRes.status === 'rejected' ? hlRes.reason?.message : null) ||
        (spotInst && !spotQuote && krakenRes.status === 'rejected' ? krakenRes.reason?.message : null) ||
        (c15Res.status === 'rejected' ? c15Res.reason?.message : null),
    });
  }

  return {
    universe,
    assets,
    hlOk: hlRes.status === 'fulfilled',
    krakenOk: krakenRes.status === 'fulfilled',
  };
}
