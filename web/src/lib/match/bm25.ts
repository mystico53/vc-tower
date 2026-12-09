import type { Row } from "@/lib/firestore/schema";

// Keyword (BM25) scoring over investor rows. Dense embeddings blur exact
// terms; this half of the hybrid rewards an investor whose record literally
// says "future of work", "developer tools", or names a comparable company.
// Built in memory per corpus load — a few thousand short documents.

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can for from has have in into is it its of on or our " +
    "that the their they this to we were what which who will with you your not no so than then " +
    "also more most other some such only own same too very just over under about across through " +
    "company companies startup startups founder founders invest invests investing investment " +
    "investments investor investors fund funds venture ventures capital firm stage early based " +
    "portfolio background thesis points sectors sector focus stages check size type"
  ).split(" "),
);

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2) continue;
    // Light plural folding so "agents" matches "agent".
    const t = raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    if (STOPWORDS.has(t) || STOPWORDS.has(raw)) continue;
    out.push(t);
  }
  return out;
}

// Text the keyword side sees for a row. Sector labels and thesis points are
// the highest-precision fields, so they are repeated to weigh more.
export function buildSparseText(row: Row): string {
  const parts: string[] = [];
  const push = (s: unknown) => {
    if (typeof s === "string" && s.trim().length > 0) parts.push(s);
  };
  push(row.firm_name);
  push(row.name);
  push(row.thesis);
  push(row.background);
  push(row.x_voice_summary);
  const sectors = [
    ...(Array.isArray(row.sectors_l1) ? row.sectors_l1 : []),
    ...(Array.isArray(row.sectors_l2) ? row.sectors_l2 : []),
  ].map((s) => String(s).replace(/_/g, " "));
  const points = Array.isArray(row.thesis_points) ? row.thesis_points : [];
  for (let i = 0; i < 2; i++) {
    sectors.forEach(push);
    points.forEach(push);
  }
  for (const c of (Array.isArray(row.portfolio_companies) ? row.portfolio_companies : []).slice(0, 80)) {
    push(c.name);
    push(c.description);
  }
  return parts.join("\n");
}

export type Bm25Index = {
  docs: Map<string, { tf: Map<string, number>; len: number }>;
  df: Map<string, number>;
  avgLen: number;
};

export function buildBm25Index(rows: Row[]): Bm25Index {
  const docs: Bm25Index["docs"] = new Map();
  const df = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const tokens = tokenize(buildSparseText(row));
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    docs.set(row.id, { tf, len: tokens.length });
    total += tokens.length;
  }
  return { docs, df, avgLen: docs.size > 0 ? total / docs.size : 0 };
}

const K1 = 1.2;
const B = 0.75;

// Returns a scorer for one query. Repeated query terms count once — a long
// deck summary shouldn't let a common word dominate by repetition.
export function bm25Scorer(index: Bm25Index, queryText: string): (rowId: string) => number {
  const n = index.docs.size;
  const terms = [...new Set(tokenize(queryText))]
    .map((t) => {
      const d = index.df.get(t) ?? 0;
      return { t, idf: d === 0 ? 0 : Math.log(1 + (n - d + 0.5) / (d + 0.5)) };
    })
    .filter((x) => x.idf > 0);
  return (rowId) => {
    const doc = index.docs.get(rowId);
    if (!doc || doc.len === 0) return 0;
    let score = 0;
    for (const { t, idf } of terms) {
      const f = doc.tf.get(t);
      if (!f) continue;
      score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * doc.len) / (index.avgLen || 1)));
    }
    return score;
  };
}
