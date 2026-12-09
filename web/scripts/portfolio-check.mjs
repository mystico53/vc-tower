#!/usr/bin/env node
// Check pilot-scrape snapshot files for portfolio damage: a company that was on
// the row before and cannot be found after (by name or website domain), or a
// description that was lost or changed. Read-only.
// Usage: node scripts/portfolio-check.mjs <snapshots.json>...
import { readFileSync } from "node:fs";
const sq = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const label = (host) => { const p = host.toLowerCase().replace(/^www\./, "").split("."); const t = p.length > 2 && p[p.length - 2].length <= 3 ? 2 : 1; return p[Math.max(0, p.length - t - 1)]; };
const keys = (c) => { const k = new Set(); const n = String(c.name ?? "").trim(); k.add(DOMAIN.test(n) ? sq(label(n)) : sq(n)); try { if (c.url) k.add(sq(label(new URL(c.url).hostname))); } catch {} k.delete(""); return [...k]; };
const tot = { rows: 0, page_scraped: 0, gained: 0, names_only: 0, no_page: 0, errors: 0, blocked: 0, shrunk: 0, lost: 0, desc_changed: 0, cents: 0 };
const errs = {};
for (const f of process.argv.slice(2)) for (const r of JSON.parse(readFileSync(f, "utf8"))) {
  if (!r.before) continue;
  tot.rows++; tot.cents += r.cost_cents ?? 0;
  const b = r.before.portfolio_companies ?? [], a = r.after?.portfolio_companies ?? [];
  const akeys = new Set(a.flatMap(keys));
  const lost = b.filter((c) => !keys(c).some((k) => akeys.has(k)));
  const adesc = new Map(a.flatMap((c) => keys(c).map((k) => [k, c.description ?? null])));
  const changed = b.filter((c) => c.description && !keys(c).some((k) => adesc.get(k) === c.description));
  if (a.length < b.length) tot.shrunk++;
  if (lost.length) { tot.lost += lost.length; console.log(`LOST ${r.name} [${r.id}] ${b.length}->${a.length}: ${lost.slice(0, 8).map((c) => c.name).join(", ")}`); }
  if (changed.length) { tot.desc_changed += changed.length; console.log(`DESC CHANGED ${r.name} [${r.id}]: ${changed.slice(0, 5).map((c) => c.name).join(", ")}`); }
  const real = (r.steps ?? []).filter((s) => s.status !== "stopped" && s.tool);
  if (real.length === 0) { tot.no_page++; continue; }
  const failed = real.filter((s) => s.tool_error);
  if (failed.length === real.length) {
    tot.errors++;
    const e = String(failed[0].tool_error).replace(/https?:\S+/g, "").slice(0, 40);
    errs[e] = (errs[e] ?? 0) + 1;
    if (/auth_wall|401|403|blocked/i.test(String(failed[0].tool_error))) tot.blocked++;
    continue;
  }
  tot.page_scraped++;
  if (r.after_shape.portfolio_described > r.before_shape.portfolio_described) tot.gained++; else tot.names_only++;
}
console.log(JSON.stringify(tot));
console.log("errors:", JSON.stringify(errs));
