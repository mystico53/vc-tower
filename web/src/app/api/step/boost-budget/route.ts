import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, ScrapePhase } from "@/lib/firestore/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Bump a single row's per-phase budget cap so the operator can keep scraping
// past the env default (4¢ Phase 1 / 12¢ Phase 2). Triggered from the activity
// feed's coin button when a row hits "budget exhausted" but the operator
// believes more spend is justified. Sets row.phase_X_budget_cents_override —
// runOneStep + finishStepAndMergeRow read this field and prefer it over the
// env cap. Cleared by /api/step/reset.

const Body = z.object({
  rowId: z.string().min(1),
  phase: ScrapePhase.default("phase_1"),
  budgetCents: z.number().int().min(1).max(100),
});

async function verifyBearer(req: Request): Promise<boolean> {
  const header = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return false;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return false;
  try {
    await getAdminAuth().verifyIdToken(token);
    return true;
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  if (!(await verifyBearer(req))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "bad request", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const { rowId, phase, budgetCents } = parsed.data;

  const db = getAdminDb();
  const rowRef = db.doc(paths.row(DEFAULT_PROJECT_ID, rowId));
  const rowSnap = await rowRef.get();
  if (!rowSnap.exists) {
    return NextResponse.json({ error: "row not found" }, { status: 404 });
  }

  const field =
    phase === "phase_1"
      ? "phase_1_budget_cents_override"
      : "phase_2_budget_cents_override";
  await rowRef.update({ [field]: budgetCents });

  return NextResponse.json({ ok: true, phase, budgetCents });
}
