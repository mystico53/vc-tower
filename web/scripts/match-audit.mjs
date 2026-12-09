#!/usr/bin/env node
// Read-only match audit through the vc-tower MCP server (web/mcp/server.mts).
// Runs one or more pitches through the real matching pipeline, looks up a
// list of named investors, reports where each one ranks (or why it can't be
// found), and writes the full results to a JSON file. Writes nothing to
// Firestore — the MCP `match` tool does not save runs.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/match-audit.mjs <spec.json> <out.json>
//
// spec.json: { "pitches": { "<label>": "<pitch text>", ... },
//              "limit": 30,            // results kept per pitch
//              "rerank_top": 50,       // rows graded by the LLM (0 = off)
//              "lookups": { "<investor name>": ["substring", ...], ... } }

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [specPath, outPath] = process.argv.slice(2);
if (!specPath || !outPath) {
  console.error("usage: match-audit.mjs <spec.json> <out.json>");
  process.exit(1);
}
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const limit = spec.limit ?? 30;
const rerankTop = spec.rerank_top ?? 50;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const client = new Client({ name: "match-audit", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: "node",
    args: ["web/node_modules/tsx/dist/cli.mjs", "--tsconfig", "web/tsconfig.json", "web/mcp/server.mts"],
    cwd: repoRoot,
    stderr: "inherit",
  }),
);

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 });
  const text = res.content.find((c) => c.type === "text")?.text ?? "";
  if (res.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

// 1. Named-investor lookups.
const lookups = {};
for (const [label, needles] of Object.entries(spec.lookups ?? {})) {
  const seen = new Map();
  for (const needle of needles) {
    const r = await call("search_rows", { text: needle, limit: 25 });
    for (const row of r.rows) seen.set(row.id, row);
  }
  lookups[label] = [...seen.values()];
}
const probeIds = [...new Set(Object.values(lookups).flat().map((r) => r.id))].slice(0, 50);

// 2. Matches.
const matches = {};
for (const [label, pitch] of Object.entries(spec.pitches)) {
  matches[label] = await call("match", { pitch, limit, probe_row_ids: probeIds, rerank_top: rerankTop });
}
await client.close();

writeFileSync(outPath, JSON.stringify({ generated_at: new Date().toISOString(), spec, lookups, matches }, null, 1));

// 3. Console digest.
const usd = (n) => (typeof n === "number" ? `$${n >= 1e6 ? `${n / 1e6}M` : `${Math.round(n / 1e3)}K`}` : "?");
const sig = (s) => `${s.stage}/${s.geo}/${s.check}/${s.sector}`;
for (const [label, m] of Object.entries(matches)) {
  console.log(`\n=== ${label} — mode=${m.query.mode}`);
  console.log(`stats: ${JSON.stringify(m.stats)}`);
  console.log(`profile: ${JSON.stringify(m.startup_profile)}`);
  console.log(`excluded: ${JSON.stringify(m.excluded_by_reason)}`);
  console.log(
    `graded: ${m.reranked} ${JSON.stringify(m.verdict_counts)}${m.rerank_errors ? ` ERRORS: ${m.rerank_errors.join("; ")}` : ""}`,
  );
  if (m.extract_error) console.log(`extract_error: ${m.extract_error}`);
  if (m.extracted) console.log(`extracted: ${JSON.stringify(m.extracted)}`);
  console.log("(signals = stage/geo/check/sector)");
  for (const r of m.results) {
    console.log(
      `#${r.rank} ${r.fit_score ?? "--"} ${r.verdict} [${r.id}] ${r.firm_name ?? r.name} | ${r.investor_type} | HQ ${r.hq_country ?? "?"} → ${r.countries_invest.slice(0, 5).join(",") || "?"} | ` +
        `${r.stages.join(",") || "no stages"} | ${usd(r.check_min_usd)}–${usd(r.check_max_usd)} | ${r.sectors_l1.slice(0, 6).join(",") || "no sectors"} | ` +
        `cos ${r.cosine} kw ${r.keyword} rank ${r.rank_score} ${sig(r.signals)}`,
    );
    console.log(`     why: ${r.reason ?? "(not graded)"}${r.concern ? ` — concern: ${r.concern}` : ""}`);
  }
}

const labels = Object.keys(matches);
for (let i = 1; i < labels.length; i++) {
  const a = matches[labels[0]].results.map((r) => r.id);
  const b = matches[labels[i]].results.map((r) => r.id);
  console.log(
    `\n=== "${labels[0]}" vs "${labels[i]}": top-${limit} overlap ${a.filter((id) => b.includes(id)).length}, ` +
      `top-10 overlap ${a.slice(0, 10).filter((id) => b.slice(0, 10).includes(id)).length}`,
  );
}

console.log("\n=== named investors");
for (const [label, rows] of Object.entries(lookups)) {
  if (rows.length === 0) {
    console.log(`${label}: NOT IN DATABASE`);
    continue;
  }
  for (const row of rows) {
    const ranks = labels
      .map((l) => {
        const p = matches[l].probes?.find((x) => x.id === row.id);
        if (!p) return `${l}: not probed`;
        if (!p.rank) return `${l}: ${p.excluded}`;
        return `${l}: rank ${p.rank}, ${p.fit_score ?? "ungraded"} ${p.verdict} (${sig(p.signals)})`;
      })
      .join(" · ");
    console.log(`${label}: [${row.id}] ${row.firm_name ?? row.name} embedded=${row.has_embedding} | ${ranks}`);
  }
}
console.log(`\nfull results: ${path.resolve(outPath)}`);
