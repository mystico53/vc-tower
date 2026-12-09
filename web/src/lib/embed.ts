import { createHash } from "node:crypto";
import OpenAI from "openai";
import type { Firestore } from "firebase-admin/firestore";
import { env } from "@/lib/env";
import { paths, type Row, type RowVector } from "@/lib/firestore/schema";
import { rethrowIfUpstream } from "@/lib/orchestrator/llm-error";

// Embedding pipeline for vc-tower's investor-matching flow.
//
// We vectorize a row's narrative (background + thesis_points + sectors +
// stages + portfolio digest) once Phase 1 reaches a usable terminal state.
// The startup-side matching endpoint vectorizes the incoming pitch with the
// same model and ranks rows by cosine similarity.
//
// Storage: the vector lives in projects/{pid}/row_vectors/{rowId}; the row
// doc carries only metadata (embedding_text_hash / _model / _updated_at).
// text_hash lets us skip the re-embed cost when a later scrape doesn't
// actually change the inputs; the model tag (name + dimension) lets us
// invalidate stale vectors if EMBEDDING_MODEL or EMBEDDING_DIM changes.
//
// Provider: Gemini OpenAI-compat — already wired for decide(), same key.
// Client is reused across calls (the OpenAI SDK handles pooling).

let cached: OpenAI | null = null;
function client(): OpenAI {
  if (cached) return cached;
  cached = new OpenAI({
    apiKey: env.GEMINI_API_KEY,
    baseURL: env.GEMINI_BASE_URL,
    timeout: 30_000,
    maxRetries: 2,
  });
  return cached;
}

// Subset of Row the embedding text needs. Explicit so callers from replay /
// backfill can pass a cleaned-up snapshot without every sibling field.
export type EmbeddableRow = Pick<
  Row,
  | "name"
  | "firm_name"
  | "investor_type"
  | "background"
  | "thesis"
  | "thesis_points"
  | "sectors_l1"
  | "sectors_l2"
  | "stages"
  | "check_min_usd"
  | "check_max_usd"
  | "hq_country"
  | "countries_invest"
  | "portfolio_companies"
  | "partners"
>;

// Build the canonical text we embed for a row. Order matters for stability
// (same row → same text → same hash); any change here invalidates every
// existing embedding_text_hash and forces a re-embed on next finalize.
export function buildEmbeddingText(row: EmbeddableRow): string {
  const parts: string[] = [];
  const identity = [row.firm_name, row.name].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  if (identity.length > 0) parts.push(identity.join(" · "));
  if (row.investor_type && row.investor_type !== "unknown") {
    parts.push(`Type: ${row.investor_type}`);
  }
  if (row.background && row.background.trim().length > 0) {
    parts.push(`Background:\n${row.background.trim()}`);
  }
  if (row.thesis && row.thesis.trim().length > 0) {
    parts.push(`Thesis: ${row.thesis.trim()}`);
  }
  if (Array.isArray(row.thesis_points) && row.thesis_points.length > 0) {
    parts.push(`Thesis points:\n${row.thesis_points.map((p) => `- ${p}`).join("\n")}`);
  }
  if (Array.isArray(row.sectors_l1) && row.sectors_l1.length > 0) {
    parts.push(`Sectors: ${row.sectors_l1.join(", ")}`);
  }
  if (Array.isArray(row.sectors_l2) && row.sectors_l2.length > 0) {
    parts.push(`Sector focus: ${row.sectors_l2.join(", ")}`);
  }
  if (Array.isArray(row.stages) && row.stages.length > 0) {
    parts.push(`Stages: ${row.stages.join(", ")}`);
  }
  if (row.check_min_usd != null || row.check_max_usd != null) {
    const range = [row.check_min_usd, row.check_max_usd]
      // Fixed locale: the text is hashed and embedded, so it must not vary
      // with the machine's regional settings ("$500,000" vs "$500.000").
      .map((n) => (typeof n === "number" ? `$${n.toLocaleString("en-US")}` : "—"))
      .join(" – ");
    parts.push(`Check size: ${range}`);
  }
  if (row.hq_country || (row.countries_invest && row.countries_invest.length > 0)) {
    const geo: string[] = [];
    if (row.hq_country) geo.push(`HQ ${row.hq_country}`);
    if (row.countries_invest && row.countries_invest.length > 0) {
      geo.push(`Invests: ${row.countries_invest.join(", ")}`);
    }
    parts.push(geo.join(" · "));
  }
  if (Array.isArray(row.portfolio_companies) && row.portfolio_companies.length > 0) {
    // Cap at 30 companies to keep embedding text short. Include name +
    // description when available — description is where the signal is.
    // Described companies go first so the cap keeps them.
    const ordered = [
      ...row.portfolio_companies.filter((c) => c.description),
      ...row.portfolio_companies.filter((c) => !c.description),
    ];
    const lines = ordered.slice(0, 30).map((c) => {
      const desc = c.description && c.description.length > 0 ? ` — ${c.description}` : "";
      return `- ${c.name}${desc}`;
    });
    parts.push(`Portfolio:\n${lines.join("\n")}`);
  }

  return parts.join("\n\n").trim();
}

export function hashEmbeddingText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

// Decide whether a row has enough content to be worth embedding. Rows with
// zero narrative signal (no background, no thesis, no sectors) produce
// low-information vectors that hurt match precision — skip them.
export function isEmbeddable(row: EmbeddableRow): boolean {
  const hasNarrative =
    (typeof row.background === "string" && row.background.trim().length > 0) ||
    (typeof row.thesis === "string" && row.thesis.trim().length > 0) ||
    (Array.isArray(row.thesis_points) && row.thesis_points.length > 0);
  const hasCategory =
    (Array.isArray(row.sectors_l1) && row.sectors_l1.length > 0) ||
    (Array.isArray(row.sectors_l2) && row.sectors_l2.length > 0);
  return hasNarrative || hasCategory;
}

export type EmbedResult = {
  vector: number[];
  model: string;
  dim: number;
};

// Identifies which vectors are comparable: same model AND same dimension.
// Stored as embedding_model on the row and as `model` on the vector doc.
export function embedModelTag(): string {
  return `${env.EMBEDDING_MODEL}@${env.EMBEDDING_DIM}`;
}

// gemini-embedding-001 accepts 2,048 input tokens per text; ~8k chars stays
// under that for ordinary prose. The vast majority of row texts are under 3k.
const MAX_EMBED_CHARS = 8_000;

// Call the embedding provider for one text.
export async function embedText(text: string): Promise<EmbedResult> {
  const [one] = await embedTexts([text]);
  return one;
}

// Batch variant — one request for many texts. Results are in input order.
export async function embedTexts(texts: string[]): Promise<EmbedResult[]> {
  const dim = env.EMBEDDING_DIM;
  try {
    const res = await client().embeddings.create({
      model: env.EMBEDDING_MODEL,
      input: texts.map((t) => t.slice(0, MAX_EMBED_CHARS)),
      dimensions: dim,
    });
    const data = [...(res.data ?? [])].sort((a, b) => a.index - b.index);
    if (data.length !== texts.length) {
      throw new Error(`embedding provider returned ${data.length} vectors for ${texts.length} inputs`);
    }
    return data.map((d) => {
      const vec = d.embedding;
      if (!Array.isArray(vec) || vec.length !== dim) {
        throw new Error(
          `embedding provider returned ${Array.isArray(vec) ? vec.length : 0} dims, expected ${dim} (model=${env.EMBEDDING_MODEL})`,
        );
      }
      return { vector: vec, model: embedModelTag(), dim };
    });
  } catch (e) {
    // Credit/auth/rate-limit on the embedding endpoint bubbles up via the
    // same LLMUpstreamError path decide/extract use — callers can trip the
    // global pause if they want, but by default failed embeds are non-fatal.
    rethrowIfUpstream("embed", e);
  }
}

// Persist a freshly computed vector: the vector doc plus the row's metadata,
// in one batch. Also clears the legacy on-row `embedding` array.
export async function storeRowVector(
  db: Firestore,
  projectId: string,
  rowId: string,
  embed: EmbedResult,
  textHash: string,
): Promise<void> {
  const now = new Date().toISOString();
  const vec: RowVector = {
    vector: embed.vector,
    model: embed.model,
    dim: embed.dim,
    text_hash: textHash,
    updated_at: now,
  };
  const batch = db.batch();
  batch.set(db.doc(paths.rowVector(projectId, rowId)), vec);
  batch.update(db.doc(paths.row(projectId, rowId)), {
    embedding: null,
    embedding_text_hash: textHash,
    embedding_model: embed.model,
    embedding_updated_at: now,
  });
  await batch.commit();
}

// Cosine similarity in [-1, 1]. Both vectors must be the same length.
// Returns 0 on length mismatch / zero-norm to avoid NaN propagation.
export function cosineSim(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 0;
  return dot / denom;
}
