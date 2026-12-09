import type { Firestore } from "firebase-admin/firestore";
import { paths, type Row } from "./schema";
import { computeMissingFields } from "./missing-fields";

// Numeric ID where orchestrator-spawned firm rows begin. Source-ingested
// rows use IDs from the upstream SQLite (typically < 1M), so anything ≥
// this constant is guaranteed to be a discovered row. Encoded in the
// counter doc so future runs pick up where we left off.
const DISCOVERED_FIRM_ID_START = 10_000_000;
const COUNTER_NAME = "discovered_firms";

export type DiscoveryInput = {
  apex_domain: string;       // doc ID for firms_by_domain — normalized, lowercase
  website: string;           // full URL stored on the firm row's row.website
  firm_name_hint: string | null;
  signal: "strong" | "medium";
  parent_hit_title: string;  // evidence trail for quality_flags
};

export type DiscoveryResult = {
  firm_row_id: string;       // numeric-as-string row ID of the firm row
  created: boolean;          // true on first discovery, false on dedup hit
};

// Build the initial document for a newly-discovered firm row. Mirrors the
// shape ingest produces so the row passes through the rest of the pipeline
// (computeRichnessScore / batch pool / drawer rendering) without special
// cases. Phase 1 will fill the actual content when the batch picks it up.
function buildDiscoveredFirmDoc(input: DiscoveryInput): Partial<Row> {
  const missing_fields = computeMissingFields({
    thesis: null,
    background: null,
    thesis_points: [],
    email: null,
    linkedin: null,
    website: input.website,
  });
  const evidence = `discovered_from_person:${input.signal}: ${input.parent_hit_title}`;
  return {
    source: "discovered_from_person",
    source_row: null,
    from_vcsheet: false,
    investor_type: "vc_firm",
    kind_raw: null,
    name: null,
    person_first: null,
    person_last: null,
    firm_name: input.firm_name_hint,
    email: null,
    linkedin: null,
    website: input.website,
    twitter: null,
    logo_url: null,
    hq_address: null,
    hq_country: null,
    countries_invest: [],
    sectors_l1: [],
    sectors_l2: [],
    sectors_raw: null,
    stages: [],
    stages_openvc: [],
    stages_raw: null,
    check_min_usd: null,
    check_max_usd: null,
    check_bands: [],
    check_raw: null,
    num_investments_band: null,
    thesis: null,
    notes: null,
    favorite: false,
    background: null,
    thesis_points: [],
    x_voice_summary: null,
    x_recent_posts: [],
    partners: [],
    linkedin_profile_data: null,
    portfolio_companies: [],
    linked_firm_id: null,
    completeness_score: 50, // website set → 1 of 2 buckets filled (any_contact)
    richness_score: 0,
    missing_fields,
    quality_flags: [evidence.slice(0, 200)],
    embedding: null,
    embedding_text_hash: null,
    embedding_model: null,
    embedding_updated_at: null,
    last_enriched_at: null,
    total_steps: 0,
    tool_budget_cents_used: 0,
    phase_1_status: null,
    phase_2_status: "not_started",
    phase_1_budget_cents_used: 0,
    phase_2_budget_cents_used: 0,
    phase_1_budget_cents_override: null,
    phase_2_budget_cents_override: null,
    phase_1_completed_at: null,
    phase_2_started_at: null,
    phase_2_completed_at: null,
    batch_attempts: 0,
    zero_progress_streak: 0,
    last_batch_attempt_at: null,
    scrape_status: null,
    scrape_status_reason: null,
  };
}

// Atomically (1) dedup against firms_by_domain, (2) allocate a new row ID
// via the discovered_firms counter on first discovery, (3) create the firm
// row, and (4) write the parent's linked_firm_id. All four reads/writes go
// through a single Firestore transaction so two concurrent web_search
// completions that point to the same apex domain produce one firm row, not
// two. If the index already has an entry, no new row is created and the
// parent is just linked to the existing one.
export async function linkOrCreateDiscoveredFirm(
  db: Firestore,
  projectId: string,
  parentRowId: string,
  input: DiscoveryInput,
): Promise<DiscoveryResult> {
  const indexRef = db.doc(paths.firmByDomain(projectId, input.apex_domain));
  const counterRef = db.doc(paths.counter(projectId, COUNTER_NAME));
  const parentRef = db.doc(paths.row(projectId, parentRowId));

  return db.runTransaction(async (tx) => {
    const [indexSnap, counterSnap] = await Promise.all([
      tx.get(indexRef),
      tx.get(counterRef),
    ]);

    if (indexSnap.exists) {
      const existingRowId = indexSnap.get("row_id");
      const idNum = Number(existingRowId);
      if (typeof existingRowId === "string" && Number.isFinite(idNum)) {
        tx.update(parentRef, { linked_firm_id: idNum });
        return { firm_row_id: existingRowId, created: false };
      }
      // Corrupted index entry — fall through to create. Logged via the
      // returned result; caller can decide whether to re-write the index.
    }

    const nextId = counterSnap.exists
      ? (counterSnap.get("next_id") as number)
      : DISCOVERED_FIRM_ID_START;
    const newRowId = String(nextId);
    const newRowRef = db.doc(paths.row(projectId, newRowId));

    tx.set(newRowRef, buildDiscoveredFirmDoc(input));
    tx.set(indexRef, {
      row_id: newRowId,
      apex_domain: input.apex_domain,
      created_at: new Date().toISOString(),
      discovered_via_row_id: parentRowId,
      signal: input.signal,
    });
    tx.set(counterRef, { next_id: nextId + 1 }, { merge: true });
    tx.update(parentRef, { linked_firm_id: nextId });

    return { firm_row_id: newRowId, created: true };
  });
}
