import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import { scrapeLinkedInProfile } from "@/lib/tools/apify-linkedin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;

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

// Map a LinkedIn profile URL to a stable Firestore doc id. We strip protocol,
// www, query/hash, and trailing slashes so cosmetic variants of the same
// profile share a cache entry.
function urlKey(url: string): string {
  return url
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[?#]/)[0]
    .replace(/\/+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function isLinkedinProfileUrl(url: string): boolean {
  return /^https?:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[^/?#]+/i.test(
    url,
  );
}

type DiveBody = {
  url?: string;
  force?: boolean;
  // When provided, the resulting URL is also written as a per-contact pointer
  // at gco_person_linkedin/{personKey} so reopening the drawer remembers
  // which LinkedIn profile was chosen for which person.
  personKey?: string;
  personName?: string;
  organization?: string;
};

function extractSnapshot(raw: unknown): {
  fullName: string | null;
  headline: string | null;
} {
  const items = Array.isArray(raw) ? raw : [];
  const p = items[0] as Record<string, unknown> | undefined;
  if (!p) return { fullName: null, headline: null };
  const pick = (keys: string[]): string | null => {
    for (const k of keys) {
      const v = p[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  };
  const fullName =
    pick(["fullName", "name", "full_name", "displayName"]) ??
    [pick(["firstName", "first_name"]), pick(["lastName", "last_name"])]
      .filter(Boolean)
      .join(" ") ??
    null;
  const headline = pick(["headline", "occupation", "title"]);
  return { fullName: fullName || null, headline };
}

export async function POST(req: Request) {
  if (!(await verifyBearer(req))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: DiveBody;
  try {
    body = (await req.json()) as DiveBody;
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const url = (body.url ?? "").trim();
  if (!url || !isLinkedinProfileUrl(url)) {
    return NextResponse.json(
      {
        error: "url must be a https://www.linkedin.com/in/<slug>/ profile URL",
      },
      { status: 400 },
    );
  }

  const db = getAdminDb();
  const ref = db.collection("gco_linkedin").doc(urlKey(url));

  if (!body.force) {
    const cached = await ref.get();
    if (cached.exists) {
      const data = cached.data() as
        | { url: string; fetched_at: string; raw: unknown }
        | undefined;
      if (data) {
        // Cache hit still writes/refreshes the per-contact pointer so the
        // drawer can show the latest dive selection for this person.
        if (body.personKey) {
          const snap = extractSnapshot(data.raw);
          await db
            .collection("gco_person_linkedin")
            .doc(body.personKey)
            .set({
              url: data.url,
              fetched_at: data.fetched_at,
              person_name: body.personName ?? null,
              organization: body.organization ?? null,
              full_name: snap.fullName,
              headline: snap.headline,
            });
        }
        return NextResponse.json({
          cached: true,
          fetched_at: data.fetched_at,
          url: data.url,
          raw: data.raw,
        });
      }
    }
  }

  const result = await scrapeLinkedInProfile(url);
  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.error ?? "scrape failed",
        error_kind: result.error_kind ?? null,
      },
      { status: 502 },
    );
  }

  const fetched_at = new Date().toISOString();
  await ref.set({
    url,
    fetched_at,
    raw: result.raw,
    cost_cents: result.cost_cents,
  });

  // Write the per-contact pointer if the caller supplied a personKey. Stored
  // separately from the URL-keyed scrape doc so we don't duplicate the heavy
  // payload — just enough metadata to render a "scraped" badge.
  if (body.personKey) {
    const snap = extractSnapshot(result.raw);
    await db
      .collection("gco_person_linkedin")
      .doc(body.personKey)
      .set({
        url,
        fetched_at,
        person_name: body.personName ?? null,
        organization: body.organization ?? null,
        full_name: snap.fullName,
        headline: snap.headline,
      });
  }

  return NextResponse.json({
    cached: false,
    fetched_at,
    url,
    raw: result.raw,
  });
}
