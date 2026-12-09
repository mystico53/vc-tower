import type { MissingField, Phase1Status, Phase2Status, Row } from "./schema";
import { TOOL_PHASE } from "@/lib/orchestrator/tool-phases";

// "Complete" means the row is real and has something to match against —
// nothing more. Two buckets:
//   any_contact: at least one of email / linkedin / website (proves the
//     entity exists; website is the usual one).
//   thesis: ANY narrative we can match on — thesis OR background OR
//     thesis_points. Sites describe their focus differently (one-liner
//     thesis, paragraph background, bullet list of beliefs); accepting any
//     of them keeps rows from sitting at partial just because the
//     extractor put the prose in a different field.
// sectors_l1 / countries / stages / check_range are nice-to-have richness
// signals tracked by computeRichnessScore — never required.
export function computeMissingFields(
  row: Pick<
    Row,
    | "thesis"
    | "background"
    | "thesis_points"
    | "email"
    | "linkedin"
    | "website"
  >,
): MissingField[] {
  const missing: MissingField[] = [];
  const hasThesisData =
    Boolean(row.thesis) ||
    Boolean(row.background) ||
    (row.thesis_points?.length ?? 0) > 0;
  if (!hasThesisData) missing.push("thesis");
  if (!row.email && !row.linkedin && !row.website) missing.push("any_contact");
  return missing;
}

// Score 0..100 derived from the 2 required MissingField buckets (thesis,
// any_contact). 0 = both missing, 50 = one filled, 100 = both filled.
const TOTAL_MISSING_BUCKETS = 2;
export function computeCompletenessScore(missing: MissingField[]): number {
  const filled = Math.max(0, TOTAL_MISSING_BUCKETS - missing.length);
  return Math.round((100 * filled) / TOTAL_MISSING_BUCKETS);
}

// Score 0..100 measuring informational *depth* of the basic-info layer —
// distinct from completeness, which only checks "are the required buckets
// non-empty". Two rows can both hit completeness=100 with one-line answers
// vs. paragraphs of prose; richness separates them. Phase 2 enrichments
// (LinkedIn / X / partners) and portfolio breadth are intentionally out of
// scope so the score reflects a baseline every row can reach via Phase 1.
//
// Two halves of 50:
//   Narrative depth — background prose length + thesis_points count.
//   Secondary metadata — sectors_l2, stages, check range, countries breadth.
//
// Thresholds are round numbers so they're easy to tune from one place after
// eyeballing real rows.
export function computeRichnessScore(
  row: Pick<
    Row,
    | "background"
    | "thesis_points"
    | "sectors_l2"
    | "stages"
    | "check_min_usd"
    | "check_max_usd"
    | "countries_invest"
  >,
): number {
  let score = 0;

  // Narrative depth (50 pts)
  const bgWords = row.background ? row.background.trim().split(/\s+/).filter(Boolean).length : 0;
  if (bgWords >= 251) score += 25;
  else if (bgWords >= 81) score += 20;
  else if (bgWords >= 1) score += 10;

  const tpCount = row.thesis_points?.length ?? 0;
  if (tpCount >= 5) score += 25;
  else if (tpCount >= 3) score += 20;
  else if (tpCount >= 1) score += 10;

  // Secondary metadata (50 pts)
  const l2Count = row.sectors_l2?.length ?? 0;
  if (l2Count >= 3) score += 15;
  else if (l2Count >= 1) score += 8;

  if ((row.stages?.length ?? 0) >= 1) score += 12;
  if (row.check_min_usd != null && row.check_max_usd != null) score += 11;

  const ciCount = row.countries_invest?.length ?? 0;
  if (ciCount >= 4) score += 12;
  else if (ciCount >= 2) score += 8;
  else if (ciCount >= 1) score += 4;

  return Math.min(100, score);
}

export type ScrapeStatus =
  | "complete"
  | "partial"
  | "dead_site"
  | "error_only"
  | "stuck_at_cap"
  | "exhausted"
  | "dead_letter"
  | null;

export type ScrapeStatusResult = {
  status: ScrapeStatus;
  reason: string | null;
};

// Map a noisy tool error_message down to a 1–3-word tag for the UI badge.
// Order matters: more specific matches first. Returns null when nothing fits.
function summarizeError(msg: string | null | undefined): string | null {
  if (!msg) return null;
  const m = msg.toLowerCase();
  // Classified-content error_kinds (from classifyContent() in tools/): these
  // are the "200 OK but useless" signals. Check before generic markers so we
  // surface the specific reason to the UI.
  if (m.includes("auth_wall")) return "auth wall";
  if (m.includes("js_required")) return "js required";
  if (m.includes("empty_content")) return "empty content";
  if (m.includes("err_empty_response")) return "empty response";
  if (m.includes("err_tunnel_connection_failed")) return "proxy error";
  if (m.includes("err_name_not_resolved") || m.includes("getaddrinfo") || m.includes("dns"))
    return "DNS error";
  if (m.includes("scrape_dns_resolution_error") || m.includes("dead_host")) return "host unreachable";
  if (m.includes("err_cert") || m.includes("certificate") || m.includes("ssl"))
    return "cert error";
  if (m.includes("err_connection_refused")) return "connection refused";
  if (m.includes("err_connection_timed_out") || m.includes("timeout")) return "timeout";
  // Both upstreams failed on the same URL — origin is the real problem
  // (unreachable, blocking bots, or broken) rather than our vendors. Shown
  // before the generic 4xx/5xx matcher so "firecrawl 500 + jina 422" resolves
  // to a user-facing cause, not to plumbing status codes.
  if (/firecrawl\s+\d+.*jina/i.test(m) || /jina.*firecrawl\s+\d+/i.test(m)) return "site unreachable";
  // Origin returned a real status code via firecrawl's proxy — report what
  // the site itself actually did.
  const originMatch = m.match(/origin\s+([45]\d\d)/);
  if (originMatch) return originMatch[1] === "404" ? "404 not found" : `origin ${originMatch[1]}`;
  // First HTTP status code anywhere in the message wins. Chained errors
  // ("firecrawl 500 + jina 422") should report the upstream (500) root cause,
  // not the fallback's follow-on status.
  const codeMatch = m.match(/(?:^|\W)([45]\d\d)(?:\W|$)/);
  if (codeMatch) return codeMatch[1].startsWith("4") ? "4xx blocked" : "5xx error";
  if (m.includes("scrape_site_error")) return "scrape failed";
  if (m.includes("budget")) return "budget";
  if (m.includes("extract failed")) return "extract failed";
  return null;
}

// Step-level signals that mean the row is game-over for our scraper toolchain
// — either the host itself is unreachable, or it served us a real response we
// can't usefully scrape (auth wall, JS-required SPA, empty stub). Retrying
// with the same tool won't help, and these are the visual "tombstone" cases.
//
// Two layers, because some historical step docs predate the dead_host
// classifier and store error_kind: null. The reason-tag fallback derives the
// same signal from the human-readable error message.
const DEAD_SITE_ERROR_KINDS = new Set<string>([
  "dead_host",
  "auth_wall",
  "js_required",
  "empty_content",
]);

const DEAD_SITE_REASON_TAGS = new Set<string>([
  // Host-level: TCP/DNS rejection, both upstreams gave up.
  "host unreachable",
  "connection refused",
  "DNS error",
  "site unreachable",
  // Origin returned a real 404 — the URL is gone. Retrying the same URL
  // won't bring it back, and Jina would hit the same dead path.
  "404 not found",
  // Content-level: 200 OK but unscrapeable (from classifyContent in tools/).
  "auth wall",
  "js required",
  "empty content",
]);

// Origin 500 (app crashed), 502/503/504 (gateway/upstream down), and
// Cloudflare 521-523 (origin unreachable) are the same signal as dead_host —
// Jina would hit the same broken origin. summarizeError reports these as
// "origin 5xx", so we match the pattern here rather than spelling each out.
const DEAD_SITE_ORIGIN_RE = /^origin (50[0234]|52[123])$/;

function looksLikeDeadSite(s: {
  error_kind?: string | null;
  error_message?: string | null;
}): boolean {
  if (s.error_kind && DEAD_SITE_ERROR_KINDS.has(s.error_kind)) return true;
  const tag = summarizeError(s.error_message);
  if (tag === null) return false;
  if (DEAD_SITE_REASON_TAGS.has(tag)) return true;
  return DEAD_SITE_ORIGIN_RE.test(tag);
}

// Pick a short reason for the dead_site badge based on the most recent step's
// signal. Prefers the explicit error_kind, falls back to the summarized
// message tag. Always returns a non-empty string so the UI tooltip has
// something to show.
function deadSiteReason(steps: ReadonlyArray<{
  error_kind?: string | null;
  error_message?: string | null;
}>): string {
  const last = [...steps].reverse().find((s) => looksLikeDeadSite(s)) ?? steps[steps.length - 1];
  if (!last) return "site dead";
  switch (last.error_kind) {
    case "auth_wall": return "auth wall";
    case "js_required": return "js required";
    case "empty_content": return "empty content";
    case "dead_host": return "host unreachable";
  }
  return summarizeError(last.error_message) ?? "site dead";
}

// Classify a row's current enrichment state from its step history + missing
// fields. Returns status plus a short human-readable reason for the badge
// tooltip/subtitle so the UI can surface WHY a row is flagged without
// forcing the user to open the step log.
//
// Optional cap / streak counters let this function surface the terminal
// states that depend on external knowledge:
//   total_steps + step_cap  → stuck_at_cap (hit the per-row step limit)
//   zero_progress_streak + dead_letter_streak → dead_letter (N empty batches)
// Callers that don't supply those still get back the original statuses.
// dead_letter takes priority over stuck_at_cap — a row that's both stuck and
// repeatedly empty should be filtered out of the candidate pool, not merely
// flagged for manual intervention.
export function computeScrapeStatus(args: {
  missing: MissingField[];
  steps: Array<{
    status: string;
    chosen_tool: string | null;
    extracted_count: number;
    error_message?: string | null;
    error_kind?: string | null;
  }>;
  total_steps?: number;
  step_cap?: number;
  zero_progress_streak?: number;
  dead_letter_streak?: number;
}): ScrapeStatusResult {
  if (args.steps.length === 0) return { status: null, reason: null };
  if (args.missing.length === 0) return { status: "complete", reason: null };

  const nonStopSteps = args.steps.filter((s) => s.chosen_tool !== null);
  if (nonStopSteps.length === 0) return { status: "partial", reason: null };

  // Dead-letter: more than DEAD_LETTER_STREAK batches in a row have merged
  // nothing. Drops the row from the candidate pool until an operator resets
  // the streak or clears the missing_fields some other way.
  if (
    typeof args.zero_progress_streak === "number" &&
    typeof args.dead_letter_streak === "number" &&
    args.zero_progress_streak >= args.dead_letter_streak
  ) {
    return {
      status: "dead_letter",
      reason: `${args.zero_progress_streak} empty batches`,
    };
  }

  // Exhausted: VCSheet is the last-resort structured source for stages.
  // Once it has been tried, there's no further public source worth hitting
  // for a partial row — treat it as terminal rather than flagging the row
  // for operator intervention. Checked before stuck_at_cap so a vcsheet run
  // that lands on step_cap doesn't regress to stuck_at_cap.
  const vcsheetRan = args.steps.some((s) => s.chosen_tool === "vcsheet_lookup");
  if (vcsheetRan) {
    return { status: "exhausted", reason: "vcsheet consulted" };
  }

  // Stuck at cap: every step was consumed but fields remain. We check this
  // after the partial-null-with-only-stops guard so a row that's only ever
  // seen "stop" steps doesn't falsely claim stuck_at_cap. Only applies when
  // the caller supplied both counters.
  if (
    typeof args.total_steps === "number" &&
    typeof args.step_cap === "number" &&
    args.total_steps >= args.step_cap
  ) {
    return { status: "stuck_at_cap", reason: "cap reached" };
  }

  const allErrored = nonStopSteps.every((s) => s.status === "error");
  // Only seal a row as terminal-from-errors when at least 2 real steps have
  // run. A single firecrawl 404 used to jump straight to dead_site, which
  // robbed the decider of its chance to pivot to web_search on step 1. Match
  // the backfill script's >= 2 threshold (backfill-phases.mjs:80).
  if (allErrored && nonStopSteps.length >= 2) {
    // Promote to dead_site (tombstone) when every errored step is a
    // game-over signal: host unreachable, origin 5xx, auth wall, JS-required
    // SPA, or empty stub. Retrying any of these with the same tool won't
    // help, and the row would otherwise sit at error_only forever waiting
    // for a step that can't succeed. looksLikeDeadSite also covers historical
    // step docs that predate the dead_host classifier.
    const allDead = nonStopSteps.every((s) => looksLikeDeadSite(s));
    if (allDead) return { status: "dead_site", reason: deadSiteReason(nonStopSteps) };
    // Reason = the most recent error summarized. Latest error tends to be
    // what the user most recently saw and the most likely root cause.
    const last = [...nonStopSteps].reverse().find((s) => s.status === "error");
    return { status: "error_only", reason: summarizeError(last?.error_message) ?? "scrape failed" };
  }

  // Dead-site: at least 2 real steps ran, every one extracted nothing.
  const zeroExtracting = nonStopSteps.filter((s) => s.extracted_count === 0);
  if (nonStopSteps.length >= 2 && zeroExtracting.length === nonStopSteps.length) {
    // If every step reports the same classified content kind (auth_wall /
    // js_required / empty_content from classifyContent()), surface that as
    // the dead_site reason instead of the generic "empty pages". Gives the
    // operator a specific remediation signal — auth_wall needs an account,
    // js_required needs a JS-rendering tool, empty_content is just dead.
    const kindTags = nonStopSteps
      .map((s) => summarizeError(s.error_message))
      .filter((t): t is string => t === "auth wall" || t === "js required" || t === "empty content");
    if (kindTags.length === nonStopSteps.length && new Set(kindTags).size === 1) {
      return { status: "dead_site", reason: kindTags[0] };
    }
    // Distinguish "sites that errored" vs "sites that returned empty markdown"
    // — the former is transient, the latter is usually JS-rendered.
    const anyErrored = nonStopSteps.some((s) => s.status === "error");
    return { status: "dead_site", reason: anyErrored ? "errors + empty" : "empty pages" };
  }

  return { status: "partial", reason: null };
}

// Minimal step shape the phase classifier needs. Matches the projection
// finalizeRow() builds from Step docs (see step-runner.ts).
type ClassifiedStep = {
  status: string;
  chosen_tool: string | null;
  extracted_count: number;
  error_message?: string | null;
  error_kind?: string | null;
};

export type Phase1StatusResult = {
  status: Phase1Status | null;
  reason: string | null;
};

export type Phase2StatusResult = {
  status: Phase2Status;
  reason: string | null;
};

// Classify only the Phase 1 subset of steps (firecrawl_website + web_search).
// Returns the same semantic states computeScrapeStatus uses but narrowed to
// the Phase 1 tool set. null when no Phase 1 step has fired yet.
export function computePhase1Status(args: {
  missing: MissingField[];
  steps: ClassifiedStep[];
}): Phase1StatusResult {
  const phase1Steps = args.steps.filter(
    (s) => s.chosen_tool !== null && TOOL_PHASE[s.chosen_tool] === "phase_1",
  );
  if (phase1Steps.length === 0) return { status: null, reason: null };

  if (args.missing.length === 0) return { status: "complete", reason: null };

  const allErrored = phase1Steps.every((s) => s.status === "error");
  // Same >= 2 guard as computeScrapeStatus: don't seal Phase 1 as terminal
  // after a single errored step — the decider should get a chance to pivot
  // tools (e.g. firecrawl 404 → web_search next step).
  if (allErrored && phase1Steps.length >= 2) {
    // See computeScrapeStatus for the rationale: dead-site signals
    // (dead_host, auth_wall, js_required, empty_content) all mean retrying
    // with the same phase-1 tool won't help. Promote to dead_site
    // (tombstone) instead of error_only (red).
    const allDead = phase1Steps.every((s) => looksLikeDeadSite(s));
    if (allDead) return { status: "dead_site", reason: deadSiteReason(phase1Steps) };
    const last = [...phase1Steps].reverse().find((s) => s.status === "error");
    return { status: "error_only", reason: summarizeError(last?.error_message) ?? "scrape failed" };
  }

  const zeroExtracting = phase1Steps.filter((s) => s.extracted_count === 0);
  if (phase1Steps.length >= 2 && zeroExtracting.length === phase1Steps.length) {
    const kindTags = phase1Steps
      .map((s) => summarizeError(s.error_message))
      .filter((t): t is string => t === "auth wall" || t === "js required" || t === "empty content");
    if (kindTags.length === phase1Steps.length && new Set(kindTags).size === 1) {
      return { status: "dead_site", reason: kindTags[0] };
    }
    const anyErrored = phase1Steps.some((s) => s.status === "error");
    return { status: "dead_site", reason: anyErrored ? "errors + empty" : "empty pages" };
  }

  return { status: "partial", reason: null };
}

// Classify the Phase 2 subset (linkedin_*, grok_x_lookup, vcsheet_lookup).
// Phase 2 is complete when at least one Phase 2 tool succeeded and yielded
// something. If nothing ran yet the row stays "not_started".
export function computePhase2Status(args: {
  steps: ClassifiedStep[];
}): Phase2StatusResult {
  const phase2Steps = args.steps.filter(
    (s) => s.chosen_tool !== null && TOOL_PHASE[s.chosen_tool] === "phase_2",
  );
  if (phase2Steps.length === 0) return { status: "not_started", reason: null };

  const allErrored = phase2Steps.every((s) => s.status === "error");
  if (allErrored) {
    const last = [...phase2Steps].reverse().find((s) => s.status === "error");
    return { status: "error_only", reason: summarizeError(last?.error_message) ?? "enrich failed" };
  }

  const anySucceeded = phase2Steps.some(
    (s) => s.status === "done" && s.extracted_count > 0,
  );
  const anyErrored = phase2Steps.some((s) => s.status === "error");
  if (anySucceeded && !anyErrored) return { status: "complete", reason: null };
  if (anySucceeded && anyErrored) return { status: "partial", reason: "some tools failed" };
  // Ran steps but nothing succeeded and no explicit errors — treat as partial
  // (e.g. a linkedin_company returned but extractor found nothing useful).
  return { status: "partial", reason: "no fields extracted" };
}
