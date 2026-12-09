#!/usr/bin/env node
// Print the stored steps of one row (tool, status, error kind, reasoning).
// Usage (from web/): node --env-file=.env.local scripts/show-steps.mjs <rowId>
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(projectId && clientEmail && privateKey ? { credential: cert({ projectId, clientEmail, privateKey }), projectId } : { credential: applicationDefault(), projectId });
}
const snap = await getFirestore().collection(`projects/default/rows/${process.argv[2]}/steps`).orderBy("idx").get();
for (const d of snap.docs) {
  const s = d.data();
  console.log(s.idx, s.status, s.chosen_tool, JSON.stringify(s.chosen_tool_args ?? null), "| kind:", s.error_kind, "| err:", String(s.error_message ?? "").slice(0, 90), "|", String(s.decision_reasoning ?? "").slice(0, 110), "| raw:", JSON.stringify(s.tool_raw_output ?? null).slice(0, 160));
}
