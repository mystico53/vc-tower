// Pick the rows most worth scraping for one pitch: the best retrieval matches
// (no LLM grading) that have a website and no scrape steps yet (imports set
// last_enriched_at, so that field does not mean "scraped"). Rows the
// matcher already excludes (wrong geography, stage or check size) are skipped,
// so the money goes to firms that could end up on the shortlist.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/select-scrape-targets.mts <spec.json> <pitchKey> <out-ids.json> [--n 500]
//
// spec.json is a match-audit spec ({ pitches: { key: "..." } }).

import { readFileSync, writeFileSync } from "node:fs";
import { runMatch } from "@/lib/match/run-match";

const [specPath, pitchKey, outPath, ...rest] = process.argv.slice(2);
if (!specPath || !pitchKey || !outPath) {
  console.error("usage: select-scrape-targets.mts <spec.json> <pitchKey> <out-ids.json> [--n 500]");
  process.exit(1);
}
const nIdx = rest.indexOf("--n");
const n = nIdx >= 0 ? Number.parseInt(rest[nIdx + 1], 10) : 500;

const pitch = JSON.parse(readFileSync(specPath, "utf8")).pitches[pitchKey];
if (typeof pitch !== "string") throw new Error(`no pitch "${pitchKey}" in ${specPath}`);

const outcome = await runMatch({ pitch, mode: "auto", rerankTop: 0 });
if (outcome.extractError) throw new Error(`pitch extraction failed: ${outcome.extractError}`);

const isHttp = (u: unknown) => typeof u === "string" && /^https?:\/\//i.test(u) && !/linkedin\.com/i.test(u);
const candidates = outcome.scored.filter(
  (s) => isHttp(s.row.website) && (s.row.total_steps ?? 0) === 0,
);
const picked = candidates.slice(0, n);
writeFileSync(outPath, JSON.stringify(picked.map((s) => s.row.id)));

const types: Record<string, number> = {};
for (const s of picked) types[s.row.investor_type ?? "unknown"] = (types[s.row.investor_type ?? "unknown"] ?? 0) + 1;
console.log(
  `scored ${outcome.scored.length} | unscraped with website ${candidates.length} | picked ${picked.length} -> ${outPath}`,
);
console.log("by type:", JSON.stringify(types));
console.log("first 8:", picked.slice(0, 8).map((s) => s.row.firm_name ?? s.row.name).join(", "));
console.log("last 8:", picked.slice(-8).map((s) => s.row.firm_name ?? s.row.name).join(", "));
process.exit(0);
