#!/usr/bin/env node
// Print the links found on the scraped pages of rows (to see why no portfolio page was picked).
// Usage (from web/): node --env-file=.env.local scripts/show-links.mjs <rowId>...
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(projectId && clientEmail && privateKey ? { credential: cert({ projectId, clientEmail, privateKey }), projectId } : { credential: applicationDefault(), projectId });
}
const db = getFirestore();
for (const id of process.argv.slice(2)) {
  const row = (await db.doc(`projects/default/rows/${id}`).get()).data();
  const steps = await db.collection(`projects/default/rows/${id}/steps`).orderBy("idx").get();
  for (const s of steps.docs) {
    const d = s.data();
    if (d.chosen_tool !== "firecrawl_website") continue;
    const raw = d.tool_raw_output ?? {};
    const data = raw.data ?? raw;
    const md = String(data.markdown ?? "");
    const links = new Set([...(data.links ?? []), ...[...md.matchAll(/\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => m[1])]);
    let host = ""; try { host = new URL(row.website).hostname.replace(/^www\./, ""); } catch {}
    const own = [...links].filter((l) => l.includes(host)).map((l) => l.replace(/^https?:\/\/[^/]+/, "")).filter((p) => p.length > 1);
    console.log(`${row.firm_name ?? row.name} | ${d.chosen_tool_args?.url} | status ${d.status} | md ${md.length} chars | ${links.size} links | own paths: ${[...new Set(own)].slice(0, 25).join(" ")}`);
  }
}
