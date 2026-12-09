#!/usr/bin/env node
// One-time backfill: compute richness_score for every row.
//
// Richness measures informational *depth* of the basic-info layer
// (background prose + thesis_points + sectors_l2 + stages + check range +
// countries_invest), distinct from completeness which only checks bucket
// presence. Mirrors web/src/lib/firestore/missing-fields.ts → keep the
// thresholds in sync if you tune one. Safe to re-run; idempotent.
//
// Usage:
//   node --env-file=.env.local scripts/backfill-richness.mjs [--yes] [--dry-run]
//     [--project-id default]

import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROJECT_ID = "default";

function parseArgs(argv) {
  const out = { yes: false, dryRun: false, projectId: DEFAULT_PROJECT_ID };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--project-id") out.projectId = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "node --env-file=.env.local scripts/backfill-richness.mjs [--yes] [--dry-run] [--project-id default]",
      );
      process.exit(0);
    }
  }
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
  const fallbackProjectId =
    projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  initializeApp(
    fallbackProjectId
      ? { credential: applicationDefault(), projectId: fallbackProjectId }
      : { credential: applicationDefault() },
  );
}

// Mirror of computeRichnessScore() in src/lib/firestore/missing-fields.ts.
// Keep in sync.
function computeRichnessScore(row) {
  let score = 0;

  const bgWords = row.background ? row.background.trim().split(/\s+/).filter(Boolean).length : 0;
  if (bgWords >= 251) score += 25;
  else if (bgWords >= 81) score += 20;
  else if (bgWords >= 1) score += 10;

  const tpCount = Array.isArray(row.thesis_points) ? row.thesis_points.length : 0;
  if (tpCount >= 5) score += 25;
  else if (tpCount >= 3) score += 20;
  else if (tpCount >= 1) score += 10;

  const l2Count = Array.isArray(row.sectors_l2) ? row.sectors_l2.length : 0;
  if (l2Count >= 3) score += 15;
  else if (l2Count >= 1) score += 8;

  const stagesCount = Array.isArray(row.stages) ? row.stages.length : 0;
  if (stagesCount >= 1) score += 12;

  if (row.check_min_usd != null && row.check_max_usd != null) score += 11;

  const ciCount = Array.isArray(row.countries_invest) ? row.countries_invest.length : 0;
  if (ciCount >= 4) score += 12;
  else if (ciCount >= 2) score += 8;
  else if (ciCount >= 1) score += 4;

  return Math.min(100, score);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initFirebase();
  const db = getFirestore();

  const rowsCol = db.collection(`projects/${args.projectId}/rows`);
  const rowsSnap = await rowsCol.get();
  console.log(`Scanning ${rowsSnap.size} rows in project "${args.projectId}"…`);

  const plans = [];
  for (const doc of rowsSnap.docs) {
    const row = doc.data();
    const next = computeRichnessScore(row);
    const prev = typeof row.richness_score === "number" ? row.richness_score : null;
    if (prev === next) continue;
    plans.push({ ref: doc.ref, id: doc.id, prev, next });
  }

  console.log(`Rows to patch: ${plans.length} (of ${rowsSnap.size})`);
  if (plans.length === 0) return;

  // Distribution preview (deciles) so the operator can sanity-check before
  // committing.
  const deciles = Array(10).fill(0);
  for (const p of plans) {
    const idx = Math.min(9, Math.floor(p.next / 10));
    deciles[idx]++;
  }
  console.log("Richness distribution (after patch):");
  for (let i = 0; i < 10; i++) {
    const lo = i * 10;
    const hi = i === 9 ? 100 : lo + 9;
    console.log(`  ${String(lo).padStart(3)}–${String(hi).padStart(3)}: ${deciles[i]}`);
  }

  for (const p of plans.slice(0, 10)) {
    console.log(`  ${p.id}: ${p.prev ?? "—"} → ${p.next}`);
  }
  if (plans.length > 10) console.log(`  … and ${plans.length - 10} more`);

  if (args.dryRun) {
    console.log("Dry run — no writes.");
    return;
  }
  if (!args.yes) {
    const rl = readline.createInterface({ input, output });
    const answer = await rl.question(`Apply ${plans.length} patches? [y/N] `);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Aborted.");
      return;
    }
  }

  // Firestore batched writes — up to 500 ops per commit. Cuts 4k+ sequential
  // round-trips down to ~10 commits.
  const BATCH_SIZE = 500;
  let ok = 0;
  const failures = [];
  for (let i = 0; i < plans.length; i += BATCH_SIZE) {
    const chunk = plans.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    for (const p of chunk) batch.update(p.ref, { richness_score: p.next });
    try {
      await batch.commit();
      ok += chunk.length;
      console.log(`  Patched ${ok}/${plans.length}…`);
    } catch (e) {
      // Whole-batch failure (e.g. one ref doesn't exist anymore). Fall back to
      // per-row writes for this chunk so we can pinpoint and skip the offender
      // instead of losing the rest of the batch.
      console.log(`  Batch ${i / BATCH_SIZE + 1} failed (${e.message}); retrying per-row…`);
      for (const p of chunk) {
        try {
          await p.ref.update({ richness_score: p.next });
          ok += 1;
        } catch (innerErr) {
          failures.push({ id: p.id, error: innerErr.message });
        }
      }
      console.log(`  Patched ${ok}/${plans.length}…`);
    }
  }
  console.log(`Patched ${ok}/${plans.length} rows.`);
  if (failures.length > 0) {
    console.log(`Failures (${failures.length}):`);
    for (const f of failures) console.log(`  ${f.id} — ${f.error}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
