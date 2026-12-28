import {COINS, HOUR, validPrices, retryAt, request} from '../scripts/market-data-core.mjs';

// The lane belongs to this one CoinGecko USD feed. Browsers only read snapshots.
export const SOURCE = 'CoinGecko aggregate USD';
export const LIMIT = 320;
const MIN = 60_000, DAY = 24 * HOUR;
export const JOBS = [31, 365].flatMap(days => Object.entries(COINS).map(([symbol, id]) =>
  ({key: days + ':' + symbol, days, symbol, id, step: days === 31 ? HOUR : DAY})));

export function plan(state, now) {
  const day = Math.floor(now / DAY);
  const count = state.day === day ? state.count : 0;
  let job, first = Infinity;
  for (const item of JOBS) {
    const due = state.jobs[item.key]?.due || 0;
    if (due < first) { job = item; first = due; }
  }
  const pausedUntil = Math.max(state.pause || 0, ...Object.values(state.jobs)
    .filter(e => ['http-401','http-403','http-451'].includes(e.result)).map(e => e.attempt + DAY));
  const at = Math.max(first, pausedUntil, (state.started || 0) + 16_000,
    count >= LIMIT ? (day + 1) * DAY : 0);
  return {job, day, count, at, pausedUntil};
}

export function validateWindow(job, raw, previous, now) {
  const {step, days, symbol, id} = job;
  validPrices(raw, now);
  const tail = raw.at(-1)[0], start = now - days * DAY;
  // A short, sparse or future-dated packet must never evict working history.
  if (raw.length < days * DAY / step * 0.9 || raw.length > days * DAY / step + 64 ||
      raw[0][0] > start + step || raw[0][0] < start - 3 * DAY ||
      now - tail > step || tail > now || tail < (previous?.observedAt || 0))
    throw Error('Incomplete or older history');
  const byTime = new Map();
  // Preserve actual grid observations omitted in subsequent responses, including
  // the left edge of calendar periods. Do not accumulate each moving last sample.
  for (const [t,p] of previous?.prices || []) {
    if (t >= start - 2 * DAY && (t < raw[0][0] || t % step === 0)) byTime.set(t,p);
  }
  for (const [t,p] of raw) byTime.set(t,p);
  const prices = [...byTime].sort((a,b) => a[0] - b[0]);
  validPrices(prices, now);
  const gaps = prices.slice(1).filter(([t], i) => t - prices[i][0] > 1.5 * step);
  return {id, symbol, days, checkedAt: now, observedAt: tail, prices,
    gaps: gaps.length, recentGaps: gaps.filter(([t]) => t >= now - DAY).length};
}

export async function collect(storage, {clock = Date.now, fetchImpl = fetch, timeoutMs = 10_000} = {}) {
  const kv = storage.kv;
  const now = clock(), state = kv.get('lane') || {jobs: {}};
  const {job, day, count, at} = plan(state, now);
  if (at > now) { await storage.setAlarm(at); return; }
  const previous = state.jobs[job.key] || {};
  // Debit before I/O and arm a recovery wake in case the isolate stops here.
  Object.assign(state, {day, count: count + 1, started: now});
  state.jobs[job.key] = {...previous, attempt: now, due: now + 2 * MIN, result: 'checking'};
  kv.put('lane', state);
  await storage.setAlarm(now + MIN);
  await storage.sync();
  let next, entry;
  try {
    const url = 'https://api.coingecko.com/api/v3/coins/' + job.id +
      '/market_chart?vs_currency=usd&days=' + (job.days === 31 ? 32 : 365);
    const packet = await request(url, {
      fetchImpl: (u, init) => fetchImpl(u, {...init, redirect: 'manual', cache: 'no-store'}),
      timeoutMs, maxBytes: 256 * 1024,
    });
    next = validateWindow(job, packet.prices, kv.get(job.key), clock());
    const {prices, ...meta} = next;
    entry = {...meta, attempt: now, due: clock() + (job.days === 31 ? 50 * MIN : 12 * HOUR),
      result: 'verified', failures: 0};
    state.consecutive = 0;
  } catch (error) {
    const failures = Math.min(8, (previous.failures || 0) + 1);
    const delay = MIN * Math.min(30, 2 ** failures);
    entry = {...previous, attempt: now, due: clock() + delay, failures,
      result: error.status ? 'http-' + error.status : 'unverified'};
    state.consecutive = Math.min(8, (state.consecutive || 0) + 1);
    if ([401,403,451].includes(error.status)) state.pause = Math.max(state.pause || 0, clock()+DAY);
    if (error.rateLimited || state.consecutive >= 3) {
      state.pause = Math.max(state.pause || 0, retryAt(error.retryAfter, clock()),
        clock() + MIN * Math.min(30, 2 ** Math.max(0, state.consecutive - 2)));
    }
  }
  state.jobs[job.key] = entry;
  // No yield between committing the observation and its matching metadata.
  storage.transactionSync(() => {
    if (next) kv.put(job.key, next);
    kv.put('lane', state);
  });
  await storage.setAlarm(Math.max(clock() + 1000, plan(state, clock()).at));
  return {key: job.key, result: entry.result, observedAt: entry.observedAt || null};
}

// Use the primary series whenever it covers an interval. Only dated USD
// observations may extend a tail or fill an actual hole. No resampling.
export function combined(job, primary, backup, now) {
  if (!primary && !backup) return null;
  const base = primary?.prices || [], supplements = [];
  const step = job.step;
  let cursor = 0;
  for (const row of backup?.prices || []) {
    const t = row[0];
    if (t > now || t < now - (job.days+2)*DAY) continue;
    while (cursor < base.length && base[cursor][0] < t) cursor++;
    const left = base[cursor-1]?.[0] || 0, right = base[cursor]?.[0] || Infinity;
    if (right - left <= 1.5*step || t-left < step/4 || right-t < step/4 ||
        t-(supplements.at(-1)?.[0] || 0) < step/2) continue;
    supplements.push(row);
  }
  const prices = [...base,...supplements].sort((a,b)=>a[0]-b[0]);
  if (prices.length < 2) return null;
  const gaps = prices.slice(1).filter(([t], i) => t - prices[i][0] > 1.5*step);
  const observedAt = prices.at(-1)[0];
  return {id:job.id, symbol:job.symbol, days:job.days, prices, observedAt,
    primaryAt:primary?.observedAt || null, secondaryTimes:supplements.map(([t])=>t),
    checkedAt:Math.max(primary?.checkedAt || 0,supplements.length ? backup.checkedAt : 0),
    gaps:gaps.length, recentGaps:gaps.filter(([t])=>t >= now-DAY).length,
    delayed: now-observedAt > (job.days===31 ? 2*HOUR : 36*HOUR)};
}

export function snapshot(kv, days, now) {
  const result = {version: 2, source: 'Crypto-Watch USD history', primary: SOURCE, secondary: BACKUP,
    currency: 'USD', days, generatedAt: now, status: 'healthy', series: {}};
  const backup = days === 31 ? kv.get('backup') : null;
  for (const job of JOBS) {
    if (job.days !== days) continue;
    const saved = combined(job, bestPrimary(kv, job.key), backup?.[job.symbol], now);
    if (!saved || saved.delayed || saved.recentGaps) result.status = 'degraded';
    result.series[job.symbol] = saved;
  }
  return result;
}

export function report(kv, now) {
  const state = kv.get('lane') || {jobs: {}};
  const {count, at, pausedUntil} = plan(state, now);
  const windows = {};
  for (const days of [31,365]) {
    const packet = snapshot(kv, days, now);
    for (const [symbol, entry] of Object.entries(packet.series)) {
      const key = days + ':' + symbol;
      const last = entry?.observedAt;
      windows[key] = {observed: last ? new Date(last).toISOString() : null,
        ageMinutes: last ? Math.floor((now-last)/MIN) : null, gaps24h: entry?.recentGaps ?? null,
        result: entry ? 'verified' : state.jobs[key]?.result || 'pending',
        source: !entry ? null : entry.secondaryTimes.includes(last) ? BACKUP : SOURCE,
        delayed: entry?.delayed ?? true};
    }
  }
  const ok = Object.values(windows).every(x => !x.delayed && !x.gaps24h);
  const recovery = kv.get('recovery') || {};
  return {version: 2, source: 'Crypto-Watch USD history', status: ok ? 'healthy' : 'degraded',
    recovery, directCheck: Object.values(state.jobs).sort((a,b)=>b.attempt-a.attempt)[0]?.result || 'pending',
    time: new Date(now).toISOString(), directAttemptsToday: count, maxDirectAttempts: LIMIT,
    directDue: new Date(Math.max(now, at)).toISOString(), pauseUntil: pausedUntil > now ? new Date(pausedUntil).toISOString() : null,
    windows};
}

const PUBLIC_DATA = 'https://raw.githubusercontent.com/jfaread/wealth-transfer-crypto-tracker/main/data/';
const KEYS = Object.values(COINS).map(id => 'coingecko:' + id).join(',');
export const BACKUP = 'DefiLlama USD';
export function decodeBackup(packet, now) {
  const series = {};
  for (const [symbol,id] of Object.entries(COINS)) {
    const rows = packet?.coins?.['coingecko:' + id];
    if (!rows || rows.symbol?.toUpperCase() !== symbol || !Array.isArray(rows.prices) ||
        rows.prices.length > 60 || rows.prices.length < 2) continue;
    try {
      const byTime = new Map();
      for (const p of rows.prices) {
        if (!Number.isSafeInteger(p.timestamp) || p.timestamp * 1000 < now-52*HOUR ||
            p.timestamp * 1000 > now || !Number.isFinite(p.price) || p.price <= 0 ||
            (p.confidence !== undefined && (!(p.confidence >= 0.95) || p.confidence > 1)))
          throw Error('Invalid secondary price');
        if (byTime.has(p.timestamp*1000) && byTime.get(p.timestamp*1000) !== p.price)
          throw Error('Conflicting observation');
        byTime.set(p.timestamp*1000,p.price);
      }
      const prices = [...byTime].sort((a,b)=>a[0]-b[0]);
      validPrices(prices, now);
      series[symbol] = {id, symbol, checkedAt: now, observedAt: prices.at(-1)[0], prices};
    } catch { /* Quarantine only this asset. */ }
  }
  return series;
}

// A separate recovery loop must work even while the direct feed is cooling down.
// Only fixed public data files and exact asset IDs are admitted. No caller uploads.
export async function recover(storage, {clock = Date.now, fetchImpl = fetch} = {}) {
  const kv = storage.kv, now = clock();
  const initial = kv.get('recovery') || {};
  if (initial.next > now) return;
  const state = {...initial, next: now + 5*MIN, attempted: now};
  kv.put('recovery', state);
  await storage.sync();
  const get = url => request(url, {timeoutMs: 8000, maxBytes: 256*1024,
    fetchImpl: async (u, init) => {
      const res = await fetchImpl(u, {...init, redirect:'manual', cache:'no-store'});
      if (res.ok && u.startsWith(PUBLIC_DATA) && /^text\/plain\b/i.test(res.headers.get('content-type') || '')) {
        const headers = new Headers(res.headers);
        headers.set('content-type','application/json');
        return new Response(res.body, {headers});
      }
      return res;
    }});
  const fail = (key, error) => {
    state[key] = error.status ? 'http-' + error.status : 'unverified';
    state[key+'Due'] = Math.max(clock()+([401,403,451].includes(error.status) ? DAY : 10*MIN),
      error.rateLimited ? retryAt(error.retryAfter,clock()) : 0);
  };
  if (!(state.backupDue > now)) {
    try {
      const start = (Math.floor(now / HOUR)-48)*3600;
      const packet = await get('https://coins.llama.fi/chart/'+KEYS+'?start='+start+'&span=49&period=1h&searchWidth=1200');
      const series = decodeBackup(packet, clock());
      if (!Object.keys(series).length) throw Error('No verified secondary observations');
      const prior = kv.get('backup') || {};
      for (const [id, item] of Object.entries(series)) {
        if (prior[id]?.observedAt > item.observedAt) continue;
        // One genuine sample per target hour. Preserve older samples across
        // missed GitHub runs, and bound the rolling store to 33 days.
        const buckets = new Map();
        for (const p of [...(prior[id]?.prices || []), ...item.prices]) {
          if (p[0] >= now - 33*DAY) buckets.set(Math.round(p[0]/HOUR),p);
        }
        prior[id] = {...item, prices: [...buckets.values()].sort((a,b)=>a[0]-b[0])};
      }
      kv.put('backup',prior);
      state.backup = 'verified';
      state.backupDue = clock()+15*MIN;
      state.backupTimes = Object.fromEntries(Object.entries(prior).map(([k,x])=>[k,x.observedAt]));
    } catch (e) { fail('backup',e); }
  }
  if (!(state.mirrorDue > now)) {
    try {
      const manifest = await get(PUBLIC_DATA+'manifest.json');
      if (manifest.version !== 1 || manifest.source !== SOURCE ||
          JSON.stringify(manifest.coins) !== JSON.stringify(Object.keys(COINS)) ||
          !Number.isSafeInteger(manifest.lastAttemptAt) || manifest.lastAttemptAt > clock()+300000)
        throw Error('Wrong public manifest');
      let loaded = 0;
      if (manifest.lastAttemptAt !== state.revision) {
        for (const [symbol, id] of Object.entries(COINS)) {
          const item = await get(PUBLIC_DATA+symbol+'.json');
          if (item.id !== id || item.symbol !== symbol || item.prices?.[31]?.at(-1)?.[0] !== manifest.coverage?.[symbol]?.lastObservedAt)
            throw Error('Publication in progress');
          for (const days of [31,365]) {
            const job = JOBS.find(x=>x.days===days && x.symbol===symbol);
            const key = 'mirror:'+job.key, old = kv.get(key);
            const checked = item.windowUpdatedAt?.[days] ?? item.updatedAt;
            if (!Number.isSafeInteger(checked) || checked < now-3*DAY || checked > clock()+300000)
              throw Error('Invalid publication time');
            const entry = validateWindow(job, item.prices[days], old, checked);
            if (!old || entry.observedAt > old.observedAt) kv.put(key,entry);
          }
          loaded++;
        }
        if (loaded === 9) state.revision = manifest.lastAttemptAt;
      }
      state.mirror = 'verified';
      state.mirrorDue = clock()+10*MIN;
    } catch (e) { fail('mirror',e); }
  }
  kv.put('recovery',state);
}

function bestPrimary(kv, key) {
  const saved = kv.get(key), copy = kv.get('mirror:'+key);
  return copy && (!saved || copy.observedAt > saved.observedAt) ? copy : saved;
}
