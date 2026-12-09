import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminDb } from "@/lib/firebase/admin";
import { verifyBearer } from "@/lib/firebase/verify-bearer";
import { DEFAULT_PROJECT_ID, paths, type MatchRun, type Row } from "@/lib/firestore/schema";
import type { DeckQuery } from "@/lib/match/deck-extract";
import { assessFit, profileFromDeck } from "@/lib/match/fit";
import { describeStartup, rerankCandidates } from "@/lib/match/rerank";
import { capForCheckSize } from "@/lib/match/run-match";
import { comparableLookalikes, comparableMatchers, comparablesHeld, describeHeld, orderPortfolio } from "@/lib/match/portfolio-evidence";
import { toRunResult } from "@/lib/match/shortlist";
import { estimateGradeCost } from "@/lib/match/costs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Re-grade chosen firms of a saved match run against the run's saved pitch,
// using each firm's CURRENT record (so a re-grade after enrichment sees the
// new data). Same grader as a full match: two passes, averaged, check-size
// cap, spread flag. Paid: LLM calls (see lib/match/costs.ts).

const Body = z.object({
  runId: z.string().min(1),
  rowIds: z.array(z.string().min(1)).min(1).max(200),
});

export async function POST(req: Request) {
  const decoded = await verifyBearer(req);
  if (!decoded) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const { runId } = parsed.data;

  const db = getAdminDb();
  const runRef = db.doc(paths.matchRun(DEFAULT_PROJECT_ID, runId));
  const run = (await runRef.get()).data() as MatchRun | undefined;
  if (!run || run.ownerUid !== decoded.uid) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const inRun = new Set((run.results ?? []).map((r) => r.rowId));
  const rowIds = [...new Set(parsed.data.rowIds)].filter((id) => inRun.has(id));
  if (rowIds.length === 0) return NextResponse.json({ error: "no matching firms in this run" }, { status: 400 });

  const snaps = await db.getAll(...rowIds.map((id) => db.doc(paths.row(DEFAULT_PROJECT_ID, id))));
  const rows = snaps.filter((s) => s.exists).map((s) => ({ ...(s.data() as Row), id: s.id }));
  const missing = rowIds.filter((id) => !rows.some((r) => r.id === id));

  const extracted = (run.extracted ?? null) as DeckQuery | null;
  const profile = profileFromDeck(extracted);
  // Same portfolio context as a full run: held comparables first, stage and
  // check size stated from stored data.
  const matchers = comparableMatchers([...(extracted?.comparables ?? []), ...(run.comparables ?? [])]);
  const held = new Map(rows.map((row) => [row.id, comparablesHeld(row, matchers)]));
  const { fits, errors } = await rerankCandidates(
    describeStartup(run.pitch, extracted),
    rows.map((row) => ({ row, signals: assessFit(row, profile).signals })),
    {
      profile,
      portfolio: new Map(rows.map((row) => [row.id, orderPortfolio(row, held.get(row.id) ?? [], null)])),
      comparablesHeld: new Map(rows.map((row) => [row.id, describeHeld(held.get(row.id) ?? [])])),
      lookalikes: new Map(rows.map((row) => [row.id, comparableLookalikes(row, matchers)])),
    },
  );
  if (fits.size === 0) {
    return NextResponse.json(
      { error: `grading failed: ${errors[0] ?? "no grades returned"}` },
      { status: 502 },
    );
  }

  const gradedAt = new Date().toISOString();
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Transaction: another re-grade or tab may have rewritten the list.
  const updated = await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(runRef)).data() as MatchRun;
    const changed: MatchRun["results"] = [];
    const results = (fresh.results ?? []).map((old) => {
      const row = byId.get(old.rowId);
      const raw = fits.get(old.rowId);
      if (!row || !raw) return old;
      const fit = capForCheckSize(raw, row, profile?.ask_max_usd ?? null, assessFit(row, profile).signals.stage);
      const next = toRunResult({
        row,
        cosine: old.score,
        fit,
        rank: old.rank ?? null,
        gradedAt,
        keepFlags: old.flags ?? [],
        prevFitScore: old.fit_score ?? null,
        comparablesHeld: (held.get(old.rowId) ?? []).map((h) => h.label),
        lanes: old.lanes ?? [],
      });
      // An averaged run keeps its per-run grades; "was" shows the old mean.
      next.run_scores = old.run_scores ?? [];
      changed.push(next);
      return next;
    });
    tx.update(runRef, {
      results,
      graded_count: results.filter((r) => r.fit_score != null).length,
    });
    return changed;
  });

  return NextResponse.json({
    ok: true,
    regraded: updated,
    not_graded: rowIds.filter((id) => !fits.has(id)),
    missing_rows: missing,
    errors,
    estimate: estimateGradeCost(rows.length),
  });
}
