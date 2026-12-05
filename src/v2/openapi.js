"use strict";
// OpenAPI 3.0 document generated from the route modules' own metadata, so docs cannot drift from the code.

function buildOpenApi(docs, { baseUrl = "https://lensora.xyz" } = {}) {
  const paths = {};
  for (const d of docs) {
    paths[d.path] = paths[d.path] || {};
    paths[d.path][d.method] = {
      tags: [d.tag], summary: d.summary,
      parameters: (d.params || []).map((p) => ({ name: p.name, in: p.in, required: Boolean(p.required), schema: p.schema })),
      responses: {
        200: { description: "Success. The body always has `data` and `meta` (coverage, freshness, generatedAt).", content: { "application/json": { schema: { type: "object" } } } },
        400: { description: "Invalid request.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        429: { description: "Rate limited. See the Retry-After header.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        503: { description: "Indexed data is not available (for example the adaptive scanner is not enabled).", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "Lensora Intelligence API", version: "2.0.0",
      description: "Read-only stablecoin and security intelligence for Arc mainnet (chain ID 5042). No transaction execution, no custody. Amounts are exact decimal strings; USDC and EURC are never added together. Every response states its coverage and freshness.",
    },
    servers: [{ url: `${baseUrl}/api/v2` }],
    paths,
    components: { schemas: { Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } } } } },
  };
}

module.exports = { buildOpenApi };
