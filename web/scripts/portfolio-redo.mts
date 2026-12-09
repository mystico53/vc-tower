// Portfolio repair after the merge fix (companies found on a firm's portfolio
// page were dropped when the extractor gave no evidence quote).
//
//   stats                 print totals: companies stored, firms with a portfolio page read
//   targets <prefix>      write id lists: <prefix>-merge.json, -nopage.json, -homeerr.json
//   remerge <ids> <snap>  re-apply the stored portfolio-page extractions with the
//                         fixed merge. Free: nothing is scraped. Writes a
//                         before/after snapshot file (same shape as pilot-scrape,
//                         so portfolio-check.mjs reads it). Dry run unless --write.
//   budget <ids>          give rows without Phase 1 budget left room for one more
//                         page (per-row override). Dry run unless --write.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/portfolio-redo.mts <command> ...
import { readFileSync, writeFileSync } from "node:fs";
import { getAdminDb } from "@/lib/firebase/admin";
import { env } from "@/lib/env";
import { DEFAULT_PROJECT_ID, paths, type Row } from "@/lib/firestore/schema";
import { applyMergeToRow, mergeHintsForStep, simulateMerge } from "@/lib/firestore/step-writer";
import { isPortfolioPageUrl, probePortfolioUrl } from "@/lib/orchestrator/portfolio-link";
import type { ExtractedDelta } from "@/lib/orchestrator/extract";

const [command, ...args] = process.argv.slice(2);
const write = args.includes("--write");
const db = getAdminDb();
const rowsCol = db.collection(paths.rows(DEFAULT_PROJECT_ID));

type StepLite = {
  idx: number;
  tool: string | null;
  url: string | null;
  status: string;
  error_kind: string | null;
  error_message: string | null;
  found: number;
};

async function stepsOf(id: string): Promise<StepLite[]> {
  const snap = await rowsCol
    .doc(id)
    .collection("steps")
    .select("idx", "chosen_tool", "chosen_tool_args", "status", "error_kind", "error_message", "extracted_fields.portfolio_companies")
    .get();
  return snap.docs
    .map((d) => {
      const value = d.get("extracted_fields.portfolio_companies")?.value;
      return {
        idx: d.get("idx") ?? 0,
        tool: d.get("chosen_tool") ?? null,
        url: typeof d.get("chosen_tool_args")?.url === "string" ? d.get("chosen_tool_args").url : null,
        status: d.get("status"),
        error_kind: d.get("error_kind") ?? null,
        error_message: d.get("error_message") ?? null,
        found: Array.isArray(value) ? value.length : 0,
      };
    })
    .sort((a, b) => a.idx - b.idx);
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

const isSite = (u: unknown) => typeof u === "string" && /^https?:\/\//i.test(u) && !/linkedin\.com/i.test(u);

if (command === "stats" || command === "targets") {
  const all = await rowsCol.select("portfolio_companies", "total_steps", "website", "firm_name", "name", "phase_1_budget_cents_used", "tool_budget_cents_used").get();
  const stat = {
    rows: all.size,
    companies: 0,
    described: 0,
    firms_with_portfolio: 0,
    scraped_firms: 0,
    scraped_no_portfolio_stored: 0,
    portfolio_page_read: 0,
    portfolio_page_tried_failed: 0,
    no_portfolio_page_tried: 0,
    homepage_error: 0,
    merge_dropped_firms: 0,
    merge_dropped_half: 0,
    tool_cents_tracked: 0,
  };
  const lists = { merge: [] as string[], nopage: [] as string[], homeerr: [] as string[], pageread: [] as string[], scraped: [] as string[] };
  const scraped = [];
  for (const d of all.docs) {
    const pc = (d.get("portfolio_companies") ?? []) as { description?: string | null }[];
    stat.companies += pc.length;
    stat.described += pc.filter((c) => c.description).length;
    if (pc.length > 0) stat.firms_with_portfolio += 1;
    stat.tool_cents_tracked += d.get("tool_budget_cents_used") ?? 0;
    if ((d.get("total_steps") ?? 0) > 0) scraped.push(d);
  }
  stat.scraped_firms = scraped.length;
  await pool(scraped, 30, async (d) => {
    const steps = await stepsOf(d.id);
    lists.scraped.push(d.id);
    const stored = ((d.get("portfolio_companies") ?? []) as unknown[]).length;
    if (stored === 0) stat.scraped_no_portfolio_stored += 1;
    const web = steps.filter((s) => s.tool === "firecrawl_website" && s.url);
    const pages = web.filter((s) => isPortfolioPageUrl(s.url));
    const read = pages.some((s) => s.status === "done");
    if (read) {
      stat.portfolio_page_read += 1;
      lists.pageread.push(d.id);
    }
    else if (pages.length > 0) stat.portfolio_page_tried_failed += 1;
    const found = Math.max(0, ...pages.filter((s) => s.status === "done").map((s) => s.found));
    if (found > stored) {
      stat.merge_dropped_firms += 1;
      if (stored <= found / 2) stat.merge_dropped_half += 1;
      lists.merge.push(d.id);
    }
    const anyDone = web.some((s) => s.status === "done");
    if (web.length > 0 && !anyDone && isSite(d.get("website"))) {
      stat.homepage_error += 1;
      lists.homeerr.push(d.id);
    } else if (anyDone && pages.length === 0 && isSite(d.get("website"))) {
      stat.no_portfolio_page_tried += 1;
      lists.nopage.push(d.id);
    }
  });
  console.log(JSON.stringify(stat, null, 1));
  if (command === "targets") {
    const prefix = args[0];
    for (const [k, ids] of Object.entries(lists)) writeFileSync(`${prefix}-${k}.json`, JSON.stringify(ids));
    console.log(`written ${prefix}-*.json: ${Object.entries(lists).map(([k, v]) => `${k} ${v.length}`).join(", ")}`);
  }
  process.exit(0);
}

if (command === "remerge") {
  const [idsPath, snapPath] = args;
  const out = [];
  let changed = 0;
  let added = 0;
  for (const id of JSON.parse(readFileSync(idsPath, "utf8")) as string[]) {
    const ref = rowsCol.doc(id);
    const snap = await ref.get();
    if (!snap.exists) continue;
    const { embedding: _e, ...before } = snap.data() as Row & { embedding?: unknown };
    void _e;
    let row = { ...before, id } as Row;
    const steps = await ref.collection("steps").orderBy("idx").get();
    for (const s of steps.docs) {
      const d = s.data();
      if (d.status !== "done" || d.chosen_tool !== "firecrawl_website") continue;
      const delta = d.extracted_fields?.portfolio_companies;
      if (!delta) continue;
      const hints = mergeHintsForStep(d.chosen_tool_args, d.tool_raw_output, row.website);
      if (!hints.portfolio_page) continue;
      const outcome = simulateMerge(row, { portfolio_companies: delta } as ExtractedDelta, hints);
      row = applyMergeToRow(row, outcome);
    }
    const b = (before.portfolio_companies ?? []).length;
    const a = (row.portfolio_companies ?? []).length;
    if (a === b) continue;
    changed += 1;
    added += a - b;
    console.log(`${write ? "rewriting" : "would rewrite"} ${before.firm_name ?? before.name}: ${b} -> ${a}`);
    out.push({
      id,
      name: before.firm_name ?? before.name,
      cost_cents: 0,
      steps: [],
      before_shape: { portfolio: b, portfolio_described: (before.portfolio_companies ?? []).filter((c) => c.description).length },
      after_shape: { portfolio: a, portfolio_described: (row.portfolio_companies ?? []).filter((c) => c.description).length },
      before,
      after: { portfolio_companies: row.portfolio_companies },
    });
    if (write) {
      await ref.update({
        portfolio_companies: row.portfolio_companies,
        richness_score: row.richness_score,
      });
    }
  }
  if (snapPath && !snapPath.startsWith("--")) writeFileSync(snapPath, JSON.stringify(out));
  console.log(`${changed} firm(s) ${write ? "rewritten" : "would change"}, ${added} companies added`);
  process.exit(0);
}

if (command === "find") {
  // Free: which of these firms have a portfolio page the finder can locate?
  const [idsPath, outPath] = args;
  const hits: string[] = [];
  const stat = { rows: 0, enough_described: 0, found_sitemap: 0, found_guess: 0, found_blind: 0, none: 0 };
  await pool(JSON.parse(readFileSync(idsPath, "utf8")) as string[], 4, async (id) => {
    const row = (await rowsCol.doc(id).get()).data() as Row | undefined;
    if (!row?.website) return;
    stat.rows += 1;
    if (!args.includes("--all") && (row.portfolio_companies ?? []).filter((c) => c.description).length >= 8) {
      stat.enough_described += 1;
      return;
    }
    const found = await probePortfolioUrl(row.website, [row.website]);
    if (!found) stat.none += 1;
    else {
      if (found.blind) stat.found_blind += 1;
      else if (found.via === "sitemap") stat.found_sitemap += 1;
      else stat.found_guess += 1;
      hits.push(id);
      console.log(`${row.firm_name ?? row.name}: ${found.url} (${found.via}${found.blind ? ", blind" : ""})`);
    }
  });
  writeFileSync(outPath, JSON.stringify(hits));
  console.log(JSON.stringify(stat));
  process.exit(0);
}

if (command === "budget") {
  const cap = env.STEP_BUDGET_CENTS_PHASE_1;
  const stat = { rows: 0, boosted: 0, at_step_cap: 0, over_row_budget: 0 };
  for (const id of JSON.parse(readFileSync(args[0], "utf8")) as string[]) {
    const ref = rowsCol.doc(id);
    const row = (await ref.get()).data() as Row | undefined;
    if (!row) continue;
    stat.rows += 1;
    if ((row.total_steps ?? 0) >= env.STEP_MAX_PER_ROW - 1) stat.at_step_cap += 1;
    if ((row.tool_budget_cents_used ?? 0) + 2 > env.STEP_BUDGET_CENTS_PER_ROW) stat.over_row_budget += 1;
    const used = row.phase_1_budget_cents_used ?? 0;
    const limit = row.phase_1_budget_cents_override ?? cap;
    if (limit - used >= 2) continue;
    stat.boosted += 1;
    if (write) await ref.update({ phase_1_budget_cents_override: used + 2 });
  }
  console.log(JSON.stringify(stat), write ? "(written)" : "(dry run)");
  process.exit(0);
}

console.error("usage: portfolio-redo.mts stats | targets <prefix> | remerge <ids.json> <snapshots.json> [--write] | budget <ids.json> [--write]");
process.exit(1);
