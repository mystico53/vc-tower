#!/usr/bin/env node
// Show the scraper's global pause state; --resume clears a pause.
// Usage (from web/): node --env-file=.env.local scripts/system-state.mjs [--resume]
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(projectId && clientEmail && privateKey ? { credential: cert({ projectId, clientEmail, privateKey }), projectId } : { credential: applicationDefault(), projectId });
}
const db = getFirestore();
const path = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "projects/default/system/state";
const ref = db.doc(path);
const snap = await ref.get();
console.log(path, snap.exists ? JSON.stringify(snap.data()) : "(missing)");
if (process.argv.includes("--resume") && snap.get("paused")) {
  await ref.update({ paused: false, paused_reason: null, paused_tool: null, paused_kind: null, paused_at: null });
  console.log("resumed");
}
