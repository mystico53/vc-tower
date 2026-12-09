// vc-tower MCP server — a read-only window into the investor database and
// the matching pipeline, for auditing data quality and match results from an
// MCP client (Claude Code, Claude Desktop, ...).
//
// Runs over stdio. Start it from anywhere with:
//   node web/node_modules/tsx/dist/cli.mjs --tsconfig web/tsconfig.json web/mcp/server.mts
// (see .mcp.json at the repo root). Credentials come from
// web/.env.development.local and web/.env.local — the same firebase-admin +
// Gemini + xAI keys `next dev` uses.
//
// Nothing here writes to Firestore. `match` runs the exact pipeline behind
// /api/match (lib/match/run-match.ts) but does not save a match_runs doc, so
// test queries don't show up in the app's "Past matches".

import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type Row, type RowVector } from "@/lib/firestore/schema";
import { buildEmbeddingText, hashEmbeddingText, isEmbeddable } from "@/lib/embed";
import { runMatch } from "@/lib/match/run-match";

// stdout is the MCP wire. Anything a library prints there corrupts the
// protocol, so route console.log to stderr before any tool runs.
console.log = console.error;

const here = path.dirname(fileURLToPath(import.meta.url));
// Same precedence as `next dev`: .env.development.local (secrets synced from
// Secret Manager by scripts/sync-secrets.mjs) wins over .env.local, whose
// copies of those keys can be stale. loadEnvFile never overrides a variable
// that is already set, so the higher-precedence file is loaded first.
for (const file of [".env.development.local", ".env.local"]) {
  try {
    process.loadEnvFile(path.join(here, "..", file));
  } catch (e) {
    console.error(`[vc-tower-mcp] could not load web/${file}: ${(e as Error).message}`);
  }
}

const PID = DEFAULT_PROJECT_ID;

// ---------------------------------------------------------------------------
// Row cache
//
// Every list/stats tool works off one projected scan of the rows collection
// (everything except the 3072-float embedding vector, which is ~25KB per row
// and only the match tool needs). Cached briefly so a burst of audit queries
// costs one scan.

const LIGHT_FIELDS = [
  "source", "from_vcsheet", "investor_type", "name", "firm_name",
  "email", "linkedin", "website", "twitter", "logo_url",
  "hq_address", "hq_country", "countries_invest",
  "sectors_l1", "sectors_l2", "stages",
  "check_min_usd", "check_max_usd",
  "thesis", "background", "thesis_points", "partners", "portfolio_companies",
  "favorite", "completeness_score", "richness_score", "missing_fields", "quality_flags",
  "embedding_model", "embedding_text_hash", "embedding_updated_at",
  "last_enriched_at", "total_steps", "tool_budget_cents_used",
  "phase_1_status", "phase_2_status", "scrape_status", "scrape_status_reason",
] as const;

type LightRow = Partial<Row> & { id: string };

const CACHE_TTL_MS = 60_000;
let cache: { at: number; rows: LightRow[] } | null = null;

async function loadRows(refresh = false): Promise<LightRow[]> {
  if (!refresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const snap = await getAdminDb()
    .collection(paths.rows(PID))
    .select(...LIGHT_FIELDS)
    .get();
  const rows = snap.docs.map((d) => ({ ...(d.data() as Partial<Row>), id: d.id }));
  cache = { at: Date.now(), rows };
  return rows;
}

// ---------------------------------------------------------------------------
// Helpers

function clip(s: string | null | undefined, n: number): string | null {
  if (typeof s !== "string" || s.length === 0) return null;
  return s.length > n ? `${s.slice(0, n)}… (+${s.length - n} chars)` : s;
}

const arr = <T,>(v: T[] | undefined | null): T[] => (Array.isArray(v) ? v : []);
const filled = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : typeof v === "string" ? v.trim().length > 0 : v != null;
// Proxy for "has an embedding": the vector itself isn't in the projected
// scan, but finalizeRow writes the hash alongside it.
const hasEmbedding = (r: LightRow): boolean => filled(r.embedding_text_hash);

function tally(into: Record<string, number>, key: string | null | undefined) {
  const k = key == null || key === "" ? "(none)" : key;
  into[k] = (into[k] ?? 0) + 1;
}

function topN(counts: Record<string, number>, n: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n),
  );
}

function bucket(score: number | undefined): string {
  const s = typeof score === "number" ? score : 0;
  if (s >= 100) return "100";
  const lo = Math.floor(s / 20) * 20;
  return `${lo}-${lo + 19}`;
}

function compact(r: LightRow) {
  const portfolio = arr(r.portfolio_companies);
  return {
    id: r.id,
    name: r.name ?? null,
    firm_name: r.firm_name ?? null,
    investor_type: r.investor_type ?? null,
    website: r.website ?? null,
    hq_country: r.hq_country ?? null,
    countries_invest: arr(r.countries_invest),
    stages: arr(r.stages),
    sectors_l1: arr(r.sectors_l1),
    sectors_l2: arr(r.sectors_l2).slice(0, 8),
    check_min_usd: r.check_min_usd ?? null,
    check_max_usd: r.check_max_usd ?? null,
    thesis: clip(r.thesis, 300),
    background: clip(r.background, 300),
    thesis_points_count: arr(r.thesis_points).length,
    partners_count: arr(r.partners).length,
    portfolio_count: portfolio.length,
    portfolio_with_description: portfolio.filter((c) => filled(c.description)).length,
    has_contact: {
      email: filled(r.email),
      linkedin: filled(r.linkedin),
      twitter: filled(r.twitter),
    },
    completeness_score: r.completeness_score ?? 0,
    richness_score: r.richness_score ?? 0,
    missing_fields: arr(r.missing_fields),
    quality_flags: arr(r.quality_flags),
    scrape_status: r.scrape_status ?? null,
    scrape_status_reason: r.scrape_status_reason ?? null,
    has_embedding: hasEmbedding(r),
    source: r.source ?? null,
    from_vcsheet: r.from_vcsheet === true,
  };
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// ---------------------------------------------------------------------------
// Server

const server = new McpServer({ name: "vc-tower", version: "0.1.0" });

server.registerTool(
  "dataset_overview",
  {
    title: "Dataset overview",
    description:
      "Aggregate health of the investor database: row counts by investor type / source / scrape " +
      "status, completeness and richness histograms, per-field fill rates, embedding coverage " +
      "(rows without an embedding are invisible to matching), and the most common countries, " +
      "stages, sectors, missing fields and quality flags. Optionally scoped to one investor_type. " +
      "Start here before sampling rows.",
    inputSchema: {
      investor_type: z.string().optional().describe("Scope to one investor type, e.g. vc_firm, angel"),
      scraped: z
        .boolean()
        .optional()
        .describe("true = only rows the scraper has run on (total_steps > 0); false = only never-scraped rows. Compare the two to judge what enrichment adds."),
      refresh: z.boolean().optional().describe("Bypass the 60s row cache"),
    },
    annotations: READ_ONLY,
  },
  async ({ investor_type, scraped, refresh }) => {
    const all = await loadRows(refresh);
    const rows = all.filter(
      (r) =>
        (!investor_type || r.investor_type === investor_type) &&
        (scraped == null || (r.total_steps ?? 0) > 0 === scraped),
    );
    const n = rows.length;

    const by = {
      investor_type: {} as Record<string, number>,
      source: {} as Record<string, number>,
      scrape_status: {} as Record<string, number>,
      phase_1_status: {} as Record<string, number>,
      phase_2_status: {} as Record<string, number>,
      embedding_model: {} as Record<string, number>,
      completeness: {} as Record<string, number>,
      richness: {} as Record<string, number>,
      hq_country: {} as Record<string, number>,
      stages: {} as Record<string, number>,
      sectors_l1: {} as Record<string, number>,
      missing_fields: {} as Record<string, number>,
      quality_flags: {} as Record<string, number>,
    };
    const fillFields = [
      "name", "firm_name", "website", "email", "linkedin", "twitter",
      "hq_country", "countries_invest", "stages", "sectors_l1", "sectors_l2",
      "check_min_usd", "check_max_usd", "thesis", "background", "thesis_points",
      "partners", "portfolio_companies",
    ] as const;
    const fill: Record<string, number> = Object.fromEntries(fillFields.map((f) => [f, 0]));
    let embedded = 0;
    let embeddableNotEmbedded = 0;
    let fromVcsheet = 0;
    let neverScraped = 0;
    let portfolioWithDesc = 0;
    let richnessSum = 0;
    let spendCents = 0;
    let stepsSum = 0;

    for (const r of rows) {
      tally(by.investor_type, r.investor_type);
      tally(by.source, r.source);
      tally(by.scrape_status, r.scrape_status);
      tally(by.phase_1_status, r.phase_1_status);
      tally(by.phase_2_status, r.phase_2_status);
      tally(by.completeness, bucket(r.completeness_score));
      tally(by.richness, bucket(r.richness_score));
      tally(by.hq_country, r.hq_country);
      for (const s of arr(r.stages)) tally(by.stages, s);
      for (const s of arr(r.sectors_l1)) tally(by.sectors_l1, s);
      for (const s of arr(r.missing_fields)) tally(by.missing_fields, s);
      for (const s of arr(r.quality_flags)) tally(by.quality_flags, s);
      for (const f of fillFields) if (filled(r[f])) fill[f] += 1;
      if (hasEmbedding(r)) {
        embedded += 1;
        tally(by.embedding_model, r.embedding_model);
      } else if (isEmbeddable(r as Parameters<typeof isEmbeddable>[0])) {
        embeddableNotEmbedded += 1;
      }
      richnessSum += r.richness_score ?? 0;
      spendCents += r.tool_budget_cents_used ?? 0;
      stepsSum += r.total_steps ?? 0;
      if (r.from_vcsheet === true) fromVcsheet += 1;
      if ((r.total_steps ?? 0) === 0) neverScraped += 1;
      if (arr(r.portfolio_companies).some((c) => filled(c.description))) portfolioWithDesc += 1;
    }

    const pct = (x: number) => (n === 0 ? 0 : Math.round((x / n) * 1000) / 10);
    return json({
      scope: [investor_type ?? "all investor types", scraped == null ? null : scraped ? "scraped only" : "never scraped"]
        .filter(Boolean)
        .join(", "),
      total_rows: n,
      avg_richness: n === 0 ? 0 : Math.round((richnessSum / n) * 10) / 10,
      scrape_spend_usd: Math.round(spendCents) / 100,
      avg_spend_cents_per_row: n === 0 ? 0 : Math.round((spendCents / n) * 10) / 10,
      avg_steps_per_row: n === 0 ? 0 : Math.round((stepsSum / n) * 10) / 10,
      embedding: {
        embedded,
        embedded_pct: pct(embedded),
        not_embedded: n - embedded,
        embeddable_but_not_embedded: embeddableNotEmbedded,
        by_model: by.embedding_model,
      },
      from_vcsheet: fromVcsheet,
      never_scraped_total_steps_0: neverScraped,
      rows_with_described_portfolio: portfolioWithDesc,
      fill_rate_pct: Object.fromEntries(fillFields.map((f) => [f, pct(fill[f])])),
      by_investor_type: topN(by.investor_type, 30),
      by_source: topN(by.source, 20),
      by_scrape_status: by.scrape_status,
      by_phase_1_status: by.phase_1_status,
      by_phase_2_status: by.phase_2_status,
      completeness_histogram: by.completeness,
      richness_histogram: by.richness,
      missing_fields: by.missing_fields,
      quality_flags: topN(by.quality_flags, 30),
      top_hq_countries: topN(by.hq_country, 20),
      stages: by.stages,
      top_sectors_l1: topN(by.sectors_l1, 40),
    });
  },
);

server.registerTool(
  "search_rows",
  {
    title: "Search investor rows",
    description:
      "Filter and list investor rows as compact summaries (long text clipped; use get_row for the " +
      "full record). All filters are optional and AND-ed. Use sort='random' to draw an unbiased " +
      "sample for spot-checking data quality. Returns the total number of matching rows plus one page.",
    inputSchema: {
      text: z.string().optional().describe("Case-insensitive substring over name, firm_name, website"),
      investor_type: z.string().optional(),
      hq_country: z.string().optional().describe("ISO-2, e.g. US, DE"),
      stage: z.string().optional().describe("Canonical stage, e.g. pre_seed, seed, series_a"),
      sector: z.string().optional().describe("Case-insensitive substring over sectors_l1 + sectors_l2"),
      min_completeness: z.number().optional(),
      max_completeness: z.number().optional(),
      min_richness: z.number().optional(),
      max_richness: z.number().optional(),
      has_embedding: z.boolean().optional(),
      scrape_status: z.string().optional().describe("e.g. complete, partial, dead_site; 'none' for untouched"),
      missing_field: z.string().optional().describe("stages | sectors | check_range | thesis | any_contact | geo"),
      quality_flag: z.string().optional(),
      from_vcsheet: z.boolean().optional(),
      sort: z
        .enum(["completeness_desc", "completeness_asc", "richness_desc", "richness_asc", "name", "random"])
        .optional()
        .describe("Default completeness_desc"),
      limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
      offset: z.number().int().min(0).optional(),
    },
    annotations: READ_ONLY,
  },
  async (a) => {
    const rows = await loadRows();
    const text = a.text?.toLowerCase();
    const sector = a.sector?.toLowerCase();
    const matches = rows.filter((r) => {
      if (text) {
        const hay = `${r.name ?? ""}\n${r.firm_name ?? ""}\n${r.website ?? ""}`.toLowerCase();
        if (!hay.includes(text)) return false;
      }
      if (a.investor_type && r.investor_type !== a.investor_type) return false;
      if (a.hq_country && r.hq_country !== a.hq_country) return false;
      if (a.stage && !arr(r.stages as string[]).includes(a.stage)) return false;
      if (sector) {
        const all = [...arr(r.sectors_l1), ...arr(r.sectors_l2)];
        if (!all.some((s) => s.toLowerCase().includes(sector))) return false;
      }
      const c = r.completeness_score ?? 0;
      const rich = r.richness_score ?? 0;
      if (a.min_completeness != null && c < a.min_completeness) return false;
      if (a.max_completeness != null && c > a.max_completeness) return false;
      if (a.min_richness != null && rich < a.min_richness) return false;
      if (a.max_richness != null && rich > a.max_richness) return false;
      if (a.has_embedding != null && hasEmbedding(r) !== a.has_embedding) return false;
      if (a.scrape_status) {
        const want = a.scrape_status === "none" ? null : a.scrape_status;
        if ((r.scrape_status ?? null) !== want) return false;
      }
      if (a.missing_field && !arr(r.missing_fields as string[]).includes(a.missing_field)) return false;
      if (a.quality_flag && !arr(r.quality_flags).includes(a.quality_flag)) return false;
      if (a.from_vcsheet != null && (r.from_vcsheet === true) !== a.from_vcsheet) return false;
      return true;
    });

    const sort = a.sort ?? "completeness_desc";
    const label = (r: LightRow) => (r.firm_name ?? r.name ?? "").toLowerCase();
    if (sort === "random") {
      for (let i = matches.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [matches[i], matches[j]] = [matches[j], matches[i]];
      }
    } else if (sort === "name") {
      matches.sort((x, y) => label(x).localeCompare(label(y)));
    } else {
      const key = sort.startsWith("completeness") ? "completeness_score" : "richness_score";
      const dir = sort.endsWith("asc") ? 1 : -1;
      matches.sort((x, y) => dir * ((x[key] ?? 0) - (y[key] ?? 0)));
    }

    const offset = a.offset ?? 0;
    const limit = a.limit ?? 20;
    return json({
      total_matching: matches.length,
      offset,
      returned: Math.min(limit, Math.max(0, matches.length - offset)),
      rows: matches.slice(offset, offset + limit).map(compact),
    });
  },
);

server.registerTool(
  "get_row",
  {
    title: "Get one investor row",
    description:
      "Full record for one investor row by id, plus whether it has a current match vector. Optionally includes the exact text the row is " +
      "embedded from (what the matcher 'sees', and whether the stored embedding is stale relative " +
      "to it) and the scrape step history showing where each field came from.",
    inputSchema: {
      id: z.string().describe("Row id, as returned by search_rows / match"),
      include_embedding_text: z.boolean().optional().describe("Include the text the embedding is built from"),
      include_steps: z.boolean().optional().describe("Include orchestrator step history"),
      step_output_chars: z
        .number()
        .int()
        .min(0)
        .max(20_000)
        .optional()
        .describe("Chars of each step's raw tool output to include (default 0 = omit)"),
    },
    annotations: READ_ONLY,
  },
  async ({ id, include_embedding_text, include_steps, step_output_chars }) => {
    const db = getAdminDb();
    const snap = await db.doc(paths.row(PID, id)).get();
    if (!snap.exists) return fail(`No row with id "${id}" in project "${PID}".`);
    const row = { ...(snap.data() as Row), id: snap.id };
    const vecSnap = await db.doc(paths.rowVector(PID, id)).get();
    const vec = vecSnap.exists ? (vecSnap.data() as RowVector) : null;
    const { embedding: _legacy, ...rest } = row;
    void _legacy;
    const out: Record<string, unknown> = {
      ...rest,
      vector: vec
        ? { dim: vec.dim, model: vec.model, updated_at: vec.updated_at, current: vec.text_hash === row.embedding_text_hash }
        : null,
    };

    if (include_embedding_text) {
      const text = buildEmbeddingText(row);
      out.embedding_text = text;
      out.embedding_text_chars = text.length;
      out.embeddable = isEmbeddable(row);
      // True when the row changed after it was last embedded, i.e. the
      // matcher is ranking it on outdated text.
      out.embedding_stale = vec ? hashEmbeddingText(text) !== vec.text_hash : null;
    }

    if (include_steps) {
      const keep = step_output_chars ?? 0;
      const steps = await db.collection(paths.steps(PID, id)).orderBy("idx", "asc").get();
      out.steps = steps.docs.map((d) => {
        const { tool_raw_output, ...step } = d.data();
        if (keep === 0) return step;
        const raw = typeof tool_raw_output === "string" ? tool_raw_output : JSON.stringify(tool_raw_output ?? null);
        return { ...step, tool_raw_output: clip(raw, keep) };
      });
    }
    return json(out);
  },
);

server.registerTool(
  "match",
  {
    title: "Match a pitch against investors",
    description:
      "Run the app's real investor-matching pipeline (same code as /api/match) on a startup pitch " +
      "and return the ranked investors. Short pitches are embedded directly ('fast'); long ones go " +
      "through an LLM pass that extracts stage / raise / sectors / geography ('deck'). Rows that " +
      "clearly contradict the startup's stage, geography or check size are excluded; the rest are " +
      "ranked by vector similarity + keyword overlap + structured fit, and the top rerank_top are " +
      "graded 0-100 by an LLM with a one-line reason (fit.verdict: strong / good / plausible / weak " +
      "/ misfit). The response shows the extracted query, why rows were excluded, and per-result " +
      "signals. Use probe_row_ids to ask where specific investors ranked or why they were excluded. " +
      "Does not save a run to the app's history. Costs one embedding call plus, in deck mode, one " +
      "LLM call, plus one small LLM call per 25 reranked rows.",
    inputSchema: {
      pitch: z.string().min(1).describe("Pitch text or full deck text"),
      mode: z.enum(["auto", "fast", "deck"]).optional().describe("Default auto (deck when ≥600 chars)"),
      limit: z.number().int().min(1).max(200).optional().describe("Results to return, default 10"),
      filters: z
        .object({
          stages: z.array(z.string()).optional(),
          hq_country: z.string().optional(),
          investor_type: z.string().optional(),
          check_min_usd: z.number().optional(),
          check_max_usd: z.number().optional(),
        })
        .optional()
        .describe("Explicit hard filters (rows missing the field are kept)"),
      rerank_top: z
        .number()
        .int()
        .min(0)
        .max(150)
        .optional()
        .describe("How many top retrieved rows the LLM grades. Default 50; 0 turns grading off"),
      refresh: z.boolean().optional().describe("Reload rows and vectors instead of using the 5-minute cache"),
      probe_row_ids: z
        .array(z.string())
        .max(50)
        .optional()
        .describe("A watchlist of row ids: each is graded even if it ranks low, and reported with its rank, grade and reason, or why it was excluded"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  async ({ pitch, mode, limit, filters, probe_row_ids, rerank_top, refresh }) => {
    let outcome;
    try {
      outcome = await runMatch({
        pitch: pitch.trim(),
        mode: mode ?? "auto",
        filters,
        rerankTop: rerank_top ?? 50,
        alsoGradeIds: probe_row_ids,
        refresh,
      });
    } catch (e) {
      return fail(`match failed: ${(e as Error).message}`);
    }
    const { scored } = outcome;
    const round = (x: number) => Math.round(x * 10_000) / 10_000;

    const probes = (probe_row_ids ?? []).map((id) => {
      const idx = scored.findIndex((s) => s.row.id === id);
      if (idx >= 0) {
        const { row, score, rank_score, fit, signals } = scored[idx];
        return {
          id,
          firm_name: row.firm_name ?? row.name ?? null,
          rank: idx + 1,
          fit_score: fit?.score ?? null,
          verdict: fit?.verdict ?? "not graded",
          reason: fit?.reason ?? null,
          concern: fit?.concern ?? null,
          pass_spread: fit?.spread ?? null,
          cosine: round(score),
          rank_score: Math.round(rank_score * 100) / 100,
          round_fit: round(scored[idx].round_fit),
          round_fit_rank: scored[idx].round_fit_rank,
          signals,
        };
      }
      const why = outcome.excluded.get(id);
      return { id, rank: null, excluded: why ?? "row_not_found" };
    });

    return json({
      query: {
        mode: outcome.mode,
        pitch_length: pitch.length,
        embedding_model: outcome.queryEmbed.model,
        embedding_dim: outcome.queryEmbed.dim,
        embedded_text: outcome.queryText,
      },
      extracted: outcome.extracted,
      extract_error: outcome.extractError,
      user_filters: outcome.filters,
      startup_profile: outcome.profile,
      stats: outcome.stats,
      excluded_by_reason: outcome.exclusionCounts,
      reranked: outcome.reranked,
      rerank_errors: outcome.rerankErrors.length > 0 ? outcome.rerankErrors : undefined,
      verdict_counts: scored.reduce<Record<string, number>>((acc, s) => {
        if (s.fit) acc[s.fit.verdict] = (acc[s.fit.verdict] ?? 0) + 1;
        return acc;
      }, {}),
      probes: probe_row_ids ? probes : undefined,
      results: scored.slice(0, limit ?? 10).map(({ row, score, rank_score, bm25, signals, fit }, i) => ({
        rank: i + 1,
        fit_score: fit?.score ?? null,
        verdict: fit?.verdict ?? "not graded",
        reason: fit?.reason ?? null,
        concern: fit?.concern ?? null,
        // Gap between the grading passes; 25+ means they disagreed.
        pass_spread: fit?.spread ?? null,
        cosine: round(score),
        keyword: Math.round(bm25 * 10) / 10,
        rank_score: Math.round(rank_score * 100) / 100,
        signals,
        ...compact(row),
        thesis_points: arr(row.thesis_points).slice(0, 8),
        portfolio_preview: arr(row.portfolio_companies)
          .slice(0, 8)
          .map((c) => (filled(c.description) ? `${c.name} — ${clip(c.description, 120)}` : c.name)),
      })),
    });
  },
);

server.registerTool(
  "list_match_runs",
  {
    title: "List saved match runs",
    description:
      "Matches previously run in the app's Match page, newest first: title, mode, filters, stats " +
      "and the top results that were shown. Use get_match_run for the full pitch and extracted query.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
    },
    annotations: READ_ONLY,
  },
  async ({ limit }) => {
    const snap = await getAdminDb()
      .collection(paths.matchRuns(PID))
      .orderBy("createdAt", "desc")
      .limit(limit ?? 10)
      .get();
    return json(
      snap.docs.map((d) => {
        const r = d.data();
        return {
          id: d.id,
          created_at: r.createdAt,
          title: r.title,
          mode: r.mode,
          pitch_length: r.pitch_length,
          effective_filters: r.effective_filters,
          stats: r.stats,
          top_results: arr(r.results as { rowId: string; score: number; firm_name?: string; name?: string }[])
            .slice(0, 10)
            .map((x) => ({ row_id: x.rowId, score: x.score, name: x.firm_name ?? x.name ?? null })),
        };
      }),
    );
  },
);

server.registerTool(
  "get_match_run",
  {
    title: "Get one saved match run",
    description:
      "Full saved match run by id: the original pitch, the query extracted from it, filters, stats " +
      "and all stored results. Feed the pitch back into `match` to reproduce or compare.",
    inputSchema: { id: z.string() },
    annotations: READ_ONLY,
  },
  async ({ id }) => {
    const snap = await getAdminDb().doc(paths.matchRun(PID, id)).get();
    if (!snap.exists) return fail(`No match run with id "${id}".`);
    const run = snap.data() as Record<string, unknown>;
    delete run.ownerUid;
    delete run.ownerEmail;
    return json({ ...run, id: snap.id });
  },
);

await server.connect(new StdioServerTransport());
console.error("[vc-tower-mcp] ready");
