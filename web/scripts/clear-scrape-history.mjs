#!/usr/bin/env node
// Let rows be scraped again WITHOUT wiping their data. The harness "reset"
// also clears thesis, sectors, portfolio and so on, which destroys imported
// rows; this only deletes the step history and zeroes the step counters.
// Dry-run by default; pass --write to apply.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/clear-scrape-history.mjs <ids.json> [--write]
import { readFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const [idsPath, flag] = process.argv.slice(2);
if (!idsPath) {
  console.error("usage: clear-scrape-history.mjs <ids.json> [--write]");
  process.exit(1);
}
const write = flag === "--write";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(
    projectId && clientEmail && privateKey
      ? { credential: cert({ projectId, clientEmail, privateKey }), projectId }
      : { credential: applicationDefault(), projectId },
  );
}
const db = getFirestore();
for (const id of JSON.parse(readFileSync(idsPath, "utf8"))) {
  const ref = db.doc(`projects/default/rows/${id}`);
  const steps = await ref.collection("steps").get();
  console.log(`${write ? "clearing" : "would clear"} ${steps.size} step(s) on ${id}`);
  if (!write) continue;
  const batch = db.batch();
  steps.docs.forEach((d) => batch.delete(d.ref));
  batch.update(ref, {
    total_steps: 0,
    phase_1_status: null,
    phase_1_completed_at: null,
    scrape_status: null,
    scrape_status_reason: null,
  });
  await batch.commit();
}
