import test from 'node:test';
import assert from 'node:assert/strict';
import {JOBS, LIMIT, collect, recover, combined, decodeBackup, plan, validateWindow, snapshot, report} from '../history/core.mjs';

const hour = 3600000, now = Date.UTC(2026, 11, 28, 14, 34);
function rows(job, end) {
  const count = job.days === 31 ? 32 * 24 : 365;
  return Array.from({length: count + 1}, (_, i) => [end - (count-i) * job.step, 2 + i/10]);
}
function memory() {
  const map = new Map();
  return {kv: {get: k => structuredClone(map.get(k)), put: (k,v) => map.set(k, structuredClone(v))},
    setAlarm(t) { this.alarm = t; }, sync() {}, transactionSync(fn) { fn(); }};
}

test('a full cold start staggers all windows, survives restart and serves only provider timestamps', async () => {
  const s = memory();
  let t = now;
  for (const job of JOBS) {
    const result = await collect(s, {clock: () => t, fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      assert.equal(url,'https://api.coingecko.com/api/v3/coins/'+job.id+'/market_chart?vs_currency=usd&days='+(job.days === 31 ? 32 : 365));
      return Response.json({prices: rows(job, t-120000)});
    }});
    assert.equal(result.key, job.key); assert.equal(result.result, 'verified');
    assert.equal(result.observedAt, t-120000);
    assert(s.alarm >= t+16000);
    if (job !== JOBS.at(-1)) t = s.alarm;
  }
  assert.equal(report(s.kv, t).status, 'healthy');
  for (const days of [31,365]) {
    const h = snapshot(s.kv, days, t);
    assert.equal(Object.keys(h.series).length,9);
    for (const entry of Object.values(h.series)) assert.equal(entry.prices.at(-1)[0],entry.observedAt);
  }
  assert.equal(report(s.kv, t+3*hour).windows['31:BTC'].delayed, true);
  assert.equal(report(s.kv, t+3*hour).windows['365:BTC'].delayed, false);
  assert.equal(plan(s.kv.get('lane'), t+3*hour).job.symbol, 'BTC');
});

test('stale, sparse, invalid and regressing packets cannot evict verified history', () => {
  const job = JOBS[0], raw = rows(job, now-1000), prev = validateWindow(job,raw,null,now);
  for (const bad of [raw.slice(-4),[...raw,raw.at(-1)],rows(job,now+1),rows(job,now-2000),rows(job,now-3*hour),[...raw.slice(0,-1),[now,0]]])
    assert.throws(() => validateWindow(job,bad,prev,now));
  const missing = raw.filter((_,i)=>i!==raw.length-3);
  const next = validateWindow(job,missing,null,now);
  assert.equal(next.recentGaps,1); assert.deepEqual(next.prices,missing);
});

test('a failed token keeps its verified rows while the next token progresses', async () => {
  const s=memory(), job=JOBS[0];
  const saved=validateWindow(job,rows(job,now-1000),null,now);
  s.kv.put(job.key,saved);
  s.kv.put('lane',{jobs:{[job.key]:{observedAt:saved.observedAt,due:0}}});
  const result=await collect(s,{clock:()=>now,fetchImpl:async()=>Response.json({prices:[]})});
  assert.equal(result.result,'unverified'); assert.deepEqual(s.kv.get(job.key),saved);
  assert.equal(plan(s.kv.get('lane'),now).job.symbol,'ETH');
  assert.equal(snapshot(s.kv,31,now).series.BTC.observedAt,now-1000);
});

test('overlap, reset and extended Retry-After cannot bypass durable reservations', async () => {
  const s=memory(); let calls=0;
  const opts={clock:()=>now,fetchImpl:async()=>{
    calls++; return new Response('',{status:429,headers:{'Retry-After':'10800'}});
  }};
  await Promise.all([collect(s,opts),collect(s,opts)]);
  assert.equal(calls,1);
  await collect(s,{...opts,clock:()=>now+2*hour});
  assert.equal(calls,1);assert.equal(s.alarm,now+3*hour);
  assert.equal(plan(s.kv.get('lane'),now+3*hour).job.symbol,'ETH');
  const day=Math.floor(now/(24*hour));
  s.kv.put('lane',{jobs:{},day,count:LIMIT});
  await collect(s,opts);assert.equal(calls,1);assert.equal(s.alarm,(day+1)*24*hour);
});

test('reservation failure prevents traffic and a stalled body cannot hold the lane',async()=>{
  const s=memory();let traffic=0;
  await assert.rejects(collect({...s,sync(){throw Error('storage');}},{clock:()=>now,fetchImpl:async()=>traffic++}), /storage/);
  assert.equal(traffic,0);
  const hang=memory();
  const out=await collect(hang,{clock:()=>now,timeoutMs:10,fetchImpl:async()=>new Response(new ReadableStream({}),{headers:{'content-type':'application/json'}})});
  assert.equal(out.result,'unverified');assert(hang.alarm>now);
});

test('access refusals stop direct retries while the recovery feed remains independent',async()=>{
  const s=memory();
  await collect(s,{clock:()=>now,fetchImpl:async()=>new Response(null,{status:403})});
  assert(s.alarm>=now+24*hour);
  let calls=0;
  await recover(s,{clock:()=>now,fetchImpl:async url=>{
    calls++;
    if (url.startsWith('https://coins.llama.fi/chart/')) return Response.json({coins:{
      'coingecko:bitcoin':{symbol:'BTC',prices:[{timestamp:now/1000-3600,price:2},{timestamp:now/1000-2,price:4}]},
      'coingecko:ethereum':{symbol:'ETC',prices:[{timestamp:now/1000-3600,price:2},{timestamp:now/1000-2,price:4}]},
    }});
    return new Response(null,{status:503});
  }});
  assert.equal(calls,2);
  const b=snapshot(s.kv,31,now);
  assert.equal(b.series.ETH,null);
  assert.equal(b.secondary,'DefiLlama USD');
  assert.equal(b.series.BTC.primaryAt,null);
  assert.equal(b.series.BTC.observedAt,now-2000);
  assert.equal(b.series.BTC.secondaryTimes.length,2);
  assert.equal(report(s.kv, now).recovery.mirror,'http-503');
  assert.deepEqual(decodeBackup({coins:{'coingecko:bitcoin':{symbol:'BTC',prices:[{timestamp:now/1000-3,price:2},{timestamp:now/1000+9000,price:25}]}}},now),{});
});

test('primary history wins on recovery, genuine gaps survive, no rollover of a quote into history',()=>{
  const job=JOBS[0], t=Math.floor(now/hour)*hour;
  const primary={prices:[[t-4*hour,10],[t-3*hour,9]],checkedAt:t-3*hour,observedAt:t-3*hour};
  const backup={prices:[[t-3*hour,8],[t-2*hour,7],[t-hour,6],[t,5]],checkedAt:t+1000,observedAt:t};
  const restored=combined(job,primary,backup,now);
  assert.equal(restored.recentGaps,0);assert.equal(restored.observedAt,t);
  assert.equal(restored.prices[1][1],9);assert.deepEqual(restored.secondaryTimes,[t-2*hour,t-hour,t]);
  const hole=combined(job,primary,{...backup,prices:backup.prices.slice(2)},now);
  assert.equal(hole.recentGaps,1);assert.equal(hole.prices.length,4);
  const complete=combined(job,{...primary,observedAt:t,prices:restored.prices},backup,now);
  assert.deepEqual(complete.secondaryTimes,[]);
});
