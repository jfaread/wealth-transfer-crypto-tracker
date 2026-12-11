import test from 'node:test';
import assert from 'node:assert/strict';
import {handleChartQuotes, CHART_QUOTE_COINS, CHART_QUOTE_SOURCE} from '../alerts/chart-quotes.mjs';

const BASE = Date.parse('2026-12-11T13:00:00Z');
const SITE = 'https://jfaread.github.io';
const SERVICE = 'https://crypto-watch-alerts.jfaread-crypto-watch.workers.dev';
const SYMBOLS = Object.keys(CHART_QUOTE_COINS);
const IDS = Object.values(CHART_QUOTE_COINS);
const never = () => new Promise(() => {});
const packet = (now, offset = 0) => Object.fromEntries(IDS.map((id, i) =>
  [id, {usd: (i + 1) / 10 ** i + offset, last_updated_at: Math.floor(now / 1000)}]));

class MemoryCache {
  constructor(now) { this.now = now; this.records = new Map(); this.puts = 0; this.matches = 0; }
  async match(key) {
    this.matches++;
    const item = this.records.get(key.url);
    return item && item.expires > this.now() ? item.response.clone() : undefined;
  }
  async put(key, response) {
    this.puts++;
    assert.equal(key.method, 'GET');
    assert.equal(new URL(key.url).search, '');
    assert.equal(key.headers.get('Authorization'), null);
    const ttl = Number(/max-age=(\d+)/.exec(response.headers.get('Cache-Control'))?.[1]);
    assert(ttl >= 1800);
    this.records.set(key.url, {expires: this.now() + ttl * 1000, response: response.clone()});
  }
}

function harness(fetchImpl, extra = {}) {
  let time = BASE;
  const now = () => time, cache = new MemoryCache(now), calls = [];
  const dependencies = {now, cache, fetchImpl: async (...args) => { calls.push(args); return fetchImpl(...args); }, ...extra};
  const env = new Proxy({}, {get() { throw Error('The chart route must not access the alert environment'); }});
  return {
    now, cache, calls, dependencies,
    advance(ms) { time += ms; },
    async call(path = '/v1/quotes', options = {}) {
      return handleChartQuotes(new Request(SERVICE + path, {headers: {Origin: SITE}, ...options}), env, {}, dependencies);
    },
  };
}

test('the fixed read-only route rejects arbitrary targets, foreign origins and mutations before any provider traffic', async () => {
  const h = harness(() => { throw Error('No upstream traffic expected'); });
  for (const [path, options, status] of [
    ['/v1/quotes?url=https://other.invalid/', {}, 400],
    ['/v1/quotes?ids=bitcoin', {}, 400],
    ['/v1/quotes', {headers: {Origin: 'https://other.invalid'}}, 403],
    ['/v1/quotes', {method: 'POST'}, 405],
    ['/v1/quotes', {method: 'DELETE'}, 405],
    ['/v1/quotes/other', {}, 404],
    ['/v1/quotes', {method: 'OPTIONS', headers: {Origin: SITE, 'Access-Control-Request-Method': 'POST'}}, 405],
  ]) assert.equal((await h.call(path, options)).status, status);
  const preflight = await h.call('/v1/quotes', {method: 'OPTIONS', headers: {Origin: SITE, 'Access-Control-Request-Method': 'GET'}});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), SITE);
  assert.equal(preflight.headers.get('Access-Control-Allow-Credentials'), null);
  assert.equal(h.calls.length, 0);
  assert.equal(h.cache.puts, 0);
});

test('all nine genuine USD identities share one bounded provider request and a 60-second successful cache', async () => {
  const quotes = packet(BASE - 20_000);
  const h = harness(async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.coingecko.com');
    assert.equal(target.pathname, '/api/v3/simple/price');
    assert.deepEqual(target.searchParams.get('ids').split(','), IDS);
    assert.equal(target.searchParams.get('vs_currencies'), 'usd');
    assert.equal(target.searchParams.get('include_last_updated_at'), 'true');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, {Accept: 'application/json'});
    return Response.json(quotes);
  });
  const response = await h.call('/v1/quotes', {headers: {Origin: SITE, Authorization: 'must-not-be-forwarded'}});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), SITE);
  const body = await response.json();
  assert.deepEqual(body.quotes, quotes);
  assert.equal(body.source, CHART_QUOTE_SOURCE);
  assert.equal(body.currency, 'USD');
  assert.equal(body.checkedAt, BASE);
  assert.equal(body.cached, false);
  assert.equal(body.degraded, false);
  assert.deepEqual(body.retainedIds, []);
  assert.deepEqual(body.unavailable, []);
  h.advance(59_999);
  const cached = await (await h.call()).json();
  assert.equal(cached.cached, true);
  assert.equal(cached.checkedAt, BASE);
  assert.deepEqual(cached.quotes, quotes);
  assert.deepEqual(cached.retainedIds, []);
  assert.equal(h.calls.length, 1);
});

test('a complete older provider reply confirms the check without rolling back newer observations', async () => {
  let reads = 0;
  const first = packet(BASE);
  const h = harness(async () => Response.json(++reads === 1 ? first : packet(BASE - 10_000, 0.5)));
  await h.call();
  h.advance(61_000);
  const body = await (await h.call()).json();
  assert.deepEqual(body.quotes, first);
  assert.equal(body.checkedAt, BASE + 61_000);
  assert.deepEqual(body.retainedIds, []);
  assert.equal(body.degraded, false);
  assert.equal(h.calls.length, 2);
});

test('partial provider recovery keeps every other original observation and reports retained chart symbols', async () => {
  let reads = 0;
  const first = packet(BASE);
  const h = harness(async () => Response.json(++reads === 1 ? first : {bitcoin: {usd: 2, last_updated_at: Math.floor(h.now() / 1000)}}));
  await h.call();
  h.advance(61_000);
  const body = await (await h.call()).json();
  assert.equal(body.quotes.bitcoin.usd, 2);
  assert.equal(body.quotes.ethereum.last_updated_at, first.ethereum.last_updated_at);
  assert.deepEqual(body.retainedIds, SYMBOLS.filter(symbol => symbol !== 'BTC'));
  assert.deepEqual(body.unavailable, []);
  assert.equal(body.degraded, true);
  h.advance(1000);
  assert.deepEqual((await (await h.call()).json()).retainedIds, body.retainedIds);
  assert.equal(h.calls.length, 2);
});

test('a long provider Retry-After survives the ordinary quote retention period without presenting expired quotes as current', async () => {
  let reads = 0;
  const first = packet(BASE);
  const h = harness(async () => ++reads === 1 ? Response.json(first) : new Response('', {status: 429, headers: {'Retry-After': '7200'}}));
  await h.call();
  h.advance(61_000);
  let response = await h.call(), body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Retry-After'), '7200');
  assert.equal(body.checkedAt, BASE);
  assert.equal(body.retryAt, BASE + 61_000 + 7_200_000);
  assert.equal(body.cached, true);
  assert.equal(body.degraded, true);
  assert.deepEqual(body.retainedIds, SYMBOLS);
  assert.deepEqual(body.quotes, first);
  h.advance(31 * 60_000);
  response = await h.call(); body = await response.json();
  assert.equal(response.status, 503);
  assert.deepEqual(body.quotes, {});
  assert.deepEqual(body.unavailable, SYMBOLS);
  assert.equal(body.checkedAt, BASE);
  assert.equal(h.calls.length, 2, 'Do not send more traffic while the provider pause is active');
});

test('HTTP-date provider pauses are honoured and recovery succeeds after the pause', async () => {
  let reads = 0;
  const h = harness(async () => ++reads === 1
    ? new Response('', {status: 503, headers: {'Retry-After': new Date(BASE + 3_600_000).toUTCString()}})
    : Response.json(packet(h.now())));
  assert.equal((await h.call()).status, 503);
  h.advance(3_599_000);
  assert.equal((await h.call()).status, 503);
  assert.equal(h.calls.length, 1);
  h.advance(1001);
  const body = await (await h.call()).json();
  assert.equal(body.degraded, false);
  assert.equal(body.checkedAt, h.now());
  assert.equal(body.retryAt, null);
  assert.equal(h.calls.length, 2);
});

test('provider transport and streamed-body deadlines remain bounded even when cancellation is ignored', async t => {
  await t.test('never-resolving fetch', async () => {
    const h = harness(never, {timeoutMs: 20}), started = performance.now();
    assert.equal((await h.call()).status, 503);
    assert(performance.now() - started < 1000);
    assert.equal((await h.call()).status, 503);
    assert.equal(h.calls.length, 1);
  });
  await t.test('stalled body with never-resolving cancel', async () => {
    let cancellations = 0;
    const h = harness(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
      cancel() { cancellations++; return never(); },
    }), {headers: {'Content-Type': 'application/json'}}), {timeoutMs: 20});
    const started = performance.now();
    assert.equal((await h.call()).status, 503);
    assert(performance.now() - started < 1000);
    assert.equal(cancellations, 1);
  });
});

test('malformed, oversized, stale and wrong-identity quotes are rejected without retrying the provider', async t => {
  const invalid = [
    ['HTML', () => new Response('<html>Unavailable</html>', {headers: {'Content-Type': 'text/html'}})],
    ['bad JSON', () => new Response('{', {headers: {'Content-Type': 'application/json'}})],
    ['array', () => Response.json([])],
    ['declared oversize', () => new Response('{}', {headers: {'Content-Type': 'application/json', 'Content-Length': '65537'}})],
    ['streamed oversize', () => new Response(' '.repeat(65_537), {headers: {'Content-Type': 'application/json'}})],
    ['redirect', () => new Response('', {status: 302, headers: {Location: 'https://elsewhere.invalid/'}})],
    ['wrong ID', () => Response.json({BTC: {usd: 10, last_updated_at: BASE / 1000}})],
    ['wrong currency', () => Response.json({bitcoin: {usdt: 10, last_updated_at: BASE / 1000}})],
    ['string price', () => Response.json({bitcoin: {usd: '10', last_updated_at: BASE / 1000}})],
    ['negative price', () => Response.json({bitcoin: {usd: -10, last_updated_at: BASE / 1000}})],
    ['future timestamp', () => Response.json({bitcoin: {usd: 10, last_updated_at: (BASE + 301_000) / 1000}})],
    ['expired timestamp', () => Response.json({bitcoin: {usd: 10, last_updated_at: (BASE - 1_801_000) / 1000}})],
    ['missing timestamp', () => Response.json({bitcoin: {usd: 10}})],
  ];
  for (const [name, make] of invalid) await t.test(name, async () => {
    const h = harness(async () => make());
    const response = await h.call(), body = await response.json();
    assert.equal(response.status, 503);
    assert.deepEqual(body.quotes, {});
    assert.equal(body.checkedAt, null);
    await h.call();
    assert.equal(h.calls.length, 1);
  });
});

test('cache access and reservation failures fail closed instead of bypassing shared provider pacing', async t => {
  for (const failure of ['read', 'corrupt', 'reservation']) await t.test(failure, async () => {
    const h = harness(async () => { throw Error('Provider must not be contacted'); });
    if (failure === 'read') h.cache.match = async () => { throw Error('Cache unavailable'); };
    if (failure === 'corrupt') h.cache.match = async () => Response.json({version: 1, retryAt: 'bad'});
    if (failure === 'reservation') h.cache.put = async () => { throw Error('Cache unavailable'); };
    assert.equal((await h.call()).status, 503);
    assert.equal(h.calls.length, 0);
  });
});

test('a final cache write failure does not discard verified live observations or claim they were saved', async () => {
  const h = harness(async () => Response.json(packet(BASE)));
  const put = h.cache.put.bind(h.cache);
  h.cache.put = async (...args) => {
    if (h.cache.puts) throw Error('Cache unavailable');
    return put(...args);
  };
  const response = await h.call(), body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.cacheAvailable, false);
  assert.equal(body.cached, false);
  assert.equal(body.checkedAt, BASE);
  assert.deepEqual(body.quotes, packet(BASE));
});

test('a slower simultaneous initial miss cannot overwrite newer provider observations already cached', async () => {
  let releaseOld, fetches = 0, matches = 0;
  const h = harness(async () => ++fetches === 1
    ? new Promise(resolve => { releaseOld = () => resolve(Response.json(packet(BASE - 10_000, 0.5))); })
    : Response.json(packet(BASE)));
  const match = h.cache.match.bind(h.cache);
  h.cache.match = async key => ++matches <= 2 ? undefined : match(key);
  const slow = h.call();
  const fast = h.call();
  await fast;
  releaseOld();
  const body = await (await slow).json();
  assert.deepEqual(body.quotes, packet(BASE));
  const cached = await (await h.call()).json();
  assert.deepEqual(cached.quotes, packet(BASE));
  assert.equal(h.calls.length, 2);
});
