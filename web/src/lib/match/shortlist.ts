import type { MatchRunResult, Row } from "@/lib/firestore/schema";
import { saneCheck } from "@/lib/match/fit";
import { UNRELIABLE_SPREAD, type RerankFit } from "@/lib/match/rerank";

// Helpers that turn a graded row into the record saved in a match run, so
// /api/match, the re-grade route and the import script all store the same
// shape (see MatchRunResult in lib/firestore/schema.ts).

export { SHORTLIST_MIN_GRADE, isShortlisted } from "@/lib/match/shortlist-rule";

type PortfolioCompany = { name?: unknown; description?: unknown };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Portfolio companies named in the grader's reason. Only names that are
// really in the firm's stored portfolio count, so a company the grader made
// up never shows as "cited". Short names (under 3 characters) are skipped:
// they match ordinary words.
export function citedPortfolio(
  reason: string | null | undefined,
  portfolio: unknown,
): { name: string; description: string | null }[] {
  if (!reason || !Array.isArray(portfolio)) return [];
  const out: { name: string; description: string | null }[] = [];
  const seen = new Set<string>();
  for (const c of portfolio as PortfolioCompany[]) {
    const name = typeof c?.name === "string" ? c.name.trim() : "";
    if (name.length < 3) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    // Whole-name match; "foo.ai" also matches a reason that says "Foo".
    const bare = name.replace(/\.(com|ai|io|co|dev|app|xyz|so|sh|vc|net|org)$/i, "");
    const variants = bare.length >= 3 && bare !== name ? [name, bare] : [name];
    const hit = variants.some((v) =>
      new RegExp(`(^|[^a-z0-9])${escapeRegExp(v)}([^a-z0-9]|$)`, "i").test(reason),
    );
    if (!hit) continue;
    seen.add(key);
    out.push({
      name,
      description: typeof c.description === "string" && c.description.trim() ? c.description.trim() : null,
    });
  }
  return out;
}

export function spreadFlag(spread: number | null | undefined): string | null {
  return typeof spread === "number" && spread >= UNRELIABLE_SPREAD
    ? `Grading passes disagreed by ${spread} points; grade unreliable`
    : null;
}

// Automatic flags are recomputed on every grade; hand-written ones are kept.
export function isAutoFlag(flag: string): boolean {
  return /^Grading passes disagreed/.test(flag);
}

export function toRunResult(input: {
  row: Row;
  cosine: number;
  fit: RerankFit | null;
  rank: number | null;
  gradedAt: string | null;
  keepFlags?: string[];
  prevFitScore?: number | null;
  // Comparable companies found in the firm's stored portfolio, and why the
  // firm was sent to the grader ("top", "round_fit", "comparable", "portfolio", "watchlist").
  comparablesHeld?: string[];
  lanes?: string[];
}): MatchRunResult {
  const { row, fit } = input;
  const check = saneCheck(row);
  const flags = [...(input.keepFlags ?? []).filter((f) => !isAutoFlag(f))];
  const auto = spreadFlag(fit?.spread);
  if (auto) flags.push(auto);
  return {
    rowId: row.id,
    score: Math.round(input.cosine * 10_000) / 10_000,
    fit_score: fit?.score ?? null,
    fit_reason: fit?.reason ?? null,
    firm_name: row.firm_name ?? null,
    name: row.name ?? null,
    logo_url: row.logo_url ?? null,
    rank: input.rank,
    verdict: fit?.verdict ?? null,
    concern: fit?.concern ?? null,
    pass_scores: fit?.pass_scores ?? [],
    pass_scores_source: fit?.pass_scores?.length ? "recorded" : null,
    pass_spread: fit?.spread ?? null,
    capped_from: fit?.capped_from ?? null,
    cited_portfolio: citedPortfolio(fit?.reason, row.portfolio_companies),
    flags,
    graded_at: fit ? input.gradedAt : null,
    prev_fit_score: input.prevFitScore ?? null,
    website: row.website ?? null,
    investor_type: row.investor_type ?? null,
    stages: Array.isArray(row.stages) ? row.stages : [],
    check_min_usd: check.min,
    check_max_usd: check.max,
    comparables_held: input.comparablesHeld ?? [],
    lanes: input.lanes ?? [],
    run_scores: [],
  };
}
