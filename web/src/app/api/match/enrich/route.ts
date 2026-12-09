import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminDb } from "@/lib/firebase/admin";
import { verifyBearer } from "@/lib/firebase/verify-bearer";
import { DEFAULT_PROJECT_ID, paths, type Row } from "@/lib/firestore/schema";
import { BudgetExceededError } from "@/lib/firestore/step-writer";
import { PORTFOLIO_DESCRIBED_ENOUGH } from "@/lib/orchestrator/decide-rules";
import { portfolioLinkRank } from "@/lib/orchestrator/portfolio-link";
import { PreCheckError, runOneStep, type StepOutcome } from "@/lib/orchestrator/step-runner";
import { fillPortfolioDescriptions } from "@/lib/match/portfolio-descriptions";
import { rowStatus } from "@/lib/match/row-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Enrich one firm from the shortlist table, the same way the scripts did:
//   1. the existing enrichment (orchestrator Phase 1 steps: homepage, then
//      whatever the rules decide, including the portfolio page),
//   2. the portfolio step on its own (reads the firm's portfolio page if it
//      has not been read yet),
//   3. one-line portfolio descriptions from each company's own site (free).
// Nothing is reset: a firm that was already scraped keeps its data and only
// gains what is still missing. Paid: steps 1 and 2 spend scraping credits,
// bounded by the row's existing step cap and budget.

const Body = z.object({ rowId: z.string().min(1) });

// True when the firm still has few described portfolio companies and no
// earlier step has already read (or looked for) its portfolio page.
async function portfolioStepWorthTrying(rowId: string): Promise<boolean> {
  const db = getAdminDb();
  const row = (await db.doc(paths.row(DEFAULT_PROJECT_ID, rowId)).get()).data() as Row | undefined;
  if (!row || (row.total_steps ?? 0) === 0) return false;
  const described = (row.portfolio_companies ?? []).filter((c) => c?.description).length;
  if (described >= PORTFOLIO_DESCRIBED_ENOUGH) return false;
  const steps = await db.collection(paths.steps(DEFAULT_PROJECT_ID, rowId)).get();
  return !steps.docs.some((d) => {
    const url = d.get("chosen_tool_args")?.url;
    return (
      (typeof url === "string" && portfolioLinkRank(url) !== null) ||
      /portfolio-only run: no unread portfolio page/.test(String(d.get("decision_reasoning") ?? ""))
    );
  });
}
const MAX_ENRICH_STEPS = 3;

export async function POST(req: Request) {
  const decoded = await verifyBearer(req);
  if (!decoded) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const { rowId } = parsed.data;

  const db = getAdminDb();
  const rowRef = db.doc(paths.row(DEFAULT_PROJECT_ID, rowId));
  const before = (await rowRef.get()).data() as Row | undefined;
  if (!before) return NextResponse.json({ error: "row not found" }, { status: 404 });

  const steps: { tool: string | null; status: string; cents: number; merged: string[]; error: string | null }[] = [];
  const state = { stopped: null as string | null };
  const record = (o: StepOutcome) =>
    steps.push({
      tool: o.decision.tool,
      status: o.status,
      cents: o.tool_cost_cents,
      merged: o.merged_fields,
      error: o.tool_error,
    });
  // Returns false when the row cannot take another step.
  async function step(portfolioOnly: boolean): Promise<boolean> {
    try {
      const o = await runOneStep(db, DEFAULT_PROJECT_ID, rowId, "phase_1", { portfolioOnly });
      record(o);
      return o.status === "done" || o.status === "error";
    } catch (e) {
      if (e instanceof PreCheckError) {
        state.stopped = e.code;
        if (e.code === "system_paused") throw e;
        return false;
      }
      if (e instanceof BudgetExceededError) {
        state.stopped = "budget_exhausted";
        return false;
      }
      throw e;
    }
  }

  const alreadyEnriched = before.phase_1_status === "complete" && (before.total_steps ?? 0) > 0;
  let portfolioFill = { companies: 0, tried: 0, filled: 0, described: 0 };
  try {
    // 1. Existing enrichment — skipped for a firm whose Phase 1 already
    // finished, so a finished row does not burn a step on "nothing to do".
    if (!alreadyEnriched) {
      for (let i = 0; i < MAX_ENRICH_STEPS; i += 1) {
        if (!(await step(false))) break;
      }
    }
    // 2. Portfolio step — only when it has something to do. The orchestrator
    // records even a "nothing to read" decision as a step, and steps are
    // capped per row, so asking blindly would use up the firm's allowance.
    if (
      state.stopped !== "step_cap" &&
      state.stopped !== "budget_exhausted" &&
      (await portfolioStepWorthTrying(rowId))
    ) {
      await step(true);
    }
    // 3. Free description fill.
    portfolioFill = await fillPortfolioDescriptions(db, rowId);
  } catch (e) {
    if (e instanceof PreCheckError && e.code === "system_paused") {
      return NextResponse.json(
        { error: "Scraping is paused (see the Live page). Nothing was spent.", code: "system_paused" },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: `enrich failed: ${(e as Error).message}` }, { status: 502 });
  }

  const after = (await rowRef.get()).data() as Row;
  return NextResponse.json({
    ok: true,
    rowId,
    steps,
    stopped: state.stopped,
    already_enriched: alreadyEnriched,
    spent_cents: steps.reduce((n, s) => n + s.cents, 0),
    portfolio_fill: portfolioFill,
    before: rowStatus({ ...before, id: rowId }),
    live: rowStatus({ ...after, id: rowId }),
  });
}
