import { z } from "zod";

// Enums mirror the canonical values in scripts/build_masterlist.py.
// Kept permissive (strings + known enums) so the UI doesn't break when
// the Python pipeline adds new values — orchestrator validates later.

export const InvestorType = z.enum([
  "vc_firm", "cvc", "family_office", "pe_firm", "sovereign_fund",
  "angel", "angel_group", "syndicate",
  "accelerator", "incubator", "studio",
  "solo_gp", "rolling_fund", "scout_fund",
  "contact", "unknown",
]);
export type InvestorType = z.infer<typeof InvestorType>;

export const CanonicalStage = z.enum([
  "pre_seed", "seed", "seed_plus",
  "series_a", "series_b", "series_c", "series_d", "series_e_plus",
  "growth", "bridge",
]);
export type CanonicalStage = z.infer<typeof CanonicalStage>;

export const MissingField = z.enum([
  "stages", "sectors", "check_range", "thesis", "any_contact", "geo",
]);
export type MissingField = z.infer<typeof MissingField>;

// Enrichment phases.
// Phase 1: basic info via firecrawl_website + web_search. Fired automatically
// by the batch Play button against every row that hasn't been tried.
// Phase 2: deep enrichment via linkedin_*, grok_x_lookup, vcsheet_lookup.
// Fired per-row from the drawer's "Deep enrich" button once Phase 1 results
// look worth deepening.
export const ScrapePhase = z.enum(["phase_1", "phase_2"]);
export type ScrapePhase = z.infer<typeof ScrapePhase>;

export const Phase1Status = z.enum([
  "running",
  "complete",
  "partial",
  "dead_site",
  "error_only",
]);
export type Phase1Status = z.infer<typeof Phase1Status>;

export const Phase2Status = z.enum([
  "not_started",
  "running",
  "complete",
  "partial",
  "error_only",
  "skipped",
]);
export type Phase2Status = z.infer<typeof Phase2Status>;

// Row = one investor. Schema matches the masterlist.db investors table.
export const Row = z.object({
  id: z.string(), // string-form of the SQLite integer id
  source: z.string(),
  source_row: z.number().nullable(),

  // True if this row was created or enriched by the vcsheet bulk import
  // (web/scripts/import-vcsheet.mjs). Independent of `source` (which tracks
  // the original CSV ingest origin) so we don't lose provenance when merging
  // vcsheet data into a row that came from another source.
  from_vcsheet: z.boolean().default(false),

  investor_type: InvestorType.default("unknown"),
  kind_raw: z.string().nullable().default(null),

  // Identity
  name: z.string().nullable(),
  person_first: z.string().nullable().default(null),
  person_last: z.string().nullable().default(null),
  firm_name: z.string().nullable(),

  // Contact
  email: z.string().nullable(),
  linkedin: z.string().nullable(),
  website: z.string().nullable(),
  twitter: z.string().nullable(),

  // Firm logo URL — populated by the extractor from LinkedIn company payloads
  // (logo_url / company_logo) or OG image tags on the firm site. The drawer
  // prefers this over the Google favicon fallback when present.
  logo_url: z.string().nullable().default(null),

  // Geography
  hq_address: z.string().nullable(),
  hq_country: z.string().nullable(),           // ISO-2
  countries_invest: z.array(z.string()).default([]),

  // Sectors
  sectors_l1: z.array(z.string()).default([]),
  sectors_l2: z.array(z.string()).default([]),
  sectors_raw: z.string().nullable(),

  // Stages
  stages: z.array(CanonicalStage).default([]),
  stages_openvc: z.array(z.string()).default([]),
  stages_raw: z.string().nullable(),

  // Check size
  check_min_usd: z.number().nullable(),
  check_max_usd: z.number().nullable(),
  check_bands: z.array(z.string()).default([]),
  check_raw: z.string().nullable(),

  // Text
  num_investments_band: z.string().nullable().default(null),
  thesis: z.string().nullable(),
  notes: z.string().nullable(),

  // Operator-only star toggle. Set from the drawer header so users can flag
  // rows worth revisiting; not touched by the orchestrator.
  favorite: z.boolean().default(false),

  // Rich narrative extracted by Phase 1. `background` is a 2-4 paragraph
  // prose description of the investor (who they are, what they believe,
  // tone of voice). `thesis_points` are atomic beliefs/preferences pulled
  // from the same source — each element is one short statement that
  // embeddings can anchor on (e.g. "backs ex-operators", "avoids
  // marketplaces", "leads pre-seed rounds"). Together with sectors and
  // portfolio they feed the semantic match pipeline.
  background: z.string().nullable().default(null),
  thesis_points: z.array(z.string()).default([]),

  // X/Twitter signal derived from grok_x_lookup. voice_summary is Grok's
  // 2-3 sentence read on how this investor thinks/values, inferred from
  // recent posts. recent_posts is the raw list Grok pulled (newest first).
  x_voice_summary: z.string().nullable().default(null),
  x_recent_posts: z
    .array(
      z.object({
        date: z.string(),
        text: z.string(),
      }),
    )
    .default([]),

  // People associated with the firm (managing partners, GPs, principals, ...).
  // Populated by the extractor from team/about pages. Empty for person-type rows
  // (angel / solo_gp / scout_fund / contact), where person_first/last apply instead.
  // x_* fields are populated on demand via the drawer's per-partner X lookup
  // button, NOT by the orchestrator — they're manual enrichment per person.
  partners: z
    .array(
      z.object({
        name: z.string(),
        title: z.string().nullable().optional(),
        linkedin_url: z.string().nullable().optional(),
        photo_url: z.string().nullable().optional(),
        x_handle: z.string().nullable().optional(),
        x_voice_summary: z.string().nullable().optional(),
        x_recent_posts: z
          .array(z.object({ date: z.string(), text: z.string() }))
          .nullable()
          .optional(),
      }),
    )
    .default([]),

  // Structured projection of the most recent linkedin_profile scrape. Populated
  // deterministically by the linkedin_profile step (no LLM); the same scrape
  // also feeds background / hq_address / hq_country / logo_url through the
  // normal merge layer. This field exists so the UI can surface raw LinkedIn
  // signal (headline, full position history, skills, education) that the
  // standard extractable fields can't represent — useful for human review and
  // for matching a startup pitch against an investor's operator history.
  linkedin_profile_data: z
    .object({
      headline: z.string().nullable(),
      geo_location: z.string().nullable(),
      current_company_name: z.string().nullable(),
      current_company_description: z.string().nullable(),
      current_company_linkedin: z.string().nullable(),
      positions: z.array(
        z.object({
          title: z.string(),
          company_name: z.string().nullable(),
          description: z.string().nullable(),
          start_year: z.number().nullable(),
          end_year: z.number().nullable(),
          is_current: z.boolean(),
        }),
      ),
      skills: z.array(z.string()),
      educations: z.array(
        z.object({
          school: z.string(),
          degree: z.string().nullable(),
          field: z.string().nullable(),
          end_year: z.number().nullable(),
        }),
      ),
      followers: z.number().nullable(),
      fetched_at: z.string(),
    })
    .nullable()
    .default(null),

  // Portfolio companies harvested from /portfolio, /companies, /investments pages.
  // `fund` groups them (Fund I / Fund II / "Seed" / "Growth" / null if ungrouped).
  // `description` is a ≤1-sentence summary of what the company does, pulled from
  // the same portfolio page when available. It feeds the semantic match pipeline
  // so "startup pitch X → find investors who backed similar companies" works off
  // richer text than company names alone.
  portfolio_companies: z
    .array(
      z.object({
        name: z.string(),
        url: z.string().nullable().optional(),
        fund: z.string().nullable().optional(),
        logo_url: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
      }),
    )
    .default([]),

  // Meta
  linked_firm_id: z.number().nullable().default(null),
  completeness_score: z.number().default(0),
  // Informational depth (0..100), distinct from completeness. See
  // computeRichnessScore() in missing-fields.ts. Defaulted to 0 so rows
  // imported before this field existed render an empty bar.
  richness_score: z.number().default(0),
  missing_fields: z.array(MissingField).default([]),
  quality_flags: z.array(z.string()).default([]),

  // LEGACY location of the vector — new embeddings live in the separate
  // row_vectors collection (see RowVector below) so row docs stay small for
  // the dashboard's live subscription. This field is nulled when a row is
  // re-embedded; the three metadata fields next to it are still maintained.
  //
  // Dense embedding for semantic match against startup pitches. Computed
  // after Phase 1 reaches a terminal state (complete/partial) from a
  // concatenation of background + thesis_points + sectors + stages +
  // portfolio digest. `embedding_text_hash` is sha256(input_text) so a
  // later re-scrape that changes the narrative triggers a re-embed.
  // `embedding_model` records which model produced the vector; if it
  // changes via env, stale embeddings are skipped until re-computed.
  embedding: z.array(z.number()).nullable().default(null),
  embedding_text_hash: z.string().nullable().default(null),
  embedding_model: z.string().nullable().default(null),
  embedding_updated_at: z.string().nullable().default(null),

  // Enrichment-side audit (filled by orchestrator, not by ingest)
  last_enriched_at: z.string().nullable().default(null),
  total_steps: z.number().default(0),
  tool_budget_cents_used: z.number().default(0),

  // Snapshot of the enriched-field values captured by /api/step/reset just
  // before it clears them, so a redo doesn't permanently destroy prior data.
  // Single rollback slot — overwritten on each reset. Keys mirror the field
  // names being cleared; `snapshot_at` is the ISO timestamp of the reset.
  // Schema-loose (z.unknown) so future additions to the clear list don't
  // require a migration.
  previous_scrape: z.record(z.string(), z.unknown()).nullable().default(null),

  // Per-phase accounting. Phase 1 is always tried first (batch Play) with its
  // own budget. Phase 2 is opt-in per row (drawer "Deep enrich") and tracks
  // its own spend separately so the UI can show how much was spent where
  // and the rules layer can gate phase-scoped tool catalogs independently.
  // null/"not_started" until the phase has actually fired at least one step.
  phase_1_status: Phase1Status.nullable().default(null),
  phase_2_status: Phase2Status.default("not_started"),
  phase_1_budget_cents_used: z.number().default(0),
  phase_2_budget_cents_used: z.number().default(0),
  // Per-row budget cap override. Set by /api/step/boost-budget when the
  // operator decides a specific row deserves more than STEP_BUDGET_CENTS_PHASE_*
  // (e.g. a Phase 1 firm whose info is buried 2 subpages deep). When non-null,
  // runOneStep + finishStepAndMergeRow use this value as the cap instead of
  // the env default. Cleared on /api/step/reset.
  phase_1_budget_cents_override: z.number().nullable().default(null),
  phase_2_budget_cents_override: z.number().nullable().default(null),
  phase_1_completed_at: z.string().nullable().default(null),
  phase_2_started_at: z.string().nullable().default(null),
  phase_2_completed_at: z.string().nullable().default(null),

  // Dead-letter tracking. Each "batch" is one full play-scrape cycle on a
  // row (the client loops runOneStep until terminal). batch_attempts is the
  // cumulative count. zero_progress_streak counts consecutive batches where
  // no field was merged — resets to 0 on any merge. When it crosses
  // DEAD_LETTER_STREAK, scrape_status becomes "dead_letter" and the row is
  // skipped by the candidate pool. last_batch_attempt_at is the ISO timestamp
  // of the most recent bumpBatchAttempt write.
  batch_attempts: z.number().default(0),
  zero_progress_streak: z.number().default(0),
  last_batch_attempt_at: z.string().nullable().default(null),
  // Row-level classifier derived from step history. Refreshed after every
  // step by step-runner. "complete": no missing_fields. "partial": some
  // fields filled, more to go. "dead_site": at least 2 steps ran and zero
  // fields were ever extractable (usually JS-rendered/blocked sites).
  // "error_only": every step errored. "stuck_at_cap": total_steps hit
  // STEP_MAX_PER_ROW with missing fields still unfilled — needs operator
  // intervention (reset, bump cap, or manually mark dead). "exhausted":
  // VCSheet (the last-resort structured source for stages) has been
  // consulted and fields are still missing; treated as terminal — don't
  // retry. "dead_letter": zero_progress_streak >= DEAD_LETTER_STREAK — the
  // candidate pool filters these out so repeat-empty profiles stop eating
  // credits. null: untouched.
  scrape_status: z
    .enum([
      "complete",
      "partial",
      "dead_site",
      "error_only",
      "stuck_at_cap",
      "exhausted",
      "dead_letter",
    ])
    .nullable()
    .default(null),
  // Short 1–3 word label that accompanies scrape_status in the UI — used to
  // surface the specific root cause for error/dead-site rows (e.g. "DNS error",
  // "proxy error", "empty pages") without forcing the user to open step logs.
  scrape_status_reason: z.string().nullable().default(null),
});
export type Row = z.infer<typeof Row>;

// Each Step doc = one orchestrator decision + its tool call + extraction delta.
// Written into /projects/{pid}/rows/{rowId}/steps/{stepId} in sequence.
export const StepStatus = z.enum(["running", "done", "error", "skipped"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const Step = z.object({
  id: z.string(),
  row_id: z.string(),
  project_id: z.string(),
  idx: z.number(),                 // 0, 1, 2, ... per row
  started_at: z.string(),           // ISO
  finished_at: z.string().nullable().default(null),
  // Phase breakdown in milliseconds. Populated by runOneStep; nulls where the
  // phase didn't run (e.g. tool_ms/extract_ms null on stop path, extract_ms
  // null when the tool itself errored).
  timings: z
    .object({
      decide_ms: z.number().nullable().default(null),
      tool_ms: z.number().nullable().default(null),
      extract_ms: z.number().nullable().default(null),
      total_ms: z.number().nullable().default(null),
    })
    .partial()
    .default({}),
  status: StepStatus.default("running"),

  // Decision layer
  decision_model: z.string(),       // e.g. "qwen3.5-plus"
  decision_reasoning: z.string().nullable().default(null),
  chosen_tool: z.string().nullable().default(null),
  chosen_tool_args: z.record(z.string(), z.unknown()).default({}),

  // Tool invocation
  tool_input: z.record(z.string(), z.unknown()).default({}),
  tool_raw_output: z.unknown().nullable().default(null),
  tool_cost_cents: z.number().default(0),

  // Extraction delta
  extracted_fields: z.record(z.string(), z.unknown()).default({}),
  confidence: z.record(z.string(), z.number()).default({}),

  // Per-field reason a proposed extraction was NOT merged into the row.
  // Written by finishStepAndMergeRow. Values include: "confidence_floor",
  // "null_value", "unsourced_overwrite", "anti_truncation",
  // "partners_title_only_upgrade", "budget".
  merge_skip_reasons: z.record(z.string(), z.string()).default({}),

  error_message: z.string().nullable().default(null),

  // Classified error kind from the tool layer (ToolErrorKind plus "invented_url").
  // Lets the UI filter dead_host vs rate_limit vs invented_url without
  // string-sniffing error_message, and lets the orchestrator surface the kind
  // to the next decide() call so it pivots tools instead of retrying.
  error_kind: z.string().nullable().default(null),

  // Free-form structured error context, additive so new kinds don't need
  // a schema migration. Current shapes:
  //   dead_host:    { host: string }
  //   invented_url: { tried_host, allowed_hosts: string[] }
  error_detail: z.record(z.string(), z.unknown()).nullable().default(null),
});
export type Step = z.infer<typeof Step>;

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  created_at: z.string(),
  row_count: z.number().default(0),
});
export type Project = z.infer<typeof Project>;

// One activity card in the dashboard's Activity tab. Each scrape *batch*
// (Play 3 → 3 cards; drawer Deep Enrich → 1 card; harness run → N cards)
// writes one ScrapeActivity doc on start and updates it as steps progress.
// Distinct from Step: a Step is one tool call; a ScrapeActivity is the
// surrounding session that grouped those steps together.
export const ActivityStatus = z.enum([
  "running",
  "done",
  "skipped",
  "error",
  "paused",
  "stopped",
  "cap",
]);
export type ActivityStatus = z.infer<typeof ActivityStatus>;

export const ActivitySource = z.enum([
  "play",
  "drawer",
  "harness",
  "batch",
  "manual",
]);
export type ActivitySource = z.infer<typeof ActivitySource>;

// One saved /api/match run. Persisted at the end of a successful POST so the
// user can revisit past matches. We store the input, the extracted query (deck
// mode), effective filters, stats, and a tiny per-result snapshot of the row
// (firm_name + logo_url) alongside rowId+score. The snapshot lets the history
// list render instantly without N row fetches; the live row is re-hydrated
// when the user clicks in.
export const MatchRunResult = z.object({
  rowId: z.string(),
  score: z.number(),
  // Reranker grade (0..100) and its one-line reason, when the run was graded.
  fit_score: z.number().nullable().default(null),
  fit_reason: z.string().nullable().default(null),
  firm_name: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  logo_url: z.string().nullable().default(null),
  // --- Shortlist detail (absent on runs saved before the shortlist view) ---
  rank: z.number().nullable().default(null),
  verdict: z.string().nullable().default(null),
  concern: z.string().nullable().default(null),
  // The individual grading passes (pass A, pass B). Empty when the run that
  // produced this result did not record them.
  pass_scores: z.array(z.number()).default([]),
  // "derived" = rebuilt from mean and spread (an imported run kept only
  // those), so which pass was A and which was B is not known.
  pass_scores_source: z.enum(["recorded", "derived"]).nullable().default(null),
  pass_spread: z.number().nullable().default(null),
  // Mean of the passes before the check-size cap lowered it, when it did.
  capped_from: z.number().nullable().default(null),
  // Portfolio companies the grader named in its reason, checked against the
  // firm's stored portfolio.
  cited_portfolio: z
    .array(z.object({ name: z.string(), description: z.string().nullable().default(null) }))
    .default([]),
  flags: z.array(z.string()).default([]),
  graded_at: z.string().nullable().default(null),
  // Grade before the most recent re-grade from the shortlist table.
  prev_fit_score: z.number().nullable().default(null),
  // Snapshot of the row at grading time (the table prefers live values).
  website: z.string().nullable().default(null),
  investor_type: z.string().nullable().default(null),
  stages: z.array(z.string()).default([]),
  check_min_usd: z.number().nullable().default(null),
  check_max_usd: z.number().nullable().default(null),
  // Comparable companies (from the pitch or the caller) found in the firm's
  // stored portfolio, and the reasons the firm was sent to the grader.
  comparables_held: z.array(z.string()).default([]),
  lanes: z.array(z.string()).default([]),
  // Averaged runs only: the firm's grade in each match run that graded it
  // (fit_score is their mean). Empty on ordinary runs.
  run_scores: z.array(z.number()).default([]),
});
export type MatchRunResult = z.infer<typeof MatchRunResult>;

export const MatchRunDeckQuery = z.object({
  stage: z.string().nullable(),
  ask_usd: z.number().nullable(),
  ask_min_usd: z.number().nullable().default(null),
  comparables: z.array(z.string()).default([]),
  hq_country: z.string().nullable(),
  geo_target: z.array(z.string()).default([]),
  sectors_l1: z.array(z.string()).default([]),
  sectors_l2: z.array(z.string()).default([]),
  product_summary: z.string(),
  team_summary: z.string().nullable(),
  traction_summary: z.string().nullable(),
  startup_theses: z.array(z.string()).default([]),
  ideal_investor: z.string().nullable().default(null),
});
export type MatchRunDeckQuery = z.infer<typeof MatchRunDeckQuery>;

export const MatchRunFilters = z.object({
  stages: z.array(z.string()).optional(),
  hq_country: z.string().optional(),
  investor_type: z.string().optional(),
  check_min_usd: z.number().optional(),
  check_max_usd: z.number().optional(),
});
export type MatchRunFilters = z.infer<typeof MatchRunFilters>;

export const MatchRunMark = z.object({
  status: z.enum(["reviewed", "excluded", "keep"]).nullable().default(null),
  note: z.string().default(""),
  updatedAt: z.string(),
});
export type MatchRunMark = z.infer<typeof MatchRunMark>;

export const MatchRun = z.object({
  id: z.string(),
  ownerUid: z.string(),
  ownerEmail: z.string().nullable().default(null),
  createdAt: z.string(),                              // ISO
  pitch: z.string(),                                  // full input — keeps the run reproducible
  pitch_length: z.number(),
  mode: z.enum(["fast", "deck"]),
  embedding_model: z.string(),
  embedding_dim: z.number(),
  query_text_length: z.number(),
  extracted: MatchRunDeckQuery.nullable().default(null),
  extract_error: z.string().nullable().default(null),
  user_filters: MatchRunFilters.default({}),
  effective_filters: MatchRunFilters.default({}),
  results: z.array(MatchRunResult).default([]),
  stats: z.object({
    rows_scanned: z.number(),
    rows_scored: z.number(),
    rows_missing_embedding: z.number(),
    rows_wrong_model: z.number(),
    rows_filtered: z.number(),
  }),
  // Short human-readable label for the history list. Defaults to the first
  // line of the pitch (truncated) — the UI may render this in lieu of the
  // full body.
  title: z.string(),
  // How many rows the reranker was asked to grade (0 = similarity only).
  rerank_top: z.number().default(0),
  result_count: z.number().default(0),
  graded_count: z.number().default(0),
  excluded_by_reason: z.record(z.string(), z.number()).default({}),
  // Where the run came from when it was not produced by /api/match.
  imported_from: z.string().nullable().default(null),
  // The user's review marks, keyed by row id. Kept apart from `results` so
  // one mark can be written without rewriting the whole list.
  // Comparable companies the run looked for in stored portfolios, beyond
  // the ones the pitch names (see lib/match/portfolio-evidence.ts).
  comparables: z.array(z.string()).default([]),
  marks: z.record(z.string(), MatchRunMark).default({}),
  // Set when the run is the average of several match runs on the same data:
  // how many runs were folded in, and how many of them must have graded a
  // firm for its mean grade to put it on the shortlist.
  averaged_runs: z.number().nullable().default(null),
  shortlist_min_runs: z.number().nullable().default(null),
});
export type MatchRun = z.infer<typeof MatchRun>;

export const ScrapeActivity = z.object({
  id: z.string(),
  rowId: z.string(),
  rowName: z.string(),
  source: ActivitySource.default("manual"),
  triggeredBy: z.string().nullable().default(null),
  status: ActivityStatus.default("running"),
  step: z.number().default(0),
  total: z.number().default(12),
  detail: z.string().nullable().default(null),
  phase: ScrapePhase.default("phase_1"),
  startedAt: z.string(),     // ISO; primary order key
  updatedAt: z.string(),     // ISO; bumped on every step update
});
export type ScrapeActivity = z.infer<typeof ScrapeActivity>;

// Firestore path helpers
export const paths = {
  project: (pid: string) => `projects/${pid}`,
  rows: (pid: string) => `projects/${pid}/rows`,
  row: (pid: string, rowId: string) => `projects/${pid}/rows/${rowId}`,
  steps: (pid: string, rowId: string) => `projects/${pid}/rows/${rowId}/steps`,
  step: (pid: string, rowId: string, stepId: string) =>
    `projects/${pid}/rows/${rowId}/steps/${stepId}`,
  // Global "paused" flag. Single doc so it's cheap to read from every
  // runOneStep invocation and cheap to subscribe to from the dashboard.
  systemState: (pid: string) => `projects/${pid}/system/state`,
  // Activity feed surfaced in the dashboard's Activity tab. One doc per
  // scrape batch (not per step) — see ScrapeActivity for shape.
  scrapeActivities: (pid: string) => `projects/${pid}/scrape_activity`,
  scrapeActivity: (pid: string, id: string) =>
    `projects/${pid}/scrape_activity/${id}`,
  // One doc per embedded row, same id as the row. Holds the dense vector
  // the matcher scans; kept out of the row doc because the dashboard
  // subscribes to every row and a vector is several KB.
  rowVectors: (pid: string) => `projects/${pid}/row_vectors`,
  rowVector: (pid: string, rowId: string) => `projects/${pid}/row_vectors/${rowId}`,
  // Saved /api/match runs. One doc per POST that produced results; the user
  // can browse past runs from the Match page's history panel.
  matchRuns: (pid: string) => `projects/${pid}/match_runs`,
  matchRun: (pid: string, id: string) => `projects/${pid}/match_runs/${id}`,
  // Unique-by-domain index used when the orchestrator discovers a firm
  // homepage from a person's web_search hits (e.g. an angel turns out to
  // run plowvc.com). The doc ID is the normalized apex domain; the
  // contents point to the firm row that was created. linkOrCreateDiscoveredFirm
  // reads/writes both in a single transaction so concurrent discoveries on
  // the same domain dedup to one row.
  firmsByDomain: (pid: string) => `projects/${pid}/firms_by_domain`,
  firmByDomain: (pid: string, domain: string) =>
    `projects/${pid}/firms_by_domain/${domain}`,
  // Per-project counter docs. Currently only "discovered_firms" — the next
  // numeric row ID to allocate for an orchestrator-spawned firm row. Lives
  // outside the source-driven ID space (starts at 10_000_000) so it can
  // never collide with rows ingested from the masterlist SQLite.
  counter: (pid: string, name: string) => `projects/${pid}/counters/${name}`,
} as const;

// Contents of projects/{pid}/system/state. When paused=true, runOneStep
// short-circuits with PreCheckError("system_paused") so /api/step returns
// 409 and the client stops all in-flight scrapes. Operator un-pauses via
// /api/system/unpause once credits are topped up.
export type SystemState = {
  paused: boolean;
  paused_at: string | null;     // ISO; when the switch flipped
  paused_reason: string | null; // short human-readable string, e.g. "apify 402: insufficient credit"
  paused_tool: string | null;   // which tool tripped it
  paused_kind: string | null;   // error_kind that tripped it: "credit" | "auth"
};

// Contents of projects/{pid}/row_vectors/{rowId}. `model` is the tag from
// embedModelTag() (model name + dimension); `text_hash` must equal the
// row's embedding_text_hash for the vector to count as current.
export type RowVector = {
  vector: number[];
  model: string;
  dim: number;
  text_hash: string;
  updated_at: string;
};

export const DEFAULT_PROJECT_ID = "default";
