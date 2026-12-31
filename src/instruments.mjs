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
export const MIN_PERP_DAY_VOLUME_USD = 1_500_000; // minimum 24h Hyperliquid notional volume for conviction perp sizing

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

export function isLiquidSpotSymbol(symbol) {
  const base = parseSpotBase(symbol);
  return base !== null && LIQUID_SPOT_BASES.has(base);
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

/**
 * Formats a limit price strictly to instrument.priceIncrement, enforcing Hyperliquid's
 * <= 5 significant figures (or whole integer when >= 10,000) rule on perpetual contracts.
 */
export function formatLimitPrice(rawPrice, instrument, side = 'buy') {
  const px = Number(rawPrice);
  if (!instrument || !Number.isFinite(px) || px <= 0) return null;
  const step = instrument.priceIncrement > 0 ? instrument.priceIncrement : 0.0001;
  const roundFn = side === 'buy' ? Math.ceil : Math.floor;
  const eps = side === 'buy' ? -1e-12 : 1e-12;

  let adjusted = px;
  if (instrument.instrumentType === 'perp') {
    if (adjusted >= 10_000) {
      // Any fractional price >= 10,000 exceeds 5 sig figs; whole numbers always pass Hyperliquid validation
      const intStep = Math.max(1, Math.round(step));
      adjusted = roundFn((adjusted + eps) / intStep) * intStep;
    } else {
      const magnitude = Math.floor(Math.log10(adjusted));
      const sigStep = 10 ** (magnitude - 4); // <= 5 significant figures
      const effectiveStep = Math.max(step, sigStep);
      adjusted = roundFn((adjusted + eps) / effectiveStep) * effectiveStep;
      if (adjusted >= 10_000) {
        adjusted = roundFn(adjusted + eps);
      }
    }
  } else {
    adjusted = roundFn((adjusted + eps) / step) * step;
  }

  if (!(adjusted > 0)) return null;
  if (instrument.instrumentType === 'perp' && adjusted >= 10_000) {
    return String(Math.round(adjusted));
  }
  const decs = Math.min(10, Math.max(0, instrument.priceDecimals));
  const text = adjusted.toFixed(decs);
  return decs > 0 ? text.replace(/\.?0+$/, '') : String(Math.round(adjusted));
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

export async function fetchCandlesForBase(base, interval = '15m', barCount = 56, nowMs = Date.now()) {
  const intervalMs = interval === '1h' ? 60 * 60 * 1000 : 15 * 60 * 1000;
  const startTime = nowMs - (barCount + 4) * intervalMs;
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
  return rows
    .map((r) => ({
      t: Number(r.t),
      o: Number(r.o),
      h: Number(r.h),
      l: Number(r.l),
      c: Number(r.c),
      v: Number(r.v),
    }))
    .filter((r) => Number.isFinite(r.t) && r.c > 0 && r.h >= r.l && r.l > 0)
    .sort((a, b) => a.t - b.t)
    .slice(-barCount);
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

  const [candle15mSettled, candle1hSettled] = await Promise.all([
    Promise.allSettled(candidateBases.map((base) => fetchCandles15mForBase(base, 56))),
    Promise.allSettled(candidateBases.map((base) => fetchCandles1hForBase(base, 36))),
  ]);

  const assets = [];
  for (let idx = 0; idx < candidateBases.length; idx += 1) {
    const base = candidateBases[idx];
    const spotInst = universe.spotsByBase.get(base) ?? null;
    const perpInst = universe.perpsByBase.get(base) ?? null;
    const hlCtx = hlMap.get(base) ?? null;
    const spotQuote = krakenMap.get(base) ?? null;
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
