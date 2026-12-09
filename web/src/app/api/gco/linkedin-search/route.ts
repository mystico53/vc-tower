import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { searchLinkedInProfilesViaGoogle } from "@/lib/tools/apify-google-linkedin-search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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

function searchKey(name: string, organization: string): string {
  return `${name}__${organization}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

type SearchBody = { name?: string; organization?: string; force?: boolean };

export async function POST(req: Request) {
  if (!(await verifyBearer(req))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: SearchBody;
  try {
    body = (await req.json()) as SearchBody;
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const name = (body.name ?? "").trim();
  const organization = (body.organization ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }

  const db = getAdminDb();
  const ref = db
    .collection("gco_linkedin_search")
    .doc(searchKey(name, organization));

  if (!body.force) {
    const cached = await ref.get();
    if (cached.exists) {
      const data = cached.data() as
        | {
            name: string;
            organization: string;
            query: string;
            candidates: Array<{
              url: string;
              title: string | null;
              description: string | null;
            }>;
            fetched_at: string;
          }
        | undefined;
      if (data) {
        return NextResponse.json({
          cached: true,
          fetched_at: data.fetched_at,
          query: data.query,
          candidates: data.candidates,
        });
      }
    }
  }

  const result = await searchLinkedInProfilesViaGoogle(name, organization);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 502 });
  }

  const fetched_at = new Date().toISOString();
  await ref.set({
    name,
    organization,
    query: result.query,
    candidates: result.candidates,
    fetched_at,
  });

  return NextResponse.json({
    cached: false,
    fetched_at,
    query: result.query,
    candidates: result.candidates,
  });
}
