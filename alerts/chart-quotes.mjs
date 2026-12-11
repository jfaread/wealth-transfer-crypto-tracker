/**
 * Public chart quotes are independent of phone alerts and their Durable Object.
 * Keep the provider, asset identities and currency fixed: this is not a proxy
 * for user-supplied URLs. The Cache API is local to each Cloudflare data centre;
 * its request slot reduces duplicate work but is not a global or atomic lock.
 */
export const CHART_QUOTE_COINS = Object.freeze({
  BTC: 'bitcoin', ETH: 'ethereum', BNB: 'binancecoin', XRP: 'ripple',
  SOL: 'solana', SHIB: 'shiba-inu', KISHU: 'kishu-inu', WKC: 'wiki-cat', CREPE: 'crepe-2',
});
export const CHART_QUOTE_SOURCE = 'CoinGecko aggregate USD';
const SYMBOLS = Object.keys(CHART_QUOTE_COINS);
const SITE_ORIGIN = 'https://jfaread.github.io';
const RECHECK_MS = 60_000;
const QUOTE_MAX_AGE_MS = 30 * 60_000;
const MAX_BYTES = 64 * 1024;
const CACHE_PATH = '/__crypto-watch-cache/chart-quotes-v1';
const PROVIDER_URL = 'https://api.coingecko.com/api/v3/simple/price?' + new URLSearchParams({
  ids: Object.values(CHART_QUOTE_COINS).join(','), vs_currencies: 'usd',
  include_last_updated_at: 'true', precision: 'full',
});

function validQuote(value, now) {
  const stamp = value?.last_updated_at;
  return typeof value?.usd === 'number' && Number.isFinite(value.usd) && value.usd > 0 &&
    Number.isSafeInteger(stamp) && stamp > 0 && Number.isSafeInteger(stamp * 1000) &&
    stamp * 1000 <= now + 300_000 && now - stamp * 1000 <= QUOTE_MAX_AGE_MS;
}

function cleanQuotes(raw, now) {
  const result = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const id of Object.values(CHART_QUOTE_COINS)) {
    if (validQuote(raw[id], now)) result[id] = {usd: raw[id].usd, last_updated_at: raw[id].last_updated_at};
  }
  return result;
}

const safeTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
function cleanRecord(value, now) {
  if (!value || value.version !== 1 || value.source !== CHART_QUOTE_SOURCE ||
      !safeTime(value.lastAttemptAt) || value.lastAttemptAt > now + 300_000 ||
      !safeTime(value.checkedAt) || value.checkedAt > now + 300_000 ||
      !safeTime(value.retryAt) || !Array.isArray(value.confirmedIds) ||
      value.confirmedIds.length > SYMBOLS.length || new Set(value.confirmedIds).size !== value.confirmedIds.length ||
      value.confirmedIds.some(id => !SYMBOLS.includes(id)) ||
      !['updated', 'partial', 'failed', 'checking'].includes(value.state) ||
      !value.quotes || typeof value.quotes !== 'object' || Array.isArray(value.quotes)) {
    throw Error('Invalid chart quote cache');
  }
  return {...value, quotes: cleanQuotes(value.quotes, now)};
}

async function cancelReader(reader) {
  // Request cancellation without allowing a broken underlying stream's cancel
  // promise to extend the upstream deadline indefinitely.
  try { await Promise.race([reader.cancel().catch(() => {}), Promise.resolve()]); } catch {}
}

async function readLimitedJson(response, onReader = () => {}) {
  if (!/\bapplication\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get('Content-Type') || ''))
    throw Error('Invalid quote content type');
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw Error('Quote response too large');
  if (!response.body) throw Error('Empty quote response');
  const reader = response.body.getReader();
  onReader(reader);
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let text = '', bytes = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw Error('Quote response too large');
      text += decoder.decode(value, {stream: true});
    }
    text += decoder.decode();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid quote object');
    return parsed;
  } finally {
    await cancelReader(reader);
    reader.releaseLock();
    onReader(null);
  }
}

function retryTime(header, now) {
  const text = typeof header === 'string' ? header.trim() : '';
  const seconds = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
  const target = Number.isFinite(seconds) ? now + Math.ceil(seconds * 1000) : Date.parse(text);
  return Math.max(now + RECHECK_MS, safeTime(target) ? target : now + RECHECK_MS);
}

async function providerQuotes(fetchImpl, now, timeoutMs) {
  const controller = new AbortController();
  let timer, activeReader;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error('Quote provider timed out'));
    }, timeoutMs);
  });
  const operation = async () => {
    const response = await fetchImpl(PROVIDER_URL, {
      method: 'GET', headers: {Accept: 'application/json'}, signal: controller.signal,
      // Workers supports manual/follow, not the browser's "error" mode.
      // A redirect is rejected below without following it to another origin.
      redirect: 'manual', credentials: 'omit', cache: 'no-store',
    });
    if (!response.ok) {
      const error = Error('Quote provider unavailable');
      error.retryAt = [429, 503].includes(response.status)
        ? retryTime(response.headers.get('Retry-After'), now()) : now() + RECHECK_MS;
      if (response.body) {
        const reader = response.body.getReader();
        await cancelReader(reader);
        reader.releaseLock();
      }
      throw error;
    }
    return readLimitedJson(response, reader => { activeReader = reader; });
  };
  try { return await Promise.race([operation(), deadline]); }
  finally {
    clearTimeout(timer);
    controller.abort();
    // Cancellation wakes a stalled body even when fetch itself ignored abort.
    if (activeReader) await cancelReader(activeReader);
  }
}

function apiResponse(body, status = 200, retryAt = 0, now = Date.now()) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': SITE_ORIGIN, 'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Expose-Headers': 'Retry-After', 'Access-Control-Max-Age': '600',
    'X-Content-Type-Options': 'nosniff', Vary: 'Origin',
  };
  if (retryAt > now) headers['Retry-After'] = String(Math.max(1, Math.ceil((retryAt - now) / 1000)));
  return new Response(status === 204 ? null : JSON.stringify(body), {status, headers});
}

function quoteResponse(record, now, cached, cacheAvailable = true) {
  const quotes = cleanQuotes(record.quotes, now);
  const unavailable = SYMBOLS.filter(symbol => !quotes[CHART_QUOTE_COINS[symbol]]);
  const retainedIds = SYMBOLS.filter(symbol => quotes[CHART_QUOTE_COINS[symbol]] && !record.confirmedIds.includes(symbol));
  const degraded = record.state !== 'updated' || unavailable.length > 0 || retainedIds.length > 0;
  const retryAt = record.retryAt > now ? record.retryAt : 0;
  const body = {
    version: 1, source: CHART_QUOTE_SOURCE, currency: 'USD',
    checkedAt: record.checkedAt || null, lastAttemptAt: record.lastAttemptAt,
    quotes, unavailable, retainedIds, cached, degraded, cacheAvailable, retryAt: retryAt || null,
  };
  if (unavailable.length === SYMBOLS.length)
    body.error = {code: 'quotes_unavailable', message: 'Current verified quotes are temporarily unavailable.'};
  return apiResponse(body, unavailable.length === SYMBOLS.length ? 503 : 200, retryAt, now);
}

/**
 * Route only /v1/quotes here. Dependencies are injectable for closed-network tests.
 * CORS permits the existing public site; no alert credential or storage is read.
 */
export async function handleChartQuotes(request, _env, _ctx, dependencies = {}) {
  const url = new URL(request.url), origin = request.headers.get('Origin');
  if (url.pathname !== '/v1/quotes') return apiResponse({error: {code: 'not_found', message: 'Not found.'}}, 404);
  if (origin && origin !== SITE_ORIGIN) return apiResponse({error: {code: 'wrong_origin', message: 'Use the Crypto-Watch website.'}}, 403);
  if (url.search) return apiResponse({error: {code: 'query_not_supported', message: 'This endpoint serves the fixed Crypto-Watch selection.'}}, 400);
  if (!['GET', 'OPTIONS'].includes(request.method)) return apiResponse({error: {code: 'method_not_allowed', message: 'Use GET.'}}, 405);
  if (request.method === 'OPTIONS') {
    const method = request.headers.get('Access-Control-Request-Method');
    if (method && method !== 'GET') return apiResponse({error: {code: 'method_not_allowed', message: 'Use GET.'}}, 405);
    return apiResponse(null, 204);
  }
  const now = dependencies.now || (() => Date.now());
  const fetchImpl = dependencies.fetchImpl || globalThis.fetch;
  const cache = dependencies.cache || globalThis.caches?.default;
  const timeoutMs = Math.max(1, Math.min(8_000, dependencies.timeoutMs || 8_000));
  const key = new Request(new URL(CACHE_PATH, url.origin), {method: 'GET'});
  let previous;
  try {
    if (!cache) throw Error('Shared quote cache unavailable');
    const response = await cache.match(key);
    if (response) previous = cleanRecord(await readLimitedJson(response), now());
  } catch {
    return apiResponse({error: {code: 'quote_cache_unavailable', message: 'The shared quote service is temporarily unavailable.'}}, 503, now() + RECHECK_MS, now());
  }
  if (previous && (previous.retryAt > now() || now() - previous.lastAttemptAt < RECHECK_MS))
    return quoteResponse(previous, now(), true);

  const startedAt = now();
  const reservation = {
    version: 1, source: CHART_QUOTE_SOURCE, checkedAt: previous?.checkedAt || 0,
    lastAttemptAt: startedAt, retryAt: startedAt + RECHECK_MS,
    quotes: previous?.quotes || {}, confirmedIds: [], state: 'checking',
  };
  const save = async record => {
    const ttl = Math.max(QUOTE_MAX_AGE_MS / 1000, Math.ceil((record.retryAt - now()) / 1000));
    await cache.put(key, new Response(JSON.stringify(record), {
      headers: {'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + ttl},
    }));
  };
  try { await save(reservation); }
  catch { return quoteResponse({...reservation, state: 'failed'}, now(), true, false); }

  let next;
  try {
    const packet = await providerQuotes(fetchImpl, now, timeoutMs);
    const received = cleanQuotes(packet, now());
    const confirmedIds = SYMBOLS.filter(symbol => received[CHART_QUOTE_COINS[symbol]]);
    if (!confirmedIds.length) throw Error('No current timestamped quotes returned');
    const quotes = cleanQuotes(previous?.quotes, now());
    for (const [id, quote] of Object.entries(received)) {
      if (!quotes[id] || quote.last_updated_at > quotes[id].last_updated_at) quotes[id] = quote;
    }
    next = {...reservation, checkedAt: now(), retryAt: 0, quotes, confirmedIds,
      state: confirmedIds.length === SYMBOLS.length ? 'updated' : 'partial'};
  } catch (error) {
    next = {...reservation, state: 'failed', retryAt: Math.max(startedAt + RECHECK_MS,
      safeTime(error?.retryAt) ? error.retryAt : now() + RECHECK_MS)};
  }
  let saved = true;
  try {
    // Cache writes are not a lock: simultaneous initial misses can both fetch.
    // Merge again before saving so a slower reply cannot roll back a newer
    // observation that another request has already published in this cache.
    const response = await cache.match(key);
    const latest = response ? cleanRecord(await readLimitedJson(response), now()) : null;
    if (latest) {
      const quotes = {...next.quotes};
      for (const [id, quote] of Object.entries(latest.quotes))
        if (!quotes[id] || quote.last_updated_at > quotes[id].last_updated_at) quotes[id] = quote;
      if (latest.lastAttemptAt > next.lastAttemptAt && latest.state !== 'checking') next = {...latest, quotes};
      else next = {...next, quotes};
      // A provider pause received by either concurrent attempt remains binding.
      if (latest.state === 'failed' && latest.retryAt > next.retryAt && latest.retryAt > now())
        next = {...next, retryAt: latest.retryAt};
    }
    await save(next);
  } catch { saved = false; }
  return quoteResponse(next, now(), next.state === 'failed' || next.state === 'checking', saved);
}
