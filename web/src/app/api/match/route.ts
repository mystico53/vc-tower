import { NextResponse } from "next/server";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";
import {
  DEFAULT_PROJECT_ID,
  paths,
  type MatchRun,
  type MatchRunResult,
  type Row,
} from "@/lib/firestore/schema";
import { env } from "@/lib/env";
import {
  DECK_MODE_AUTO_THRESHOLD,
  MatchEmbedError,
  runMatch,
  type MatchFilters,
  type MatchMode,
} from "@/lib/match/run-match";
import { toRunResult } from "@/lib/match/shortlist";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Match startup pitches against enriched investor rows.
//
// Two input modes:
//   - "fast": short pitch (≤ ~600 chars). Embedded directly. The MVP path —
//     fast, no LLM pre-pass, but soft because the user has to dial in
//     filters by hand.
//   - "deck": full pitch-deck text. An LLM pass (deck-extract) turns it into
//     a structured query first — stage, sectors, ask, geography auto-fill
//     the filter set, and the embedding query is a re-formatted summary
//     whose labels mirror the row's embedding text. Symmetric formatting
//     gives dense cosine a much fairer fight than (long_deck, short_row).
//   - default "auto": pick deck mode when the input is long enough that the
//     embedding would otherwise smear (≥ 600 chars).
//
// The pipeline itself lives in lib/match/run-match.ts (shared with the MCP
// server); this route handles auth, body parsing, persistence and the
// response shape.

async function verifyBearer(req: Request): Promise<DecodedIdToken | null> {
  const header = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return null;
  try {
    return await getAdminAuth().verifyIdToken(token);
  } catch {
    return null;
  }
}

// The history list needs a glanceable label per run. We strip leading
// whitespace, take the first non-empty line, and trim to ~80 chars so a
// pasted deck (often starts with a title) gives a sensible label without the
// UI having to slice the full body itself.
function deriveTitle(pitch: string): string {
  const trimmed = pitch.trim();
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? trimmed;
  const compact = firstLine.replace(/\s+/g, " ").trim();
  return compact.length > 80 ? `${compact.slice(0, 77)}...` : compact;
}

type MatchBody = {
  pitch: string;
  mode: MatchMode;
  limit?: number;
  filters?: MatchFilters;
  // Grade the top candidates with the LLM reranker. Defaults to on in deck
  // mode (where there is a structured query to grade against), off otherwise.
  rerank?: boolean;
  // Full shortlist run: grade the top 150 (as the audit scripts did) and
  // save every graded firm, whatever `limit` says.
  full?: boolean;
  // Label for the Past matches list; defaults to the pitch's first line.
  title?: string;
  // Comparable companies to look for in stored portfolios, on top of the
  // ones the pitch names. Every investor holding one is graded.
  comparables?: string[];
};

// How many retrieved rows the reranker reads.
const RERANK_TOP = 50;
const RERANK_TOP_FULL = 150;

function parseBody(raw: unknown): MatchBody | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "body must be an object" };
  const b = raw as Record<string, unknown>;
  if (typeof b.pitch !== "string" || b.pitch.trim().length === 0) {
    return { error: "pitch required" };
  }
  const mode: MatchMode =
    b.mode === "fast" || b.mode === "deck" || b.mode === "auto" ? b.mode : "auto";
  const out: MatchBody = { pitch: b.pitch.trim(), mode };
  if (typeof b.limit === "number" && b.limit > 0) out.limit = Math.min(100, b.limit);
  if (typeof b.rerank === "boolean") out.rerank = b.rerank;
  if (b.full === true) out.full = true;
  if (typeof b.title === "string" && b.title.trim()) out.title = b.title.trim().slice(0, 120);
  if (Array.isArray(b.comparables)) {
    out.comparables = b.comparables
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(0, 60);
  }
  if (b.filters && typeof b.filters === "object") {
    const f = b.filters as Record<string, unknown>;
    out.filters = {};
    if (Array.isArray(f.stages)) {
      out.filters.stages = f.stages.filter((x): x is string => typeof x === "string");
    }
    if (typeof f.hq_country === "string") out.filters.hq_country = f.hq_country;
    if (typeof f.investor_type === "string") out.filters.investor_type = f.investor_type;
    if (typeof f.check_min_usd === "number") out.filters.check_min_usd = f.check_min_usd;
    if (typeof f.check_max_usd === "number") out.filters.check_max_usd = f.check_max_usd;
  }
  return out;
}

// Row summary shape the client renders. Keep it narrow — a match result
// doesn't need every field, and trimming the payload makes the wire fast.
function summarizeRow(row: Row) {
  return {
    id: row.id,
    name: row.name,
    firm_name: row.firm_name,
    investor_type: row.investor_type,
    website: row.website,
    linkedin: row.linkedin,
    twitter: row.twitter,
    hq_country: row.hq_country,
    countries_invest: Array.isArray(row.countries_invest) ? row.countries_invest : [],
    sectors_l1: Array.isArray(row.sectors_l1) ? row.sectors_l1 : [],
    sectors_l2: Array.isArray(row.sectors_l2) ? row.sectors_l2 : [],
    stages: Array.isArray(row.stages) ? row.stages : [],
    check_min_usd: row.check_min_usd,
    check_max_usd: row.check_max_usd,
    thesis: row.thesis,
    background: row.background,
    thesis_points: Array.isArray(row.thesis_points) ? row.thesis_points : [],
    portfolio_preview: Array.isArray(row.portfolio_companies)
      ? row.portfolio_companies.slice(0, 8).map((c) => ({
          name: c.name,
          description: c.description ?? null,
        }))
      : [],
    logo_url: row.logo_url,
    phase_1_status: row.phase_1_status ?? null,
    phase_2_status: row.phase_2_status ?? "not_started",
    completeness_score: row.completeness_score,
  };
}

export async function POST(req: Request) {
  const decoded = await verifyBearer(req);
  if (!decoded) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const body = parseBody(parsed);
  if ("error" in body) {
    return NextResponse.json({ error: body.error }, { status: 400 });
  }
  const limit = body.limit ?? 10;

  // A failure to embed the query aborts the request — there's nothing to
  // match against without a query vector.
  let outcome;
  try {
    const deckMode =
      body.mode === "deck" ||
      (body.mode === "auto" && body.pitch.length >= DECK_MODE_AUTO_THRESHOLD);
    outcome = await runMatch({
      pitch: body.pitch,
      mode: body.mode,
      filters: body.filters,
      rerankTop: body.full ? RERANK_TOP_FULL : (body.rerank ?? deckMode) ? RERANK_TOP : 0,
      comparables: body.comparables,
    });
  } catch (e) {
    if (e instanceof MatchEmbedError) {
      return NextResponse.json({ error: `embed pitch failed: ${e.message}` }, { status: 502 });
    }
    throw e;
  }
  const { extracted, extractError, queryText, queryEmbed, stats, profile } = outcome;
  // What the UI shows as "criteria applied": the user's explicit filters
  // plus what was read from the deck. The deck-derived ones are applied as
  // soft fit (lib/match/fit.ts), not as hard cut-offs.
  const filters: MatchFilters = { ...outcome.filters };
  if (profile) {
    if (!filters.stages?.length && profile.stage) filters.stages = [profile.stage];
    if (!filters.hq_country && profile.country) filters.hq_country = profile.country;
    if (filters.check_max_usd == null && profile.ask_max_usd) filters.check_max_usd = profile.ask_max_usd;
  }
  const useDeckMode = outcome.mode === "deck";
  // A full run keeps every graded firm and nothing else. (Ungraded rows sort
  // as if graded 40, so a plain slice would mix them in and cut off the
  // firms graded below that.)
  const top = body.full ? outcome.scored.filter((s) => s.fit) : outcome.scored.slice(0, limit);

  const db = getAdminDb();
  // Persist the run so the user can revisit it from "Past matches". Snapshot
  // firm_name/logo_url alongside score so the history list renders instantly
  // without N row fetches — the drawer re-hydrates the live row on open.
  const runId = db.collection(paths.matchRuns(DEFAULT_PROJECT_ID)).doc().id;
  const createdAt = new Date().toISOString();
  const snapshot: MatchRunResult[] = top.map(({ row, score, fit, comparables_held, lanes }, i) =>
    toRunResult({ row, cosine: score, fit, rank: i + 1, gradedAt: createdAt, comparablesHeld: comparables_held, lanes }),
  );
  const runDoc: MatchRun = {
    id: runId,
    ownerUid: decoded.uid,
    ownerEmail: typeof decoded.email === "string" ? decoded.email : null,
    createdAt,
    pitch: body.pitch,
    pitch_length: body.pitch.length,
    mode: useDeckMode ? "deck" : "fast",
    embedding_model: queryEmbed.model,
    embedding_dim: queryEmbed.dim,
    query_text_length: queryText.length,
    extracted,
    extract_error: extractError,
    user_filters: body.filters ?? {},
    effective_filters: filters ?? {},
    results: snapshot,
    stats,
    title: body.title ?? deriveTitle(body.pitch),
    rerank_top: outcome.reranked > 0 ? (body.full ? RERANK_TOP_FULL : RERANK_TOP) : 0,
    result_count: snapshot.length,
    graded_count: snapshot.filter((r) => r.fit_score != null).length,
    excluded_by_reason: outcome.exclusionCounts,
    imported_from: null,
    comparables: body.comparables ?? [],
    marks: {},
    averaged_runs: null,
    shortlist_min_runs: null,
  };
  try {
    await db.doc(paths.matchRun(DEFAULT_PROJECT_ID, runId)).set(runDoc);
  } catch (e) {
    // Persistence is non-critical for the response — log and keep going so
    // the user still gets results even if the write fails.
    console.warn("[match] persist run failed:", (e as Error).message);
  }

  return NextResponse.json({
    run_id: runId,
    created_at: createdAt,
    query: {
      pitch_length: body.pitch.length,
      mode: useDeckMode ? "deck" : "fast",
      embedding_model: queryEmbed.model,
      embedding_dim: queryEmbed.dim,
      // Echo the chars actually embedded so the UI can show "we embedded
      // your 1.2k-char deck summary instead of the 12k raw deck".
      query_text_length: queryText.length,
    },
    extracted,
    extract_error: extractError,
    effective_filters: filters,
    results: top.map(({ row, score, rank_score, signals, fit }) => ({
      row: summarizeRow(row),
      score: Math.round(score * 10_000) / 10_000,
      rank_score: Math.round(rank_score * 100) / 100,
      signals,
      fit,
    })),
    stats,
    reranked: outcome.reranked,
    rerank_errors: outcome.rerankErrors,
    // Dev aid: which env the server embedded with.
    debug: {
      env_embedding_model: env.EMBEDDING_MODEL,
    },
  });
}
