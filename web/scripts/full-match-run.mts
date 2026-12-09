// Full shortlist run from the command line, with the app's own pipeline
// (lib/match/run-match.ts), saved as a past match in the collection the Match
// page reads. Same result as "Find investors" with a full run, for when no
// browser session is at hand.
//
//   run     --from "<title of a saved run>" --title "<new title>" [--comparables a,b,c] [--write]
//           Reuses the pitch of the saved run. Paid: one extraction call,
//           embeddings, and two grading passes (a few cents).
//   append  <runId> <rowId>...  [--write]
//           Grade firms that are not in the run yet and add them to it. Paid.
//   marks   <runId|title> <marks.json> [--write]
//           marks.json: [{ "firm": "BoxGroup", "status": "keep"|"excluded"|"reviewed", "note": "..." }]
//           Firms are looked up by name among the run's results. Free.
//   show    <runId|title>   Print the run's results (free).
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/full-match-run.mts <command> ...
import { readFileSync, writeFileSync } from "node:fs";
import { FieldPath } from "firebase-admin/firestore";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type MatchRun, type MatchRunResult, type Row } from "@/lib/firestore/schema";
import type { DeckQuery } from "@/lib/match/deck-extract";
import { assessFit, profileFromDeck } from "@/lib/match/fit";
import { comparableMatchers, comparablesHeld, describeHeld, orderPortfolio } from "@/lib/match/portfolio-evidence";
import { describeStartup, rerankCandidates } from "@/lib/match/rerank";
import { capForCheckSize, runMatch } from "@/lib/match/run-match";
import { toRunResult } from "@/lib/match/shortlist";

const argv = process.argv.slice(2);
const command = argv.shift();
const take = (name: string): string | null => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v ?? null;
};
const write = argv.includes("--write");
if (write) argv.splice(argv.indexOf("--write"), 1);

const db = getAdminDb();
const runsCol = db.collection(paths.matchRuns(DEFAULT_PROJECT_ID));

async function findRun(idOrTitle: string): Promise<MatchRun> {
  const byId = await runsCol.doc(idOrTitle).get();
  if (byId.exists) return { ...(byId.data() as MatchRun), id: byId.id };
  const byTitle = await runsCol.where("title", "==", idOrTitle).get();
  if (byTitle.empty) throw new Error(`no saved run with id or title "${idOrTitle}"`);
  const newest = byTitle.docs.sort((a, b) => String(b.get("createdAt")).localeCompare(String(a.get("createdAt"))))[0];
  return { ...(newest.data() as MatchRun), id: newest.id };
}

const RERANK_TOP_FULL = 150;

if (command === "run") {
  const from = take("--from");
  const title = take("--title");
  const comparables = (take("--comparables") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const outPath = take("--out");
  if (!from || !title) throw new Error("run needs --from and --title");
  const source = await findRun(from);
  const ownerEmail = process.env.DEV_AUTO_LOGIN_EMAIL ?? source.ownerEmail;
  const owner = ownerEmail ? await getAdminAuth().getUserByEmail(ownerEmail) : null;
  console.log(`pitch from "${source.title}" (${source.pitch.length} chars), ${comparables.length} extra comparables`);

  const outcome = await runMatch({
    pitch: source.pitch,
    mode: "auto",
    rerankTop: RERANK_TOP_FULL,
    comparables,
    refresh: true,
  });
  const { profile } = outcome;
  const filters = { ...outcome.filters };
  if (profile) {
    if (!filters.stages?.length && profile.stage) filters.stages = [profile.stage];
    if (!filters.hq_country && profile.country) filters.hq_country = profile.country;
    if (filters.check_max_usd == null && profile.ask_max_usd) filters.check_max_usd = profile.ask_max_usd;
  }
  const graded = outcome.scored.filter((s) => s.fit);
  const createdAt = new Date().toISOString();
  const results: MatchRunResult[] = graded.map((s, i) =>
    toRunResult({
      row: s.row,
      cosine: s.score,
      fit: s.fit,
      rank: i + 1,
      gradedAt: createdAt,
      comparablesHeld: s.comparables_held,
      lanes: s.lanes,
    }),
  );
  const id = runsCol.doc().id;
  const run: MatchRun = {
    id,
    ownerUid: owner?.uid ?? source.ownerUid,
    ownerEmail: owner?.email ?? source.ownerEmail,
    createdAt,
    pitch: source.pitch,
    pitch_length: source.pitch.length,
    mode: outcome.mode,
    embedding_model: outcome.queryEmbed.model,
    embedding_dim: outcome.queryEmbed.dim,
    query_text_length: outcome.queryText.length,
    extracted: outcome.extracted,
    extract_error: outcome.extractError,
    user_filters: {},
    effective_filters: filters,
    results,
    stats: outcome.stats,
    title,
    rerank_top: RERANK_TOP_FULL,
    result_count: results.length,
    graded_count: results.length,
    excluded_by_reason: outcome.exclusionCounts,
    imported_from: null,
    comparables,
    marks: {},
  };
  console.log(
    `graded ${results.length} | 65+ ${results.filter((r) => (r.fit_score ?? 0) >= 65).length} | lanes ${JSON.stringify(outcome.laneCounts)} | ` +
      `holding a comparable ${results.filter((r) => r.comparables_held.length).length} | grading errors ${outcome.rerankErrors.length} | ` +
      `${Math.round(Buffer.byteLength(JSON.stringify(run)) / 1024)} KB`,
  );
  if (outcome.extractError) console.log("extract error:", outcome.extractError);
  if (outPath) {
    writeFileSync(
      outPath,
      JSON.stringify({ run, excluded: Object.fromEntries(outcome.excluded), ungraded_comparable_holders: outcome.scored.filter((s) => !s.fit && s.comparables_held.length).map((s) => s.row.id) }),
    );
  }
  if (write) {
    await runsCol.doc(id).set(run);
    console.log(`saved as ${id}: "${title}"`);
  } else {
    console.log("not saved (pass --write)");
  }
  process.exit(0);
}

if (command === "append") {
  const [runKey, ...rowIds] = argv;
  const run = await findRun(runKey);
  const have = new Set(run.results.map((r) => r.rowId));
  const ids = rowIds.filter((id) => !have.has(id));
  if (ids.length === 0) {
    console.log("all of these are already in the run");
    process.exit(0);
  }
  const snaps = await db.getAll(...ids.map((id) => db.doc(paths.row(DEFAULT_PROJECT_ID, id))));
  const rows = snaps.filter((s) => s.exists).map((s) => ({ ...(s.data() as Row), id: s.id, embedding: null }));
  const extracted = (run.extracted ?? null) as DeckQuery | null;
  const profile = profileFromDeck(extracted);
  const matchers = comparableMatchers([...(extracted?.comparables ?? []), ...(run.comparables ?? [])]);
  const held = new Map(rows.map((row) => [row.id, comparablesHeld(row, matchers)]));
  const signals = new Map(rows.map((row) => [row.id, assessFit(row, profile)]));
  const { fits, errors } = await rerankCandidates(
    describeStartup(run.pitch, extracted),
    rows.map((row) => ({ row, signals: signals.get(row.id)!.signals })),
    {
      profile,
      portfolio: new Map(rows.map((row) => [row.id, orderPortfolio(row, held.get(row.id) ?? [], null)])),
      comparablesHeld: new Map(rows.map((row) => [row.id, describeHeld(held.get(row.id) ?? [])])),
    },
  );
  const gradedAt = new Date().toISOString();
  const added: MatchRunResult[] = [];
  for (const row of rows) {
    const raw = fits.get(row.id);
    if (!raw) continue;
    const fit = capForCheckSize(raw, row, profile?.ask_max_usd ?? null, signals.get(row.id)!.signals.stage);
    const result = toRunResult({
      row,
      cosine: 0,
      fit,
      rank: null,
      gradedAt,
      comparablesHeld: (held.get(row.id) ?? []).map((h) => h.label),
      lanes: ["added_by_hand"],
    });
    const gate = signals.get(row.id)!.exclusion;
    if (gate) result.flags.push(`Added by hand: the automatic run leaves this firm out (${gate.replace(/_/g, " ")})`);
    added.push(result);
    console.log(`${row.firm_name ?? row.name}: ${fit.score} ${fit.verdict}${gate ? ` [gate: ${gate}]` : ""} | ${fit.reason} | concern: ${fit.concern ?? "-"}`);
  }
  if (errors.length) console.log("grading errors:", errors.join("; "));
  if (write && added.length > 0) {
    const results = [...run.results, ...added]
      .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0) || (a.rank ?? 1e9) - (b.rank ?? 1e9))
      .map((r, i) => ({ ...r, rank: i + 1 }));
    await runsCol.doc(run.id).update({ results, result_count: results.length, graded_count: results.filter((r) => r.fit_score != null).length });
    console.log(`added ${added.length} firm(s) to ${run.id}`);
  } else {
    console.log(write ? "nothing added" : "not saved (pass --write)");
  }
  process.exit(0);
}

if (command === "marks") {
  const [runKey, marksPath] = argv;
  const run = await findRun(runKey);
  const wanted = JSON.parse(readFileSync(marksPath, "utf8")) as { firm: string; status: "keep" | "excluded" | "reviewed"; note?: string }[];
  // Stored names can carry HTML entities ("Rahul&#39;s", "S&amp;R").
  const squash = (s: string | null | undefined) =>
    (s ?? "").replace(/&#0?39;|&apos;|&amp;|&quot;/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const missing: string[] = [];
  let done = 0;
  for (const m of wanted) {
    const key = squash(m.firm);
    const hit =
      run.results.find((r) => squash(r.firm_name) === key || squash(r.name) === key) ??
      run.results.find((r) => squash(r.firm_name).startsWith(key) || (squash(r.firm_name).length > 4 && key.startsWith(squash(r.firm_name)))) ??
      run.results.find((r) => key.length >= 8 && squash(r.firm_name).includes(key));
    if (!hit) {
      missing.push(m.firm);
      continue;
    }
    done += 1;
    console.log(`${m.status.padEnd(8)} ${hit.firm_name ?? hit.name} (grade ${hit.fit_score}) | ${m.note ?? ""}`);
    if (write) {
      await runsCol.doc(run.id).update(new FieldPath("marks", hit.rowId), {
        status: m.status,
        note: (m.note ?? "").slice(0, 500),
        updatedAt: new Date().toISOString(),
      });
    }
  }
  console.log(`${done} mark(s) ${write ? "written" : "would be written"} on "${run.title}" (${run.id})${missing.length ? ` | NOT IN RUN: ${missing.join(", ")}` : ""}`);
  process.exit(0);
}

if (command === "show") {
  const run = await findRun(argv[0]);
  const marks = run.marks ?? {};
  const short = run.results.filter(
    (r) => marks[r.rowId]?.status === "keep" || ((r.fit_score ?? 0) >= 65 && marks[r.rowId]?.status !== "excluded"),
  );
  console.log(`"${run.title}" ${run.id} | graded ${run.results.length} | 65+ ${run.results.filter((r) => (r.fit_score ?? 0) >= 65).length} | shortlisted ${short.length} | keep ${Object.values(marks).filter((m) => m.status === "keep").length} | excluded ${Object.values(marks).filter((m) => m.status === "excluded").length}`);
  for (const r of run.results) {
    console.log(
      `${String(r.rank).padStart(3)} ${String(r.fit_score).padStart(3)} ${(marks[r.rowId]?.status ?? "-").padEnd(8)} ${r.firm_name ?? r.name} [${r.rowId}] ${(r.lanes ?? []).join("+")}${r.comparables_held?.length ? ` holds:${r.comparables_held.join("/")}` : ""} | ${r.fit_reason ?? ""} | ${r.concern ?? ""}`,
    );
  }
  process.exit(0);
}

console.error("usage: full-match-run.mts run|append|marks|show ... (see the header of this file)");
process.exit(1);
