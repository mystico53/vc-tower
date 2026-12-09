import type { Row } from "@/lib/firestore/schema";
import type { DeckQuery } from "@/lib/match/deck-extract";

// Structured fit between a startup and an investor row: stage, geography,
// check size and sector. Each signal is three-valued on purpose — the data
// is patchy, so "we don't know" must be distinguishable from "it fits" and
// from "it contradicts". Only clear contradictions exclude a row; unknowns
// stay in the pool but rank lower (see `adjust`).

export type StartupProfile = {
  stage: string | null;
  country: string | null; // ISO-2
  ask_min_usd: number | null;
  ask_max_usd: number | null;
  sectors: string[]; // normalised keys, see sectorKeys()
};

export type FitSignals = {
  stage: "match" | "adjacent" | "unknown" | "mismatch" | "n/a";
  geo: "match" | "adjacent" | "unknown" | "mismatch" | "n/a";
  check: "match" | "stretch" | "unknown" | "mismatch" | "n/a";
  sector: "match" | "generalist" | "none" | "unknown" | "n/a";
  sector_overlap: string[];
};

export type FitExclusion = "stage_mismatch" | "geo_mismatch" | "check_too_large";

export function profileFromDeck(q: DeckQuery | null): StartupProfile | null {
  if (!q) return null;
  return {
    stage: q.stage,
    country: q.hq_country,
    ask_min_usd: q.ask_min_usd,
    ask_max_usd: q.ask_usd,
    sectors: sectorKeys([...q.sectors_l1, ...q.sectors_l2]),
  };
}

// ---------------------------------------------------------------------------
// Stage

// Position on the funding ladder. Adjacent rungs (distance ≤ 1) count as a
// soft fit: a seed fund routinely does pre-seed, and source data often lists
// only the headline stage.
const STAGE_POS: Record<string, number> = {
  pre_seed: 0,
  seed: 1,
  seed_plus: 1.5,
  series_a: 2,
  series_b: 3,
  series_c: 4,
  series_d: 5,
  series_e_plus: 6,
  growth: 6,
};

function stageSignal(row: Row, stage: string | null): FitSignals["stage"] {
  if (!stage || !(stage in STAGE_POS)) return "n/a";
  const rungs = (Array.isArray(row.stages) ? row.stages : [])
    .map((s) => STAGE_POS[s])
    .filter((n): n is number => typeof n === "number");
  if (rungs.length === 0) return "unknown";
  const want = STAGE_POS[stage];
  const dist = Math.min(...rungs.map((r) => Math.abs(r - want)));
  if (dist === 0) return "match";
  if (dist <= 1) return "adjacent";
  return "mismatch";
}

// ---------------------------------------------------------------------------
// Geography
//
// `countries_invest` (and, in dirty rows, `hq_country`) mixes ISO-2 codes
// with region labels. A region label covers the countries listed here.

const EUROPE = [
  "GB", "IE", "FR", "DE", "NL", "BE", "LU", "ES", "PT", "IT", "CH", "AT", "SE", "NO", "DK", "FI",
  "IS", "PL", "CZ", "SK", "HU", "RO", "BG", "GR", "HR", "SI", "EE", "LV", "LT", "UA", "CY", "MT",
];
const LATAM = ["MX", "BR", "AR", "CL", "CO", "PE", "UY", "EC", "CR", "PA"];
const APAC = [
  "CN", "JP", "KR", "IN", "SG", "ID", "MY", "TH", "VN", "PH", "HK", "TW", "AU", "NZ", "PK", "BD",
];
const MENA = ["AE", "SA", "IL", "EG", "TR", "QA", "KW", "BH", "JO", "MA", "TN", "LB", "OM"];
const AFRICA = ["NG", "KE", "ZA", "EG", "GH", "ET", "TZ", "UG", "RW", "SN", "MA", "TN", "CI"];

const REGIONS: Record<string, string[] | "*"> = {
  global: "*",
  worldwide: "*",
  international: "*",
  europe: EUROPE,
  eu: EUROPE,
  emea: [...EUROPE, ...MENA, ...AFRICA],
  northamerica: ["US", "CA", "MX"],
  usa: ["US"],
  unitedstates: ["US"],
  uk: ["GB"],
  latam: LATAM,
  latinamerica: LATAM,
  asiapacific: APAC,
  apac: APAC,
  asia: APAC,
  sea: ["SG", "ID", "MY", "TH", "VN", "PH"],
  anz: ["AU", "NZ"],
  mena: MENA,
  middleeast: MENA,
  africa: AFRICA,
  nordics: ["SE", "NO", "DK", "FI", "IS"],
  dach: ["DE", "AT", "CH"],
};

function covers(token: string, country: string): boolean {
  const t = token.trim();
  if (/^[A-Za-z]{2}$/.test(t) && !(t.toLowerCase() in REGIONS)) return t.toUpperCase() === country;
  const region = REGIONS[t.toLowerCase().replace(/[^a-z]/g, "")];
  if (!region) return false;
  return region === "*" || region.includes(country);
}

function geoSignal(row: Row, country: string | null): FitSignals["geo"] {
  if (!country) return "n/a";
  const invest = Array.isArray(row.countries_invest) ? row.countries_invest : [];
  if (invest.some((t) => covers(t, country))) return "match";
  const hq = row.hq_country;
  if (hq && covers(hq, country)) {
    // Based in the startup's country. With no stated markets that's a fit;
    // with stated markets elsewhere it's weaker but source lists are noisy.
    return invest.length === 0 ? "match" : "adjacent";
  }
  if (invest.length === 0 && !hq) return "unknown";
  return "mismatch";
}

// ---------------------------------------------------------------------------
// Check size

// Stored check sizes with the impossible ones removed: a "minimum" of $1 or
// a "maximum" of $750M comes from a parsing slip, not from the investor.
// Everything that reads a check size (fit, grader, cap, saved runs) uses this.
const CHECK_FLOOR_USD = 1_000;
const CHECK_CEILING_USD = 250_000_000;
export function saneCheck(row: Pick<Row, "check_min_usd" | "check_max_usd">): {
  min: number | null;
  max: number | null;
} {
  const ok = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= CHECK_FLOOR_USD && n <= CHECK_CEILING_USD;
  const min = ok(row.check_min_usd) ? row.check_min_usd : null;
  let max = ok(row.check_max_usd) ? row.check_max_usd : null;
  if (min !== null && max !== null && max < min) max = null;
  return { min, max };
}

function checkSignal(row: Row, askMax: number | null): FitSignals["check"] {
  if (!askMax) return "n/a";
  const { min, max } = saneCheck(row);
  if (typeof min !== "number" && typeof max !== "number") return "unknown";
  if (typeof min === "number") {
    // Recorded minimums are rough; a fund whose floor is a bit above the
    // round can still be worth a conversation, one at 3× cannot.
    if (min > askMax * 3) return "mismatch";
    if (min > askMax) return "stretch";
  }
  return "match";
}

// ---------------------------------------------------------------------------
// Sector
//
// Sources disagree on labels ("AI_ML" vs "AI", "DevTools" vs "Devtools" vs
// "developer tools"), so both sides are reduced to a small set of keys.

const SECTOR_ALIASES: Record<string, string> = {
  aiml: "ai",
  ai: "ai",
  artificialintelligence: "ai",
  machinelearning: "ai",
  devtools: "devtools",
  developertools: "devtools",
  saas: "saas",
  b2bsaas: "saas",
  enterprise: "saas",
  enterprisesoftware: "saas",
  fintech: "fintech",
  healthtech: "health",
  health: "health",
  climatetech: "climate",
  climate: "climate",
  cryptoweb3: "crypto",
  web3crypto: "crypto",
  crypto: "crypto",
  deeptech: "deeptech",
  deeptechhardware: "deeptech",
  futureofwork: "futureofwork",
  productivity: "productivity",
  consumer: "consumer",
  marketplace: "marketplace",
  cybersecurity: "cybersecurity",
  data: "data",
};

// Phrases that imply a key when they appear inside a longer label
// ("AI agents", "developer tools for non-developers").
const SECTOR_PHRASES: [string, string][] = [
  ["future of work", "futureofwork"],
  ["future-of-work", "futureofwork"],
  ["productivity", "productivity"],
  ["collaboration", "productivity"],
  ["developer", "devtools"],
  ["dev tool", "devtools"],
  ["devtool", "devtools"],
  ["artificial intelligence", "ai"],
  ["machine learning", "ai"],
  ["ai agent", "ai"],
  ["generative ai", "ai"],
  ["saas", "saas"],
  ["b2b software", "saas"],
  ["enterprise software", "saas"],
];

const GENERALIST = /\b(generalist|agnostic|all sectors|any sector)\b/i;

export function sectorKeys(labels: string[]): string[] {
  const out = new Set<string>();
  for (const label of labels) {
    if (typeof label !== "string") continue;
    const lower = label.toLowerCase();
    const alias = SECTOR_ALIASES[lower.replace(/[^a-z0-9]/g, "")];
    if (alias) out.add(alias);
    if (/\bai\b/.test(lower)) out.add("ai");
    for (const [phrase, key] of SECTOR_PHRASES) if (lower.includes(phrase)) out.add(key);
  }
  return [...out];
}

function sectorSignal(
  row: Row,
  wanted: string[],
): { signal: FitSignals["sector"]; overlap: string[] } {
  if (wanted.length === 0) return { signal: "n/a", overlap: [] };
  const labels = [
    ...(Array.isArray(row.sectors_l1) ? row.sectors_l1 : []),
    ...(Array.isArray(row.sectors_l2) ? row.sectors_l2 : []),
  ];
  if (labels.length === 0) return { signal: "unknown", overlap: [] };
  const have = new Set(sectorKeys(labels));
  const overlap = wanted.filter((k) => have.has(k));
  if (overlap.length > 0) return { signal: "match", overlap };
  if (labels.some((l) => GENERALIST.test(l))) return { signal: "generalist", overlap: [] };
  return { signal: "none", overlap: [] };
}

// ---------------------------------------------------------------------------

// Rank adjustment in units of one standard deviation of the similarity
// score across the candidate pool. Confirmed fit moves a row up, missing
// data moves it down a little, a soft contradiction moves it down more.
const ADJUST = {
  stage: { match: 0.5, adjacent: 0.15, unknown: -0.4, mismatch: 0, "n/a": 0 },
  geo: { match: 0.3, adjacent: 0.1, unknown: -0.3, mismatch: 0, "n/a": 0 },
  check: { match: 0.2, stretch: -0.3, unknown: -0.1, mismatch: 0, "n/a": 0 },
  sector: { generalist: 0.1, none: -0.5, unknown: -0.2, "n/a": 0 },
  sectorPerOverlap: 0.25,
  sectorOverlapCap: 0.6,
} as const;

export function assessFit(
  row: Row,
  profile: StartupProfile | null,
): { signals: FitSignals; adjust: number; exclusion: FitExclusion | null } {
  if (!profile) {
    return {
      signals: { stage: "n/a", geo: "n/a", check: "n/a", sector: "n/a", sector_overlap: [] },
      adjust: 0,
      exclusion: null,
    };
  }
  const stage = stageSignal(row, profile.stage);
  const geo = geoSignal(row, profile.country);
  const check = checkSignal(row, profile.ask_max_usd);
  const sector = sectorSignal(row, profile.sectors);

  const exclusion: FitExclusion | null =
    stage === "mismatch"
      ? "stage_mismatch"
      : geo === "mismatch"
        ? "geo_mismatch"
        : check === "mismatch"
          ? "check_too_large"
          : null;

  const sectorAdjust =
    sector.signal === "match"
      ? Math.min(ADJUST.sectorOverlapCap, sector.overlap.length * ADJUST.sectorPerOverlap)
      : ADJUST.sector[sector.signal];

  return {
    signals: { stage, geo, check, sector: sector.signal, sector_overlap: sector.overlap },
    adjust: ADJUST.stage[stage] + ADJUST.geo[geo] + ADJUST.check[check] + sectorAdjust,
    exclusion,
  };
}
