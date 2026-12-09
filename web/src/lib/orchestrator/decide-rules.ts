import { pickPortfolioLink, portfolioLinkRank } from "@/lib/orchestrator/portfolio-link";
import type { OrchestratorInput } from "./decide";

// Deterministic half of decide(). Given the same OrchestratorInput the LLM
// sees, returns either a concrete decision (tool + args, or stop + reason)
// or a short hint to feed the LLM when the call is a judgment question.
//
// Why a rules layer exists:
//   Most decide() calls are deterministic — "scrape row.website first",
//   "budget is zero, stop", "all fields filled, stop", "last two firecrawls
//   produced nothing, pivot off web". Letting Qwen arbitrate these wastes
//   a Dashscope call per step and introduces prompt-misread failures on
//   calls that have exactly one correct answer. The LLM is retained for
//   the questions where it actually helps: which of 6 subpages to scrape
//   next, whether a specific search hit looks like the right homepage,
//   etc. Those paths return { decision: "fallback_to_llm", hint: ... }.

export type RuleDecision =
  | {
      decision: "certain";
      next_action: "tool";
      tool:
        | "firecrawl_website"
        | "linkedin_profile"
        | "linkedin_company"
        | "grok_x_lookup"
        | "vcsheet_lookup";
      tool_args: Record<string, unknown>;
      reasoning: string;
    }
  | {
      decision: "certain";
      next_action: "stop";
      stop_reason: "all_filled" | "budget" | "no_useful_tools";
      reasoning: string;
    }
  | {
      decision: "fallback_to_llm";
      hint: string;
    };

const FIRECRAWL_COST_CENTS = 1;
// A row with at least this many described portfolio companies is not sent to
// its portfolio page again.
export const PORTFOLIO_DESCRIBED_ENOUGH = 8;
const GROK_MIN_BUDGET_CENTS = 5;
const LINKEDIN_MIN_BUDGET_CENTS = 3;

// error_kinds that mean "this firecrawl step produced no useful content"
// and should count against the dead-site pivot just like extracted_count===0.
const ZERO_YIELD_ERROR_KINDS = new Set([
  "empty_content",
  "js_required",
  "auth_wall",
  "dead_host",
  "invented_url",
]);

function isHttpUrl(u: string | null | undefined): u is string {
  if (typeof u !== "string") return false;
  return /^https?:\/\//i.test(u);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLinkedInHost(host: string | null): boolean {
  if (!host) return false;
  return host === "linkedin.com" || host.endsWith(".linkedin.com");
}

function lastFirecrawlSteps(stepsTaken: OrchestratorInput["stepsTaken"], n: number) {
  return stepsTaken.filter((s) => s.tool === "firecrawl_website").slice(-n);
}

function firecrawlStepIsZeroYield(s: OrchestratorInput["stepsTaken"][number]): boolean {
  if (typeof s.extracted_count === "number" && s.extracted_count === 0) return true;
  if (s.status === "error") {
    if (!s.error_kind) return true; // generic error counts as zero
    return ZERO_YIELD_ERROR_KINDS.has(s.error_kind);
  }
  return false;
}

function hasPriorStepOfTool(stepsTaken: OrchestratorInput["stepsTaken"], tool: string): boolean {
  return stepsTaken.some((s) => s.tool === tool);
}

// Grok can run if the row has a handle OR both name and firm_name to resolve
// the handle itself. Matches the prompt contract (prompts.ts:88).
function grokInputsPresent(row: OrchestratorInput["row"]): boolean {
  if (typeof row.twitter === "string" && row.twitter.length > 0) return true;
  if (
    typeof row.name === "string" &&
    row.name.length > 0 &&
    typeof row.firm_name === "string" &&
    row.firm_name.length > 0
  )
    return true;
  return false;
}

// Grok pivot args — same shape extract() + dispatchTool() want.
function grokArgs(row: OrchestratorInput["row"]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (typeof row.name === "string" && row.name.length > 0) args.name = row.name;
  else if (typeof row.firm_name === "string" && row.firm_name.length > 0) args.name = row.firm_name;
  if (typeof row.firm_name === "string" && row.firm_name.length > 0) args.firm = row.firm_name;
  if (typeof row.twitter === "string" && row.twitter.length > 0) {
    args.handle = row.twitter.replace(/^@+/, "").replace(/^https?:\/\/(?:www\.)?(?:twitter|x)\.com\//i, "");
  }
  return args;
}

function linkedInToolForUrl(url: string): "linkedin_profile" | "linkedin_company" | null {
  const u = url.toLowerCase();
  if (u.includes("/company/") || u.includes("/school/")) return "linkedin_company";
  if (u.includes("/in/")) return "linkedin_profile";
  // Ambiguous (rare) — let the LLM pick.
  return null;
}

export function decideByRules(input: OrchestratorInput): RuleDecision {
  if (input.phase === "phase_2") return decidePhase2ByRules(input);
  return decidePhase1ByRules(input);
}

// Phase 1 rules: firecrawl_website + web_search only. When firecrawl yields
// twice in a row without extraction, Phase 1 has done what it can — stop and
// let the operator opt into Phase 2 from the drawer if they want deeper data.
// Nothing in Phase 1 automatically triggers LinkedIn / Grok / VCSheet.
function decidePhase1ByRules(input: OrchestratorInput): RuleDecision {
  const { row, missingFields, stepsTaken, urlsScraped, deadHosts, budgetCentsRemaining } = input;
  const deadHostSet = new Set(deadHosts);

  // 1. Budget floor. Phase 1's smallest paid tool is firecrawl (1¢).
  if (budgetCentsRemaining < FIRECRAWL_COST_CENTS) {
    return {
      decision: "certain",
      next_action: "stop",
      stop_reason: "budget",
      reasoning: `[rule] phase_1 budget=${budgetCentsRemaining}¢ below firecrawl floor`,
    };
  }

  // 2. Step-0 firecrawl on row.website. Run BEFORE the all-filled check —
  // ingest can mark a row missing_fields=[] (e.g. contact_only rows linked
  // to a firm) when seed identity alone satisfies the four required buckets.
  // Those rows still benefit from one homepage scrape to enrich thesis /
  // sectors / geo from the firm's own copy, so we always pay the first
  // firecrawl when a usable website exists and we haven't visited it yet.
  const websiteHost = typeof row.website === "string" ? hostOf(row.website) : null;
  const websiteUsable =
    isHttpUrl(row.website) &&
    websiteHost !== null &&
    !isLinkedInHost(websiteHost) &&
    !deadHostSet.has(websiteHost);
  if (urlsScraped.length === 0 && websiteUsable && !input.portfolioOnly) {
    return {
      decision: "certain",
      next_action: "tool",
      tool: "firecrawl_website",
      tool_args: { url: row.website as string },
      reasoning: "[rule] phase_1 step 0: firecrawl row.website",
    };
  }

  // 2b. Portfolio page. Portfolio companies with a one-line description are
  // the strongest matching evidence, and the homepage rarely carries them. So
  // once the homepage has been read, read the firm's portfolio page too — one
  // page per row, only when the row has few described companies. Runs before
  // the all-filled stop because imported rows have no missing_fields.
  const portfolioAttempted = urlsScraped.some((u) => portfolioLinkRank(u) !== null);
  const needsPortfolio =
    input.portfolioForce === true ||
    (input.portfolio?.described ?? PORTFOLIO_DESCRIBED_ENOUGH) < PORTFOLIO_DESCRIBED_ENOUGH;
  if (websiteUsable && needsPortfolio && !portfolioAttempted && urlsScraped.length > 0) {
    const links = stepsTaken.flatMap((s) => s.discovered_links ?? []);
    // Probed addresses are already checked to be the firm's own portfolio
    // page, possibly on the domain the firm moved to.
    const portfolioUrl =
      pickPortfolioLink(links, websiteHost as string, urlsScraped) ??
      (input.extraLinks ?? []).find((u) => portfolioLinkRank(u) !== null && !urlsScraped.includes(u)) ??
      null;
    if (portfolioUrl) {
      return {
        decision: "certain",
        next_action: "tool",
        tool: "firecrawl_website",
        tool_args: { url: portfolioUrl },
        reasoning: `[rule] phase_1 portfolio page: ${input.portfolio?.described ?? 0} described companies so far`,
      };
    }
  }
  if (input.portfolioOnly) {
    return {
      decision: "certain",
      next_action: "stop",
      stop_reason: "no_useful_tools",
      reasoning: "[rule] portfolio-only run: no unread portfolio page found (homepage links, sitemap, usual paths)",
    };
  }

  // 3. All-filled. In Phase 1 we don't gate on grok — x_voice_summary is a
  // Phase 2 concern. If every missing_field is covered AND the website was
  // already scraped (or no usable website existed), we're done.
  if (missingFields.length === 0) {
    return {
      decision: "certain",
      next_action: "stop",
      stop_reason: "all_filled",
      reasoning: "[rule] phase_1 missing_fields empty",
    };
  }

  // 4. Dead-site stop. Two zero-yield firecrawls in a row means scraping more
  // subpages of this host won't help. In Phase 1 we stop here rather than
  // pivoting — LinkedIn/Grok/VCSheet are Phase 2 concerns.
  const recentFc = lastFirecrawlSteps(stepsTaken, 2);
  const twoZeroFcs = recentFc.length >= 2 && recentFc.every(firecrawlStepIsZeroYield);
  if (twoZeroFcs) {
    return {
      decision: "certain",
      next_action: "stop",
      stop_reason: "no_useful_tools",
      reasoning: "[rule] phase_1 dead-site after 2 zero-yield firecrawls; defer to phase_2",
    };
  }

  // 5. No usable website: hand off to the LLM so it can phrase a web_search
  // query. Rules can detect the state but can't write the query.
  if (urlsScraped.length === 0 && !websiteUsable) {
    return {
      decision: "fallback_to_llm",
      hint:
        websiteHost && deadHostSet.has(websiteHost)
          ? "row.website host is in dead_hosts. Call web_search to discover a working homepage."
          : "row.website is unusable (null, LinkedIn, or unparseable). Call web_search with a firm-name query to find a real homepage.",
    };
  }

  // 6. Subpage judgment call — LLM picks the next URL to scrape.
  return {
    decision: "fallback_to_llm",
    hint:
      "Several candidate firecrawl_website URLs remain (subpages or discovered_links). Pick the one most likely to fill a missing_field.",
  };
}

// Phase 2 rules: LinkedIn → Grok → VCSheet. Deterministic sweep — each step
// picks the highest-priority Phase 2 tool that hasn't run and whose inputs
// are available. When all applicable Phase 2 tools have run (or been
// budget-excluded), stop.
function decidePhase2ByRules(input: OrchestratorInput): RuleDecision {
  const { row, stepsTaken, budgetCentsRemaining } = input;

  // LinkedIn eligibility.
  const linkedInUrl = typeof row.linkedin === "string" ? row.linkedin : null;
  const linkedInTool = linkedInUrl ? linkedInToolForUrl(linkedInUrl) : null;
  const linkedInPrior =
    hasPriorStepOfTool(stepsTaken, "linkedin_company") ||
    hasPriorStepOfTool(stepsTaken, "linkedin_profile");
  const linkedInAffordable = budgetCentsRemaining >= LINKEDIN_MIN_BUDGET_CENTS;
  const linkedInAvailable =
    linkedInUrl !== null && linkedInTool !== null && !linkedInPrior && linkedInAffordable;

  // Grok eligibility.
  const grokAlreadyRan = hasPriorStepOfTool(stepsTaken, "grok_x_lookup");
  const grokAlreadyFilled =
    typeof row.x_voice_summary === "string" && row.x_voice_summary.length > 0;
  const grokAffordable = budgetCentsRemaining >= GROK_MIN_BUDGET_CENTS;
  const grokAvailable =
    !grokAlreadyRan && grokInputsPresent(row) && !grokAlreadyFilled && grokAffordable;

  // VCSheet eligibility — only worth running when stages is still empty
  // and firm has a slug-able name. Read row.stages directly because stages
  // is no longer part of missing_fields (it's now a nice-to-have alongside
  // check_range), but VCSheet is still the best source when the firm's own
  // copy doesn't list explicit stage labels.
  //
  // Require firm_name. The previous row.name fallback turned angel rows
  // (firm_name=null, name="Shane Reiser") into /fund/shane-reiser 404s —
  // VCSheet is a fund directory, so a person's name is never a valid slug.
  const stagesMissing = !Array.isArray(row.stages) || row.stages.length === 0;
  const vcsheetPrior = hasPriorStepOfTool(stepsTaken, "vcsheet_lookup");
  const vcsheetFirm =
    typeof row.firm_name === "string" && row.firm_name.length > 0
      ? row.firm_name
      : null;
  const vcsheetAvailable =
    stagesMissing &&
    !vcsheetPrior &&
    vcsheetFirm !== null &&
    budgetCentsRemaining >= FIRECRAWL_COST_CENTS;

  // Budget floor: if we can't afford any Phase 2 tool at all, stop.
  if (!linkedInAffordable && !grokAffordable && budgetCentsRemaining < FIRECRAWL_COST_CENTS) {
    return {
      decision: "certain",
      next_action: "stop",
      stop_reason: "budget",
      reasoning: `[rule] phase_2 budget=${budgetCentsRemaining}¢ below every tool floor`,
    };
  }

  // Priority 1: LinkedIn — yields team + company description + logo.
  if (linkedInAvailable) {
    return {
      decision: "certain",
      next_action: "tool",
      tool: linkedInTool!,
      tool_args: { url: linkedInUrl! },
      reasoning: "[rule] phase_2: linkedin first",
    };
  }

  // Priority 2: Grok — X voice summary + recent posts.
  if (grokAvailable) {
    return {
      decision: "certain",
      next_action: "tool",
      tool: "grok_x_lookup",
      tool_args: grokArgs(row),
      reasoning: "[rule] phase_2: grok x lookup",
    };
  }

  // Priority 3: VCSheet — stages rescue.
  if (vcsheetAvailable) {
    return {
      decision: "certain",
      next_action: "tool",
      tool: "vcsheet_lookup",
      tool_args: { firm_name: vcsheetFirm! },
      reasoning: "[rule] phase_2: vcsheet stages rescue",
    };
  }

  // Nothing left to run.
  return {
    decision: "certain",
    next_action: "stop",
    stop_reason: "no_useful_tools",
    reasoning: "[rule] phase_2: all applicable deep-enrich tools done or unavailable",
  };
}
