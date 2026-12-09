import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function verifyBearer(req: Request): Promise<boolean> {
  const header =
    req.headers.get("authorization") || req.headers.get("Authorization");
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

type LookupBody = { keys?: string[] };

// Batch reads pointer docs from gco_person_linkedin so the drawer can render
// "scraped" indicators for every contact in one round trip. Returns a sparse
// map: only keys with an existing pointer are included.
export async function POST(req: Request) {
  if (!(await verifyBearer(req))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: LookupBody;
  try {
    body = (await req.json()) as LookupBody;
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((k): k is string => typeof k === "string" && !!k.trim())
    : [];
  if (keys.length === 0) {
    return NextResponse.json({ pointers: {} });
  }

  const db = getAdminDb();
  const refs = keys.map((k) => db.collection("gco_person_linkedin").doc(k));
  const snapshots = await db.getAll(...refs);
  const pointers: Record<
    string,
    {
      url: string;
      fetched_at: string;
      full_name: string | null;
      headline: string | null;
    }
  > = {};
  snapshots.forEach((snap, i) => {
    if (!snap.exists) return;
    const d = snap.data() as
      | {
          url: string;
          fetched_at: string;
          full_name: string | null;
          headline: string | null;
        }
      | undefined;
    if (!d) return;
    pointers[keys[i]] = {
      url: d.url,
      fetched_at: d.fetched_at,
      full_name: d.full_name ?? null,
      headline: d.headline ?? null,
    };
  });
  return NextResponse.json({ pointers });
}
