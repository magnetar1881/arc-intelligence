"use strict";
// A local JSON-RPC server (127.0.0.1 only) that speaks the subset of Arc RPC the V2 indexer uses, so real startup paths
// (src/v2/rpc.js included) can be tested without any network access.
const http = require("http");
const T = require("../../src/v2/transfer-core");

function startMockRpc({ head = 200, logs = [], chainId = 5042, tsBase = 1790000000 } = {}) {
  const state = { head, logs, calls: { getLogs: 0, blockNumber: 0, getBlock: 0 } };
  const answer = (r) => {
    const num = (h) => Number(BigInt(h));
    if (r.method === "eth_chainId") return "0x" + chainId.toString(16);
    if (r.method === "eth_blockNumber") { state.calls.blockNumber += 1; return "0x" + state.head.toString(16); }
    if (r.method === "eth_getLogs") {
      state.calls.getLogs += 1;
      const f = r.params[0], from = num(f.fromBlock), to = num(f.toBlock);
      return state.logs.filter((l) => { const b = num(l.blockNumber); return b >= from && b <= to; });
    }
    if (r.method === "eth_getBlockByNumber") { state.calls.getBlock += 1; const n = num(r.params[0]); return { number: r.params[0], timestamp: "0x" + (tsBase + n).toString(16), hash: "0x" + n.toString(16).padStart(64, "0") }; }
    return null;
  };
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let j; try { j = JSON.parse(body); } catch (_) { res.statusCode = 400; return res.end(); }
      const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: answer(r) });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, state, T, close: () => new Promise((r) => server.close(r)) })));
}

module.exports = { startMockRpc };
