#!/usr/bin/env node
// Combine one or more match-audit result files into a shortlist.
// A firm's grade is the mean over the runs that graded it; the range shows
// how much the grader wavered between runs. Writes a Markdown table.
//
// Flags: a firm whose two grading passes disagreed by 25+ points is marked as
// unreliable, and a flags file ({ "<rowId>": "note" }) adds hand-written
// warnings (for example "domain is for sale").
//
// Usage: node scripts/match-shortlist.mjs <out.md> <pitchKey> <results.json>... [--flags flags.json]

import { readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const fi = argv.indexOf("--flags");
const manualFlags = fi >= 0 ? JSON.parse(readFileSync(argv[fi + 1], "utf8")) : {};
if (fi >= 0) argv.splice(fi, 2);
const [out, pitchKey, ...files] = argv;
if (!out || !pitchKey || files.length === 0) {
  console.error("usage: match-shortlist.mjs <out.md> <pitchKey> <results.json>... [--flags flags.json]");
  process.exit(1);
}
const UNRELIABLE_SPREAD = 25;
const MIN_GRADE = 65;

const byId = new Map();
for (const f of files) {
  const data = JSON.parse(readFileSync(f, "utf8"));
  const match = data.matches[pitchKey] ?? {};
  const seen = new Set();
  for (const r of [...(match.results ?? []), ...(match.probes ?? [])]) {
    if (r.fit_score == null || seen.has(r.id)) continue;
    seen.add(r.id);
    const e = byId.get(r.id) ?? { scores: [], spread: 0, latest: r };
    e.scores.push(r.fit_score);
    e.spread = Math.max(e.spread, r.pass_spread ?? 0);
    // Keep the fullest record (probe entries carry fewer fields).
    if (!e.latest.website || r.website) e.latest = { ...e.latest, ...r };
    byId.set(r.id, e);
  }
}

const usd = (n) =>
  n == null ? "?" : n >= 1e6 ? `$${+(n / 1e6).toFixed(1)}M` : `$${Math.round(n / 1e3)}K`;
const cell = (s) => String(s ?? "").replace(/\|/g, "/").replace(/&#0?39;/g, "'").replace(/\s+/g, " ").trim();
const nameOf = (e) => cell(e.latest.firm_name ?? e.latest.name);

function flagsFor(e) {
  const flags = [];
  if (manualFlags[e.latest.id]) flags.push(manualFlags[e.latest.id]);
  if (e.spread >= UNRELIABLE_SPREAD) {
    flags.push(`Grading passes disagreed by ${e.spread} points; grade unreliable`);
  }
  return flags.join("; ");
}

const all = [...byId.values()].map((e) => ({
  ...e,
  mean: e.scores.reduce((a, b) => a + b, 0) / e.scores.length,
  lo: Math.min(...e.scores),
  hi: Math.max(...e.scores),
}));
const list = all
  .filter((e) => e.scores.length >= Math.min(2, files.length) && e.mean >= MIN_GRADE)
  .sort((a, b) => b.mean - a.mean);

const lines = [
  `# Investor shortlist (${pitchKey} pitch)`,
  "",
  files.length > 1
    ? `Mean grade over ${files.length} runs; firms graded in at least 2 runs with a mean of ${MIN_GRADE} or more. "Range" is the lowest and highest grade across runs.`
    : `Grades from one run (each firm graded twice and averaged); firms at ${MIN_GRADE} or more.`,
  "",
  "| # | Firm | Grade | Range | Stages | Check | Why | Concern | Flags | Website |",
  "|---|---|---|---|---|---|---|---|---|---|",
  ...list.map((e, i) => {
    const r = e.latest;
    return `| ${i + 1} | ${nameOf(e)} | ${Math.round(e.mean)} | ${e.lo}–${e.hi} | ${cell((r.stages ?? []).join(", "))} | ${usd(r.check_min_usd)}–${usd(r.check_max_usd)} | ${cell(r.reason)} | ${cell(r.concern)} | ${cell(flagsFor(e))} | ${cell(r.website)} |`;
  }),
];

const flagged = all.filter((e) => flagsFor(e)).sort((a, b) => b.mean - a.mean);
if (flagged.length > 0) {
  lines.push("", "## Flagged firms (including ones below the cut)", "");
  for (const e of flagged) lines.push(`- **${nameOf(e)}** (grade ${Math.round(e.mean)}): ${flagsFor(e)}`);
}
writeFileSync(out, `${lines.join("\n")}\n`);

console.log(`${list.length} firms -> ${out} | ${flagged.length} flagged`);
for (const e of list.slice(0, 45)) {
  const r = e.latest;
  console.log(
    `${Math.round(e.mean)} (${e.lo}-${e.hi}, n=${e.scores.length}) ${nameOf(e)} | ${usd(r.check_min_usd)}–${usd(r.check_max_usd)}${flagsFor(e) ? ` | FLAG: ${flagsFor(e)}` : ""}`,
  );
}
