#!/usr/bin/env node
// Bulk-import the vcsheet-scraper output into Firestore.
//
// Reads vcsheet-scraper/funds/*.json + vcsheet-scraper/partners/*.json,
// dedupes against existing rows by website domain or normalized firm name,
// embeds partners into Row.partners[], marks Phase 1 complete, and tags every
// imported/merged row with from_vcsheet=true.
//
// Safe to re-run. Idempotent on stable input.
//
// Usage:
//   node --env-file=.env.local scripts/import-vcsheet.mjs [--dry-run] [--yes]
//     [--project-id default] [--scraper-dir ../vcsheet-scraper]

import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PROJECT_ID = "default";
const DEFAULT_SCRAPER_DIR = path.resolve(__dirname, "..", "..", "vcsheet-scraper");
const FUND_CHUNK_SIZE = 200;
const FIRESTORE_BATCH_SIZE = 450;

// Mirrors web/src/lib/orchestrator/step-writer.ts:30 — once these are set we
// don't overwrite. vcsheet imports respect this so merging into an existing
// row never clobbers contact data the orchestrator already verified.
const IMMUTABLE_CONTACT_FIELDS = ["email", "linkedin", "website", "twitter"];

// Minimal "USA" → "US" canonicalizer for vcsheet's free-text geos. Schema
// accepts arbitrary strings here so unknowns pass through.
const GEO_TO_ISO2 = {
  USA: "US",
  US: "US",
  "United States": "US",
  UK: "GB",
  "United Kingdom": "GB",
  Canada: "CA",
  India: "IN",
  Israel: "IL",
  Germany: "DE",
  France: "FR",
  Singapore: "SG",
  Australia: "AU",
  Japan: "JP",
  Brazil: "BR",
  Mexico: "MX",
  Spain: "ES",
  Italy: "IT",
  Netherlands: "NL",
  China: "CN",
  "Hong Kong": "HK",
  Switzerland: "CH",
  Sweden: "SE",
  Ireland: "IE",
  Norway: "NO",
  Finland: "FI",
  Denmark: "DK",
};

function parseArgs(argv) {
  const out = {
    yes: false,
    dryRun: false,
    projectId: DEFAULT_PROJECT_ID,
    scraperDir: DEFAULT_SCRAPER_DIR,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--project-id") out.projectId = argv[++i];
    else if (a === "--scraper-dir") out.scraperDir = path.resolve(argv[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(
        "node --env-file=.env.local scripts/import-vcsheet.mjs [--dry-run] [--yes] [--project-id default] [--scraper-dir <path>]",
      );
      process.exit(0);
    }
  }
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
  const fallbackProjectId =
    projectId ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  initializeApp(
    fallbackProjectId
      ? { credential: applicationDefault(), projectId: fallbackProjectId }
      : { credential: applicationDefault() },
  );
}

// --- Helpers --------------------------------------------------------------

function normalizeDomain(url) {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  let host;
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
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

// "$250K-$1M", "$1M-$5M", "$10K-$100K", "$25K-$250K" → {min, max, band}.
// Returns nulls if the string doesn't match the expected shape — callers
// always preserve the raw value separately.
function parseAvgCheck(s) {
  if (!s || typeof s !== "string") return { min: null, max: null, band: null };
  const m = s.match(/\$\s*([\d.]+)\s*([KkMmBb]?)\s*-\s*\$?\s*([\d.]+)\s*([KkMmBb]?)/);
  if (!m) return { min: null, max: null, band: null };
  const scale = (suffix) => {
    const c = (suffix || "").toLowerCase();
    if (c === "k") return 1_000;
    if (c === "m") return 1_000_000;
    if (c === "b") return 1_000_000_000;
    return 1;
  };
  const min = Math.round(parseFloat(m[1]) * scale(m[2]));
  const max = Math.round(parseFloat(m[3]) * scale(m[4]));
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { min: null, max: null, band: null };
  }
  // Band label uses the human shorthand from the source.
  const band = `${m[1]}${(m[2] || "").toLowerCase()}-${m[3]}${(m[4] || "").toLowerCase()}`;
  return { min, max, band };
}

function canonicalizeGeo(g) {
  if (!g || typeof g !== "string") return null;
  return GEO_TO_ISO2[g] ?? GEO_TO_ISO2[g.trim()] ?? g.trim();
}

function extractTwitterHandle(url) {
  if (!url || typeof url !== "string") return null;
  const m = url.match(/(?:twitter\.com|x\.com)\/([^/?#]+)/i);
  return m ? m[1] : null;
}

// Inlined from web/src/lib/firestore/missing-fields.ts so the script stays
// dependency-free and doesn't have to compile TS.
function computeMissingFields(row) {
  const missing = [];
  if (!row.sectors_l1 || row.sectors_l1.length === 0) missing.push("sectors");
  if (!row.thesis) missing.push("thesis");
  if (!row.email && !row.linkedin && !row.website) missing.push("any_contact");
  if ((!row.countries_invest || row.countries_invest.length === 0) && !row.hq_country) {
    missing.push("geo");
  }
  return missing;
}

function computeCompletenessScore(missing) {
  const TOTAL = 4;
  const filled = Math.max(0, TOTAL - missing.length);
  return Math.round((100 * filled) / TOTAL);
}

// --- Mappers --------------------------------------------------------------

function fundToRowPatch(fund, embeddedPartners, scrapedAt) {
  const sectors = Array.isArray(fund.sectors) ? fund.sectors.filter(Boolean) : [];
  const stages = Array.isArray(fund.stages) ? fund.stages.filter(Boolean) : [];
  const stagesRaw = Array.isArray(fund.stages_raw) ? fund.stages_raw.filter(Boolean) : [];
  const geos = Array.isArray(fund.geos) ? fund.geos.filter(Boolean) : [];
  const countriesInvest = geos
    .map((g) => canonicalizeGeo(g))
    .filter((c) => c && typeof c === "string");
  const hqCountry = countriesInvest.length > 0 ? countriesInvest[0] : null;
  const check = parseAvgCheck(fund.avg_check);
  const qualityFlags = fund.leads === true ? ["lead_investor"] : [];
  const portfolio = Array.isArray(fund.notable_investments)
    ? fund.notable_investments
        .filter((c) => c && c.name)
        .map((c) => ({
          name: c.name,
          url: c.url ?? null,
          fund: null,
          logo_url: c.logo_url ?? null,
          description: null,
        }))
    : [];

  return {
    investor_type: "vc_firm",
    name: fund.name ?? null,
    firm_name: fund.name ?? null,
    email: null,
    linkedin: fund.linkedin ?? null,
    website: fund.website ?? null,
    twitter: fund.twitter ?? null,
    logo_url: fund.logo_url ?? null,
    hq_address: fund.location ?? null,
    hq_country: hqCountry,
    countries_invest: countriesInvest,
    sectors_l1: sectors,
    sectors_l2: [],
    sectors_raw: sectors.length > 0 ? sectors.join(", ") : null,
    stages,
    stages_openvc: [],
    stages_raw: stagesRaw.length > 0 ? stagesRaw.join(", ") : null,
    check_min_usd: check.min,
    check_max_usd: check.max,
    check_bands: check.band ? [check.band] : [],
    check_raw: fund.avg_check ?? null,
    thesis: fund.description_short ?? null,
    background: fund.about ?? null,
    notes: null,
    quality_flags: qualityFlags,
    partners: embeddedPartners,
    portfolio_companies: portfolio,
    last_enriched_at: scrapedAt,
    phase_1_status: "complete",
    phase_1_completed_at: scrapedAt,
    phase_2_status: "not_started",
  };
}

function partnerToEmbedded(partner) {
  return {
    name: partner.name,
    title: partner.title ?? null,
    linkedin_url: partner.linkedin ?? null,
    photo_url: partner.photo_url ?? null,
    x_handle: extractTwitterHandle(partner.twitter),
    x_voice_summary: null,
    x_recent_posts: null,
  };
}

// --- Row composition ------------------------------------------------------

// Fields whose computed values must always be written on merge, even when
// they're empty/null. missing_fields=[] explicitly means "complete" so we
// have to write it. completeness_score is its companion. from_vcsheet flag
// is the whole point of the import. phase_1 flags reflect vcsheet's role
// as the phase 1 data source for this row.
const ALWAYS_WRITE_ON_MERGE = new Set([
  "missing_fields",
  "completeness_score",
  "from_vcsheet",
  "phase_1_status",
  "phase_1_completed_at",
  "last_enriched_at",
]);

// Combines the vcsheet patch with an existing row (if any), respecting
// the immutable-contact rule and not clobbering existing operator data.
// Returns the final write payload + a label indicating new vs merged.
function composeWrite(fundPatch, existingRow, isNew, fundSlug) {
  if (isNew) {
    // For brand-new rows, write everything from the patch plus the new-row
    // metadata.
    return {
      payload: {
        ...fundPatch,
        from_vcsheet: true,
        id: `vcsheet_${fundSlug}`,
        source: "vcsheet",
        source_row: null,
      },
      kind: "new",
    };
  }

  // Merging into an existing row: be conservative. Only carry forward fields
  // where vcsheet has actual data, so we never clobber operator-curated or
  // orchestrator-extracted values with our nulls/empties.
  const merged = { from_vcsheet: true };
  for (const [key, value] of Object.entries(fundPatch)) {
    if (ALWAYS_WRITE_ON_MERGE.has(key)) {
      merged[key] = value;
      continue;
    }
    // Skip fields with no vcsheet content.
    if (value === null || value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;

    // Immutable contact fields: don't overwrite once set.
    if (IMMUTABLE_CONTACT_FIELDS.includes(key)) {
      if (existingRow[key] != null && existingRow[key] !== "") continue;
    }
    // investor_type: don't downgrade an operator-curated type to "vc_firm".
    if (
      key === "investor_type" &&
      existingRow.investor_type &&
      existingRow.investor_type !== "unknown" &&
      existingRow.investor_type !== "vc_firm"
    ) {
      continue;
    }
    // phase_2_status: preserve existing phase 2 progress. vcsheet doesn't
    // touch phase 2 enrichment, so we shouldn't reset it to "not_started".
    if (key === "phase_2_status") continue;

    // quality_flags: union with existing rather than replace, so vcsheet's
    // "lead_investor" doesn't wipe operator flags like "operator_led".
    if (key === "quality_flags") {
      const existing = Array.isArray(existingRow.quality_flags)
        ? existingRow.quality_flags
        : [];
      const union = Array.from(new Set([...existing, ...value]));
      if (union.length === existing.length) continue; // no change
      merged[key] = union;
      continue;
    }
    merged[key] = value;
  }
  return { payload: merged, kind: "merged" };
}

// --- Main -----------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  initFirebase();
  const db = getFirestore();

  const fundsDir = path.join(args.scraperDir, "funds");
  const partnersDir = path.join(args.scraperDir, "partners");
  if (!fs.existsSync(fundsDir)) {
    console.error(`Funds directory not found: ${fundsDir}`);
    process.exit(1);
  }
  if (!fs.existsSync(partnersDir)) {
    console.error(`Partners directory not found: ${partnersDir}`);
    process.exit(1);
  }

  const fundFiles = fs
    .readdirSync(fundsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(fundsDir, f));
  console.log(`Found ${fundFiles.length} fund JSONs in ${fundsDir}`);

  // Build slug → path map for lazy partner reads.
  const partnerPathBySlug = new Map();
  for (const f of fs.readdirSync(partnersDir)) {
    if (!f.endsWith(".json")) continue;
    partnerPathBySlug.set(path.basename(f, ".json"), path.join(partnersDir, f));
  }
  console.log(`Indexed ${partnerPathBySlug.size} partner JSONs`);

  // Snapshot existing rows for dedup. This is a single bulk read; at ~2k+ rows
  // it's well under Firestore's read limits.
  const rowsCol = db.collection(`projects/${args.projectId}/rows`);
  const rowsSnap = await rowsCol.get();
  console.log(`Loaded ${rowsSnap.size} existing rows from project "${args.projectId}"`);

  const byDomain = new Map();
  const byFirmName = new Map();
  for (const doc of rowsSnap.docs) {
    const r = doc.data();
    const d = normalizeDomain(r.website);
    if (d && !byDomain.has(d)) byDomain.set(d, { ref: doc.ref, data: r });
    const n = normalizeName(r.firm_name || r.name);
    if (n && !byFirmName.has(n)) byFirmName.set(n, { ref: doc.ref, data: r });
  }

  let stats = {
    funds: 0,
    new: 0,
    merged: 0,
    matchedByDomain: 0,
    matchedByName: 0,
    partnersEmbedded: 0,
    partnersMissing: 0,
    parseErrors: 0,
  };
  const samples = { new: [], merged: [] };
  const writes = []; // { ref, payload, kind, fundSlug }

  for (const fundPath of fundFiles) {
    let fund;
    try {
      fund = JSON.parse(fs.readFileSync(fundPath, "utf8"));
    } catch (e) {
      console.warn(`Failed to parse ${fundPath}: ${e.message}`);
      stats.parseErrors += 1;
      continue;
    }
    if (!fund.slug || !fund.name) {
      console.warn(`Skipping ${fundPath} — missing slug or name`);
      stats.parseErrors += 1;
      continue;
    }
    stats.funds += 1;

    // Resolve partners lazily.
    const embeddedPartners = [];
    const partnerSlugs = Array.isArray(fund.partner_slugs) ? fund.partner_slugs : [];
    for (const slug of partnerSlugs) {
      const ppath = partnerPathBySlug.get(slug);
      if (!ppath) {
        stats.partnersMissing += 1;
        continue;
      }
      try {
        const p = JSON.parse(fs.readFileSync(ppath, "utf8"));
        if (p && p.name) {
          embeddedPartners.push(partnerToEmbedded(p));
          stats.partnersEmbedded += 1;
        }
      } catch (e) {
        stats.partnersMissing += 1;
      }
    }

    const fundPatch = fundToRowPatch(fund, embeddedPartners, fund.scraped_at ?? null);

    // Recompute missing/completeness against the patch as if it were the row.
    const missingShape = {
      sectors_l1: fundPatch.sectors_l1,
      thesis: fundPatch.thesis,
      email: fundPatch.email,
      linkedin: fundPatch.linkedin,
      website: fundPatch.website,
      countries_invest: fundPatch.countries_invest,
      hq_country: fundPatch.hq_country,
    };
    fundPatch.missing_fields = computeMissingFields(missingShape);
    fundPatch.completeness_score = computeCompletenessScore(fundPatch.missing_fields);

    // Dedup lookup.
    const fundDomain = normalizeDomain(fund.website);
    const fundNameKey = normalizeName(fund.name);
    let match = null;
    let matchKind = null;
    if (fundDomain && byDomain.has(fundDomain)) {
      match = byDomain.get(fundDomain);
      matchKind = "domain";
    } else if (fundNameKey && byFirmName.has(fundNameKey)) {
      match = byFirmName.get(fundNameKey);
      matchKind = "name";
    }

    let ref;
    let isNew;
    let existing;
    if (match) {
      ref = match.ref;
      existing = match.data;
      isNew = false;
      if (matchKind === "domain") stats.matchedByDomain += 1;
      else stats.matchedByName += 1;
    } else {
      ref = rowsCol.doc(`vcsheet_${fund.slug}`);
      existing = null;
      isNew = true;
    }

    const { payload, kind } = composeWrite(fundPatch, existing ?? {}, isNew, fund.slug);

    // For merged rows: re-compute missing using the post-merge contact state
    // (since we may have dropped contact fields from the patch).
    if (!isNew && existing) {
      const postMergeShape = {
        sectors_l1: payload.sectors_l1 ?? existing.sectors_l1 ?? [],
        thesis: payload.thesis ?? existing.thesis,
        email: existing.email ?? payload.email ?? null,
        linkedin: existing.linkedin ?? payload.linkedin ?? null,
        website: existing.website ?? payload.website ?? null,
        countries_invest:
          payload.countries_invest && payload.countries_invest.length > 0
            ? payload.countries_invest
            : existing.countries_invest ?? [],
        hq_country: payload.hq_country ?? existing.hq_country,
      };
      payload.missing_fields = computeMissingFields(postMergeShape);
      payload.completeness_score = computeCompletenessScore(payload.missing_fields);
    }

    writes.push({ ref, payload, kind, fundSlug: fund.slug });
    if (kind === "new") {
      stats.new += 1;
      if (samples.new.length < 3) samples.new.push({ slug: fund.slug, name: fund.name, payload });
    } else {
      stats.merged += 1;
      if (samples.merged.length < 3)
        samples.merged.push({ slug: fund.slug, name: fund.name, refId: ref.id, matchKind, payload });
    }
  }

  console.log("\n=== Summary ===");
  console.log(`Funds processed:    ${stats.funds}`);
  console.log(`  → new rows:       ${stats.new}`);
  console.log(`  → merged rows:    ${stats.merged}  (domain: ${stats.matchedByDomain}, name: ${stats.matchedByName})`);
  console.log(`Partners embedded:  ${stats.partnersEmbedded}`);
  console.log(`Partners missing:   ${stats.partnersMissing}`);
  console.log(`Parse errors:       ${stats.parseErrors}`);

  console.log("\n=== Sample new rows ===");
  for (const s of samples.new) {
    console.log(`  ${s.slug} (${s.name})`);
    console.log(`    sectors_l1: ${JSON.stringify(s.payload.sectors_l1)}`);
    console.log(`    stages: ${JSON.stringify(s.payload.stages)}`);
    console.log(
      `    check: ${s.payload.check_raw} → min=${s.payload.check_min_usd} max=${s.payload.check_max_usd}`,
    );
    console.log(
      `    partners: ${s.payload.partners.length}, portfolio: ${s.payload.portfolio_companies.length}`,
    );
    console.log(`    missing_fields: ${JSON.stringify(s.payload.missing_fields)}`);
  }

  console.log("\n=== Sample merged rows ===");
  for (const s of samples.merged) {
    console.log(`  ${s.slug} → existing row ${s.refId} (matched by ${s.matchKind})`);
    console.log(`    fields in patch: ${Object.keys(s.payload).sort().join(", ")}`);
    console.log(`    missing_fields: ${JSON.stringify(s.payload.missing_fields)}`);
  }

  if (writes.length === 0) {
    console.log("\nNothing to write.");
    return;
  }

  if (args.dryRun) {
    console.log(`\nDry run — no writes. Would write ${writes.length} rows.`);
    return;
  }

  if (!args.yes) {
    const rl = readline.createInterface({ input, output });
    const answer = await rl.question(
      `\nApply ${stats.new} new + ${stats.merged} merged = ${writes.length} writes? [y/N] `,
    );
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Aborted.");
      return;
    }
  }

  let written = 0;
  for (let i = 0; i < writes.length; i += FIRESTORE_BATCH_SIZE) {
    const batch = db.batch();
    const slice = writes.slice(i, i + FIRESTORE_BATCH_SIZE);
    for (const w of slice) {
      batch.set(w.ref, w.payload, { merge: true });
    }
    await batch.commit();
    written += slice.length;
    process.stdout.write(`  Wrote ${written}/${writes.length}\r`);
  }
  console.log(`\nWrote ${written}/${writes.length} rows.`);

  // Bump project row_count if we added new rows.
  if (stats.new > 0) {
    const projectRef = db.doc(`projects/${args.projectId}`);
    const projectSnap = await projectRef.get();
    const currentCount = projectSnap.exists ? projectSnap.data().row_count ?? 0 : 0;
    await projectRef.set(
      { row_count: currentCount + stats.new },
      { merge: true },
    );
    console.log(`Bumped project row_count by ${stats.new}.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
