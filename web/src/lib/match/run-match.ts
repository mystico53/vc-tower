import { getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type Row, type RowVector } from "@/lib/firestore/schema";
import { cosineSim, embedTexts, type EmbedResult } from "@/lib/embed";
import { bm25Scorer, buildBm25Index, type Bm25Index } from "@/lib/match/bm25";
import { buildDeckEmbeddingText, extractDeckQuery, type DeckQuery } from "@/lib/match/deck-extract";
import {
  comparableLookalikes,
  comparableMatchers,
  comparablesHeld,
  describeHeld,
  orderPortfolio,
  portfolioEvidence,
} from "@/lib/match/portfolio-evidence";
import {
  assessFit,
  profileFromDeck,
  saneCheck,
  type FitExclusion,
  type FitSignals,
  type StartupProfile,
} from "@/lib/match/fit";
import { describeStartup, rerankCandidates, verdictFor, type RerankFit } from "@/lib/match/rerank";

// The grader is told to mark down investors whose smallest check is as big as
// the whole round, but does not do so reliably. Applied here so it always holds.
// A minimum that EQUALS the round is not capped when the investor is stored
// as investing at this stage: that is a fund that leads rounds of this size.
// Check sizes go through saneCheck, so a stored "$1" or "$750M" caps nothing.
export function capForCheckSize(
  fit: RerankFit,
  row: Pick<Row, "check_min_usd" | "check_max_usd">,
  askMax: number | null,
  stageSignal?: FitSignals["stage"],
): RerankFit {
  const checkMin = saneCheck(row).min;
  if (!checkMin || !askMax || checkMin < askMax) return fit;
  if (checkMin === askMax && stageSignal === "match") return fit;
  const cap = checkMin >= askMax * 2 ? 55 : 70;
  const usd = (n: number) => `$${n.toLocaleString("en-US")}`;
  const concern = `Minimum check ${usd(checkMin)} is ${checkMin > askMax ? "above" : "the whole of"} the ${usd(askMax)} round.`;
  const score = Math.min(fit.score, cap);
  return {
    ...fit,
    score,
    verdict: verdictFor(score),
    concern,
    ...(score < fit.score ? { capped_from: fit.score } : {}),
  };
}

// Core of the investor-matching pipeline, shared by /api/match and the MCP
// server (web/mcp/server.mts) so both always run the same algorithm.
//
// Flow:
//   1. Deck mode: an LLM pass turns the pitch into a structured DeckQuery
//      (stage, raise, HQ, sectors, summaries, comparables).
//   2. Embed the query text (deck summary or raw pitch).
//   3. Load all rows + their vectors (cached in-process for a few minutes).
//   4. Drop rows that fail an explicit user filter or clearly contradict the
//      startup's stage / geography / check size (lib/match/fit.ts). Rows with
//      MISSING data are kept — they rank lower instead.
//   5. Retrieval score per row = z(cosine to the startup summary)
//      + 0.6·z(cosine to the "ideal investor" blurb the extractor wrote)
//      + 0.4·z(BM25 keywords) + fit adjustment, all in standard deviations
//      over the candidate pool. The first term finds investors in the same
//      space; the second finds investors who fund this KIND of round
//      (stage specialists, first-check funds) whatever their sector.
//   6. Optional rerank: an LLM grades the top N and explains each fit
//      (lib/match/rerank.ts). Graded rows are ordered by that grade.
//
// Not implemented: a separate portfolio-centroid vector (see
// docs/improved-matching.md) — it needs portfolio descriptions most rows
// don't have yet.

// "auto" runs the extraction pass ("deck" mode) for anything longer than a
// headline. Even a one-sentence pitch usually states a stage or a place, and
// without the extracted profile there is no stage / geography / check
// handling at all — the extra LLM call is worth it. "fast" stays available
// as an explicit choice (no LLM pre-pass, similarity only).
export const DECK_MODE_AUTO_THRESHOLD = 80;
export type MatchMode = "fast" | "deck" | "auto";

// Explicit, user-chosen hard filters. Anything inferred from the deck goes
// through the softer fit assessment instead.
export type MatchFilters = {
  stages?: string[];
  hq_country?: string;
  investor_type?: string;
  check_min_usd?: number;
  check_max_usd?: number;
};

export type MatchStats = {
  rows_scanned: number;
  rows_scored: number;
  rows_missing_embedding: number;
  rows_wrong_model: number;
  rows_filtered: number;
};

// Why a row did not make it into the scored list. Surfaced through
// `excluded` so a caller can ask "why isn't firm X in my results?".
export type MatchExclusion =
  | "missing_embedding"
  | "wrong_model"
  | "user_filter"
  | "duplicate"
  | FitExclusion;

export type ScoredRow = {
  row: Row;
  // Cosine similarity between the query and the row vector, 0..1. Kept as
  // `score` for the UI and saved runs.
  score: number;
  // Blended retrieval score in standard deviations (see flow step 5).
  rank_score: number;
  bm25: number;
  // Cosine to the extractor's "ideal investor" blurb (0 when there is none),
  // and where that puts the row among all candidates (1 = closest).
  round_fit: number;
  round_fit_rank: number;
  signals: FitSignals;
  // Present when the row was graded by the reranker.
  fit: RerankFit | null;
  // The startup's comparable companies found in this investor's stored
  // portfolio, and why the row was sent to the grader.
  comparables_held: string[];
  lanes: string[];
};

export type MatchOutcome = {
  mode: "fast" | "deck";
  extracted: DeckQuery | null;
  extractError: string | null;
  queryText: string;
  queryEmbed: EmbedResult;
  filters: MatchFilters;
  profile: StartupProfile | null;
  // Final order: graded rows by grade, ungraded rows by retrieval score.
  scored: ScoredRow[];
  excluded: Map<string, MatchExclusion>;
  exclusionCounts: Record<string, number>;
  stats: MatchStats;
  reranked: number;
  rerankErrors: string[];
  // Comparable names the run looked for in stored portfolios.
  comparables: string[];
  laneCounts: Record<string, number>;
};

// Thrown when the query itself can't be embedded — there is nothing to match
// against without a query vector, so callers should fail the request.
export class MatchEmbedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatchEmbedError";
  }
}

// Explicit filters. All are permissive on missing data: when the row lacks
// the field, we keep the row (empty investor fields are common).
export function passesFilters(row: Row, filters: MatchFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.stages && filters.stages.length > 0) {
    if (Array.isArray(row.stages) && row.stages.length > 0) {
      const overlap = row.stages.some((s) => filters.stages!.includes(s));
      if (!overlap) return false;
    }
  }
  if (filters.hq_country && row.hq_country && row.hq_country !== filters.hq_country) {
    return false;
  }
  if (filters.investor_type && row.investor_type !== filters.investor_type) {
    return false;
  }
  if (
    typeof filters.check_max_usd === "number" &&
    typeof row.check_min_usd === "number" &&
    row.check_min_usd > filters.check_max_usd
  ) {
    return false;
  }
  if (
    typeof filters.check_min_usd === "number" &&
    typeof row.check_max_usd === "number" &&
    row.check_max_usd < filters.check_min_usd
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Corpus cache
//
// One match needs every row and every vector. Reading them is the slow part
// (thousands of docs), so the result is kept in process memory briefly. A
// row edited in the last few minutes may be matched on its previous text.

type Corpus = {
  at: number;
  rows: Row[];
  vectors: Map<string, RowVector>;
  bm25: Bm25Index;
};

const CORPUS_TTL_MS = 5 * 60_000;
let corpus: Corpus | null = null;
let corpusLoading: Promise<Corpus> | null = null;

async function loadCorpus(refresh: boolean): Promise<Corpus> {
  if (!refresh && corpus && Date.now() - corpus.at < CORPUS_TTL_MS) return corpus;
  if (corpusLoading) return corpusLoading;
  corpusLoading = (async () => {
    const db = getAdminDb();
    const [rowsSnap, vecSnap] = await Promise.all([
      db.collection(paths.rows(DEFAULT_PROJECT_ID)).get(),
      db.collection(paths.rowVectors(DEFAULT_PROJECT_ID)).get(),
    ]);
    const rows = rowsSnap.docs.map((d) => ({ ...(d.data() as Row), id: d.id, embedding: null }));
    const vectors = new Map(vecSnap.docs.map((d) => [d.id, d.data() as RowVector]));
    corpus = { at: Date.now(), rows, vectors, bm25: buildBm25Index(rows) };
    return corpus;
  })();
  try {
    return await corpusLoading;
  } finally {
    corpusLoading = null;
  }
}

// ---------------------------------------------------------------------------

function zScores(values: number[]): number[] {
  const n = values.length;
  if (n === 0) return [];
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return values.map((v) => (sd === 0 ? 0 : (v - mean) / sd));
}

const KEYWORD_WEIGHT = 0.4;
const IDEAL_INVESTOR_WEIGHT = 0.6;
// Share of the reranker's slots filled from the round-fit lane.
const ROUND_FIT_LANE_SHARE = 0.2;
// Investors graded, on top of the top N, because one of their described
// portfolio companies is close in meaning to the startup's product.
const PORTFOLIO_LANE_SIZE = 40;
const PORTFOLIO_LANE_MIN_SIMILARITY = 0.6;

// Same firm imported from two sources shows up as two rows; keep the
// better-ranked one. Keyed on website host + investor type so a partner's
// personal row is not folded into the firm's.
function dedupeKey(row: Row): string | null {
  if (!row.website) return null;
  try {
    const host = new URL(row.website.includes("://") ? row.website : `https://${row.website}`).hostname
      .toLowerCase()
      .replace(/^www./, "");
    return host ? `${host}|${row.investor_type ?? ""}` : null;
  } catch {
    return null;
  }
}
// An ungraded row sorts as if the reranker had called it borderline — below
// anything graded plausible, above anything graded weak.
const UNGRADED_SORT_SCORE = 40;

// Text for the keyword side of the query. Leaves out team/traction (names
// and numbers that only add noise) and the structural labels.
function buildSparseQuery(pitch: string, q: DeckQuery | null): string {
  if (!q) return pitch;
  return [
    q.product_summary,
    ...q.sectors_l1.map((s) => s.replace(/_/g, " ")),
    ...q.sectors_l2,
    ...q.startup_theses,
    ...q.comparables,
  ].join("\n");
}

export async function runMatch(input: {
  pitch: string;
  mode: MatchMode;
  filters?: MatchFilters;
  // Grade the top N retrieved rows with the LLM reranker. 0 / undefined = off.
  rerankTop?: number;
  // Rows to grade regardless of where they rank (a watchlist). Rows that
  // were excluded outright are not graded.
  alsoGradeIds?: string[];
  // Comparable companies to look for in stored portfolios, added to the ones
  // the pitch itself names. Every investor holding one is graded.
  comparables?: string[];
  // Bypass the in-process corpus cache.
  refresh?: boolean;
}): Promise<MatchOutcome> {
  // 1. Resolve mode. "auto" picks deck mode whenever the input is long enough
  // that single-vector embedding would smear the signal.
  const useDeckMode =
    input.mode === "deck" ||
    (input.mode === "auto" && input.pitch.length >= DECK_MODE_AUTO_THRESHOLD);

  // 2. Optionally extract a structured query. Soft-fails: if the LLM errors,
  // fall back to embedding the raw text so the user still gets results.
  let extracted: DeckQuery | null = null;
  let extractError: string | null = null;
  if (useDeckMode) {
    try {
      extracted = await extractDeckQuery(input.pitch);
    } catch (e) {
      extractError = (e as Error).message;
      console.warn("[match] deck extraction failed, falling back to raw embed:", extractError);
    }
  }

  // 3. Embed the query (deck summary mirrors the row text's labels — much
  // better cosine geometry than raw deck vs blurb) and load the corpus.
  const queryText = extracted ? buildDeckEmbeddingText(extracted) : input.pitch;
  const idealText = extracted?.ideal_investor ?? null;
  const [embeds, data] = await Promise.all([
    embedTexts(idealText ? [queryText, idealText] : [queryText]).catch((e) => {
      throw new MatchEmbedError((e as Error).message);
    }),
    loadCorpus(input.refresh === true),
  ]);
  const queryEmbed = embeds[0];
  const idealEmbed: EmbedResult | null = embeds[1] ?? null;

  const filters: MatchFilters = { ...(input.filters ?? {}) };
  const profile = profileFromDeck(extracted);

  // 4. Gate rows.
  const excluded = new Map<string, MatchExclusion>();
  const exclusionCounts: Record<string, number> = {};
  const exclude = (id: string, why: MatchExclusion) => {
    excluded.set(id, why);
    exclusionCounts[why] = (exclusionCounts[why] ?? 0) + 1;
  };

  type Candidate = { row: Row; cosine: number; ideal: number; signals: FitSignals; adjust: number };
  const candidates: Candidate[] = [];
  for (const row of data.rows) {
    const vec = data.vectors.get(row.id);
    // A vector only counts if it was built from the row's current text.
    if (!vec || vec.text_hash !== row.embedding_text_hash) {
      exclude(row.id, "missing_embedding");
      continue;
    }
    // Vectors from another model or dimension aren't comparable.
    if (vec.model !== queryEmbed.model) {
      exclude(row.id, "wrong_model");
      continue;
    }
    if (!passesFilters(row, filters)) {
      exclude(row.id, "user_filter");
      continue;
    }
    const fit = assessFit(row, profile);
    if (fit.exclusion) {
      exclude(row.id, fit.exclusion);
      continue;
    }
    candidates.push({
      row,
      cosine: cosineSim(queryEmbed.vector, vec.vector),
      ideal: idealEmbed ? cosineSim(idealEmbed.vector, vec.vector) : 0,
      signals: fit.signals,
      adjust: fit.adjust,
    });
  }

  // 5. Blend dense + keyword + structured fit.
  const sparse = bm25Scorer(data.bm25, buildSparseQuery(input.pitch, extracted));
  const bm25 = candidates.map((c) => sparse(c.row.id));
  const zCos = zScores(candidates.map((c) => c.cosine));
  const zBm = zScores(bm25).map((z) => Math.max(-2, Math.min(3, z)));
  const zIdeal = idealEmbed ? zScores(candidates.map((c) => c.ideal)) : candidates.map(() => 0);
  let scored: ScoredRow[] = candidates.map((c, i) => ({
    row: c.row,
    score: c.cosine,
    rank_score: zCos[i] + IDEAL_INVESTOR_WEIGHT * zIdeal[i] + KEYWORD_WEIGHT * zBm[i] + c.adjust,
    bm25: bm25[i],
    round_fit: c.ideal,
    round_fit_rank: 0,
    signals: c.signals,
    fit: null,
    comparables_held: [],
    lanes: [],
  }));
  [...scored]
    .sort((a, b) => b.round_fit - a.round_fit)
    .forEach((s, i) => {
      s.round_fit_rank = i + 1;
    });
  scored.sort((a, b) => b.rank_score - a.rank_score);
  const seen = new Set<string>();
  scored = scored.filter((s) => {
    const key = dedupeKey(s.row);
    if (!key) return true;
    if (seen.has(key)) {
      exclude(s.row.id, "duplicate");
      return false;
    }
    seen.add(key);
    return true;
  });

  // 6. Rerank. Who gets read by the grader comes from two lanes so that one
  // signal can't hide a good target: most slots go to the blended retrieval
  // score, a fifth go to the rows closest to the "ideal investor" blurb
  // (stage specialists with an unrelated-sounding thesis), plus any rows the
  // caller asked for by id.
  let reranked = 0;
  let rerankErrors: string[] = [];
  const top = Math.min(input.rerankTop ?? 0, scored.length);
  const toGrade = new Map<string, ScoredRow>();
  const grade = (s: ScoredRow, lane: string) => {
    toGrade.set(s.row.id, s);
    if (!s.lanes.includes(lane)) s.lanes.push(lane);
  };
  if (top > 0) {
    const roundLane = idealEmbed ? Math.floor(top * ROUND_FIT_LANE_SHARE) : 0;
    for (const s of scored.slice(0, top - roundLane)) grade(s, "top");
    if (roundLane > 0) {
      for (const s of [...scored].sort((a, b) => a.round_fit_rank - b.round_fit_rank)) {
        if (toGrade.size >= top) break;
        if (!toGrade.has(s.row.id)) grade(s, "round_fit");
      }
    }
  }
  if (input.alsoGradeIds?.length) {
    const wanted = new Set(input.alsoGradeIds);
    for (const s of scored) if (wanted.has(s.row.id)) grade(s, "watchlist");
  }

  // Portfolio lanes: investors who back a company like the startup are graded
  // wherever they rank, because the retrieval score barely reads portfolios.
  const comparableNames = [...new Set([...(extracted?.comparables ?? []), ...(input.comparables ?? [])])];
  const matchers = comparableMatchers(comparableNames);
  const heldByRow = new Map<string, ReturnType<typeof comparablesHeld>>();
  for (const s of scored) {
    const held = comparablesHeld(s.row, matchers);
    if (held.length === 0) continue;
    heldByRow.set(s.row.id, held);
    s.comparables_held = held.map((h) => h.label);
  }
  let evidence: Awaited<ReturnType<typeof portfolioEvidence>> | null = null;
  if (top > 0 || toGrade.size > 0) {
    if (top > 0) for (const s of scored) if (heldByRow.has(s.row.id)) grade(s, "comparable");
    const productText = extracted
      ? [extracted.product_summary, ...extracted.startup_theses].join(" ")
      : input.pitch.slice(0, 2000);
    evidence = await portfolioEvidence(
      scored.map((s) => s.row),
      productText,
      buildSparseQuery(input.pitch, extracted),
    );
    if (evidence.error) console.warn("[match] portfolio neighbours unavailable:", evidence.error);
    if (top > 0) {
      const near = scored
        .map((s) => ({ s, best: evidence?.neighbours.get(s.row.id)?.[0]?.similarity ?? 0 }))
        .filter((x) => x.best >= PORTFOLIO_LANE_MIN_SIMILARITY)
        .sort((a, b) => b.best - a.best)
        .slice(0, PORTFOLIO_LANE_SIZE);
      for (const { s } of near) grade(s, "portfolio");
    }
  }

  if (toGrade.size > 0) {
    const graded = [...toGrade.values()];
    const res = await rerankCandidates(
      describeStartup(input.pitch, extracted),
      graded.map((s) => ({ row: s.row, signals: s.signals })),
      {
        profile,
        portfolio: new Map(graded.map((s) => [s.row.id, orderPortfolio(s.row, heldByRow.get(s.row.id) ?? [], evidence)])),
        comparablesHeld: new Map(graded.map((s) => [s.row.id, describeHeld(heldByRow.get(s.row.id) ?? [])])),
        lookalikes: new Map(graded.map((s) => [s.row.id, comparableLookalikes(s.row, matchers)])),
      },
    );
    rerankErrors = res.errors;
    for (const s of graded) {
      const fit = res.fits.get(s.row.id);
      if (fit) {
        s.fit = capForCheckSize(fit, s.row, profile?.ask_max_usd ?? null, s.signals.stage);
        reranked += 1;
      }
    }
    if (reranked > 0) {
      scored.sort(
        (a, b) =>
          (b.fit?.score ?? UNGRADED_SORT_SCORE) - (a.fit?.score ?? UNGRADED_SORT_SCORE) ||
          b.rank_score - a.rank_score,
      );
    }
  }
  const laneCounts: Record<string, number> = {};
  for (const s of toGrade.values()) for (const lane of s.lanes) laneCounts[lane] = (laneCounts[lane] ?? 0) + 1;

  const count = (...keys: string[]) => keys.reduce((n, k) => n + (exclusionCounts[k] ?? 0), 0);
  return {
    mode: useDeckMode ? "deck" : "fast",
    extracted,
    extractError,
    queryText,
    queryEmbed,
    filters,
    profile,
    scored,
    excluded,
    exclusionCounts,
    stats: {
      rows_scanned: data.rows.length,
      rows_scored: scored.length,
      rows_missing_embedding: count("missing_embedding"),
      rows_wrong_model: count("wrong_model"),
      rows_filtered: count("user_filter", "stage_mismatch", "geo_mismatch", "check_too_large", "duplicate"),
    },
    reranked,
    rerankErrors,
    comparables: comparableNames,
    laneCounts,
  };
}
