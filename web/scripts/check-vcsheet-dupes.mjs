#!/usr/bin/env node
// Audit duplicates between the original DB ingest and the vcsheet import.
//
// Three groups of rows in Firestore:
//   - vcsheet-NEW:    id = "vcsheet_<slug>"      (created by import-vcsheet.mjs)
//   - vcsheet-MERGED: numeric id, from_vcsheet=true  (existing row that vcsheet
//                     matched via its dedup logic and enhanced)
//   - ORIGINAL:       numeric id, from_vcsheet!=true  (untouched by import)
//
// The interesting questions:
//   1. Did the import miss any dedup it should have caught?
//        → vcsheet-NEW matching ORIGINAL or vcsheet-MERGED on domain/name
//   2. Are there pre-existing duplicates in the original DB that vcsheet
//      didn't (and couldn't) resolve, because it only merges into the FIRST
//      match it finds?
//        → vcsheet-MERGED matching ORIGINAL on domain/name
//        → ORIGINAL matching ORIGINAL on domain/name
//   3. Fuzzy near-matches (operator-judgment, not bugs)?
//        → core-token match (strip "Capital"/"Ventures"/"Partners"/etc.)
//
// Usage:
//   node --env-file=.env.local scripts/check-vcsheet-dupes.mjs [--limit 30]

import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const PROJECT_ID = "default";

function parseArgs(argv) {
  const out = { sample: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--limit" || a === "--sample") out.sample = Number.parseInt(argv[++i], 10);
  }
  if (!Number.isFinite(out.sample) || out.sample < 0) out.sample = 30;
  return out;
}

function initFirebase() {
  if (getApps().length > 0) return;
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (projectId && clientEmail && privateKey) {
    initializeApp({ credential: cert({ projectId, clientEmail, privateKey }), projectId });
    return;
  }
  const fallback = projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  initializeApp(
    fallback
      ? { credential: applicationDefault(), projectId: fallback }
      : { credential: applicationDefault() },
  );
}

function normalizeDomain(url) {
  if (!url || typeof url !== "string") return null;
  const t = url.trim();
  if (!t) return null;
  let host;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `http://${t}`);
    host = u.hostname;
  } catch {
    return null;
  }
  return host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

function normalizeName(name) {
  if (!name || typeof name !== "string") return null;
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOPWORDS = new Set([
  "the", "and", "of", "a", "an", "&",
  "capital", "ventures", "venture", "partners", "partner", "fund", "funds",
  "vc", "investments", "investment", "group", "holdings", "company", "co",
  "llc", "ltd", "inc", "lp", "llp", "gmbh", "ag", "sa", "spa", "bv",
  "advisors", "management", "equity", "growth",
]);

function coreKey(name) {
  const norm = normalizeName(name);
  if (!norm) return null;
  const toks = norm.split(/\s+/).filter((t) => t && !STOPWORDS.has(t));
  if (toks.length === 0) return null;
  if (toks.length === 1 && toks[0].length <= 3) return null;
  toks.sort();
  return toks.join(" ");
}

function classify(r) {
  if (r.id?.startsWith("vcsheet_")) return "new";
  if (r.from_vcsheet === true) return "merged";
  return "original";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initFirebase();
  const db = getFirestore();

  const snap = await db.collection(`projects/${PROJECT_ID}/rows`).get();
  console.log(`Loaded ${snap.size} rows from project "${PROJECT_ID}"`);

  const rows = [];
  const counts = { new: 0, merged: 0, original: 0 };
  for (const doc of snap.docs) {
    const r = { id: doc.id, ...doc.data() };
    r._kind = classify(r);
    counts[r._kind] += 1;
    rows.push(r);
  }
  console.log(`  vcsheet-NEW    (id=vcsheet_*):                 ${counts.new}`);
  console.log(`  vcsheet-MERGED (numeric id, from_vcsheet=true): ${counts.merged}`);
  console.log(`  ORIGINAL       (numeric id, untouched):         ${counts.original}`);

  // Build a single index keyed by domain and by normalized name, mapping to
  // every row with that key. We'll then iterate pairs to find dupes.
  const byDomain = new Map();
  const byName = new Map();
  const byCore = new Map();
  for (const r of rows) {
    const d = normalizeDomain(r.website);
    if (d) {
      const arr = byDomain.get(d) ?? [];
      arr.push(r);
      byDomain.set(d, arr);
    }
    const n = normalizeName(r.firm_name || r.name);
    if (n) {
      const arr = byName.get(n) ?? [];
      arr.push(r);
      byName.set(n, arr);
    }
    const k = coreKey(r.firm_name || r.name);
    if (k) {
      const arr = byCore.get(k) ?? [];
      arr.push(r);
      byCore.set(k, arr);
    }
  }

  // Pair classifier. Each duplicate pair is bucketed by the kinds involved.
  const buckets = {
    importBug_byDomain: [],   // new ↔ (original|merged)
    importBug_byName:   [],
    preExistingDb_byDomain: [], // merged ↔ original, or original ↔ original
    preExistingDb_byName:   [],
    fuzzy_byCore: [],         // any pair where one side is `new` and the rest are something else
  };

  function pairKind(a, b) {
    // Returns "importBug" if one side is `new` (the import should have merged
    // these but created a fresh row instead); "preExisting" otherwise.
    const k = [a._kind, b._kind].sort().join("|");
    if (k.includes("new")) return "importBug";
    return "preExisting";
  }

  function emitPairs(map, byDomainBucket, byNameBucket, viaName) {
    for (const [, group] of map) {
      if (group.length < 2) continue;
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i];
          const b = group[j];
          if (a.id === b.id) continue;
          const kind = pairKind(a, b);
          const dest =
            kind === "importBug"
              ? viaName
                ? buckets.importBug_byName
                : buckets.importBug_byDomain
              : viaName
                ? buckets.preExistingDb_byName
                : buckets.preExistingDb_byDomain;
          dest.push({ a, b });
        }
      }
    }
  }

  emitPairs(byDomain, "importBug_byDomain", "preExistingDb_byDomain", false);
  emitPairs(byName, "importBug_byName", "preExistingDb_byName", true);

  // Fuzzy: only report pairs where one side is `new` AND the other isn't,
  // AND they didn't already match on domain/name (those are reported above).
  const seenPairs = new Set();
  const recordSeen = (a, b) => {
    const key = [a.id, b.id].sort().join("|");
    seenPairs.add(key);
  };
  for (const list of [
    buckets.importBug_byDomain,
    buckets.importBug_byName,
    buckets.preExistingDb_byDomain,
    buckets.preExistingDb_byName,
  ]) {
    for (const { a, b } of list) recordSeen(a, b);
  }
  for (const [, group] of byCore) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (a.id === b.id) continue;
        const key = [a.id, b.id].sort().join("|");
        if (seenPairs.has(key)) continue;
        const involvesNew = a._kind === "new" || b._kind === "new";
        if (!involvesNew) continue;
        buckets.fuzzy_byCore.push({ a, b });
      }
    }
  }

  console.log("\n=== Import-script dedup bugs (vcsheet-NEW that should have merged) ===");
  console.log(`  by domain:    ${buckets.importBug_byDomain.length}`);
  console.log(`  by name:      ${buckets.importBug_byName.length}`);
  console.log("\n=== Pre-existing duplicate pairs in the original DB (not caused by vcsheet) ===");
  console.log(`  by domain:    ${buckets.preExistingDb_byDomain.length}`);
  console.log(`  by name:      ${buckets.preExistingDb_byName.length}`);
  console.log("\n=== Fuzzy near-matches (vcsheet-NEW vs an existing row, suffix-stripped) ===");
  console.log(`  by core key:  ${buckets.fuzzy_byCore.length}`);

  const fmt = (r) =>
    `[${r._kind}] ${r.id}  name=${JSON.stringify(r.firm_name || r.name)}  website=${JSON.stringify(r.website ?? null)}`;

  function dump(title, list) {
    if (list.length === 0) return;
    console.log(`\n--- ${title} (showing up to ${args.sample}) ---`);
    for (const { a, b } of list.slice(0, args.sample)) {
      console.log(`  ${fmt(a)}`);
      console.log(`  ${fmt(b)}`);
      console.log("");
    }
  }
  dump("Import-script bugs by domain", buckets.importBug_byDomain);
  dump("Import-script bugs by name",   buckets.importBug_byName);
  dump("Pre-existing DB dupes by domain", buckets.preExistingDb_byDomain);
  dump("Pre-existing DB dupes by name",   buckets.preExistingDb_byName);
  dump("Fuzzy near-matches", buckets.fuzzy_byCore);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
