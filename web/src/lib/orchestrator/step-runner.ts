import {
  pickPortfolioLink,
  portfolioLinkRank,
  probePortfolioUrl,
} from "@/lib/orchestrator/portfolio-link";
import { PORTFOLIO_DESCRIBED_ENOUGH } from "@/lib/orchestrator/decide-rules";
import type { Firestore } from "firebase-admin/firestore";
import { env } from "@/lib/env";
import {
  computePhase1Status,
  computePhase2Status,
  computeScrapeStatus,
} from "@/lib/firestore/missing-fields";
import {
  DEFAULT_PROJECT_ID,
  paths,
  type Row,
  type ScrapePhase,
  type Step,
} from "@/lib/firestore/schema";
import { toolPhase } from "@/lib/orchestrator/tool-phases";
import {
  buildEmbeddingText,
  embedModelTag,
  embedText,
  storeRowVector,
  hashEmbeddingText,
  isEmbeddable,
} from "@/lib/embed";
import {
  BudgetExceededError,
  createRunningStep,
  failStep,
  finishStepAndMergeRow,
  writeStopStep,
  type StepTimings,
} from "@/lib/firestore/step-writer";
import { getSystemState, pauseSystem } from "@/lib/firestore/system-pause";
import { scrapeWebsite } from "@/lib/tools/firecrawl";
import { parseHits, searchWeb } from "@/lib/tools/firecrawl-search";
import { scrapeLinkedInCompany, scrapeLinkedInProfile } from "@/lib/tools/apify-linkedin";
import { grokXLookup } from "@/lib/tools/grok-x-search";
import { lookupOnVcsheet } from "@/lib/tools/vcsheet";
import { PAUSE_ON_KINDS, type ToolResult } from "@/lib/tools/types";
import { extract, type ExtractedDelta } from "./extract";
import { extractLinkedinProfile } from "./extract-linkedin";
import {
  extractDiscoveredFirm,
  extractWebSearchLinkedIn,
} from "./extract-search-hits";
import { linkOrCreateDiscoveredFirm } from "@/lib/firestore/discover-firm";
import { decide } from "./decide";
import { LLMUpstreamError } from "./llm-error";

export { DEFAULT_PROJECT_ID };

const STALE_STEP_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes; maxDuration is 60s so anything older is dead

export type StepOutcomeStatus = "done" | "skipped" | "error" | "stopped";

export type StepOutcome = {
  stepId: string;
  idx: number;
  status: StepOutcomeStatus;
  decision: {
    reasoning: string;
    tool: string | null;
    args: Record<string, unknown>;
    stop_reason: string | null;
  };
  tool_cost_cents: number;
  tool_error: string | null;
  extracted: ExtractedDelta;
  merged_fields: string[];
  skip_reasons: Record<string, string>;
  row_before: Row;
  row_after: Row;
  timings: StepTimings;
};

// Thrown by runOneStep when pre-checks fail — lets callers map to HTTP 409.
export class PreCheckError extends Error {
  constructor(
    public code:
      | "row_not_found"
      | "step_cap"
      | "budget_exhausted"
      | "system_paused"
      | "phase_1_not_ready",
    public detail?: unknown,
  ) {
    super(code);
    this.name = "PreCheckError";
  }
}

export function extractFirecrawlData(raw: unknown): { markdown: string | null; links: string[] } {
  if (!raw || typeof raw !== "object") return { markdown: null, links: [] };
  const data = (raw as { data?: unknown }).data;
  if (!data || typeof data !== "object") {
    // Fallback readers store the page as { status, body } with links inline.
    const body = (raw as { body?: unknown }).body;
    return { markdown: typeof body === "string" ? body : null, links: [] };
  }
  const d = data as { markdown?: unknown; links?: unknown };
  const markdown = typeof d.markdown === "string" ? d.markdown : null;
  const links = Array.isArray(d.links)
    ? d.links.filter((x): x is string => typeof x === "string")
    : [];
  return { markdown, links };
}

// Combine firecrawl's structured `links` array (nav + footer + body) with
// anything found in the rendered markdown, normalize, and drop noise so the
// orchestrator sees a tight list of real subpages worth following.
export function collectDiscoveredLinks(
  markdown: string | null,
  firecrawlLinks: string[],
  selfUrl?: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const norm = (u: string) => {
    const trimmed = u.trim().replace(/[)\].,;]+$/, "");
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      parsed.hash = ""; // /team.html#intro and /team.html collapse to one page
      return parsed.toString().replace(/\/$/, "");
    } catch {
      return null;
    }
  };
  const selfNorm = selfUrl ? norm(selfUrl) : null;
  const push = (u: string) => {
    const n = norm(u);
    if (!n || seen.has(n)) return;
    if (selfNorm && n === selfNorm) return;
    if (/\.(png|jpe?g|gif|svg|webp|ico|pdf|zip|mp4|css|js)(\?|$)/i.test(n)) return;
    seen.add(n);
    out.push(n);
  };
  for (const l of firecrawlLinks) push(l);
  if (markdown) {
    const mdRe = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g;
    const bareRe = /<(https?:\/\/[^\s>]+)>/g;
    let m: RegExpExecArray | null;
    while ((m = mdRe.exec(markdown))) push(m[1]);
    while ((m = bareRe.exec(markdown))) push(m[1]);
  }
  return out;
}

// Extract the lowercased hostname from a URL string, or null if unparseable.
// Used to build the dead-hosts blacklist so sibling subpaths on the same dead
// domain get short-circuited before we call the provider again.
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export async function dispatchTool(
  tool: string,
  args: Record<string, unknown>,
  deadHosts: ReadonlySet<string> = new Set(),
  // Hosts the orchestrator is allowed to hit via firecrawl_website. Built
  // from row.website + every URL in urls_scraped/discovered_links on prior
  // steps. When empty (or on step 0 with no website), firecrawl_website is
  // effectively blocked and the decider must call web_search first.
  allowedHosts: ReadonlySet<string> = new Set(),
  // Phase guard. If provided, reject tools outside this phase — defends
  // against a stale decision or an LLM that slipped a Phase 2 tool into a
  // Phase 1 run (the catalog filter should already block this).
  phase?: ScrapePhase,
  // Read web pages with the free direct reader instead of Firecrawl.
  directReader = false,
): Promise<ToolResult> {
  if (phase) {
    const tp = toolPhase(tool);
    if (tp && tp !== phase) {
      return {
        ok: false,
        cost_cents: 0,
        raw: null,
        error: `tool ${tool} is phase ${tp}, current phase is ${phase}`,
      };
    }
  }
  switch (tool) {
    case "firecrawl_website": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) return { ok: false, cost_cents: 0, raw: null, error: "missing url" };
      const host = hostOf(url);
      if (host && deadHosts.has(host)) {
        // Defense-in-depth: even if the decider ignores dead_hosts in its
        // input, we refuse to re-hit a hostname a prior step proved dead.
        return {
          ok: false,
          cost_cents: 0,
          raw: { code: "DEAD_HOST_BLOCKED", host },
          error: `dead_host blocked: ${host} was unreachable on a prior step`,
          error_kind: "dead_host",
          error_detail: { host },
        };
      }
      // URL-provenance guard: Qwen has been caught guessing domains from a
      // firm's name (e.g. "slowventures.com" / "slow.vc" for Slow Ventures —
      // the real domain is slow.co). Prompt rules alone don't stop it.
      // Require the host to trace back to something the orchestrator has
      // actually seen — row.website, a prior scrape, or a prior
      // discovered_link — otherwise reject before we spend a Firecrawl call.
      // allowedHosts being empty means "no legitimate web target exists yet"
      // (null/linkedin-only website, no web_search run), so firecrawl_website
      // is blocked outright until web_search surfaces candidates.
      if (host && !allowedHosts.has(host)) {
        return {
          ok: false,
          cost_cents: 0,
          raw: { code: "INVENTED_URL_BLOCKED", tried_host: host },
          error:
            `invented_url blocked: host "${host}" was not in row.website, urls_scraped, or any prior discovered_links. ` +
            `Call web_search first to discover a real homepage, then scrape a URL from the returned hits.`,
          error_kind: "invented_url",
          error_detail: { tried_host: host, allowed_hosts: [...allowedHosts] },
        };
      }
      return scrapeWebsite(url, { directOnly: directReader });
    }
    case "web_search": {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return { ok: false, cost_cents: 0, raw: null, error: "missing query" };
      return searchWeb(query);
    }
    case "linkedin_profile": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) return { ok: false, cost_cents: 0, raw: null, error: "missing url" };
      return scrapeLinkedInProfile(url);
    }
    case "linkedin_company": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) return { ok: false, cost_cents: 0, raw: null, error: "missing url" };
      return scrapeLinkedInCompany(url);
    }
    case "grok_x_lookup": {
      const name = typeof args.name === "string" ? args.name : "";
      if (!name) return { ok: false, cost_cents: 0, raw: null, error: "missing name" };
      return grokXLookup({
        name,
        firm: typeof args.firm === "string" ? args.firm : undefined,
        handle: typeof args.handle === "string" ? args.handle : undefined,
      });
    }
    case "vcsheet_lookup": {
      const firmName = typeof args.firm_name === "string" ? args.firm_name : "";
      if (!firmName) return { ok: false, cost_cents: 0, raw: null, error: "missing firm_name" };
      return lookupOnVcsheet(firmName);
    }
    default:
      return { ok: false, cost_cents: 0, raw: null, error: `unknown tool: ${tool}` };
  }
}

// Re-read the row's step collection, classify it, and write scrape_status +
// phase_1_status + phase_2_status back to the row if any changed. Returns
// the freshest row snapshot for use as row_after. Called at every exit path
// of runOneStep so the list UI reflects the latest status as soon as a
// step finishes.
async function finalizeRow(
  db: Firestore,
  projectId: string,
  rowId: string,
): Promise<Row> {
  const stepsSnap = await db
    .collection(paths.steps(projectId, rowId))
    .orderBy("idx", "asc")
    .get();
  const classified = stepsSnap.docs.map((d) => {
    const s = d.data() as Step;
    return {
      status: s.status,
      chosen_tool: s.chosen_tool,
      extracted_count: Object.keys((s.extracted_fields as Record<string, unknown>) ?? {}).length,
      error_message: s.error_message,
      error_kind: s.error_kind,
    };
  });
  const rowRef = db.doc(paths.row(projectId, rowId));
  const rowSnap = await rowRef.get();
  const row = rowSnap.data() as Row;
  const missing = row.missing_fields ?? [];
  const { status, reason } = computeScrapeStatus({
    missing,
    steps: classified,
    total_steps: row.total_steps ?? 0,
    step_cap: env.STEP_MAX_PER_ROW,
    zero_progress_streak: row.zero_progress_streak ?? 0,
    dead_letter_streak: env.DEAD_LETTER_STREAK,
  });
  const p1 = computePhase1Status({ missing, steps: classified });
  const p2 = computePhase2Status({ steps: classified });

  const patch: Record<string, unknown> = {};
  if (status !== (row.scrape_status ?? null)) patch.scrape_status = status;
  if (reason !== (row.scrape_status_reason ?? null)) patch.scrape_status_reason = reason;
  if (p1.status !== (row.phase_1_status ?? null)) {
    patch.phase_1_status = p1.status;
    // Stamp completion time on the transition into any terminal Phase 1 state.
    const terminal = p1.status === "complete" || p1.status === "dead_site" || p1.status === "error_only";
    if (terminal && !row.phase_1_completed_at) {
      patch.phase_1_completed_at = new Date().toISOString();
    }
  }
  const prevP2 = row.phase_2_status ?? "not_started";
  if (p2.status !== prevP2) {
    patch.phase_2_status = p2.status;
    if (prevP2 === "not_started" && p2.status !== "not_started" && !row.phase_2_started_at) {
      patch.phase_2_started_at = new Date().toISOString();
    }
    const p2Terminal = p2.status === "complete" || p2.status === "partial" || p2.status === "error_only";
    if (p2Terminal && !row.phase_2_completed_at) {
      patch.phase_2_completed_at = new Date().toISOString();
    }
  }

  if (Object.keys(patch).length > 0) {
    await rowRef.update(patch);
  }

  // Re-embed the row when narrative content has actually changed. We only
  // do this after a merge touched fields the embedding text reads from —
  // the hash guards against redundant calls. Failures are non-fatal: a
  // missed embedding just leaves the row out of the next match query,
  // which will be caught on the next step's finalize.
  const latest =
    Object.keys(patch).length > 0 ? ((await rowRef.get()).data() as Row) : row;
  if (isEmbeddable(latest)) {
    const text = buildEmbeddingText(latest);
    const nextHash = hashEmbeddingText(text);
    const modelMatches = latest.embedding_model === embedModelTag();
    const hashMatches = latest.embedding_text_hash === nextHash;
    if (!modelMatches || !hashMatches) {
      try {
        const embed = await embedText(text);
        await storeRowVector(db, projectId, rowId, embed, nextHash);
        const fresh = await rowRef.get();
        return fresh.data() as Row;
      } catch (e) {
        // Swallow the error — leaving embedding stale is a soft failure
        // from the step's point of view. But log loudly so a systemic
        // breakage (bad model name, credit exhausted, SDK regression)
        // doesn't hide behind a one-line warn that rolls off the console.
        // Previous symptom: every row sat with embedding: null for days
        // because text-embedding-004 was deprecated and the embed call
        // errored silently.
        const msg = (e as Error).message || String(e);
        console.error(
          `[embed] FAILED row=${rowId} model=${env.EMBEDDING_MODEL} ` +
          `text_len=${text.length}: ${msg}`,
        );
      }
    }
  }

  return latest;
}

// Runs one full orchestrator iteration on a row: pre-check budget, load prior
// steps as context, call decide, dispatch the tool (or record a stop), extract,
// merge the row. Returns a structured outcome covering the full state transition.
// Throws PreCheckError when the row is missing or the budget/step cap is already
// hit — callers map that to HTTP 409. Orchestrator/tool failures surface as
// status:"error" with tool_error populated; the step doc is failStep'd.
// `phase` defaults to "phase_1"; callers invoking deep enrichment pass
// "phase_2" and the orchestrator restricts tools + budget to that phase.
export async function runOneStep(
  db: Firestore,
  projectId: string,
  rowId: string,
  phase: ScrapePhase = "phase_1",
  // retryFailed: pages whose earlier scrape failed (other than on a dead host)
  // are treated as not yet visited, so they are read again. For redoing rows
  // after a scraper fix; callers should run one step at a time with it.
  opts: { portfolioOnly?: boolean; portfolioForce?: boolean; retryFailed?: boolean; directReader?: boolean } = {},
): Promise<StepOutcome> {
  const t0 = Date.now();
  let decide_ms: number | undefined;
  let tool_ms: number | undefined;
  let extract_ms: number | undefined;
  // Firestore admin rejects `undefined`, so only emit keys for phases that ran.
  // Missing keys round-trip through zod's per-field `.default(null)` on reads.
  const buildTimings = (): StepTimings => {
    const t: StepTimings = { total_ms: Date.now() - t0 };
    if (decide_ms !== undefined) t.decide_ms = decide_ms;
    if (tool_ms !== undefined) t.tool_ms = tool_ms;
    if (extract_ms !== undefined) t.extract_ms = extract_ms;
    return t;
  };

  // Global kill switch — first thing we check so a paused project can't waste
  // budget even on prior-step self-heal or firestore reads beyond the flag.
  const sys = await getSystemState(db, projectId);
  if (sys.paused) {
    throw new PreCheckError("system_paused", {
      paused_reason: sys.paused_reason,
      paused_tool: sys.paused_tool,
      paused_kind: sys.paused_kind,
      paused_at: sys.paused_at,
    });
  }

  const rowRef = db.doc(paths.row(projectId, rowId));
  const rowSnap = await rowRef.get();
  if (!rowSnap.exists) throw new PreCheckError("row_not_found");
  const row = rowSnap.data() as Row;

  // Self-heal: if the latest step is stuck in "running" beyond the timeout,
  // mark it as errored so this row can progress.
  const latestStepSnap = await db
    .collection(paths.steps(projectId, rowId))
    .orderBy("idx", "desc")
    .limit(1)
    .get();
  if (!latestStepSnap.empty) {
    const latestStep = latestStepSnap.docs[0].data() as Step;
    if (latestStep.status === "running" && latestStep.started_at) {
      const age = Date.now() - Date.parse(latestStep.started_at);
      if (age > STALE_STEP_TIMEOUT_MS) {
        await failStep(db, projectId, rowId, latestStepSnap.docs[0].id, "timeout: step abandoned after 3m");
        await finalizeRow(db, projectId, rowId);
      }
    }
  }

  if ((row.total_steps ?? 0) >= env.STEP_MAX_PER_ROW) {
    throw new PreCheckError("step_cap", { total_steps: row.total_steps });
  }

  // Phase 2 gating: can fire after Phase 1 produced a usable result
  // ("complete" / "partial"), OR after Phase 1 gave up ("dead_site" /
  // "error_only") but the row still has a Phase 2-actionable handle
  // (row.linkedin or row.twitter). The second branch covers rows whose
  // website was dead but whose LinkedIn URL is right there on disk —
  // refusing deep enrich on those throws away the most valuable signal.
  // Rows written before Phase 1 tracking existed fall back to the legacy
  // scrape_status so they can still be deep-enriched ahead of the backfill
  // script running.
  if (phase === "phase_2") {
    const p1 = row.phase_1_status ?? null;
    const legacyReady =
      p1 === null &&
      (row.scrape_status === "complete" || row.scrape_status === "partial");
    const p1Ready = p1 === "complete" || p1 === "partial" || legacyReady;
    const p1Dead = p1 === "dead_site" || p1 === "error_only";
    const hasPhase2Input =
      (typeof row.linkedin === "string" && row.linkedin.length > 0) ||
      (typeof row.twitter === "string" && row.twitter.length > 0);
    if (!p1Ready && !(p1Dead && hasPhase2Input)) {
      throw new PreCheckError("phase_1_not_ready", {
        phase_1_status: p1,
        scrape_status: row.scrape_status ?? null,
      });
    }
  }

  // Per-phase budget accounting. Each phase has its own cap so Phase 1's
  // cheap firecrawl can't starve Phase 2's LinkedIn/Grok quota. The overall
  // STEP_BUDGET_CENTS_PER_ROW remains as a sum-level safety valve.
  const phaseBudgetUsed =
    phase === "phase_1"
      ? row.phase_1_budget_cents_used ?? 0
      : row.phase_2_budget_cents_used ?? 0;
  // Per-row override (set via /api/step/boost-budget) takes precedence over
  // the env default — lets the operator unblock a single row when 4¢/12¢ isn't
  // enough without having to bump the global cap.
  const phaseBudgetOverride =
    phase === "phase_1"
      ? row.phase_1_budget_cents_override ?? null
      : row.phase_2_budget_cents_override ?? null;
  const phaseBudgetCap =
    phaseBudgetOverride !== null
      ? phaseBudgetOverride
      : phase === "phase_1"
        ? env.STEP_BUDGET_CENTS_PHASE_1
        : env.STEP_BUDGET_CENTS_PHASE_2;
  const budgetRemaining = Math.max(0, phaseBudgetCap - phaseBudgetUsed);
  if (budgetRemaining <= 0) {
    throw new PreCheckError("budget_exhausted", {
      phase,
      phase_budget_cents_used: phaseBudgetUsed,
      phase_budget_cap: phaseBudgetCap,
    });
  }

  // Prior-step summaries — URL + discovered links for firecrawl steps so the
  // orchestrator can follow nav-level subpages rather than only inline links.
  const priorSnap = await db
    .collection(paths.steps(projectId, rowId))
    .orderBy("idx", "asc")
    .get();
  const urlsScraped: string[] = [];
  // Scrapes that failed for a passing reason (rate limit, network) don't count
  // as "visited": otherwise one 429 on the homepage means the row is never
  // scraped again. Capped so a persistently failing URL can't loop.
  const transientFailures = new Map<string, number>();
  const TRANSIENT_KINDS = new Set(["rate_limit", "network"]);
  const MAX_TRANSIENT_RETRIES = 2;
  // Hostnames that returned SCRAPE_DNS_RESOLUTION_ERROR on any prior step.
  // Fed into the decider (so it pivots tools) AND into dispatchTool (so the
  // LLM can't re-hit them even if it tries).
  const deadHosts = new Set<string>();
  // Hostnames that the orchestrator is ALLOWED to scrape via firecrawl_website.
  // Seeded below with row.website, then extended per-step with every URL in
  // urls_scraped and discovered_links. Any firecrawl_website call targeting
  // a host not in this set gets rejected as "invented_url" — that's the guard
  // that catches Qwen hallucinating domains (e.g. "slow.vc" for Slow Ventures).
  const allowedHosts = new Set<string>();
  const seedHost = row.website ? hostOf(row.website) : null;
  // Deliberately exclude linkedin.com from the allow-list even if it's in
  // row.website — firecrawl on linkedin.com hits a login wall and the
  // linkedin_company tool is the right path for that host.
  if (seedHost && seedHost !== "linkedin.com" && !seedHost.endsWith(".linkedin.com")) {
    allowedHosts.add(seedHost);
  }
  const stepsTaken = priorSnap.docs.map((d) => {
    const s = d.data() as Step;
    const filled = Object.entries(s.confidence ?? {})
      .filter(([, c]) => typeof c === "number" && c >= 0.5)
      .map(([field]) => field);
    const argsUrl =
      typeof s.chosen_tool_args?.url === "string" ? s.chosen_tool_args.url : null;
    let discovered_links: string[] | undefined;
    if (s.chosen_tool === "firecrawl_website") {
      if (argsUrl) {
        const failures = transientFailures.get(argsUrl) ?? 0;
        // The combined "firecrawl 429 + jina failed" error and extractor
        // timeouts carry no error_kind, so the message is checked as well.
        const transient =
          s.status === "error" &&
          (TRANSIENT_KINDS.has(s.error_kind ?? "") ||
            /429|rate.?limit|timed out|timeout/i.test(s.error_message ?? ""));
        if (transient && failures < MAX_TRANSIENT_RETRIES) {
          transientFailures.set(argsUrl, failures + 1);
        } else if (opts.retryFailed === true && s.status === "error" && s.error_kind !== "dead_host") {
          // Left out of urlsScraped on purpose: read this page again.
        } else {
          urlsScraped.push(argsUrl);
        }
      }
      const { markdown, links } = extractFirecrawlData(s.tool_raw_output);
      // Portfolio-like links go first so the 30-link cut can't drop them
      // (nav links often sit behind dozens of logo and social links).
      const allLinks = collectDiscoveredLinks(markdown, links, argsUrl ?? undefined);
      discovered_links = [
        ...allLinks.filter((l) => portfolioLinkRank(l) !== null),
        ...allLinks.filter((l) => portfolioLinkRank(l) === null),
      ].slice(0, 30);
      const rawCode =
        s.tool_raw_output && typeof s.tool_raw_output === "object"
          ? (s.tool_raw_output as { code?: unknown }).code
          : null;
      if (
        (rawCode === "SCRAPE_DNS_RESOLUTION_ERROR" || rawCode === "DEAD_HOST_BLOCKED") &&
        argsUrl
      ) {
        const host = hostOf(argsUrl);
        if (host) deadHosts.add(host);
      }
    } else if (s.chosen_tool === "web_search") {
      // Expose the search hits as discovered_links so the decider's next
      // step can pick one and call firecrawl_website on it — same mechanism
      // as same-domain subpages discovered by a real scrape.
      const raw = s.tool_raw_output as { data?: unknown } | null;
      const hits = raw ? parseHits(raw.data) : [];
      discovered_links = hits.map((h) => h.url).slice(0, 10);
    }
    // Extend the firecrawl allow-list with every host the orchestrator has
    // legitimately seen — previously-scraped URLs and any link surfaced as a
    // discovered_link. This is the "provenance" rule: scrape targets must
    // trace back to something real, not a name → guessed domain.
    if (argsUrl) {
      const h = hostOf(argsUrl);
      if (h) allowedHosts.add(h);
    }
    if (discovered_links) {
      for (const link of discovered_links) {
        const h = hostOf(link);
        if (h) allowedHosts.add(h);
      }
    }
    // Total fields the extractor returned (pre-merge). Used by the decide
    // prompt to spot dead sites — 2 consecutive firecrawl steps with 0
    // extracted fields means continuing to scrape subpages is wasted budget.
    const extractedCount = Object.keys((s.extracted_fields as Record<string, unknown>) ?? {}).length;
    // error_kind is persisted on the step doc by failStep — surface it on
    // the summary so the decider can see exactly *why* the last step failed
    // ("invented_url" → call web_search next; "dead_host" → blacklist path
    // already kicked in; "rate_limit" → retry is fine).
    const errorKind =
      s.status === "error" && typeof (s as { error_kind?: unknown }).error_kind === "string"
        ? ((s as unknown as { error_kind: string }).error_kind)
        : null;
    return {
      tool: s.chosen_tool,
      status: s.status,
      filled,
      extracted_count: extractedCount,
      url: argsUrl,
      discovered_links,
      error_kind: errorKind,
    };
  });

  // No scraped page links to a portfolio page: look for one in the sitemap and
  // at the usual addresses (free HTTP requests) and offer it to the rules.
  let extraLinks: string[] = [];
  const describedCount = (row.portfolio_companies ?? []).filter((c) => c.description).length;
  if (
    phase === "phase_1" &&
    seedHost &&
    allowedHosts.has(seedHost) &&
    !deadHosts.has(seedHost) &&
    urlsScraped.length > 0 &&
    (opts.portfolioForce === true || describedCount < PORTFOLIO_DESCRIBED_ENOUGH) &&
    !urlsScraped.some((u) => portfolioLinkRank(u) !== null) &&
    pickPortfolioLink(
      stepsTaken.flatMap((s) => s.discovered_links ?? []),
      seedHost,
      urlsScraped,
    ) === null
  ) {
    const found = await probePortfolioUrl(row.website as string, urlsScraped);
    if (found) {
      extraLinks = [found.url];
      const h = hostOf(found.url);
      if (h) allowedHosts.add(h);
    }
  }

  // Decide. Credit/auth/rate-limit errors from Dashscope trip the global
  // pause — if the orchestrator model itself is out of credits, no row on the
  // project can make progress, so stop everyone.
  let decision;
  const tDecide = Date.now();
  try {
    decision = await decide({
      phase,
      row,
      missingFields: row.missing_fields ?? [],
      stepsTaken,
      urlsScraped,
      portfolioOnly: opts.portfolioOnly === true && phase === "phase_1",
      extraLinks,
      portfolioForce: opts.portfolioForce === true,
      portfolio: {
        count: row.portfolio_companies?.length ?? 0,
        described: (row.portfolio_companies ?? []).filter((c) => c.description).length,
      },
      deadHosts: [...deadHosts],
      budgetCentsRemaining: budgetRemaining,
    });
    decide_ms = Date.now() - tDecide;
  } catch (e) {
    decide_ms = Date.now() - tDecide;
    if (e instanceof LLMUpstreamError) {
      await pauseSystem(db, projectId, {
        reason: e.message.slice(0, 200),
        tool: `dashscope:${e.stage}`,
        kind: e.error_kind,
      });
      throw new PreCheckError("system_paused", {
        paused_reason: `dashscope ${e.status}`,
        paused_tool: `dashscope:${e.stage}`,
        paused_kind: e.error_kind,
      });
    }
    throw e;
  }

  const baseDecision = {
    reasoning: decision.reasoning,
    tool: decision.tool,
    args: decision.tool_args ?? {},
    stop_reason: decision.stop_reason ?? null,
  };

  // Stop path.
  if (decision.next_action === "stop") {
    const stopTimings = buildTimings();
    const stop = await writeStopStep(
      db,
      projectId,
      rowId,
      env.DECIDE_MODEL,
      decision.reasoning,
      decision.stop_reason ?? "no_useful_tools",
      stopTimings,
    );
    const rowAfter = await finalizeRow(db, projectId, rowId);
    return {
      stepId: stop.stepId,
      idx: stop.idx,
      status: "stopped",
      decision: baseDecision,
      tool_cost_cents: 0,
      tool_error: null,
      extracted: {},
      merged_fields: [],
      skip_reasons: {},
      row_before: row,
      row_after: rowAfter,
      timings: stopTimings,
    };
  }

  // Tool path.
  const created = await createRunningStep(db, projectId, rowId, {
    decisionModel: env.DECIDE_MODEL,
    decisionReasoning: decision.reasoning,
    chosenTool: decision.tool,
    chosenToolArgs: decision.tool_args,
  });

  const toolName = decision.tool!;
  try {
    const tTool = Date.now();
    const toolResult = await dispatchTool(
      toolName,
      decision.tool_args,
      deadHosts,
      allowedHosts,
      phase,
      opts.directReader === true,
    );
    tool_ms = Date.now() - tTool;
    if (!toolResult.ok) {
      await failStep(db, projectId, rowId, created.stepId, toolResult.error ?? "tool failed with no message", {
        errorKind: toolResult.error_kind ?? null,
        errorDetail: toolResult.error_detail ?? null,
        // Keep the raw provider body on the step doc even on failure — this
        // is the ONLY place the full Firecrawl/Apify response survives once
        // the request is over, and debugging a dead-host trail without it
        // means re-running the scrape.
        toolRawOutput: toolResult.raw,
        timings: buildTimings(),
      });
      // Credit/auth failures from a paid upstream mean every other in-flight
      // row is about to fail the same way. Flip the global pause before
      // returning so parallel scrapers stop on their next step.
      if (toolResult.error_kind && PAUSE_ON_KINDS.has(toolResult.error_kind)) {
        await pauseSystem(db, projectId, {
          reason: toolResult.error ?? `${toolName} ${toolResult.error_kind}`,
          tool: toolName,
          kind: toolResult.error_kind,
        });
      }
      const rowAfter = await finalizeRow(db, projectId, rowId);
      return {
        stepId: created.stepId,
        idx: created.idx,
        status: "error",
        decision: baseDecision,
        tool_cost_cents: toolResult.cost_cents ?? 0,
        tool_error: toolResult.error ?? "tool failed",
        extracted: {},
        merged_fields: [],
        skip_reasons: {},
        row_before: row,
        row_after: rowAfter,
        timings: buildTimings(),
      };
    }

    let extracted: ExtractedDelta = {};
    // Deterministic extraction for tools whose payload shape we know. Runs
    // before the LLM extractor so it serves as a baseline (LLM wins on
    // overlap) AND so the structured projection is captured even when the
    // LLM extractor returns nothing.
    const linkedinResult =
      toolName === "linkedin_profile"
        ? extractLinkedinProfile(toolResult.raw)
        : null;
    // For web_search, pull the confident-LinkedIn-URL match deterministically
    // (top-3 hits whose title/description token-match the row's name/firm).
    // The full LLM extractor still runs over the markdown snippet bundle and
    // overlays on top — that's how firm_name, hq_country, sectors and thesis
    // points get pulled from snippet text that previously was discarded.
    const searchHitDelta: ExtractedDelta =
      toolName === "web_search"
        ? extractWebSearchLinkedIn(toolResult.raw, row)
        : {};
    const tExtract = Date.now();
    try {
      const llmExtracted = await extract({
        raw: toolResult.raw,
        markdown: toolResult.markdown,
        missingFields: row.missing_fields ?? [],
        row,
      });
      // Deterministic delta is the baseline (high-confidence, evidence-bearing
      // mappings from known JSON shape). LLM result overlays on top so
      // judgment fields (thesis_points, sectors_l1, investor_type) and any
      // richer narrative the LLM finds win. Order matters: spread det first.
      const detDelta = linkedinResult?.delta ?? searchHitDelta;
      extracted = { ...detDelta, ...llmExtracted };
      extract_ms = Date.now() - tExtract;
    } catch (e) {
      extract_ms = Date.now() - tExtract;
      const msg = `extract failed: ${(e as Error).message}`;
      await failStep(db, projectId, rowId, created.stepId, msg, { timings: buildTimings() });
      // Same policy as decide(): Dashscope credit/auth/rate_limit trips the
      // pause. Parse / zod errors from extract stay as a per-row error.
      if (e instanceof LLMUpstreamError) {
        await pauseSystem(db, projectId, {
          reason: e.message.slice(0, 200),
          tool: `dashscope:${e.stage}`,
          kind: e.error_kind,
        });
      }
      const rowAfter = await finalizeRow(db, projectId, rowId);
      return {
        stepId: created.stepId,
        idx: created.idx,
        status: "error",
        decision: baseDecision,
        tool_cost_cents: toolResult.cost_cents ?? 0,
        tool_error: msg,
        extracted: {},
        merged_fields: [],
        skip_reasons: {},
        row_before: row,
        row_after: rowAfter,
        timings: buildTimings(),
      };
    }

    const finishedTimings = buildTimings();
    const finished = await finishStepAndMergeRow(db, projectId, rowId, created.stepId, {
      toolInput: decision.tool_args,
      toolRawOutput: toolResult.raw,
      toolCostCents: toolResult.cost_cents,
      extracted,
      timings: finishedTimings,
      phase,
      linkedinProfileData: linkedinResult?.structured,
    });

    // Firm discovery off a web_search hit. Spawns a stub firm row + writes
    // linked_firm_id on the parent when the search points at a VC firm
    // homepage the catalog doesn't have yet (e.g. an angel turns out to
    // run plowvc.com). Best-effort: a failure here doesn't fail the parent
    // step — the search/extract already succeeded and the firm spawn is a
    // side benefit that the next batch can retry on a future web_search.
    if (toolName === "web_search" && toolResult.ok) {
      const firm = extractDiscoveredFirm(toolResult.raw, row);
      if (firm) {
        try {
          await linkOrCreateDiscoveredFirm(db, projectId, rowId, {
            apex_domain: firm.apex_domain,
            website: firm.website,
            firm_name_hint: firm.firm_name_hint,
            signal: firm.signal,
            parent_hit_title: firm.parent_hit_title,
          });
        } catch (e) {
          console.warn(
            `[orchestrator] firm discovery failed for row ${rowId} → ${firm.apex_domain}: ${(e as Error).message}`,
          );
        }
      }
    }

    const rowAfter = await finalizeRow(db, projectId, rowId);
    return {
      stepId: created.stepId,
      idx: created.idx,
      status: finished.skipped ? "skipped" : "done",
      decision: baseDecision,
      tool_cost_cents: toolResult.cost_cents,
      tool_error: null,
      extracted,
      merged_fields: finished.merged,
      skip_reasons: finished.skip_reasons ?? {},
      row_before: row,
      row_after: rowAfter,
      timings: finishedTimings,
    };
  } catch (e) {
    if (e instanceof BudgetExceededError) {
      // Propagated from createRunningStep after another writer beat us to it.
      throw e;
    }
    const msg = `route handler threw: ${(e as Error).message}`;
    await failStep(db, projectId, rowId, created.stepId, msg, { timings: buildTimings() });
    const rowAfter = await finalizeRow(db, projectId, rowId);
    return {
      stepId: created.stepId,
      idx: created.idx,
      status: "error",
      decision: baseDecision,
      tool_cost_cents: 0,
      tool_error: msg,
      extracted: {},
      merged_fields: [],
      skip_reasons: {},
      row_before: row,
      row_after: rowAfter,
      timings: buildTimings(),
    };
  }
}
