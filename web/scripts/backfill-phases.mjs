#!/usr/bin/env node
// One-time backfill: derive phase_1_status / phase_2_status for rows that
// were enriched before the Phase 1 / Phase 2 split existed.
//
// Rule: if the row has no phase_1_status set, read its steps and its legacy
// scrape_status to infer a best-effort Phase 1 outcome. Phase 2 is derived
// from whether any LinkedIn/Grok/VCSheet step has run.
//
// Safe to re-run. Rows that already have phase_1_status written are skipped.
//
// Usage:
//   node --env-file=.env.local scripts/backfill-phases.mjs [--yes] [--dry-run]
//     [--project-id default]

import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROJECT_ID = "default";

const PHASE_2_TOOLS = new Set([
  "linkedin_profile",
  "linkedin_company",
  "grok_x_lookup",
  "vcsheet_lookup",
]);

function parseArgs(argv) {
  const out = { yes: false, dryRun: false, projectId: DEFAULT_PROJECT_ID };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--project-id") out.projectId = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "node --env-file=.env.local scripts/backfill-phases.mjs [--yes] [--dry-run] [--project-id default]",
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

function derivePhase1Status(row, steps) {
  const phase1Steps = steps.filter(
    (s) => s.chosen_tool !== null && !PHASE_2_TOOLS.has(s.chosen_tool),
  );
  if (phase1Steps.length === 0) return null;
  const missing = Array.isArray(row.missing_fields) ? row.missing_fields : [];
  if (missing.length === 0) return "complete";
  const allErrored = phase1Steps.every((s) => s.status === "error");
  if (allErrored) return "error_only";
  const zeroExtract = phase1Steps.filter((s) => {
    const extracted =
      s.extracted_fields && typeof s.extracted_fields === "object"
        ? Object.keys(s.extracted_fields).length
        : 0;
    return extracted === 0;
  });
  if (phase1Steps.length >= 2 && zeroExtract.length === phase1Steps.length) {
    return "dead_site";
  }
  return "partial";
}

function derivePhase2Status(steps) {
  const phase2Steps = steps.filter(
    (s) => s.chosen_tool && PHASE_2_TOOLS.has(s.chosen_tool),
  );
  if (phase2Steps.length === 0) return "not_started";
  const allErrored = phase2Steps.every((s) => s.status === "error");
  if (allErrored) return "error_only";
  const anySucceeded = phase2Steps.some((s) => {
    if (s.status !== "done") return false;
    const n =
      s.extracted_fields && typeof s.extracted_fields === "object"
        ? Object.keys(s.extracted_fields).length
        : 0;
    return n > 0;
  });
  const anyErrored = phase2Steps.some((s) => s.status === "error");
  if (anySucceeded && !anyErrored) return "complete";
  return "partial";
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
    if (row.phase_1_status !== undefined && row.phase_1_status !== null) continue;
    if ((row.total_steps ?? 0) === 0) continue;
    const stepsSnap = await doc.ref.collection("steps").orderBy("idx", "asc").get();
    const steps = stepsSnap.docs.map((d) => d.data());
    const p1 = derivePhase1Status(row, steps);
    const p2 = derivePhase2Status(steps);
    if (p1 === null && p2 === "not_started") continue;
    const patch = {};
    if (p1 !== null) patch.phase_1_status = p1;
    if (p2 !== "not_started") patch.phase_2_status = p2;
    // Backfill phase budgets so the drawer meters look sensible. We attribute
    // the cost to the phase the tool belongs to; unattributed steps (stop /
    // errored-before-cost) contribute zero.
    let p1Cents = 0;
    let p2Cents = 0;
    for (const s of steps) {
      const cost = typeof s.tool_cost_cents === "number" ? s.tool_cost_cents : 0;
      if (cost <= 0 || !s.chosen_tool) continue;
      if (PHASE_2_TOOLS.has(s.chosen_tool)) p2Cents += cost;
      else p1Cents += cost;
    }
    if (p1Cents > 0) patch.phase_1_budget_cents_used = p1Cents;
    if (p2Cents > 0) patch.phase_2_budget_cents_used = p2Cents;
    plans.push({ ref: doc.ref, id: doc.id, patch });
  }

  console.log(`Rows to patch: ${plans.length}`);
  if (plans.length === 0) return;

  // Show the first handful so the operator can sanity-check the derivation
  // before committing.
  for (const p of plans.slice(0, 10)) {
    console.log(`  ${p.id} → ${JSON.stringify(p.patch)}`);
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

  let ok = 0;
  const failures = [];
  for (const p of plans) {
    try {
      await p.ref.update(p.patch);
      ok += 1;
    } catch (e) {
      failures.push({ id: p.id, error: e.message });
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
