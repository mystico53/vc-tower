import { NextResponse } from "next/server";
import { getAdminAuth } from "@/lib/firebase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// DEV ONLY. Mints a Firebase custom token for the account named in
// DEV_AUTO_LOGIN_EMAIL so local development can skip the login screen while
// still being a real signed-in user (API routes and Firestore rules keep
// checking auth exactly as before).
//
// Answers 404 unless ALL of these hold:
//   1. NODE_ENV is "development" (never true for `next build` / `next start`).
//   2. Not running on Cloud Run / Firebase App Hosting (K_SERVICE unset).
//   3. DEV_AUTO_LOGIN_EMAIL is set (it lives only in the local .env.local).
//   4. The request's Host is localhost / 127.0.0.1 / [::1] (blocks DNS
//      rebinding and requests addressed to a LAN IP).
//   5. The request is same-origin (blocks other websites open in the browser).
// The dev script also binds the server to 127.0.0.1, so other machines on the
// network cannot reach this route at all.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function notFound() {
  return new NextResponse(null, { status: 404 });
}

function hostnameOf(host: string | null): string | null {
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowed(req: Request): boolean {
  if (process.env.NODE_ENV !== "development") return false;
  if (process.env.K_SERVICE || process.env.FIREBASE_APP_HOSTING) return false;
  if (!process.env.DEV_AUTO_LOGIN_EMAIL?.trim()) return false;

  // A reverse proxy / tunnel in front of the dev server means the caller is
  // not necessarily local, even if Host was rewritten.
  if (req.headers.get("x-forwarded-host") || req.headers.get("forwarded")) {
    const fwd = hostnameOf(req.headers.get("x-forwarded-host"));
    if (!fwd || !LOOPBACK_HOSTS.has(fwd)) return false;
  }

  const host = req.headers.get("host");
  const hostname = hostnameOf(host);
  if (!hostname || !LOOPBACK_HOSTS.has(hostname)) return false;

  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function POST(req: Request) {
  if (!isAllowed(req)) return notFound();

  const email = process.env.DEV_AUTO_LOGIN_EMAIL!.trim();
  try {
    const auth = getAdminAuth();
    const user = await auth.getUserByEmail(email);
    if (user.disabled) {
      return NextResponse.json({ error: "account disabled" }, { status: 403 });
    }
    const token = await auth.createCustomToken(user.uid);
    return NextResponse.json(
      { token },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[dev auto-login] failed:", (err as Error).message);
    return NextResponse.json({ error: "auto-login failed" }, { status: 500 });
  }
}
