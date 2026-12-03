"use strict";
// Error message sanitization (spec section 29). Server errors reach the client as short codes only.
// The original message is logged on the server with URLs and long hex strings redacted.

const SHORT_CODE = /^[a-z0-9_]{2,60}$/;

function redact(value) {
  return String(value)
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/0x[0-9a-fA-F]{40,}/g, "[hex]")
    .replace(/(key|token|secret|password)=\S+/gi, "$1=[redacted]")
    .slice(0, 240);
}

// Replaces free-text `error` strings on 5xx JSON bodies. Short snake_case codes (for example
// "token_list_unavailable") are part of the existing contract and pass through unchanged.
function sanitizeErrorBodies(log = console.error) {
  return (req, res, next) => {
    const original = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 500 && body && typeof body === "object" && typeof body.error === "string" && !SHORT_CODE.test(body.error)) {
        log(`[safe-errors] ${req.method} ${req.path} -> ${res.statusCode}: ${redact(body.error)}`);
        body = { ...body, error: "internal_error" };
      }
      return original(body);
    };
    next();
  };
}

// Final error handler: never sends stack traces or exception text to the client.
function errorHandler(log = console.error) {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number.isInteger(err && err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) log(`[safe-errors] ${req.method} ${req.path} -> ${status}: ${redact(err && err.message)}`);
    const code = status === 413 ? "payload_too_large" : status === 400 ? "bad_request" : status >= 500 ? "internal_error" : "request_error";
    res.status(status).json({ error: code });
  };
}

module.exports = { sanitizeErrorBodies, errorHandler, redact };
