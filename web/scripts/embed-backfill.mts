// Embed every row that has enough content to match on but no current vector
// (never embedded, text changed since, or embedded with another model/dim).
// Vectors go to projects/{pid}/row_vectors/{rowId}; see lib/embed.ts.
//
// Dry-run by default — prints how many rows need embedding and the estimated
// cost. Pass --write to actually embed and store.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/embed-backfill.mts
//   node --env-file=.env.local scripts/run-ts.mjs scripts/embed-backfill.mts --write [--limit N]

import { getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths, type Row } from "@/lib/firestore/schema";
import {
  buildEmbeddingText,
  embedModelTag,
  embedTexts,
  hashEmbeddingText,
  isEmbeddable,
  storeRowVector,
} from "@/lib/embed";

const args = process.argv.slice(2);
const write = args.includes("--write");
const limitIdx = args.indexOf("--limit");
const limit = limitIdx >= 0 ? Number.parseInt(args[limitIdx + 1], 10) : Infinity;
const BATCH = 50;
const PARALLEL = 3;
// gemini-embedding-001 list price, USD per 1M input tokens.
const USD_PER_M_TOKENS = 0.15;

const db = getAdminDb();
const tag = embedModelTag();
const snap = await db.collection(paths.rows(DEFAULT_PROJECT_ID)).get();

type Todo = { id: string; text: string; hash: string };
const todo: Todo[] = [];
let notEmbeddable = 0;
let current = 0;
for (const doc of snap.docs) {
  const row = { ...(doc.data() as Row), id: doc.id };
  if (!isEmbeddable(row)) {
    notEmbeddable += 1;
    continue;
  }
  const text = buildEmbeddingText(row);
  const hash = hashEmbeddingText(text);
  if (row.embedding_model === tag && row.embedding_text_hash === hash) {
    current += 1;
    continue;
  }
  todo.push({ id: row.id, text, hash });
}

const work = todo.slice(0, limit);
const chars = work.reduce((n, t) => n + Math.min(t.text.length, 8000), 0);
const estTokens = Math.round(chars / 4);
console.log(
  `[embed-backfill] model=${tag} rows=${snap.size} current=${current} not_embeddable=${notEmbeddable} ` +
    `to_embed=${todo.length}${work.length < todo.length ? ` (limited to ${work.length})` : ""}`,
);
console.log(
  `[embed-backfill] ~${chars.toLocaleString("en-US")} chars ≈ ${estTokens.toLocaleString("en-US")} tokens ≈ $${((estTokens / 1e6) * USD_PER_M_TOKENS).toFixed(3)}`,
);
if (!write) {
  console.log("[embed-backfill] dry run — pass --write to embed and store.");
  process.exit(0);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let done = 0;
let failed = 0;

async function runBatch(batch: Todo[]) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const vectors = await embedTexts(batch.map((t) => t.text));
      await Promise.all(
        batch.map((t, i) => storeRowVector(db, DEFAULT_PROJECT_ID, t.id, vectors[i], t.hash)),
      );
      done += batch.length;
      return;
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (attempt === 4) {
        failed += batch.length;
        console.error(`[embed-backfill] batch failed after 4 attempts: ${msg.slice(0, 200)}`);
        return;
      }
      console.error(`[embed-backfill] attempt ${attempt} failed (${msg.slice(0, 120)}), retrying`);
      await sleep(attempt * 8000);
    }
  }
}

const batches: Todo[][] = [];
for (let i = 0; i < work.length; i += BATCH) batches.push(work.slice(i, i + BATCH));
let next = 0;
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    while (next < batches.length) {
      const b = batches[next++];
      await runBatch(b);
      if (done % 500 < BATCH) console.log(`[embed-backfill] ${done}/${work.length} embedded, ${failed} failed`);
    }
  }),
);
console.log(`[embed-backfill] finished: ${done} embedded, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
