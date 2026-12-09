// Rough cost estimates shown before a paid action runs from the Match page.
// Shared by the client (confirmation dialog) and the server (echoed back).
//
// These are estimates, not billing: the grading prices are the list prices
// assumed for the Grok fast model, and the scrape figure is the tracked
// average tool spend per row so far (about 1.5 cents) with the per-row
// Phase 1 budget as the ceiling.

const GRADE_INPUT_USD_PER_MTOK = 0.2;
const GRADE_OUTPUT_USD_PER_MTOK = 0.5;
const GRADE_BATCH = 25;
const GRADE_PASSES = 2;
const TOKENS_PROMPT_OVERHEAD = 1100; // system prompt + startup description, per call
const TOKENS_PER_INVESTOR_IN = 450;
const TOKENS_PER_INVESTOR_OUT = 80;

export const SCRAPE_TYPICAL_CENTS = 1.5;
export const SCRAPE_MAX_CENTS = 4;

export type CostEstimate = {
  // Expected spend in US cents, and a ceiling where there is one.
  cents: number;
  maxCents: number | null;
  detail: string;
};

export function estimateGradeCost(firms: number): CostEstimate {
  const calls = GRADE_PASSES * Math.ceil(firms / GRADE_BATCH) + (firms > GRADE_BATCH / 2 ? 1 : 0);
  const tokensIn = calls * TOKENS_PROMPT_OVERHEAD + GRADE_PASSES * firms * TOKENS_PER_INVESTOR_IN;
  const tokensOut = GRADE_PASSES * firms * TOKENS_PER_INVESTOR_OUT;
  const usd =
    (tokensIn / 1e6) * GRADE_INPUT_USD_PER_MTOK + (tokensOut / 1e6) * GRADE_OUTPUT_USD_PER_MTOK;
  return {
    cents: usd * 100,
    maxCents: null,
    detail: `${firms} firm${firms === 1 ? "" : "s"} × ${GRADE_PASSES} grading passes, ${calls} LLM call${calls === 1 ? "" : "s"}`,
  };
}

export function estimateEnrichCost(firms: number): CostEstimate {
  return {
    cents: firms * SCRAPE_TYPICAL_CENTS,
    maxCents: firms * SCRAPE_MAX_CENTS,
    detail: `${firms} firm${firms === 1 ? "" : "s"}: website and portfolio-page scrape (paid), then portfolio descriptions (free)`,
  };
}

// A full "Find investors" run: one extraction call, two embeddings, and the
// top `rerankTop` rows graded twice.
export function estimateFullMatchCost(rerankTop: number): CostEstimate {
  const grade = estimateGradeCost(rerankTop);
  return {
    cents: grade.cents + 0.2,
    maxCents: null,
    detail: `pitch extraction + embeddings, then ${grade.detail}`,
  };
}

export function formatCents(cents: number): string {
  if (cents < 1) return "under 1¢";
  if (cents < 100) return `about ${Math.round(cents)}¢`;
  return `about $${(cents / 100).toFixed(2)}`;
}
