// Add an investor by hand from a JSON file (researched from public pages),
// or fill the empty fields of an existing row. Never overwrites a stored
// value. Embeds the row so the matcher can see it.
//
//   node --env-file=.env.local scripts/run-ts.mjs scripts/add-investor.mts <investor.json> [--write]
//
// investor.json: { "id": "manual_<slug>", ...Row fields }. Only id and
// firm_name are required; everything else falls back to the schema default.
import { readFileSync } from "node:fs";
import { getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, Row } from "@/lib/firestore/schema";
import { buildEmbeddingText, embedText, hashEmbeddingText, isEmbeddable, storeRowVector } from "@/lib/embed";
import { computeCompletenessScore, computeMissingFields, computeRichnessScore } from "@/lib/firestore/missing-fields";

const args = process.argv.slice(2);
const write = args.includes("--write");
const input = JSON.parse(readFileSync(args.find((a) => !a.startsWith("--"))!, "utf8")) as Record<string, unknown>;
if (typeof input.id !== "string" || typeof input.firm_name !== "string") throw new Error("investor.json needs id and firm_name");

const db = getAdminDb();
const ref = db.doc(paths.row(DEFAULT_PROJECT_ID, input.id));
const existing = (await ref.get()).data() as Record<string, unknown> | undefined;

const empty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && v.length === 0);
const merged: Record<string, unknown> = { ...(existing ?? {}) };
const filled: string[] = [];
for (const [k, v] of Object.entries(input)) {
  if (empty(merged[k]) && !empty(v)) {
    merged[k] = v;
    filled.push(k);
  }
}
const row = Row.parse({
  source: "manual",
  source_row: null,
  name: input.firm_name,
  email: null,
  linkedin: null,
  website: null,
  twitter: null,
  hq_address: null,
  hq_country: null,
  sectors_raw: null,
  stages_raw: null,
  check_min_usd: null,
  check_max_usd: null,
  check_raw: null,
  thesis: null,
  notes: null,
  ...merged,
});
row.missing_fields = computeMissingFields(row);
row.completeness_score = computeCompletenessScore(row.missing_fields);
row.richness_score = computeRichnessScore(row);
row.last_enriched_at = new Date().toISOString();

console.log(`${existing ? "existing row" : "new row"} ${row.id} "${row.firm_name}" | filled: ${filled.join(", ") || "nothing"}`);
console.log(`stages ${row.stages.join("/") || "-"} | check ${row.check_min_usd ?? "?"}-${row.check_max_usd ?? "?"} | portfolio ${row.portfolio_companies.length} | completeness ${row.completeness_score} | richness ${row.richness_score}`);
if (!write) {
  console.log("dry run: pass --write to save and embed");
  process.exit(0);
}
if (filled.length > 0 || !existing) await ref.set(row);
if (isEmbeddable(row)) {
  const text = buildEmbeddingText(row);
  const hash = hashEmbeddingText(text);
  if (hash !== row.embedding_text_hash) {
    await storeRowVector(db, DEFAULT_PROJECT_ID, row.id, await embedText(text), hash);
    console.log(`embedded (${text.length} chars)`);
  }
}
console.log("saved");
process.exit(0);
