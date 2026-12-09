// Save a match-audit results file (written by scripts/match-audit.mjs) as a
// past match, in the same collection the Match page uses, so the run can be
// opened, refined and enriched from the app.
//
// Only firms present in the file are imported: match-audit keeps the top
// `limit` results plus the watchlist, so low-graded firms beyond that cut
// are not in it.
//
// Keeps: the pitch, the extracted query, filters, stats, every graded firm
// (results and probes) with its grade, pass spread, reason, concern, flags
// and the portfolio companies the reason cites (checked against the firm's
// stored portfolio).
//
// The audit files store the mean grade and the spread between the two
// passes, not each pass. The two pass grades are rebuilt from those (mean ±
// half the spread) and marked "derived": which pass was A and which was B is
// not known. Firms whose grade was lowered by the check-size cap get no pass
// grades, because the cap hides the original mean.
//
// Dry run unless --write. Re-running overwrites the same doc but keeps the
// review marks already made on it.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/import-match-run.mts <results.json> <pitchKey> "<title>" [--flags flags.json] [--owner email] [--write]

import { readFileSync } from "node:fs";
import path from "node:path";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type MatchRun, type MatchRunResult, type Row } from "@/lib/firestore/schema";
import { citedPortfolio, spreadFlag } from "@/lib/match/shortlist";

const argv = process.argv.slice(2);
const take = (name: string): string | null => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v ?? null;
};
const write = argv.includes("--write");
if (write) argv.splice(argv.indexOf("--write"), 1);
const flagsPath = take("--flags");
const ownerEmail = take("--owner") ?? process.env.DEV_AUTO_LOGIN_EMAIL ?? null;
const [file, pitchKey, title] = argv;
if (!file || !pitchKey || !title || !ownerEmail) {
  console.error('usage: import-match-run.mts <results.json> <pitchKey> "<title>" [--flags flags.json] [--owner email] [--write]');
  process.exit(1);
}

type AuditResult = {
  id: string;
  rank?: number | null;
  fit_score?: number | null;
  verdict?: string | null;
  reason?: string | null;
  concern?: string | null;
  pass_spread?: number | null;
  cosine?: number;
  name?: string | null;
  firm_name?: string | null;
};
const data = JSON.parse(readFileSync(file, "utf8"));
const match = data.matches?.[pitchKey];
const pitch: unknown = data.spec?.pitches?.[pitchKey];
if (!match || typeof pitch !== "string") throw new Error(`no pitch "${pitchKey}" in ${file}`);
const manualFlags: Record<string, string> = flagsPath ? JSON.parse(readFileSync(flagsPath, "utf8")) : {};

const graded = new Map<string, AuditResult>();
for (const r of [...(match.results ?? []), ...(match.probes ?? [])] as AuditResult[]) {
  if (r.fit_score == null || graded.has(r.id)) continue;
  graded.set(r.id, r);
}
const ordered = [...graded.values()].sort(
  (a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0) || (a.rank ?? 1e9) - (b.rank ?? 1e9),
);

const db = getAdminDb();
const owner = await getAdminAuth().getUserByEmail(ownerEmail);
const snaps = await db.getAll(...ordered.map((r) => db.doc(paths.row(DEFAULT_PROJECT_ID, r.id))));
const rows = new Map(snaps.filter((s) => s.exists).map((s) => [s.id, { ...(s.data() as Row), id: s.id }]));

const results: MatchRunResult[] = ordered.map((r, i) => {
  const row = rows.get(r.id);
  const score = r.fit_score as number;
  const spread = typeof r.pass_spread === "number" ? r.pass_spread : null;
  const capped = /^Minimum check \$/.test(r.concern ?? "");
  const passes =
    spread == null || capped
      ? []
      : [Math.max(0, Math.floor(score - spread / 2)), Math.min(100, Math.floor(score - spread / 2) + spread)];
  const flags = [manualFlags[r.id], spreadFlag(spread)].filter((f): f is string => Boolean(f));
  return {
    rowId: r.id,
    score: r.cosine ?? 0,
    fit_score: score,
    fit_reason: r.reason ?? null,
    firm_name: row?.firm_name ?? r.firm_name ?? null,
    name: row?.name ?? r.name ?? null,
    logo_url: row?.logo_url ?? null,
    rank: i + 1,
    verdict: r.verdict ?? null,
    concern: r.concern ?? null,
    pass_scores: passes,
    pass_scores_source: passes.length ? "derived" : null,
    pass_spread: spread,
    capped_from: null,
    cited_portfolio: citedPortfolio(r.reason, row?.portfolio_companies),
    flags,
    graded_at: data.generated_at ?? null,
    prev_fit_score: null,
    website: row?.website ?? null,
    investor_type: row?.investor_type ?? null,
    stages: Array.isArray(row?.stages) ? row.stages : [],
    check_min_usd: typeof row?.check_min_usd === "number" ? row.check_min_usd : null,
    check_max_usd: typeof row?.check_max_usd === "number" ? row.check_max_usd : null,
    comparables_held: [],
    lanes: [],
    run_scores: [],
  };
});

const profile = match.startup_profile ?? {};
const [model, dim] = String(match.query?.embedding_model ?? "").split("@");
const id = `import_${path.basename(file, ".json")}_${pitchKey}`.replace(/[^A-Za-z0-9_-]/g, "-");
const ref = db.doc(paths.matchRun(DEFAULT_PROJECT_ID, id));
const existing = (await ref.get()).data() as MatchRun | undefined;
const run: MatchRun = {
  id,
  ownerUid: owner.uid,
  ownerEmail: owner.email ?? null,
  createdAt: data.generated_at ?? new Date().toISOString(),
  pitch,
  pitch_length: pitch.length,
  mode: match.query?.mode === "fast" ? "fast" : "deck",
  embedding_model: model || "unknown",
  embedding_dim: Number(match.query?.embedding_dim ?? dim) || 0,
  query_text_length: Number(match.query?.query_text_length ?? String(match.query?.embedded_text ?? "").length),
  extracted: match.extracted ?? null,
  extract_error: match.extract_error ?? null,
  user_filters: match.user_filters ?? {},
  effective_filters: {
    ...(profile.stage ? { stages: [profile.stage] } : {}),
    ...(profile.country ? { hq_country: profile.country } : {}),
    ...(profile.ask_max_usd ? { check_max_usd: profile.ask_max_usd } : {}),
  },
  results,
  stats: match.stats,
  title,
  rerank_top: Number(data.spec?.rerank_top ?? 0),
  result_count: results.length,
  graded_count: results.length,
  excluded_by_reason: match.excluded_by_reason ?? {},
  imported_from: path.basename(file),
  comparables: existing?.comparables ?? [],
  marks: existing?.marks ?? {},
  averaged_runs: null,
  shortlist_min_runs: null,
};

const bytes = Buffer.byteLength(JSON.stringify(run));
console.log(
  `${results.length} graded firms | ${results.filter((r) => (r.fit_score ?? 0) >= 65).length} at 65+ | ` +
    `${results.filter((r) => r.flags.length).length} flagged | ${results.filter((r) => r.cited_portfolio.length).length} with cited portfolio | ` +
    `${results.filter((r) => !rows.has(r.rowId)).length} rows missing | ${Math.round(bytes / 1024)} KB`,
);
console.log(`doc ${ref.path} | model ${run.embedding_model} ${run.embedding_dim}d | embedded ${run.query_text_length} chars`);
console.log("top 5:", results.slice(0, 5).map((r) => `${r.firm_name} ${r.fit_score} [${r.pass_scores.join("/")}] cites ${r.cited_portfolio.map((c) => c.name).join(", ") || "-"}`).join(" | "));
if (write) {
  await ref.set(run);
  console.log(existing ? "overwritten (marks kept)" : "written");
} else {
  console.log("dry run — pass --write to save");
}
process.exit(0);
