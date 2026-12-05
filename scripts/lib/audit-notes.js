"use strict";
// Applicability notes for the advisories reported against Lensora's installed dependency tree (review finding R11).
// They come from reading Lensora's own code, NOT from exploit testing. Each note says WHERE the package runs and whether a
// vulnerable code path can be reached with Lensora's configuration. Keyed by package name; `roots` falls back to the direct dependency.

const RUNTIME = {
  express: "server runtime", "groq-sdk": "server runtime (AI explanations, fixed provider URL)", sqlite3: "server runtime (native addon; install-time build tooling is separate)",
  ethers: "server runtime (read-only RPC calls, no keys, no signing)", "@circle-fin/app-kit": "server runtime (estimate endpoints) and browser bundle",
  "@circle-fin/swap-kit": "browser bundle (public/swap-bundle.js)", "@circle-fin/adapter-viem-v2": "browser bundle", "@masterpeach/arc-aggregator-sdk": "browser bundle (public/peach-bundle.js)",
  viem: "browser bundle", "node-telegram-bot-api": "NOT loaded: only src/telegram/bot.js requires it and nothing requires that file",
};

const NOTES = {
  "proxy-addr": "Only matters when Express `trust proxy` is configured with a subnet list. Lensora does not call app.set('trust proxy'); the V2 API reads X-Forwarded-For itself, only when TRUST_PROXY=true, and never through proxy-addr. Low in the current configuration. Fix is non-breaking and server-only.",
  "body-parser": "Reachable: express.json() is used on POST routes (limits 512 B to 32 kB) and inflates compressed bodies by default. A non-breaking patch exists and is server-only.",
  qs: "Express 5 parses query strings with the simple parser, and Lensora uses no urlencoded extended parsing, so these qs versions are only reachable through bundled client libraries or the unused Telegram path.",
  tar: "Install-time tooling of the sqlite3 native addon. Lensora never extracts archives at runtime. Matters only to whoever runs `npm install` against a hostile registry or mirror.",
  undici: "Used by Node-side HTTP in SDK dependencies. Lensora's outbound calls go to fixed provider URLs. The WebSocket and EventSource advisories need Lensora to open WebSocket or EventSource clients: it does not. A non-breaking patch exists.",
  ws: "WebSocket providers are not used (ethers JsonRpcProvider over HTTP). The advisory concerns ws servers and clients answering pings. In browser bundles `ws` resolves to the native WebSocket. Low.",
  zod: "Memory use when validating very large collections. Lensora passes small fixed-size parameters to SDK validators. Fix needs a Circle SDK major update.",
  toml: "Pulled in by @coral-xyz/anchor (Solana tooling inside Circle kits). Lensora never parses TOML. Not reachable.",
  elliptic: "Inside legacy @ethersproject code that Circle kits bundle. Lensora holds no private key and performs no signing: users sign in their own wallet. Not reachable by Lensora code.",
  "form-data": "Only through request / node-telegram-bot-api (unused) and Circle SDK internals that do not build multipart bodies with attacker-controlled field names. Not reachable.",
  request: "Deprecated HTTP client, only through node-telegram-bot-api. The Telegram module is never loaded. Not reachable today; becomes reachable if Telegram code is re-enabled.",
  "tough-cookie": "Only through request (unused Telegram path).", uuid: "Buffer-bound check applies only when a caller passes its own output buffer; no Lensora code does.",
  "stream-json": "Through jayson / @solana/web3.js in Circle kits. Lensora does not call Solana RPC from the server. Low.", jayson: "Solana JSON-RPC helper inside Circle kits. Not used by Lensora code.",
};

const GROUP = [
  [/^@circle-fin\//, "Circle SDK package flagged because it depends on a vulnerable transitive package (no advisory of its own). Updating means a Circle SDK major version: transaction-related, needs explicit approval and Swap/Bridge regression testing."],
  [/^@ethersproject\//, "Legacy ethers v5 sub-package inside Circle kits (low severity chain ending at elliptic). Lensora's own ethers use is v6."],
  [/^@solana\/|^@coral-xyz\//, "Solana support inside Circle kits. Lensora does not use Solana. Transaction-related library: do not update without approval."],
  [/^@cypress\/|^request-promise/, "Part of the unused node-telegram-bot-api chain."],
];

function noteFor(name) {
  if (NOTES[name]) return NOTES[name];
  for (const [re, text] of GROUP) if (re.test(name)) return text;
  return "No specific analysis; see the advisory.";
}

// Transaction related = anything that can build, sign or submit a user transaction in Swap, Peach, Bridge or Send, or ships inside those bundles.
function transactionRelated(name, roots) {
  if (/^@circle-fin\/|^@masterpeach\/|^@solana\/|^@coral-xyz\/|^@ethersproject\/|^@noble\/|^@scure\/|^viem$|^ethers$|^elliptic$|^ox$|^abitype$/.test(name)) return true;
  return roots.some((r) => /^@circle-fin\/|^@masterpeach\/|^viem$/.test(r)) && !roots.includes("express") && !roots.includes("groq-sdk") && !roots.includes("sqlite3");
}

module.exports = { RUNTIME, noteFor, transactionRelated };
