import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type MatchRun } from "@/lib/firestore/schema";
import { SHORTLIST_MIN_GRADE } from "@/lib/match/shortlist";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 25;

// History payload is intentionally smaller than the full MatchRun — the list
// only needs enough to render a row. The single-run endpoint hydrates the
// rest. Keeps the wire light when a user has many saved runs.
type HistoryItem = {
  id: string;
  createdAt: string;
  title: string;
  mode: MatchRun["mode"];
  pitch_length: number;
  result_count: number;
  rows_scored: number;
  graded_count: number;
  shortlisted: number;
};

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
  const raw = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(MAX_LIMIT, raw) : DEFAULT_LIMIT;

  const db = getAdminDb();
  // Filter by owner only and sort here: ordering in the query would need a
  // composite index (ownerUid + createdAt) that is not deployed, and one
  // user's runs are few.
  const snap = await db
    .collection(paths.matchRuns(DEFAULT_PROJECT_ID))
    .where("ownerUid", "==", uid)
    .get();
  const docs = snap.docs
    .sort((a, b) => String(b.get("createdAt")).localeCompare(String(a.get("createdAt"))))
    .slice(0, limit);

  const items: HistoryItem[] = docs.map((doc) => {
    const d = doc.data() as MatchRun;
    const results = Array.isArray(d.results) ? d.results : [];
    const marks = d.marks ?? {};
    return {
      id: doc.id,
      createdAt: d.createdAt,
      title: d.title,
      mode: d.mode,
      pitch_length: d.pitch_length,
      result_count: Array.isArray(d.results) ? d.results.length : 0,
      rows_scored: d.stats?.rows_scored ?? 0,
      graded_count: results.filter((r) => r.fit_score != null).length,
      shortlisted: results.filter(
        (r) =>
          marks[r.rowId]?.status === "keep" ||
          ((r.fit_score ?? 0) >= SHORTLIST_MIN_GRADE && marks[r.rowId]?.status !== "excluded"),
      ).length,
    };
  });

  return NextResponse.json({ items });
}
