#!/usr/bin/env node
// Dedupe rows in Firestore. Clusters rows by:
//   - normalized website domain (lower-case, strip www., strip trailing dot)
//   - normalized firm name     (lower-case, NFKD, strip punctuation, collapse ws)
// using union-find, then for each cluster of 2+ rows:
//   - picks a winner (see WINNER PRIORITY below),
//   - fills nulls/empties on the winner from the losers (additive, never
//     overwrites the winner's non-null values),
//   - deletes the loser docs + their /steps subcollections.
//
// Dry-run is the default. Pass --yes to actually write. --yes alone won't
// touch the cross-domain name-only clusters; pass --include-name-only to
// also collapse those (they tend to be the trickier judgment calls).
//
// Usage:
//   node --env-file=.env.local scripts/dedupe-rows.mjs                  # dry-run, domain only
//   node --env-file=.env.local scripts/dedupe-rows.mjs --include-name-only  # dry-run, broader
//   node --env-file=.env.local scripts/dedupe-rows.mjs --yes            # apply, domain only
//   node --env-file=.env.local scripts/dedupe-rows.mjs --yes --include-name-only
//
// WINNER PRIORITY (highest wins each tiebreak):
//   1. from_vcsheet=true            (vcsheet has the richest structured data)
//   2. higher completeness_score
//   3. higher richness_score
//   4. higher total_steps           (real orchestrator history)
//   5. has phase_1_status=complete
//   6. more recent last_enriched_at
//   7. lower numeric id             (older / more stable; vcsheet_* sorted last)

import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PROJECT_ID = "default";
const FIRESTORE_BATCH_SIZE = 400;

function parseArgs(argv) {
  const out = { yes: false, includeNameOnly: false, sample: 20 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--include-name-only") out.includeNameOnly = true;
    else if (a === "--sample") out.sample = Number.parseInt(argv[++i], 10);
    else if (a === "--help" || a === "-h") {
      console.log(
        "node --env-file=.env.local scripts/dedupe-rows.mjs " +
          "[--yes] [--include-name-only] [--sample N]",
      );
      process.exit(0);
    }
  }
  if (!Number.isFinite(out.sample) || out.sample < 0) out.sample = 20;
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

// LinkedIn host produces noise: many rows use a linkedin.com URL as their
// "website" placeholder, so collapsing on that domain would merge unrelated
// firms. Skip linkedin.com (and a couple of common social-only domains) from
// the domain-keyed clustering. Name-based clustering still applies.
const IGNORE_DOMAINS = new Set([
  "linkedin.com",
  "angel.co",
  "crunchbase.com",
  "twitter.com",
  "x.com",
  "facebook.com",
  "github.com",
]);

// Union-find over an opaque key. Keys are stable string ids (the row's
// Firestore doc id), so we just use object hash maps.
function makeUF() {
  const parent = new Map();
  function find(x) {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    // path compression
    let cur = x;
    while (parent.get(cur) !== r) {
      const next = parent.get(cur);
      parent.set(cur, r);
      cur = next;
    }
    return r;
  }
  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  }
  return { find, union, parent };
}

function scoreRow(r) {
  // Higher tuple = better winner. Compared lexicographically.
  return [
    r.from_vcsheet === true ? 1 : 0,
    Number(r.completeness_score ?? 0),
    Number(r.richness_score ?? 0),
    Number(r.total_steps ?? 0),
    r.phase_1_status === "complete" ? 1 : 0,
    r.last_enriched_at ? Date.parse(r.last_enriched_at) || 0 : 0,
    // lower numeric id wins → negate. Non-numeric (vcsheet_*) gets -Infinity
    // → sorts last in the "lower wins" sense (so loses to numeric ids).
    Number.isFinite(Number(r.id)) ? -Number(r.id) : Number.NEGATIVE_INFINITY,
  ];
}

function compareScores(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Conservative merge: only fill where winner has null/undefined/empty array
// or empty string. Never overwrites real values. Returns a Firestore-shaped
// patch with only the keys that actually change.
function buildMergePatch(winner, losers) {
  const patch = {};
  const isEmpty = (v) =>
    v === null ||
    v === undefined ||
    v === "" ||
    (Array.isArray(v) && v.length === 0);

  // Fields to consider filling. Skip identity/audit fields whose semantics are
  // managed elsewhere (id, source, source_row, *_status, batch_attempts, etc).
  const FILL_KEYS = [
    "kind_raw",
    "name",
    "person_first",
    "person_last",
    "firm_name",
    "email",
    "linkedin",
    "website",
    "twitter",
    "logo_url",
    "hq_address",
    "hq_country",
    "countries_invest",
    "sectors_l1",
    "sectors_l2",
    "sectors_raw",
    "stages",
    "stages_openvc",
    "stages_raw",
    "check_min_usd",
    "check_max_usd",
    "check_bands",
    "check_raw",
    "num_investments_band",
    "thesis",
    "notes",
    "background",
    "thesis_points",
    "x_voice_summary",
    "x_recent_posts",
    "partners",
    "portfolio_companies",
    "linkedin_profile_data",
  ];

  for (const key of FILL_KEYS) {
    if (!isEmpty(winner[key])) continue;
    for (const l of losers) {
      if (!isEmpty(l[key])) {
        patch[key] = l[key];
        break;
      }
    }
  }

  // quality_flags: union, not fill — preserve flags from every row in cluster.
  const allFlags = new Set();
  for (const r of [winner, ...losers]) {
    if (Array.isArray(r.quality_flags)) for (const f of r.quality_flags) allFlags.add(f);
  }
  const winnerFlags = new Set(winner.quality_flags ?? []);
  if (allFlags.size !== winnerFlags.size) {
    patch.quality_flags = Array.from(allFlags);
  }

  // from_vcsheet: sticky-true if any row had it.
  if (!winner.from_vcsheet && losers.some((l) => l.from_vcsheet === true)) {
    patch.from_vcsheet = true;
  }

  return patch;
}

async function deleteSubcollection(db, ref) {
  // Steps subcollection can have hundreds of docs. Page through and batch-delete.
  let deleted = 0;
  const stepsRef = ref.collection("steps");
  while (true) {
    const snap = await stepsRef.limit(FIRESTORE_BATCH_SIZE).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    deleted += snap.size;
    if (snap.size < FIRESTORE_BATCH_SIZE) break;
  }
  return deleted;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initFirebase();
  const db = getFirestore();

  const colRef = db.collection(`projects/${PROJECT_ID}/rows`);
  const snap = await colRef.get();
  console.log(`Loaded ${snap.size} rows from project "${PROJECT_ID}"`);

  const rows = [];
  for (const doc of snap.docs) {
    rows.push({ id: doc.id, _ref: doc.ref, ...doc.data() });
  }

  const uf = makeUF();

  // Cluster by domain.
  const byDomain = new Map();
  for (const r of rows) {
    const d = normalizeDomain(r.website);
    if (!d) continue;
    if (IGNORE_DOMAINS.has(d)) continue;
    const arr = byDomain.get(d) ?? [];
    arr.push(r);
    byDomain.set(d, arr);
  }
  let domainPairCount = 0;
  for (const [, group] of byDomain) {
    if (group.length < 2) continue;
    for (let i = 1; i < group.length; i++) {
      uf.union(group[0].id, group[i].id);
      domainPairCount += 1;
    }
  }

  // Cluster by name (gated by --include-name-only).
  let namePairCount = 0;
  if (args.includeNameOnly) {
    const byName = new Map();
    for (const r of rows) {
      const n = normalizeName(r.firm_name || r.name);
      if (!n) continue;
      // Skip names that are obviously personal (single token), to avoid
      // collapsing all rows whose firm_name is just a person's first name.
      if (!n.includes(" ") && n.length <= 6) continue;
      const arr = byName.get(n) ?? [];
      arr.push(r);
      byName.set(n, arr);
    }
    for (const [, group] of byName) {
      if (group.length < 2) continue;
      for (let i = 1; i < group.length; i++) {
        uf.union(group[0].id, group[i].id);
        namePairCount += 1;
      }
    }
  }

  // Group rows by their UF root.
  const clusters = new Map();
  for (const r of rows) {
    if (!uf.parent.has(r.id)) continue; // singleton, never unioned
    const root = uf.find(r.id);
    const arr = clusters.get(root) ?? [];
    arr.push(r);
    clusters.set(root, arr);
  }
  const multi = Array.from(clusters.values()).filter((c) => c.length >= 2);

  console.log("\n=== Clustering ===");
  console.log(`  domain-pair unions:        ${domainPairCount}`);
  console.log(`  name-pair unions:          ${namePairCount} ${args.includeNameOnly ? "" : "(skipped — pass --include-name-only)"}`);
  console.log(`  multi-row clusters found:  ${multi.length}`);
  const totalRowsToDrop = multi.reduce((acc, c) => acc + (c.length - 1), 0);
  console.log(`  rows that would be deleted: ${totalRowsToDrop}`);

  // Pick winners and prepare plan.
  const plan = [];
  for (const cluster of multi) {
    const sorted = [...cluster].sort((a, b) => compareScores(scoreRow(b), scoreRow(a)));
    const winner = sorted[0];
    const losers = sorted.slice(1);
    const patch = buildMergePatch(winner, losers);
    plan.push({ winner, losers, patch });
  }

  // Print sample.
  console.log("\n=== Sample plan ===");
  const sample = plan.slice(0, args.sample);
  for (const { winner, losers, patch } of sample) {
    const desc = (r) =>
      `${r.id.padEnd(34)} ${(r.firm_name || r.name || "(none)").slice(0, 32).padEnd(32)} ` +
      `c=${r.completeness_score ?? 0} r=${r.richness_score ?? 0} steps=${r.total_steps ?? 0} ` +
      `vcs=${r.from_vcsheet === true ? "Y" : "n"} p1=${r.phase_1_status ?? "—"}`;
    console.log(`  KEEP  ${desc(winner)}`);
    for (const l of losers) console.log(`  DROP  ${desc(l)}`);
    if (Object.keys(patch).length > 0) {
      console.log(`  patch keys (filled from losers): ${Object.keys(patch).join(", ")}`);
    }
    console.log("");
  }
  if (plan.length > sample.length) {
    console.log(`  …and ${plan.length - sample.length} more clusters not shown.`);
  }

  if (!args.yes) {
    console.log("\nDry run — no writes. Re-run with --yes to apply.");
    return;
  }

  // Apply.
  console.log("\n=== Applying ===");
  let mergedPatches = 0;
  let deletedRows = 0;
  let deletedSteps = 0;
  for (let i = 0; i < plan.length; i++) {
    const { winner, losers, patch } = plan[i];
    if (Object.keys(patch).length > 0) {
      await winner._ref.set(patch, { merge: true });
      mergedPatches += 1;
    }
    for (const l of losers) {
      const stepsDeleted = await deleteSubcollection(db, l._ref);
      deletedSteps += stepsDeleted;
      await l._ref.delete();
      deletedRows += 1;
    }
    if ((i + 1) % 25 === 0 || i === plan.length - 1) {
      process.stdout.write(
        `  processed ${i + 1}/${plan.length} clusters · deletedRows=${deletedRows} deletedSteps=${deletedSteps}\r`,
      );
    }
  }
  console.log("");
  console.log(`\nApplied:`);
  console.log(`  winner patches written: ${mergedPatches}`);
  console.log(`  loser rows deleted:     ${deletedRows}`);
  console.log(`  loser steps deleted:    ${deletedSteps}`);

  // Bump project row_count down so the dashboard count stays accurate.
  if (deletedRows > 0) {
    const projectRef = db.doc(`projects/${PROJECT_ID}`);
    await projectRef.set(
      { row_count: FieldValue.increment(-deletedRows) },
      { merge: true },
    );
    console.log(`  project row_count: decremented by ${deletedRows}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
