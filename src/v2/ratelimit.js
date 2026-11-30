"use strict";
// Fixed-window rate limiter with a bounded key table (spec sections 23, 29).
// Keys are salted hashes of the client address, raw addresses are never stored or logged.

const crypto = require("crypto");

class RateLimiter {
  constructor({ limit = 120, windowMs = 60000, maxKeys = 20000, now = Date.now, salt = crypto.randomBytes(16).toString("hex") } = {}) {
    this.limit = limit; this.windowMs = windowMs; this.maxKeys = maxKeys; this.now = now; this.salt = salt;
    this.buckets = new Map(); // hashedKey -> { windowStart, count }
  }

  hash(key) { return crypto.createHash("sha256").update(this.salt + key).digest("hex").slice(0, 24); }

  // Returns { allowed, remaining, retryAfterSec }.
  check(rawKey) {
    const key = this.hash(String(rawKey || "unknown"));
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t - b.windowStart >= this.windowMs) {
      b = { windowStart: t, count: 0 };
      this.buckets.delete(key);
      this.buckets.set(key, b);
      if (this.buckets.size > this.maxKeys) this._evict(t);
    }
    b.count += 1;
    const allowed = b.count <= this.limit;
    return { allowed, remaining: Math.max(0, this.limit - b.count), retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((b.windowStart + this.windowMs - t) / 1000)), limit: this.limit };
  }

  _evict(t) {
    for (const [k, b] of this.buckets) if (t - b.windowStart >= this.windowMs) this.buckets.delete(k);
    while (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
  }
}

module.exports = { RateLimiter };
