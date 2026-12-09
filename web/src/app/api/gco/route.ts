import { NextResponse } from "next/server";
import { loadGcoGroups } from "@/lib/gco/data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const groups = loadGcoGroups();
    return NextResponse.json({ groups });
  } catch (e) {
    return NextResponse.json(
      { error: `gco load failed: ${(e as Error).message}` },
      { status: 500 },
    );
  }
}
