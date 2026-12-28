import {DurableObject} from 'cloudflare:workers';
import {collect, plan, report, snapshot, recover} from './core.mjs';

const ORIGIN = 'https://jfaread.github.io';
const routes = new Map([['/v1/health', 0], ['/v1/history/31', 31], ['/v1/history/365', 365]]);
const feed = env => env.HISTORY.getByName('coingecko-aggregate-usd-v1');

export class MarketHistory extends DurableObject {
  async wake() {
    if (this.env.COLLECT_HISTORY !== 'true') return;
    const storage = this.ctx.storage, alarm = await storage.getAlarm(), now = Date.now();
    const recovery = storage.kv.get('recovery');
    if (!recovery || recovery.next <= now) this.ctx.waitUntil(recover(storage));
    const {at} = plan(storage.kv.get('lane') || {jobs: {}}, now);
    // Repair a lost alarm without allowing callers to advance a due time.
    const target = Math.max(now + 1000, at);
    if (!alarm || alarm < now - 120_000 || alarm > target + 120_000)
      await storage.setAlarm(target);
  }
  async alarm() {
    if (this.env.COLLECT_HISTORY !== 'true') return;
    const event = await collect(this.ctx.storage);
    if (event) console.log({event: 'history', ...event});
  }
  async read(days) {
    await this.wake();
    const now = Date.now(), storage = this.ctx.storage;
    if (days) return JSON.stringify(snapshot(storage.kv, days, now));
    const alarm = await storage.getAlarm();
    return JSON.stringify({...report(storage.kv, now), enabled: this.env.COLLECT_HISTORY === 'true',
      alarm: alarm ? new Date(alarm).toISOString() : null});
  }
}

export default {
  async scheduled(_event, env) {
    await feed(env).wake();
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), origin = req.headers.get('Origin');
    const headers = {'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'X-Content-Type-Options': 'nosniff', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'};
    const reject = status => new Response(null, {status, headers});
    if (origin && origin !== ORIGIN) return reject(403);
    if (url.search || !routes.has(url.pathname)) return reject(404);
    if (req.method === 'OPTIONS') return reject(204);
    if (req.method !== 'GET') return reject(405);
    const days = routes.get(url.pathname);
    const cache = globalThis.caches?.default, key = new Request(url.href + '?schema=2');
    if (cache && days) {
      const hit = await cache.match(key).catch(() => null);
      if (hit) return hit;
    }
    try {
      const json = await feed(env).read(days);
      if (days) headers['Cache-Control'] = 'public, max-age=45';
      const response = new Response(json, {headers});
      if (cache && days) ctx.waitUntil(cache.put(key, response.clone()).catch(() => {}));
      return response;
    } catch {
      return reject(503);
    }
  },
};
