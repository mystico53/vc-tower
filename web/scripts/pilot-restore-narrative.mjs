#!/usr/bin/env node
// Repair rows where a pilot scrape replaced or cut a substantial imported
// `background` / `thesis`. Reads the before/after snapshots written by
// pilot-scrape.mjs and, for each row whose current text no longer contains
// the full original, writes back "original + what the scrape added".
// Dry-run by default; pass --write to apply.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/pilot-restore-narrative.mjs <snapshots.json> [--write]

import { readFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const [snapPath, flag] = process.argv.slice(2);
if (!snapPath) {
  console.error("usage: pilot-restore-narrative.mjs <snapshots.json> [--write]");
  process.exit(1);
}
const write = flag === "--write";

if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  initializeApp(
    projectId && clientEmail && privateKey
      ? { credential: cert({ projectId, clientEmail, privateKey }), projectId }
      : { credential: applicationDefault(), projectId },
  );
}
const db = getFirestore();

const MIN_CHARS = 300;
let fixed = 0;
for (const r of JSON.parse(readFileSync(snapPath, "utf8"))) {
  if (!r.before) continue;
  const ref = db.doc(`projects/default/rows/${r.id}`);
  const current = (await ref.get()).data();
  if (!current) continue;
  const patch = {};
  for (const field of ["background", "thesis"]) {
    const before = typeof r.before[field] === "string" ? r.before[field].trim() : "";
    const now = typeof current[field] === "string" ? current[field].trim() : "";
    if (before.length < MIN_CHARS || now.includes(before)) continue;
    // Drop the lead-in the scrape copied from the original, keep the rest.
    let shared = 0;
    while (shared < before.length && shared < now.length && before[shared] === now[shared]) shared += 1;
    const addition = (shared >= 80 ? now.slice(shared) : now).replace(/^[\s·•\-–—,.;:]+/, "").trim();
    patch[field] = addition.length >= 40 ? `${before}\n\n${addition}`.slice(0, 4000) : before;
  }
  if (Object.keys(patch).length === 0) continue;
  fixed += 1;
  console.log(`${write ? "restoring" : "would restore"} ${Object.keys(patch).join(", ")} on ${r.name} [${r.id}]`);
  if (write) await ref.update(patch);
}
console.log(`${fixed} row(s) ${write ? "repaired" : "need repair"}${write ? " — run embed-backfill to refresh their vectors" : ""}`);
