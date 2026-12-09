#!/usr/bin/env node
// Detect rows that look "complete" (completeness_score=100) but were never
// actually scraped — some import path set phase_1_status="complete" +
// phase_1_completed_at without running a single orchestrator step.
//
// VCSheet-imported rows are excluded: their seed data (partners, portfolio,
// thesis, sectors) is rich enough on its own that re-scraping the website
// usually replaces good structured fields with worse ones. The target here
// is everything ELSE that landed at 100% without orchestrator history.
//
// The smoking gun: completeness_score=100 AND total_steps=0 AND
// batch_attempts=0 AND embedding=null AND from_vcsheet!=true. A genuinely
// enriched row would have at least one of those non-zero/non-null.
//
// Default mode is dry-run: counts candidates and prints a sample. Pass
// --reset to clear the same fields /api/step/reset clears (mirrored inline
// here so the script doesn't need a Bearer token), so the next batch worker
// pass picks the rows up via the normal low-completeness ordering.
//
// Usage:
//   node --env-file=.env.local scripts/detect-stale-100.mjs
//   node --env-file=.env.local scripts/detect-stale-100.mjs --reset
//   node --env-file=.env.local scripts/detect-stale-100.mjs --reset --limit 50
//
// Env vars: same firebase-admin creds as harness-batch.mjs.

import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROJECT_ID = "default";

function parseArgs(argv) {
  const out = { reset: false, limit: Infinity, sample: 10 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--reset") out.reset = true;
    else if (a === "--limit") out.limit = Number.parseInt(argv[++i], 10);
    else if (a === "--sample") out.sample = Number.parseInt(argv[++i], 10);
    else if (a === "--help" || a === "-h") {
      console.log(
        "node --env-file=.env.local scripts/detect-stale-100.mjs " +
          "[--reset] [--limit N] [--sample 10]",
      );
      process.exit(0);
    }
  }
  if (!Number.isFinite(out.sample) || out.sample < 0) out.sample = 10;
  return out;
}

function initFirebase() {
  if (getApps().length > 0) return;
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (projectId && clientEmail && privateKey) {
    initializeApp({ credential: cert({ projectId, clientEmail, privateKey }), projectId });
    return;
  }
  const fallbackProjectId = projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  try {
    initializeApp(fallbackProjectId
      ? { credential: applicationDefault(), projectId: fallbackProjectId }
      : { credential: applicationDefault() });
  } catch (e) {
    throw new Error(
      `firebase-admin init failed: ${e.message}. ` +
      `Either set FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY in .env.local, ` +
      `or point GOOGLE_APPLICATION_CREDENTIALS at a service-account JSON file.`,
    );
  }
}

// Mirror of computeMissingFields() in src/lib/firestore/missing-fields.ts.
// Kept inline so the script doesn't need a TS toolchain — same 4 buckets
// the import script and the orchestrator both already replicate.
function computeMissingFields(row) {
  const missing = [];
  if (!row.sectors_l1 || row.sectors_l1.length === 0) missing.push("sectors");
  if (!row.thesis) missing.push("thesis");
  if (!row.email && !row.linkedin && !row.website) missing.push("any_contact");
  if ((!row.countries_invest || row.countries_invest.length === 0) && !row.hq_country) {
    missing.push("geo");
  }
  return missing;
}

function computeCompletenessScore(missing) {
  const TOTAL = 4;
  const filled = Math.max(0, TOTAL - missing.length);
  return Math.round((100 * filled) / TOTAL);
}

// A row is "stale-100" when the seed import marked it complete without ever
// running the orchestrator. We require ALL of these because each one alone
// has legitimate non-stale cases (e.g. a freshly imported row briefly has
// embedding=null before the first batch fires), but the conjunction is the
// fingerprint of "imported and never touched again."
function isStale(row) {
  if (row.completeness_score !== 100) return false;
  // Exclude VCSheet-sourced rows: their seed data is structured and rich,
  // and the rerun tends to replace partners/portfolio_companies with empty
  // arrays. We only want stale-100 rows from other import paths.
  if (row.from_vcsheet === true) return false;
  if ((row.total_steps ?? 0) !== 0) return false;
  if ((row.batch_attempts ?? 0) !== 0) return false;
  if ((row.tool_budget_cents_used ?? 0) !== 0) return false;
  if (row.embedding != null) return false;
  if (row.last_batch_attempt_at != null) return false;
  return true;
}

// Mirror /api/step/reset/route.ts — clear the same orchestrator-computed
// fields, leave identity + seed-only fields alone, recompute missing_fields
// + completeness_score against the cleared state, and wipe the steps
// subcollection. Driving it inline avoids the Bearer-token requirement on
// the HTTP endpoint and keeps the operation atomic-ish per row.
async function resetRow(db, rowId, rowSnap) {
  const rowRef = db.doc(`projects/${DEFAULT_PROJECT_ID}/rows/${rowId}`);

  const stepsCol = rowRef.collection("steps");
  while (true) {
    const snap = await stepsCol.limit(450).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    if (snap.size < 450) break;
  }

  const cleared = {
    stages: [],
    stages_openvc: [],
    stages_raw: null,
    sectors_l1: [],
    sectors_l2: [],
    sectors_raw: null,
    thesis: null,
    background: null,
    thesis_points: [],
    notes: null,
    check_min_usd: null,
    check_max_usd: null,
    check_bands: [],
    check_raw: null,
    hq_country: null,
    hq_address: null,
    countries_invest: [],
    num_investments_band: null,
    completeness_score: 0,
    partners: [],
    portfolio_companies: [],
    x_voice_summary: null,
    x_recent_posts: [],
    scrape_status: null,
    scrape_status_reason: null,
    phase_1_status: null,
    phase_2_status: "not_started",
    phase_1_budget_cents_used: 0,
    phase_2_budget_cents_used: 0,
    phase_1_budget_cents_override: null,
    phase_2_budget_cents_override: null,
    phase_1_completed_at: null,
    phase_2_started_at: null,
    phase_2_completed_at: null,
    embedding: null,
    embedding_text_hash: null,
    embedding_model: null,
    embedding_updated_at: null,
  };
  const merged = { ...rowSnap, ...cleared };
  const recomputed = computeMissingFields(merged);
  await rowRef.update({
    ...cleared,
    total_steps: 0,
    tool_budget_cents_used: 0,
    last_enriched_at: null,
    missing_fields: recomputed,
    completeness_score: computeCompletenessScore(recomputed),
  });
  return computeCompletenessScore(recomputed);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initFirebase();
  const db = getFirestore();

  // Single-key query — the from_vcsheet filter happens client-side because
  // Firestore "!=" excludes docs where the field is missing entirely, and
  // some non-VCSheet rows may not have the flag set at all. Cheap either
  // way: ~few thousand candidates is one paginated read.
  const rowsCol = db.collection(`projects/${DEFAULT_PROJECT_ID}/rows`);
  console.log(`[stale-100] querying completeness_score==100 (excluding from_vcsheet) ...`);
  const snap = await rowsCol.where("completeness_score", "==", 100).get();
  console.log(`[stale-100] candidate pool: ${snap.size} rows at 100%`);

  const stale = [];
  for (const doc of snap.docs) {
    const row = doc.data();
    if (isStale(row)) stale.push({ id: doc.id, row });
  }
  console.log(`[stale-100] stale-100 (never actually scraped): ${stale.length} rows`);

  if (stale.length === 0) {
    console.log(`[stale-100] nothing to do.`);
    return;
  }

  const sample = stale.slice(0, args.sample);
  console.log();
  console.log(`first ${sample.length} sample rows:`);
  console.log(`id        name                                  last_enriched_at`);
  console.log(`-`.repeat(90));
  for (const { id, row } of sample) {
    const name = (row.name ?? row.firm_name ?? "?").slice(0, 36).padEnd(36);
    console.log(`${String(id).padEnd(9)} ${name}  ${row.last_enriched_at ?? "-"}`);
  }

  if (!args.reset) {
    console.log();
    console.log(`[stale-100] dry run. Pass --reset to clear orchestrator state on these rows.`);
    console.log(`[stale-100] After reset, completeness drops below 100 and the batch worker`);
    console.log(`            (lowest-completeness-first) will pick them up on the next pass.`);
    return;
  }

  const targets = Number.isFinite(args.limit) ? stale.slice(0, args.limit) : stale;
  console.log();
  console.log(`[stale-100] resetting ${targets.length} rows ...`);
  let okCount = 0;
  let failCount = 0;
  for (let i = 0; i < targets.length; i++) {
    const { id, row } = targets[i];
    try {
      const newScore = await resetRow(db, id, row);
      okCount += 1;
      if ((i + 1) % 25 === 0 || i === targets.length - 1) {
        console.log(`[stale-100] reset ${i + 1}/${targets.length} (last id=${id} -> ${newScore}%)`);
      }
    } catch (e) {
      failCount += 1;
      console.error(`[stale-100] reset failed for ${id}: ${e.message}`);
    }
  }
  console.log();
  console.log(`[stale-100] done. reset_ok=${okCount} reset_failed=${failCount}`);
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
