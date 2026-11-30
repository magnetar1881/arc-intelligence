"use strict";
// Bounded TTL cache with request coalescing (spec section 28).
// - bounded size (LRU eviction), no unbounded maps
// - identical concurrent loads share one in-flight promise
// - stale data is only served when the loader fails AND the caller allows it, always with a stale flag
// - never use this for user specific data in a shared cache

class TtlCache {
  constructor({ maxEntries = 500, ttlMs = 15000, now = Date.now } = {}) {
    this.maxEntries = maxEntries; this.ttlMs = ttlMs; this.now = now;
    this.map = new Map();      // key -> { value, at, ttl }
    this.inflight = new Map(); // key -> Promise
    this.hits = 0; this.misses = 0; this.coalesced = 0;
  }

  _touch(key, entry) { this.map.delete(key); this.map.set(key, entry); }

  peek(key) { const e = this.map.get(key); return e ? { value: e.value, ageMs: this.now() - e.at } : null; }

  set(key, value, ttlMs = this.ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, at: this.now(), ttl: ttlMs });
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value);
  }

  // Returns { value, cached, stale, ageMs }.
  async getOrLoad(key, loader, { ttlMs = this.ttlMs, allowStale = false } = {}) {
    const e = this.map.get(key);
    if (e && this.now() - e.at < e.ttl) { this.hits += 1; this._touch(key, e); return { value: e.value, cached: true, stale: false, ageMs: this.now() - e.at }; }
    if (this.inflight.has(key)) { this.coalesced += 1; return this.inflight.get(key); }
    this.misses += 1;
    const p = (async () => {
      try {
        const value = await loader();
        this.set(key, value, ttlMs);
        return { value, cached: false, stale: false, ageMs: 0 };
      } catch (err) {
        if (allowStale && e) return { value: e.value, cached: true, stale: true, ageMs: this.now() - e.at };
        throw err;
      } finally { this.inflight.delete(key); }
    })();
    this.inflight.set(key, p);
    return p;
  }

  // Drop entries by key prefix, used after successful indexing so aggregate caches refresh.
  invalidate(prefix = "") {
    for (const k of [...this.map.keys()]) if (k.startsWith(prefix)) this.map.delete(k);
  }

  stats() { return { size: this.map.size, inflight: this.inflight.size, hits: this.hits, misses: this.misses, coalesced: this.coalesced }; }
}

module.exports = { TtlCache };
