"use strict";
// Lazily opened read-only handle to the legacy whales table, shared by compatibility routes.
const fs = require("fs");
const { Db } = require("./sqlite");
let handle = null;
module.exports = {
  async get(runtime) {
    if (handle !== null) return handle || null;
    try {
      if (!fs.existsSync(runtime.config.db.path)) { handle = false; return null; }
      handle = await Db.open(runtime.config.db.path, { readonly: true });
    } catch (_) { handle = false; }
    return handle || null;
  },
};
