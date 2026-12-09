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
//   average --from "<title of a saved run>" --title "<new title>" [--runs 3] [--min-runs 2]
//           [--comparables a,b,c] [--grade rowId,rowId] [--out file.json] [--write]
//           Runs the match several times on the same data and saves ONE run:
//           mean grade per firm, the lowest-highest grade and how many runs
//           graded it. A firm is shortlisted on its mean (65+) only when at
//           least --min-runs runs graded it. Every Keep / Excluded mark and
//           note of the --from run is carried over, and its Keep firms (plus
//           --grade ids) are graded in every run even when the automatic run
//           would leave them out. Comparables default to the --from run's.
//           Paid: about the cost of `run`, times --runs.
//   regrade-averaged <runId|title> <rowId>... [--write]
//           Grade these firms of an averaged run again, once per averaged
//           run, and replace their grades. Paid (a fraction of a cent per firm).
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
import { comparableLookalikes, comparableMatchers, comparablesHeld, describeHeld, orderPortfolio } from "@/lib/match/portfolio-evidence";
import { describeStartup, rerankCandidates, verdictFor } from "@/lib/match/rerank";
import { capForCheckSize, runMatch } from "@/lib/match/run-match";
import { isShortlisted, toRunResult } from "@/lib/match/shortlist";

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

// Grade firms outside the automatic pipeline (the run left them out, or they
// were excluded by a stage / geography / cheque gate), against a saved pitch.
async function gradeByHand(
  pitch: string,
  extracted: DeckQuery | null,
  extraComparables: string[],
  rowIds: string[],
  gradedAt: string,
): Promise<{ added: MatchRunResult[]; errors: string[] }> {
  if (rowIds.length === 0) return { added: [], errors: [] };
  const snaps = await db.getAll(...rowIds.map((id) => db.doc(paths.row(DEFAULT_PROJECT_ID, id))));
  const rows = snaps.filter((s) => s.exists).map((s) => ({ ...(s.data() as Row), id: s.id, embedding: null }));
  const profile = profileFromDeck(extracted);
  const matchers = comparableMatchers([...(extracted?.comparables ?? []), ...extraComparables]);
  const held = new Map(rows.map((row) => [row.id, comparablesHeld(row, matchers)]));
  const signals = new Map(rows.map((row) => [row.id, assessFit(row, profile)]));
  const { fits, errors } = await rerankCandidates(
    describeStartup(pitch, extracted),
    rows.map((row) => ({ row, signals: signals.get(row.id)!.signals })),
    {
      profile,
      portfolio: new Map(rows.map((row) => [row.id, orderPortfolio(row, held.get(row.id) ?? [], null)])),
      comparablesHeld: new Map(rows.map((row) => [row.id, describeHeld(held.get(row.id) ?? [])])),
      lookalikes: new Map(rows.map((row) => [row.id, comparableLookalikes(row, matchers)])),
    },
  );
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
  }
  return { added, errors };
}

// Token use of every LLM / embedding call the script makes, read from the
// providers' own responses, so the spend can be reported exactly.
const usage: Record<string, { calls: number; input: number; output: number }> = {};
function trackUsage(): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const res = await realFetch(...args);
    try {
      const url = String(args[0] instanceof Request ? args[0].url : args[0]);
      if (/\/(chat\/completions|embeddings)/.test(url)) {
        const body = (await res.clone().json()) as { model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } };
        const key = `${new URL(url).hostname} ${body.model ?? (url.includes("embeddings") ? "embeddings" : "?")}`;
        const u = (usage[key] ??= { calls: 0, input: 0, output: 0 });
        u.calls += 1;
        u.input += body.usage?.prompt_tokens ?? body.usage?.total_tokens ?? 0;
        u.output += body.usage?.completion_tokens ?? 0;
      }
    } catch {
      // usage is best-effort
    }
    return res;
  };
}

if (command === "average") {
  trackUsage();
  const from = take("--from");
  const title = take("--title");
  const runs = Number(take("--runs") ?? 3);
  const minRuns = Number(take("--min-runs") ?? 2);
  const comparablesArg = take("--comparables");
  const alsoGrade = (take("--grade") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const outPath = take("--out");
  if (!from || !title) throw new Error("average needs --from and --title");
  const source = await findRun(from);
  const comparables = comparablesArg
    ? comparablesArg.split(",").map((s) => s.trim()).filter(Boolean)
    : (source.comparables ?? []);
  const sourceMarks = source.marks ?? {};
  const mustGrade = [...new Set([...alsoGrade, ...Object.keys(sourceMarks).filter((id) => sourceMarks[id].status === "keep")])];
  const ownerEmail = process.env.DEV_AUTO_LOGIN_EMAIL ?? source.ownerEmail;
  const owner = ownerEmail ? await getAdminAuth().getUserByEmail(ownerEmail) : null;
  console.log(`pitch from "${source.title}" (${source.pitch.length} chars) | ${runs} runs | ${comparables.length} extra comparables | ${mustGrade.length} firms graded in every run`);

  type OneRun = { outcome: Awaited<ReturnType<typeof runMatch>>; results: MatchRunResult[] };
  const all: OneRun[] = [];
  for (let k = 0; k < runs; k += 1) {
    const gradedAt = new Date().toISOString();
    const outcome = await runMatch({
      pitch: source.pitch,
      mode: "auto",
      rerankTop: RERANK_TOP_FULL,
      comparables,
      alsoGradeIds: mustGrade,
      refresh: k === 0,
    });
    const results = outcome.scored
      .filter((s) => s.fit)
      .map((s, i) =>
        toRunResult({ row: s.row, cosine: s.score, fit: s.fit, rank: i + 1, gradedAt, comparablesHeld: s.comparables_held, lanes: s.lanes }),
      );
    const have = new Set(results.map((r) => r.rowId));
    const byHand = await gradeByHand(source.pitch, outcome.extracted, comparables, mustGrade.filter((id) => !have.has(id)), gradedAt);
    results.push(...byHand.added);
    console.log(
      `run ${k + 1}: graded ${results.length} (${byHand.added.length} by hand) | 65+ ${results.filter((r) => (r.fit_score ?? 0) >= 65).length} | ` +
        `lanes ${JSON.stringify(outcome.laneCounts)} | comparables from pitch ${JSON.stringify(outcome.extracted?.comparables ?? [])} | ` +
        `grading errors ${outcome.rerankErrors.length + byHand.errors.length}${outcome.extractError ? ` | extract error: ${outcome.extractError}` : ""}`,
    );
    all.push({ outcome, results });
  }

  // Fold the runs into one result per firm.
  const perFirm = new Map<string, MatchRunResult[]>();
  for (const one of all) for (const r of one.results) perFirm.set(r.rowId, [...(perFirm.get(r.rowId) ?? []), r]);
  const createdAt = new Date().toISOString();
  const union = (lists: string[][]) => [...new Set(lists.flat())];
  const results: MatchRunResult[] = [...perFirm.values()]
    .map((list) => {
      const scores = list.map((r) => r.fit_score ?? 0);
      const mean = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
      const range = Math.max(...scores) - Math.min(...scores);
      // Wording from the run whose grade is closest to the mean; the more
      // cautious one on a tie.
      const rep = [...list].sort(
        (a, b) => Math.abs((a.fit_score ?? 0) - mean) - Math.abs((b.fit_score ?? 0) - mean) || (a.fit_score ?? 0) - (b.fit_score ?? 0),
      )[0];
      const cited = new Map(list.flatMap((r) => r.cited_portfolio).map((c) => [c.name.toLowerCase(), c]));
      const flags = union(list.map((r) => r.flags.filter((f) => !/^Grading passes disagreed/.test(f))));
      if (range >= 25) flags.push(`The ${scores.length} runs disagreed by ${range} points (${Math.min(...scores)}-${Math.max(...scores)}); grade unreliable`);
      if (scores.length < minRuns) flags.push(`Graded in only ${scores.length} of ${runs} runs; not shortlisted on its grade`);
      return {
        ...rep,
        score: Math.max(...list.map((r) => r.score)),
        fit_score: mean,
        verdict: verdictFor(mean),
        pass_scores: [],
        pass_scores_source: null,
        pass_spread: range,
        cited_portfolio: [...cited.values()],
        flags,
        graded_at: createdAt,
        comparables_held: union(list.map((r) => r.comparables_held)),
        lanes: union(list.map((r) => r.lanes)),
        run_scores: scores,
      };
    })
    .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0) || b.run_scores.length - a.run_scores.length || (a.pass_spread ?? 0) - (b.pass_spread ?? 0))
    .map((r, i) => ({ ...r, rank: i + 1 }));

  const first = all[0].outcome;
  const filters = { ...first.filters };
  if (first.profile) {
    if (!filters.stages?.length && first.profile.stage) filters.stages = [first.profile.stage];
    if (!filters.hq_country && first.profile.country) filters.hq_country = first.profile.country;
    if (filters.check_max_usd == null && first.profile.ask_max_usd) filters.check_max_usd = first.profile.ask_max_usd;
  }
  const inRun = new Set(results.map((r) => r.rowId));
  const now = new Date().toISOString();
  const marks: MatchRun["marks"] = Object.fromEntries(
    Object.entries(sourceMarks).filter(([id]) => inRun.has(id)).map(([id, m]) => [id, { ...m, updatedAt: now }]),
  );
  const marksNotInRun = Object.keys(sourceMarks).filter((id) => !inRun.has(id));
  const id = runsCol.doc().id;
  const run: MatchRun = {
    id,
    ownerUid: owner?.uid ?? source.ownerUid,
    ownerEmail: owner?.email ?? source.ownerEmail,
    createdAt,
    pitch: source.pitch,
    pitch_length: source.pitch.length,
    mode: first.mode,
    embedding_model: first.queryEmbed.model,
    embedding_dim: first.queryEmbed.dim,
    query_text_length: first.queryText.length,
    extracted: first.extracted,
    extract_error: first.extractError,
    user_filters: {},
    effective_filters: filters,
    results,
    stats: first.stats,
    title,
    rerank_top: RERANK_TOP_FULL,
    result_count: results.length,
    graded_count: results.length,
    excluded_by_reason: first.exclusionCounts,
    imported_from: null,
    comparables,
    marks,
    averaged_runs: runs,
    shortlist_min_runs: minRuns,
  };
  const short = results.filter((r) => isShortlisted(r, marks[r.rowId], minRuns));
  const byCount = Object.fromEntries(Array.from({ length: runs }, (_, i) => [i + 1, results.filter((r) => r.run_scores.length === i + 1).length]));
  console.log(
    `averaged: ${results.length} firms graded at least once | by number of runs ${JSON.stringify(byCount)} | mean 65+ in ${minRuns}+ runs ${results.filter((r) => (r.fit_score ?? 0) >= 65 && r.run_scores.length >= minRuns).length} | ` +
      `shortlisted ${short.length} | keep ${Object.values(marks).filter((m) => m.status === "keep").length} | excluded ${Object.values(marks).filter((m) => m.status === "excluded").length} | ` +
      `marks not carried (firm not graded in any run): ${marksNotInRun.join(", ") || "none"} | ${Math.round(Buffer.byteLength(JSON.stringify(run)) / 1024)} KB`,
  );
  console.log("usage:", JSON.stringify(usage));
  if (outPath) writeFileSync(outPath, JSON.stringify({ run, usage, runs: all.map((one) => one.results.map((r) => ({ rowId: r.rowId, firm: r.firm_name ?? r.name, grade: r.fit_score, passes: r.pass_scores, reason: r.fit_reason, concern: r.concern, lanes: r.lanes }))) }));
  if (write) {
    await runsCol.doc(id).set(run);
    console.log(`saved as ${id}: "${title}"`);
  } else {
    console.log("not saved (pass --write)");
  }
  process.exit(0);
}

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
    averaged_runs: null,
    shortlist_min_runs: null,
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

if (command === "regrade-averaged") {
  // Grade some firms of an averaged run again (once per averaged run) and
  // replace their per-run grades, mean and wording. For a fix that only
  // touches a few firms, so the whole average need not be paid for again.
  trackUsage();
  const [runKey, ...rowIds] = argv;
  const run = await findRun(runKey);
  const n = run.averaged_runs ?? 0;
  if (!n) throw new Error("not an averaged run");
  const fresh = new Map<string, MatchRunResult[]>();
  for (let k = 0; k < n; k += 1) {
    const { added, errors } = await gradeByHand(run.pitch, (run.extracted ?? null) as DeckQuery | null, run.comparables ?? [], rowIds, new Date().toISOString());
    if (errors.length) console.log("grading errors:", errors.join("; "));
    for (const r of added) fresh.set(r.rowId, [...(fresh.get(r.rowId) ?? []), r]);
  }
  const results = run.results
    .map((old) => {
      const list = fresh.get(old.rowId);
      if (!list?.length) return old;
      const scores = list.map((r) => r.fit_score ?? 0);
      const mean = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
      const rep = [...list].sort((a, b) => Math.abs((a.fit_score ?? 0) - mean) - Math.abs((b.fit_score ?? 0) - mean))[0];
      console.log(`${old.firm_name ?? old.name}: ${old.fit_score} [${old.run_scores.join(", ")}] -> ${mean} [${scores.join(", ")}] | ${rep.fit_reason} | ${rep.concern ?? "-"}`);
      return {
        ...old,
        fit_score: mean,
        verdict: verdictFor(mean),
        fit_reason: rep.fit_reason,
        concern: rep.concern,
        capped_from: rep.capped_from,
        cited_portfolio: rep.cited_portfolio,
        pass_spread: Math.max(...scores) - Math.min(...scores),
        prev_fit_score: old.fit_score,
        comparables_held: rep.comparables_held,
        run_scores: scores,
        graded_at: rep.graded_at,
      };
    })
    .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0) || b.run_scores.length - a.run_scores.length || (a.rank ?? 1e9) - (b.rank ?? 1e9))
    .map((r, i) => ({ ...r, rank: i + 1 }));
  console.log("usage:", JSON.stringify(usage));
  if (write) {
    await runsCol.doc(run.id).update({ results });
    console.log(`updated ${fresh.size} firm(s) in ${run.id}`);
  } else console.log("not saved (pass --write)");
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
  const { added, errors } = await gradeByHand(run.pitch, (run.extracted ?? null) as DeckQuery | null, run.comparables ?? [], ids, new Date().toISOString());
  for (const r of added) console.log(`${r.firm_name ?? r.name}: ${r.fit_score} ${r.verdict} | ${r.fit_reason} | concern: ${r.concern ?? "-"}${r.flags.length ? ` | ${r.flags.join("; ")}` : ""}`);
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
  const short = run.results.filter((r) => isShortlisted(r, marks[r.rowId], run.shortlist_min_runs));
  console.log(`"${run.title}" ${run.id} | graded ${run.results.length} | 65+ ${run.results.filter((r) => (r.fit_score ?? 0) >= 65).length} | shortlisted ${short.length} | keep ${Object.values(marks).filter((m) => m.status === "keep").length} | excluded ${Object.values(marks).filter((m) => m.status === "excluded").length}`);
  for (const r of run.results) {
    console.log(
      `${String(r.rank).padStart(3)} ${String(r.fit_score).padStart(3)}${r.run_scores?.length ? ` (${Math.min(...r.run_scores)}-${Math.max(...r.run_scores)}, ${r.run_scores.length}/${run.averaged_runs})` : ""} ${(marks[r.rowId]?.status ?? "-").padEnd(8)} ${r.firm_name ?? r.name} [${r.rowId}] ${(r.lanes ?? []).join("+")}${r.comparables_held?.length ? ` holds:${r.comparables_held.join("/")}` : ""} | ${r.fit_reason ?? ""} | ${r.concern ?? ""}`,
    );
  }
  process.exit(0);
}

console.error("usage: full-match-run.mts run|average|append|marks|show ... (see the header of this file)");
process.exit(1);
