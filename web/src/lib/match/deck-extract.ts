import OpenAI from "openai";
import { z } from "zod";
import { env } from "@/lib/env";
import {
  CANONICAL_SECTORS_L1,
  CANONICAL_STAGES,
  isCanonicalSectorL1,
  isCanonicalStage,
} from "@/lib/orchestrator/canonical";
import { rethrowIfUpstream } from "@/lib/orchestrator/llm-error";

// Long pitch-deck text → structured investor-matching query.
//
// The /api/match MVP embedded the raw input as one dense vector. That works
// for a paragraph pitch, but a real deck is multi-section (problem, product,
// team, traction, ask) — embedding it whole blurs every section into one
// average and forces the user to set filters (stage, sector, geo, check)
// that the deck already states.
//
// This module runs a single JSON pass over the deck text and produces:
//
// 1. Structured fields (stage, sectors, ask_usd, hq_country) — used as hard
//    filters in /api/match so the user doesn't have to dial them in by hand.
// 2. Prose summaries (product / team / traction / theses) reformatted to
//    MIRROR the row-side text shape in lib/embed.ts:buildEmbeddingText. Same
//    field labels on both sides keeps the two embeddings in a comparable
//    region of vector space — cosine on (long deck, short investor blurb)
//    is much weaker than cosine on (deck-summary, investor-blurb).
//
// Soft-fails: extraction errors fall back to embedding the raw text. Match
// must still return SOMETHING when the LLM is down.

const DeckQuerySchema = z.object({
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
export type DeckQuery = z.infer<typeof DeckQuerySchema>;

const SYSTEM_PROMPT = `You are extracting a structured query from a startup pitch deck. The query will be used to retrieve and rank potential investors from a database whose rows describe investor focus, stage, check size, sectors, and portfolio.

Return a JSON object with EVERY field below. Use null or [] when a signal is absent.

- stage: one of ${JSON.stringify(CANONICAL_STAGES)}, or null if not stated. Infer from ask size + traction language (e.g. "raising our $500k pre-seed" → "pre_seed"; "Series A to scale" → "series_a"). Never guess past one adjacent stage.
- ask_usd: the round size the startup is raising, integer USD. If a range is given ("$150K to $500K"), this is the UPPER bound. null if not stated.
- ask_min_usd: the LOWER bound when the deck gives a range or a minimum raise, integer USD. null when a single figure or nothing is stated.
- comparables: names of comparable / competitor / "X for Y" reference companies the deck names, verbatim, max 8. Empty array if none.
- hq_country: ISO-2 code for the startup's HQ. null if not stated.
- geo_target: ISO-2 codes for markets the startup serves (e.g. ["US","EU"]). Empty array if global or unspecified.
- sectors_l1: subset of ${JSON.stringify(CANONICAL_SECTORS_L1)}. Map the deck's wording to this canonical set (e.g. "embedded finance" → "FinTech"; "developer infrastructure" → "DevTools"; "carbon accounting" → "ClimateTech"). Include EVERY canonical bucket the deck supports — most decks cleanly map to 1-2.
- sectors_l2: the deck's OWN wording, verbatim, 1-5 short entries (e.g. ["embedded finance", "B2B payments", "treasury automation"]). Each ≤80 chars.
- product_summary: 2-4 sentences describing what the company builds and for whom. THIS IS THE MOST IMPORTANT FIELD — it carries the bulk of the embedding signal. Be concrete: name the product, the buyer/user, and the wedge. "B2B SaaS for finance" is too vague. "Treasury automation software for Series A-C SaaS CFOs to forecast cash across 12+ banks in one view" is right.
- team_summary: 1-3 sentences on founder backgrounds — prior companies, prior roles, domain expertise, relevant exits. null if the deck doesn't describe the team.
- traction_summary: 1-2 sentences with the concrete numbers the deck states (ARR, MoM growth, design partners, signed LOIs, user count, retention). null when no metrics are given.
- startup_theses: 3-7 short atomic claims about why this company wins or why now (e.g. "incumbents charge 3% but can't ship modern UX", "regulatory window closing in 2027 favors fast movers", "GPU cost curve makes per-token serving viable below $X"). Each entry ≤200 chars; near-verbatim from the deck where possible.

- ideal_investor: 2-3 sentences written as if they were the "how we invest" blurb of the investor most likely to fund THIS round. Cover ONLY the round, never the product: their stage focus, typical check size, whether they lead or join, and the founder situation they back (solo or team, first-time or repeat, pre-product / pre-revenue / early revenue). Use NO sector, industry, technology or product words — those are matched separately. Plain investor voice, no real firm names. Example for a seed company with early revenue and two repeat founders: "Seed fund leading $1M-$3M rounds once a product is live and the first customers are paying. Backs repeat founding teams and takes a board seat, reserving capital for the Series A."

Hard rules:
- Use the deck's own language. Do not invent numbers, customer names, or facts.
- If the deck is short / vague, populate what you can and leave the rest null/[]. Do not fabricate to fill the schema.
- Respond with ONLY the JSON object. No prose.`;

function buildClient(): OpenAI {
  return new OpenAI({
    apiKey: env.XAI_API_KEY,
    baseURL: env.XAI_BASE_URL,
    timeout: 30_000,
    maxRetries: 1,
  });
}

export async function extractDeckQuery(deckText: string): Promise<DeckQuery> {
  const trimmed = deckText.slice(0, 60_000);
  const client = buildClient();
  let raw = "";
  try {
    const res = await client.chat.completions.create({
      model: env.EXTRACT_MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: trimmed },
      ],
    });
    raw = res.choices[0]?.message.content ?? "";
  } catch (e) {
    rethrowIfUpstream("match", e);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`deck extractor returned invalid JSON: ${raw.slice(0, 300)}`);
  }
  const check = DeckQuerySchema.safeParse(parsed);
  if (!check.success) {
    throw new Error(
      `deck extractor schema mismatch: ${check.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")
        .slice(0, 400)}`,
    );
  }
  return normalize(check.data);
}

function normalize(q: DeckQuery): DeckQuery {
  return {
    stage: q.stage && isCanonicalStage(q.stage) ? q.stage : null,
    ask_usd: typeof q.ask_usd === "number" && q.ask_usd > 0 ? Math.round(q.ask_usd) : null,
    ask_min_usd:
      typeof q.ask_min_usd === "number" && q.ask_min_usd > 0 ? Math.round(q.ask_min_usd) : null,
    comparables: q.comparables
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 60)
      .slice(0, 8),
    hq_country: q.hq_country && /^[A-Z]{2}$/.test(q.hq_country) ? q.hq_country : null,
    geo_target: q.geo_target.filter((c) => /^[A-Z]{2}$/.test(c)).slice(0, 10),
    sectors_l1: q.sectors_l1.filter(isCanonicalSectorL1).slice(0, 5),
    sectors_l2: q.sectors_l2
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 80)
      .slice(0, 5),
    product_summary: q.product_summary.trim().slice(0, 1200),
    team_summary: q.team_summary?.trim().slice(0, 600) || null,
    traction_summary: q.traction_summary?.trim().slice(0, 400) || null,
    startup_theses: q.startup_theses
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t.length <= 200)
      .slice(0, 7),
    ideal_investor: q.ideal_investor?.trim().slice(0, 700) || null,
  };
}

// Render the structured query into text that mirrors lib/embed.ts:
// buildEmbeddingText on the row side. Symmetric labels mean the dense
// embeddings live in a comparable region of vector space, which dense cosine
// handles far better than (raw_deck, row_blurb) — the asymmetric length /
// register mismatch is what made the MVP soft.
export function buildDeckEmbeddingText(q: DeckQuery): string {
  const parts: string[] = [];
  parts.push(`Background:\n${q.product_summary}`);
  if (q.team_summary) parts.push(`Team: ${q.team_summary}`);
  if (q.traction_summary) parts.push(`Traction: ${q.traction_summary}`);
  if (q.startup_theses.length > 0) {
    parts.push(`Thesis points:\n${q.startup_theses.map((p) => `- ${p}`).join("\n")}`);
  }
  if (q.sectors_l1.length > 0) parts.push(`Sectors: ${q.sectors_l1.join(", ")}`);
  if (q.sectors_l2.length > 0) parts.push(`Sector focus: ${q.sectors_l2.join(", ")}`);
  if (q.stage) parts.push(`Stages: ${q.stage}`);
  if (q.ask_usd) {
    // en-US to match the row side (lib/embed.ts) regardless of machine locale.
    const lo = q.ask_min_usd && q.ask_min_usd < q.ask_usd ? `$${q.ask_min_usd.toLocaleString("en-US")} – ` : "";
    parts.push(`Check size: ${lo}$${q.ask_usd.toLocaleString("en-US")}`);
  }
  const geo: string[] = [];
  if (q.hq_country) geo.push(`HQ ${q.hq_country}`);
  if (q.geo_target.length > 0) geo.push(`Invests: ${q.geo_target.join(", ")}`);
  if (geo.length > 0) parts.push(geo.join(" · "));
  // Mirrors the row side's "Portfolio:" block — an investor who backed one
  // of these (or similar companies) should land close.
  if (q.comparables.length > 0) {
    parts.push(`Portfolio:\n${q.comparables.map((c) => `- ${c}`).join("\n")}`);
  }
  return parts.join("\n\n").trim();
}
