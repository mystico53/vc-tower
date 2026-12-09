#!/usr/bin/env node
// Smoke test for the vc-tower MCP server (web/mcp/server.mts). Spawns it over
// stdio exactly the way .mcp.json does (cwd = repo root), lists its tools and
// calls one.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/mcp-smoke.mjs                      # list tools + dataset_overview
//   node --env-file=.env.local scripts/mcp-smoke.mjs search_rows '{"sort":"random","limit":3}'
//   node --env-file=.env.local scripts/mcp-smoke.mjs match '{"pitch":"...","limit":5}'
//   node --env-file=.env.local scripts/mcp-smoke.mjs match @args.json

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tool = process.argv[2] ?? "dataset_overview";
// Arguments as inline JSON, or @path to a JSON file.
const rawArgs = process.argv[3];
const args = !rawArgs ? {} : JSON.parse(rawArgs.startsWith("@") ? readFileSync(rawArgs.slice(1), "utf8") : rawArgs);

const transport = new StdioClientTransport({
  command: "node",
  args: ["web/node_modules/tsx/dist/cli.mjs", "--tsconfig", "web/tsconfig.json", "web/mcp/server.mts"],
  cwd: repoRoot,
  stderr: "inherit",
});
const client = new Client({ name: "mcp-smoke", version: "0.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((t) => t.name).join(", ")}`);

const started = Date.now();
const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 });
console.log(`\n${tool} (${Date.now() - started}ms)${res.isError ? " — ERROR" : ""}:`);
for (const c of res.content) if (c.type === "text") console.log(c.text);

await client.close();
