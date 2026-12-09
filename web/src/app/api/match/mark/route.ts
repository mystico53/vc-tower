import { NextResponse } from "next/server";
import { FieldPath } from "firebase-admin/firestore";
import { z } from "zod";
import { getAdminDb } from "@/lib/firebase/admin";
import { verifyBearer } from "@/lib/firebase/verify-bearer";
import { DEFAULT_PROJECT_ID, paths, type MatchRun, type MatchRunMark } from "@/lib/firestore/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Save the user's review mark (reviewed / excluded / keep) and note for one
// firm in a saved match run. Free: one Firestore write.

const Body = z.object({
  runId: z.string().min(1),
  rowId: z.string().min(1),
  status: z.enum(["reviewed", "excluded", "keep"]).nullable(),
  note: z.string().max(500).default(""),
});

export async function POST(req: Request) {
  const decoded = await verifyBearer(req);
  if (!decoded) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const { runId, rowId, status, note } = parsed.data;

  const ref = getAdminDb().doc(paths.matchRun(DEFAULT_PROJECT_ID, runId));
  const snap = await ref.get();
  const run = snap.data() as MatchRun | undefined;
  if (!run || run.ownerUid !== decoded.uid) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const mark: MatchRunMark = { status, note: note.trim(), updatedAt: new Date().toISOString() };
  // FieldPath, not a dotted string: row ids can contain dots and braces.
  await ref.update(new FieldPath("marks", rowId), mark);
  return NextResponse.json({ ok: true, rowId, mark });
}
