// Server-only env access. Throws eagerly with a clear error if a required
// variable is missing — prevents silent `undefined` reaching a tool adapter.

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function optionalInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be an integer, got: ${v}`);
  return n;
}

export const env = {
  // Google Gemini (orchestrator + extractor) via OpenAI compatibility endpoint.
  // Used through the `openai` SDK with baseURL pointed at Google's compat layer.
  get GEMINI_API_KEY() { return required("GEMINI_API_KEY"); },
  get GEMINI_BASE_URL() {
    return optional("GEMINI_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai/");
  },
  get GEMINI_MODEL() { return optional("GEMINI_MODEL", "gemini-3-flash-preview"); },
  // Split roles so decide and extract can be tuned independently.
  // DECIDE_MODEL: orchestrator reasoning. Default is xAI Grok 4.1 Fast with
  // reasoning — same provider as the extractor, strong tool-calling, and
  // noticeably better at the "pick the next useful subpage" judgment call
  // than non-reasoning. Override to a Gemini model via env if preferred.
  // EXTRACT_MODEL: the hot path on every scrape step — non-reasoning Grok
  // for cheaper output tokens and faster TTFT.
  get DECIDE_MODEL() { return optional("DECIDE_MODEL", "grok-4-1-fast-reasoning"); },
  get EXTRACT_MODEL() { return optional("EXTRACT_MODEL", "grok-4-1-fast-non-reasoning"); },

  // Decide provider endpoint. By default we route decide to xAI (same key as
  // EXTRACT). If DECIDE_MODEL is set to a gemini-* model, override both
  // DECIDE_BASE_URL and DECIDE_API_KEY to point at Gemini. Explicit env pair
  // keeps the switch trivial without magic model-name sniffing.
  get DECIDE_BASE_URL() { return optional("DECIDE_BASE_URL", this.XAI_BASE_URL); },
  get DECIDE_API_KEY() { return optional("DECIDE_API_KEY", this.XAI_API_KEY); },
  // Embedding model used to vectorize investor narratives for the /api/match
  // pipeline. Accessed via the Gemini OpenAI-compat endpoint so it shares
  // GEMINI_API_KEY. gemini-embedding-001 is the current GA model (3072-dim
  // by default; task-type tunable). We deliberately avoid text-embedding-004
  // — it was deprecated on 2026-01-14 and now returns errors silently in
  // finalizeRow's embed path, leaving rows with embedding: null.
  get EMBEDDING_MODEL() { return optional("EMBEDDING_MODEL", "gemini-embedding-001"); },
  // Output dimension requested from the embedding model. gemini-embedding-001
  // is Matryoshka-trained, so 768 keeps nearly all of the 3072-dim quality at
  // a quarter of the storage and scan cost (and fits Firestore's 2048-dim
  // vector-index limit if we move to findNearest later).
  get EMBEDDING_DIM() { return optionalInt("EMBEDDING_DIM", 768); },
  // Model for the match reranker (grades the top candidates and explains
  // each fit). Same xAI endpoint/key as the extractor.
  get RERANK_MODEL() { return optional("RERANK_MODEL", this.EXTRACT_MODEL); },

  // Firecrawl
  get FIRECRAWL_API_KEY() { return required("FIRECRAWL_API_KEY"); },

  // Apify LinkedIn actors
  get APIFY_TOKEN() { return required("APIFY_TOKEN"); },
  get APIFY_LINKEDIN_PROFILE_ACTOR() {
    return optional("APIFY_LINKEDIN_PROFILE_ACTOR", "supreme_coder/linkedin-profile-scraper");
  },
  get APIFY_LINKEDIN_COMPANY_ACTOR() {
    return optional("APIFY_LINKEDIN_COMPANY_ACTOR", "data-slayer/linkedin-company-scraper");
  },
  // Used by the GCO "stage 2 dive" search flow. Defaults to Apify's first-party
  // Google search actor, which is stable, well-documented, and lets us search
  // LinkedIn with `site:linkedin.com/in/ "Name" "Org"` without LinkedIn auth.
  // Override with a dedicated LinkedIn people-search actor if you have one.
  get APIFY_GOOGLE_SEARCH_ACTOR() {
    return optional("APIFY_GOOGLE_SEARCH_ACTOR", "apify/google-search-scraper");
  },

  // xAI Grok
  get XAI_API_KEY() { return required("XAI_API_KEY"); },
  get XAI_BASE_URL() { return optional("XAI_BASE_URL", "https://api.x.ai/v1"); },
  get XAI_MODEL() { return optional("XAI_MODEL", "grok-4-1-fast"); },
  // Kill switch for the grok_x_lookup tool. Each call costs ~1-5¢ in x_search
  // credits; set GROK_X_LOOKUP_ENABLED=false to drop it from the orchestrator
  // catalog entirely (no effect on existing step data).
  get GROK_X_LOOKUP_ENABLED() {
    return optional("GROK_X_LOOKUP_ENABLED", "true") === "true";
  },

  // Budget caps (per row)
  get STEP_MAX_PER_ROW() { return optionalInt("STEP_MAX_PER_ROW", 7); },
  get STEP_BUDGET_CENTS_PER_ROW() { return optionalInt("STEP_BUDGET_CENTS_PER_ROW", 16); },
  // Per-phase caps. Phase 1 should cover 3-4 firecrawl_website calls (1¢ each)
  // plus a free web_search. 4¢ gives us landing + /about + /team + one more
  // subpage with slack — matches the "every useful page is adjacent to the
  // homepage" pattern most VC sites follow. Phase 2 needs ~5¢ Grok + ~3¢
  // LinkedIn + ~1¢ VCSheet so 12¢ covers the full deep pass with a little
  // slack. Both are enforced independently and their sum is bounded by
  // STEP_BUDGET_CENTS_PER_ROW above.
  get STEP_BUDGET_CENTS_PHASE_1() { return optionalInt("STEP_BUDGET_CENTS_PHASE_1", 4); },
  get STEP_BUDGET_CENTS_PHASE_2() { return optionalInt("STEP_BUDGET_CENTS_PHASE_2", 12); },
  // Dead-letter threshold. Rows whose `zero_progress_streak` reaches this
  // count are classified as dead_letter and dropped from the play-scrape
  // candidate pool. Reset by any successful field merge. Kept low by default
  // so truly broken profiles stop burning credits after a single retry cycle.
  get DEAD_LETTER_STREAK() { return optionalInt("DEAD_LETTER_STREAK", 3); },

  // Dev-only harness auth. When set + NODE_ENV !== production, /api/step/harness
  // accepts x-dev-key headers matching this value. Leave blank to disable the
  // harness entirely, even in dev.
  get HARNESS_DEV_KEY() { return optional("HARNESS_DEV_KEY", ""); },
};
