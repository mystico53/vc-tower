#!/usr/bin/env node
// Read-only: for every row with scrape steps, report which pages were scraped
// (homepage vs portfolio-like subpage vs other) and portfolio description coverage.
// Usage (from web/): node --env-file=.env.local scripts/portfolio-coverage.mjs
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(projectId && clientEmail && privateKey ? { credential: cert({ projectId, clientEmail, privateKey }), projectId } : { credential: applicationDefault(), projectId });
}
const db = getFirestore();
const PORTFOLIO = /portfolio|compan(y|ies)|investments?|startups|founders|ventures\/?$/i;
const rows = await db.collection("projects/default/rows").where("total_steps", ">", 0).select("portfolio_companies", "website", "firm_name", "name").get();
const stat = { rows: rows.size, homepage_only: 0, with_subpage: 0, with_portfolio_page: 0, no_web_step: 0, with_any_portfolio: 0, with_described: 0, companies: 0, described: 0 };
const tools = {};
const docs = rows.docs;
for (let i = 0; i < docs.length; i += 40) {
  await Promise.all(docs.slice(i, i + 40).map(async (d) => {
    const pc = d.get("portfolio_companies") ?? [];
    const desc = pc.filter((c) => c.description).length;
    stat.companies += pc.length; stat.described += desc;
    if (pc.length) stat.with_any_portfolio++;
    if (desc) stat.with_described++;
    const steps = await d.ref.collection("steps").select("chosen_tool", "chosen_tool_args", "status").get();
    const urls = [];
    for (const s of steps.docs) {
      const t = s.get("chosen_tool"); if (!t) continue;
      tools[t] = (tools[t] ?? 0) + 1;
      if (t === "firecrawl_website" && s.get("chosen_tool_args")?.url) urls.push(String(s.get("chosen_tool_args").url));
    }
    if (urls.length === 0) { stat.no_web_step++; return; }
    const paths = urls.map((u) => { try { return new URL(u).pathname.replace(/\/$/, ""); } catch { return ""; } });
    const sub = paths.filter((p) => p.length > 0);
    if (sub.length === 0) stat.homepage_only++; else stat.with_subpage++;
    if (sub.some((p) => PORTFOLIO.test(p))) stat.with_portfolio_page++;
  }));
}
console.log(JSON.stringify(stat, null, 1));
console.log("steps by tool:", JSON.stringify(tools));
