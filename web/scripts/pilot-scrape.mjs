#!/usr/bin/env node
// Scrape a named list of rows through the dev harness WITHOUT resetting them
// and report what each scrape changed. Used to judge whether enrichment
// improves rows that already carry imported data, before running it widely.
//
// For each row: snapshot → POST /api/step/harness (no reset) → snapshot.
// Before/after snapshots are written to <out.json> so a row can be restored
// by hand if a scrape made it worse.
//
// Usage (from web/, dev server running):
//   node --env-file=.env.local scripts/pilot-scrape.mjs <ids.json> <out.json> [--steps 3] [--parallel 3] [--max-cents N]
//
// ids.json: ["rowId", ...]

import { readFileSync, writeFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const [idsPath, outPath, ...rest] = process.argv.slice(2);
if (!idsPath || !outPath) {
  console.error("usage: pilot-scrape.mjs <ids.json> <out.json> [--steps 3] [--parallel 3]");
  process.exit(1);
}
const opt = (name, fallback) => {
  const i = rest.indexOf(name);
  return i >= 0 ? Number.parseInt(rest[i + 1], 10) : fallback;
};
const steps = opt("--steps", 3);
const parallel = opt("--parallel", 3);
// Stop starting new rows once this much tool spend (in cents) is reached.
const maxCents = opt("--max-cents", Infinity);
// --portfolio-only: only read each firm's portfolio page, nothing else.
const portfolioOnly = rest.includes("--portfolio-only");
// --portfolio-force: read the page even when the row has 8+ described companies.
const portfolioForce = rest.includes("--portfolio-force");
// --retry-failed: read pages again whose earlier scrape failed. Use with --steps 1.
const retryFailed = rest.includes("--retry-failed");
// --direct-reader: fetch pages directly instead of through Firecrawl (free, no JavaScript).
const directReader = rest.includes("--direct-reader");
let spentCents = 0;
// The harness answers with zero steps when the scraper is globally paused
// (an upstream credit or rate-limit error). Several in a row means every
// remaining row would be skipped silently, so the run stops instead.
let zeroStepStreak = 0;
let halted = false;
const base = process.env.HARNESS_BASE_URL ?? "http://127.0.0.1:3000";
const devKey = process.env.HARNESS_DEV_KEY;
if (!devKey) {
  console.error("HARNESS_DEV_KEY is not set");
  process.exit(1);
}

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
const rowRef = (id) => db.doc(`projects/default/rows/${id}`);

async function snapshot(id) {
  const snap = await rowRef(id).get();
  if (!snap.exists) return null;
  const { embedding, ...row } = snap.data();
  void embedding;
  return row;
}

const len = (v) => (Array.isArray(v) ? v.length : 0);
const described = (row) => (row?.portfolio_companies ?? []).filter((c) => c.description).length;
const shape = (row) => ({
  richness: row?.richness_score ?? 0,
  thesis_chars: (row?.thesis ?? "").length,
  background_chars: (row?.background ?? "").length,
  thesis_points: len(row?.thesis_points),
  sectors_l2: len(row?.sectors_l2),
  partners: len(row?.partners),
  portfolio: len(row?.portfolio_companies),
  portfolio_described: described(row),
  stages: len(row?.stages),
  check: `${row?.check_min_usd ?? "?"}-${row?.check_max_usd ?? "?"}`,
});

const ids = JSON.parse(readFileSync(idsPath, "utf8"));
const results = [];
let next = 0;

async function runOne(id) {
  const before = await snapshot(id);
  if (!before) return { id, error: "row not found" };
  let body = null;
  let error = null;
  try {
    const res = await fetch(`${base}/api/step/harness`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dev-key": devKey },
      body: JSON.stringify({ rowId: id, reset: false, steps, continue_on_error: true, portfolio_only: portfolioOnly, portfolio_force: portfolioForce, retry_failed: retryFailed, direct_reader: directReader }),
      signal: AbortSignal.timeout(280_000),
    });
    body = await res.json();
    if (!res.ok) error = body?.error ?? `HTTP ${res.status}`;
  } catch (e) {
    error = e.message;
  }
  const after = await snapshot(id);
  const stepReports = body?.steps ?? [];
  return {
    id,
    name: before.firm_name ?? before.name,
    error,
    cost_cents: stepReports.reduce((n, s) => n + (s.tool_cost_cents ?? 0), 0),
    steps: stepReports.map((s) => ({
      status: s.status,
      tool: s.decision?.tool ?? s.decision?.chosen_tool ?? null,
      url: s.decision?.tool_args?.url ?? null,
      tool_error: s.tool_error,
      merged: s.merged_fields,
      blocked: (s.extracted ?? []).filter((e) => e.decision === "blocked").map((e) => `${e.field}:${e.blocked_by}`),
    })),
    before_shape: shape(before),
    after_shape: shape(after),
    before,
    after,
  };
}

await Promise.all(
  Array.from({ length: parallel }, async () => {
    while (next < ids.length && spentCents < maxCents && !halted) {
      const id = ids[next++];
      const r = await runOne(id);
      results.push(r);
      spentCents += r.cost_cents ?? 0;
      zeroStepStreak = !r.error && (r.steps ?? []).length === 0 ? zeroStepStreak + 1 : 0;
      if (zeroStepStreak >= 6) halted = true;
      const b = r.before_shape;
      const a = r.after_shape;
      console.log(
        `[${results.length}/${ids.length}] ${r.name ?? id} — ${r.error ? `ERROR ${r.error}` : `${r.steps.length} steps, ${r.cost_cents}¢`}` +
          (b && a
            ? ` | richness ${b.richness}→${a.richness} | points ${b.thesis_points}→${a.thesis_points} | l2 ${b.sectors_l2}→${a.sectors_l2} | portfolio ${b.portfolio}(${b.portfolio_described})→${a.portfolio}(${a.portfolio_described}) | partners ${b.partners}→${a.partners}`
            : ""),
      );
      for (const s of r.steps ?? []) {
        console.log(
          `      ${s.status} ${s.tool ?? ""} ${s.url ?? ""} merged=[${(s.merged ?? []).join(",")}]${s.blocked?.length ? ` blocked=[${s.blocked.join(",")}]` : ""}${s.tool_error ? ` err=${String(s.tool_error).slice(0, 80)}` : ""}`,
        );
      }
      // Snapshots are large; rewrite the file every 10 rows and at the end.
      if (results.length % 5 === 0) writeFileSync(outPath, JSON.stringify(results));
    }
  }),
);
writeFileSync(outPath, JSON.stringify(results));
if (halted) console.log("HALTED: the harness took no steps for 6 rows in a row (scraper paused? see scripts/system-state.mjs)");
if (next < ids.length) console.log(`STOPPED at spend cap: ${ids.length - next} row(s) not started`);

const ok = results.filter((r) => !r.error);
const sum = (f) => ok.reduce((n, r) => n + f(r), 0);
console.log(
  `\n${ok.length}/${results.length} ran | tool spend ${sum((r) => r.cost_cents)}¢ | avg richness ${(
    sum((r) => r.before_shape.richness) / (ok.length || 1)
  ).toFixed(1)} → ${(sum((r) => r.after_shape.richness) / (ok.length || 1)).toFixed(1)} | rows gaining thesis points ${
    ok.filter((r) => r.after_shape.thesis_points > r.before_shape.thesis_points).length
  } | rows gaining described portfolio ${
    ok.filter((r) => r.after_shape.portfolio_described > r.before_shape.portfolio_described).length
  }`,
);
console.log(`snapshots: ${outPath}`);
