import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type MatchRun, type Row } from "@/lib/firestore/schema";
import { rowStatus, type RowStatus } from "@/lib/match/row-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Fetch a single saved match run by id. Owner-scoped: the verified uid must
// match the stored ownerUid (defense-in-depth on top of firestore.rules so
// the route is safe even if it's later exposed without rules in front).
export async function GET(req: Request) {
  const header = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const token = header.slice("Bearer ".length).trim();
  let uid: string;
  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    uid = decoded.uid;
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }

  const db = getAdminDb();
  const docSnap = await db.doc(paths.matchRun(DEFAULT_PROJECT_ID, id)).get();
  if (!docSnap.exists) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const data = docSnap.data() as MatchRun;
  if (data.ownerUid !== uid) {
    // Don't disclose existence to a non-owner.
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Live facts per firm (scraped? portfolio data? current stages / check),
  // so the shortlist table reflects enrichment done after the run was saved.
  const ids = (Array.isArray(data.results) ? data.results : []).map((r) => r.rowId);
  const live: Record<string, RowStatus | { exists: false }> = {};
  if (ids.length > 0) {
    const snaps = await db.getAll(
      ...ids.map((rowId) => db.doc(paths.row(DEFAULT_PROJECT_ID, rowId))),
      { fieldMask: ["total_steps", "scrape_status", "portfolio_companies", "website", "stages", "check_min_usd", "check_max_usd"] },
    );
    for (const s of snaps) {
      live[s.id] = s.exists ? rowStatus({ ...(s.data() as Partial<Row>), id: s.id }) : { exists: false };
    }
  }

  return NextResponse.json({ run: data, live });
}
