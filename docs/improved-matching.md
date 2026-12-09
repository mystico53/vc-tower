# PR — Improved matching: portfolio-centroid, BM25 + RRF, cross-encoder rerank

## Context

The `/api/match` MVP ranks investors by cosine similarity of a single investor-narrative vector against a startup pitch vector. It works, but three gaps show up quickly once real pitches hit it:

1. **Narrative ≠ behavior.** Investors overstate focus in their own copy; their portfolio tells the truth. Cosine on "we back pre-seed technical founders" doesn't distinguish between a firm that actually wrote checks into dev-tools startups and one that just claims to.
2. **No keyword precision.** A pitch mentioning "GraphQL" should surface the investor whose `thesis_points` contain "backs GraphQL infra" over a generic dev-tools investor. Dense embeddings blur exact terms.
3. **Noisy ranking inside top-K.** Cosine returns 50 decent candidates but rank 1 vs rank 8 is soft — users can't trust "top-5" without a second look.

This PR closes all three in the order that gives the most value per dollar of engineering effort. Each phase is shippable on its own and preserves the existing dense-only path as a fallback / A-B anchor.

## Scope

### In-scope

- **Portfolio-centroid vector** per row (new `portfolio_embedding` field). Mean of per-portfolio-company description embeddings.
- **Blended cosine scoring** in `/api/match`: `w · cos(pitch, investor_vec) + (1−w) · cos(pitch, portfolio_vec)`; default `w = 0.6`.
- **BM25 sparse index** built per-request over `thesis_points + sectors_l2 + portfolio names/descriptions + thesis + background`.
- **Reciprocal Rank Fusion (RRF)** to merge dense + sparse top-50 into a single ranked list.
- **Cross-encoder rerank** (opt-in via `mode=deep`): Gemini Flash scores the RRF top-50 pairs and returns the top-K.
- UI: score breakdown on each result card (`narrative 0.74 · portfolio 0.68 → 0.72`), "Deep match" toggle with cost estimate.

### Out of scope (deferred)

- Dedicated vector DB (pgvector / Turbopuffer / Pinecone). Firestore scan is fine below ~25k rows.
- Fine-tuning the embedding model on VC-domain data.
- Persisting the BM25 index (built per request for now; 60s in-memory cache).
- Negative-signal extraction ("doesn't invest in consumer") — separate improvement worth its own PR.
- Vendor cross-encoders (Cohere Rerank, Voyage Rerank).
- User-visible reasoning traces ("matched because portfolio includes Stellate, GraphQL infra") — could follow rerank naturally once it's in.

## Phase 1 — Portfolio centroid (do first)

### What changes

New Row fields in `src/lib/firestore/schema.ts`:
- `portfolio_embedding: number[] | null`
- `portfolio_embedding_text_hash: string | null`
- `portfolio_embedding_updated_at: string | null`

Reuses the existing `embedding_model` field — both vectors always come from the same model, so storing it twice is redundant. If `EMBEDDING_MODEL` changes between runs, both vectors are invalidated together.

New helper in `src/lib/embed.ts`:
- `buildPortfolioText(row)` — joins `portfolio_companies[].name` and `description`, one line per company. Returns empty string when no company has a non-null `description` (centroid over names alone is too noisy to be worth the embed).

Modified `src/lib/orchestrator/step-runner.ts:finalizeRow()`:
- After the existing investor embed, compute the portfolio embed. Skip when `buildPortfolioText()` returns empty, or when the hash matches and model hasn't changed. Failures are soft (logged, row stays with the old portfolio vector, if any).

Modified `src/app/api/match/route.ts`:
- Compute `investor_score = cos(pitch, row.embedding)` and `portfolio_score = cos(pitch, row.portfolio_embedding)` separately.
- Blend: `score = w · investor_score + (1 − w) · portfolio_score`, where `w = env.MATCH_PORTFOLIO_WEIGHT ?? 0.6`.
- When `portfolio_embedding` is null, fall back to `investor_score` alone (don't penalize rows without portfolio data).
- Return per-component scores in the result payload so the UI can show the breakdown.

New env var `MATCH_PORTFOLIO_WEIGHT` in `src/lib/env.ts` (default `0.6`). Exposed so the blend can be tuned without a redeploy.

Modified `src/app/match/page.tsx`:
- Result card shows `narrative 0.74 · portfolio 0.68 → 0.72` beneath the score chip.
- Narrative-only rows (no portfolio) show just the narrative score with a `"no portfolio"` subtitle.

Extended `scripts/backfill-phases.mjs` (or a new `scripts/embed-all.mjs`):
- Walks every row, computes the portfolio embedding when missing/stale. Same provider, same key.

### Why first

- **Single new field, zero new dependencies.** Embedding provider is wired; the helper is 10 lines. No new packages, no index, no infra.
- **Highest single-signal ROI.** Portfolio is the one signal every investor-matching tool advertises and most get wrong because they don't actually harvest descriptions. We already do (Phase 1 extraction pulls them).
- **Backwards compatible.** Rows without portfolio embeddings still match via narrative. The feature gets better as more rows get enriched, rather than requiring a coordinated cutover.

### Files

- `src/lib/firestore/schema.ts` — add 3 fields.
- `src/lib/embed.ts` — add `buildPortfolioText`, `embedPortfolioRow`. Reuse `embedText`.
- `src/lib/orchestrator/step-runner.ts` — mirror the existing embed block.
- `src/app/api/match/route.ts` — blend scores; return per-component breakdown.
- `src/app/match/page.tsx` — render breakdown.
- `src/lib/env.ts` — `MATCH_PORTFOLIO_WEIGHT`.
- `scripts/backfill-phases.mjs` or new `scripts/embed-all.mjs`.

## Phase 2 — BM25 + RRF fusion (do second)

### What changes

New module `src/lib/match/bm25.ts`:
- `tokenize(text)` — lowercase, split on `[^\w]+`, drop English stopwords (small hardcoded list), skip stemming in v1.
- `buildIndex(docs)` — doc = `{ id, tokens[] }`. Computes IDF and per-doc term frequencies.
- `search(index, query, limit)` — BM25 with `k1 = 1.2`, `b = 0.75`.

New module `src/lib/match/rrf.ts`:
- `fuse(rankedLists, k = 60)` — Reciprocal Rank Fusion. Returns a single ranked list keyed by doc id.

New flow in `/api/match` (unchanged endpoint shape):
1. Embed pitch.
2. Hard filter → eligible rows.
3. Dense cosine (existing) → top-50 with blended scores.
4. Build BM25 index over eligible rows' tokens (cached 60s on `(row_count, max last_enriched_at)`).
5. Query BM25 → top-50.
6. RRF fuse → top-K.

BM25 text per row: concatenate `thesis + background + thesis_points + sectors_l2 + portfolio names/descriptions`. Same fields the dense vector covers, but as raw tokens so exact-term matches surface.

Query-param `mode=fast` keeps dense-only available for A/B comparison against the fused default.

### Why second

- Purely additive — the dense result remains available via `mode=fast`.
- Catches exact-term queries (canonical example: "GraphQL" should lift the investor whose page literally says GraphQL).
- No new provider, no storage changes, no schema changes. The index is ephemeral.

### Files

- `src/lib/match/bm25.ts` — new.
- `src/lib/match/rrf.ts` — new.
- `src/app/api/match/route.ts` — add fusion step + `mode` param.

## Phase 3 — Cross-encoder rerank (opt-in, do last)

### What changes

New module `src/lib/match/rerank.ts`:
- `rerank(pitch, candidates, limit)` — calls Gemini Flash with each `(pitch, investor_summary)` pair and asks for a 0-10 fit score via structured JSON response. Runs in parallel batches of 10.
- `investor_summary` is a compact 800-char projection of the row (name, investor_type, sectors, stages, thesis, first 5 thesis_points, first 8 portfolio names+descriptions).

New flow when `mode=deep` is set:
1-6 same as Phase 2 (fused top-50).
7. Call `rerank(pitch, top50, K)`. Replace fused rank with rerank score.
8. Return top-K.

UI on `/match`:
- Toggle for "Deep match" next to the "Find investors" button.
- On enable, shows estimated cost ("≈ 5¢, 3–5s") before firing.
- Results display the reranker score alongside the blend, so users can see when the reranker disagreed with fusion.

### Why last

- Slowest and most expensive step — 50 LLM calls per query at ~0.1¢ each.
- Operates on the *fused* top-50, so Phase 2 has to land first to get the recall benefit.
- Opt-in, not default — protects the fast path from the added latency for casual browsing.

### Files

- `src/lib/match/rerank.ts` — new.
- `src/app/api/match/route.ts` — dispatch on `mode=deep`.
- `src/app/match/page.tsx` — deep-match toggle + cost estimate.

## Critical files

Schema / data
- `src/lib/firestore/schema.ts`
- `src/lib/embed.ts`

Server
- `src/lib/orchestrator/step-runner.ts` — `finalizeRow()` block that auto-embeds
- `src/app/api/match/route.ts`
- `src/lib/env.ts`

UI
- `src/app/match/page.tsx`

New
- `src/lib/match/bm25.ts`
- `src/lib/match/rrf.ts`
- `src/lib/match/rerank.ts`

Scripts
- `scripts/backfill-phases.mjs` (extend) OR `scripts/embed-all.mjs` (new)

## Cost envelope

| Change               | Ingest-side cost       | Query-side cost         | New storage per row     |
|----------------------|------------------------|-------------------------|-------------------------|
| Portfolio centroid   | +1 embed/row (<$0.001) | 0                        | 768 floats (~6 KB)       |
| BM25 + RRF           | 0                      | ~50ms index build       | 0 persistent            |
| Cross-encoder rerank | 0                      | ~5¢ per query, ~3–5s    | 0                        |

## Verification

### Phase 1 — portfolio centroid
1. Pick a row with ≥5 portfolio companies and good descriptions (manually confirm via drawer).
2. Submit a pitch adjacent to one of the actual portfolio companies. Verify the investor ranks top-1 **and** `portfolio_score > investor_score` on that result.
3. Submit a pitch orthogonal to their portfolio but close to their stated thesis. Verify they still rank reasonably via narrative alone, and the breakdown shows `investor_score` dominating.
4. Log per-component scores in the dev console to support manual tuning of the blend weight.

### Phase 2 — BM25 + RRF
1. Construct a query with a term that appears verbatim in exactly one investor's `thesis_points` and nowhere else (e.g. "GraphQL", "embedded finance", "circular economy").
2. Verify BM25 ranks that investor top-1 and RRF keeps them in the top-3 even when dense cosine puts them mid-list.
3. A/B: send the same pitch with `mode=fast` (dense-only) vs default (fused). Compare top-5 by hand on 5 sample pitches.

### Phase 3 — rerank
1. Build a small hand-labeled gold set: 10 pitches × 5 expected investor IDs each.
2. Measure top-5 agreement vs dense-only and vs fused (Phase 2).
3. Ship only if rerank improves top-5 precision by ≥15% over fused — otherwise the latency isn't worth it.

## Open questions

- **Weight `w` for the blend.** Starting at 0.6 / 0.4 is a guess. Expose via env until there are enough real queries to tune empirically.
- **Centroid vs max-sim for portfolio.** Centroid is smooth but hides single-company adjacency. `max(cos(pitch, company_i))` would surface "they invested in one exact analog". Worth considering `0.7 · centroid + 0.3 · max` once there are more descriptions to draw from.
- **Stopword list.** Default English-only; revisit when non-English investor copy becomes material.
- **BM25 index caching.** 60s TTL keyed on row count + max `last_enriched_at` is simple. If query volume grows, move to an external index (Typesense, Elastic) or Firestore's native vector + full-text.
- **Reranker model.** Default to Gemini Flash since it's already wired. If precision becomes the bottleneck, a domain-trained reranker (Cohere Rerank 3.5, Voyage Rerank-2) costs more but does meaningfully better on out-of-distribution pairs — worth testing if Phase 3 doesn't hit the 15% precision bar.
