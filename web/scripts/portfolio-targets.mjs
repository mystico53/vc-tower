#!/usr/bin/env node
// List scraped rows that the portfolio-page step could still help: a website,
// fewer than 8 described portfolio companies, and room under the step cap.
// Usage (from web/): node --env-file=.env.local scripts/portfolio-targets.mjs <out-prefix> [--chunk 150]
import { writeFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(projectId && clientEmail && privateKey ? { credential: cert({ projectId, clientEmail, privateKey }), projectId } : { credential: applicationDefault(), projectId });
}
const [prefix, ...rest] = process.argv.slice(2);
const ci = rest.indexOf("--chunk");
const chunk = ci >= 0 ? Number.parseInt(rest[ci + 1], 10) : 150;
const cap = Number.parseInt(process.env.STEP_MAX_PER_ROW ?? "5", 10);
const snap = await getFirestore().collection("projects/default/rows").where("total_steps", ">", 0).select("portfolio_companies", "website", "total_steps").get();
const stat = { scraped: snap.size, no_website: 0, enough_described: 0, at_step_cap: 0, targets: 0 };
const ids = [];
for (const d of snap.docs) {
  const described = (d.get("portfolio_companies") ?? []).filter((c) => c.description).length;
  if (!/^https?:\/\//i.test(d.get("website") ?? "") || /linkedin\.com/i.test(d.get("website"))) stat.no_website++;
  else if (described >= 8) stat.enough_described++;
  else if (d.get("total_steps") > cap - 2) stat.at_step_cap++;
  else ids.push(d.id);
}
stat.targets = ids.length;
console.log(JSON.stringify(stat), "step cap", cap);
for (let i = 0, n = 1; i < ids.length; i += chunk, n++) writeFileSync(`${prefix}-${n}.json`, JSON.stringify(ids.slice(i, i + chunk)));
console.log(`${Math.ceil(ids.length / chunk)} file(s) written as ${prefix}-N.json`);
