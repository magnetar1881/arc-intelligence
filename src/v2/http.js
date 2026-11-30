"use strict";
// Shared HTTP helpers for the versioned read-only API (spec sections 23, 29).

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ASSETS = ["USDC", "EURC"];

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}
const bad = (message, details) => new ApiError(400, "invalid_request", message, details);

function address(value, name = "address") {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw bad(`${name} must be a 0x-prefixed 40 hex character address`);
  return value.toLowerCase();
}
function asset(value, { optional = true } = {}) {
  if (value === undefined || value === "") { if (optional) return null; throw bad("asset is required"); }
  const v = String(value).toUpperCase();
  if (!ASSETS.includes(v)) throw bad(`asset must be one of ${ASSETS.join(", ")}`);
  return v;
}
function oneOf(value, allowed, name, dflt = null) {
  if (value === undefined || value === "") return dflt;
  const v = String(value);
  if (!allowed.includes(v)) throw bad(`${name} must be one of ${allowed.join(", ")}`);
  return v;
}
function intParam(value, { name, min, max, dflt }) {
  if (value === undefined || value === "") return dflt;
  if (!/^-?\d+$/.test(String(value))) throw bad(`${name} must be an integer`);
  const n = Number(value);
  if (n < min || n > max) throw bad(`${name} must be between ${min} and ${max}`);
  return n;
}
function flag(value) { return value === "1" || value === "true"; }

function dayParam(value, name) {
  if (value === undefined || value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value + "T00:00:00Z"))) throw bad(`${name} must be a UTC date YYYY-MM-DD`);
  return value;
}

// Opaque cursors: base64url JSON with a strict shape, never trusted blindly.
function encodeCursor(obj) { return Buffer.from(JSON.stringify(obj)).toString("base64url"); }
function decodeCursor(value, shape) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 300) throw bad("cursor is invalid");
  let obj;
  try { obj = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch (_) { throw bad("cursor is invalid"); }
  for (const [k, type] of Object.entries(shape)) {
    if (typeof obj[k] !== type) throw bad("cursor is invalid");
  }
  return obj;
}

function pageLimit(value, max, dflt = 20) { return intParam(value, { name: "limit", min: 1, max, dflt: Math.min(dflt, max) }); }

function clientKey(req, trustProxy) {
  if (trustProxy) {
    const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (xf) return xf.slice(0, 64);
  }
  return String((req.socket && req.socket.remoteAddress) || "unknown");
}

function isLoopback(req) {
  const a = String((req.socket && req.socket.remoteAddress) || "");
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

// GET-only CORS, no credentials, applies only to the public intelligence API.
function cors(req, res, next) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
}

function sendError(res, err) {
  const known = err instanceof ApiError;
  const status = known ? err.status : 500;
  const body = { error: { code: known ? err.code : "internal_error", message: known ? err.message : "Internal error" } };
  if (known && err.details) body.error.details = err.details;
  res.status(status).json(body);
}

function sendData(res, payload, { cache = "public, max-age=10", meta = {} } = {}) {
  res.setHeader("Cache-Control", cache);
  res.json({ ...payload, meta: { ...(payload.meta || {}), ...meta, generatedAt: new Date().toISOString() } });
}

const explorerTx = (hash) => `https://explorer.arc.io/tx/${hash}`;
const explorerAddress = (a) => `https://explorer.arc.io/address/${a}`;

module.exports = { ApiError, bad, address, asset, oneOf, intParam, flag, dayParam, encodeCursor, decodeCursor, pageLimit, clientKey, isLoopback, cors, sendError, sendData, explorerTx, explorerAddress, ASSETS, ADDRESS };
