import type { Row } from "@/lib/firestore/schema";
import { parseHits, type SearchHit } from "@/lib/tools/firecrawl-search";
import type { ExtractedDelta } from "./extract";

// Deterministic extraction from a web_search payload. Currently only promotes
// a confident LinkedIn URL into row.linkedin — without this, a strong hit
// (e.g. position 1: "Josh Oeding - General Partner - LinkedIn" →
// linkedin.com/in/joshoeding) sits in the step's discovered_links and never
// reaches the row, so Phase 2's linkedin_profile / linkedin_company tools
// (which gate on row.linkedin) never fire on the URL the search already
// found.
//
// Conservative on purpose: requires the LinkedIn host, the right path shape
// for the row's investor_type, and a token-subset match between the row's
// name (or firm_name) and the hit's title/description. Only the top 3 hits
// are considered so we don't promote weak/ambiguous matches buried at #8.

const PERSON_TYPES = new Set(["angel", "solo_gp", "scout_fund", "contact"]);
const TOP_HITS_TO_CONSIDER = 3;
// 0.9 is the floor in step-writer's FIELD_CONFIDENCE_FLOORS for linkedin
// (identity fields are toxic if wrong). A name-matched top-3 LinkedIn hit
// is strong enough to clear that — but bump to 0.95 so we have headroom if
// the floor ever rises.
const LINKEDIN_HIT_CONFIDENCE = 0.95;

function normalizeForMatch(s: string | null | undefined): string {
  if (!s) return "";
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function isLinkedInHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "linkedin.com" || h.endsWith(".linkedin.com");
  } catch {
    return false;
  }
}

function isPersonPath(url: string): boolean {
  try {
    return /^\/in\/[^/]+/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function isCompanyPath(url: string): boolean {
  try {
    return /^\/company\/[^/]+/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// Every token in `needle` (length ≥ 2) must appear in `haystack`. Token
// subset rather than substring: "Josh Oeding" matches "Oeding, Josh - …"
// and "Plow Ventures" matches "Welcome to Plow | Ventures".
function tokenSubsetMatch(needle: string, haystack: string): boolean {
  const tokens = needle.split(" ").filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  return tokens.every((t) => haystack.includes(t));
}

export function extractWebSearchLinkedIn(raw: unknown, row: Row): ExtractedDelta {
  // The merge layer's IMMUTABLE_ONCE_SET protects already-populated linkedin
  // from being overwritten, but short-circuit here too so we don't dredge up
  // a noisier match.
  if (typeof row.linkedin === "string" && /^https?:\/\//i.test(row.linkedin)) {
    return {};
  }

  const data = raw && typeof raw === "object" ? (raw as { data?: unknown }).data : null;
  const hits = parseHits(data).slice(0, TOP_HITS_TO_CONSIDER);
  if (hits.length === 0) return {};

  const isPersonType = PERSON_TYPES.has(row.investor_type);
  const isFirmType = !isPersonType && row.investor_type !== "unknown";

  const personTarget = normalizeForMatch(row.name);
  const firmTarget = normalizeForMatch(row.firm_name);

  // For each hit, the path shape (/in/ vs /company/) must match the row
  // shape. "unknown" investor types accept whichever target the row has.
  const acceptors: Array<{ pred: (u: string) => boolean; target: string }> = [];
  if (personTarget && (isPersonType || row.investor_type === "unknown")) {
    acceptors.push({ pred: isPersonPath, target: personTarget });
  }
  if (firmTarget && (isFirmType || row.investor_type === "unknown")) {
    acceptors.push({ pred: isCompanyPath, target: firmTarget });
  }
  if (acceptors.length === 0) return {};

  for (const hit of hits) {
    if (!isLinkedInHost(hit.url)) continue;
    const blob = normalizeForMatch(`${hit.title} ${hit.description}`);
    for (const { pred, target } of acceptors) {
      if (!pred(hit.url)) continue;
      if (!tokenSubsetMatch(target, blob)) continue;
      return {
        linkedin: {
          value: hit.url,
          confidence: LINKEDIN_HIT_CONFIDENCE,
          evidence_quote: hit.title.slice(0, 200),
        },
      };
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// Firm discovery
// ---------------------------------------------------------------------------
// When a person row's web_search reveals they founded / run a VC firm not
// already in the catalog (the textbook case: an angel who is also a GP at
// a small fund), we want to spawn a new firm row so it can be enriched in
// the normal batch cycle. The match layer can then join the angel row to
// the firm row via linked_firm_id and pull the firm's thesis/portfolio into
// the angel's match candidate. Without this, angels show up as near-empty
// rows that can't be matched against a pitch.
//
// This module only DETECTS — actually allocating the firm row + maintaining
// the firms_by_domain index lives in lib/firestore/discover-firm.ts so it
// can be tested independently of the search-hit heuristics.

const FIRM_HITS_TO_CONSIDER = 5;

// Hosts that index investors but aren't the firm itself. linkedin and the
// big social networks first, then the directory/CRM hosts that consistently
// show up in VC-related search results.
const DIRECTORY_HOSTS = new Set([
  "linkedin.com",
  "www.linkedin.com",
  "twitter.com",
  "x.com",
  "facebook.com",
  "instagram.com",
  "youtube.com",
  "medium.com",
  "wikipedia.org",
  "en.wikipedia.org",
  "signal.nfx.com",
  "rocketreach.co",
  "crunchbase.com",
  "pitchbook.com",
  "vcsheet.com",
  "openvc.app",
  "me.sh",
  "app.thunder.vc",
  "thunder.vc",
  "angellist.com",
  "wellfound.com",
  "f6s.com",
]);

// Apex/host substrings or TLDs that suggest the host is a VC firm's
// homepage. Not exhaustive — firms named without "ventures/capital/..." (a16z,
// Benchmark, Sequoia) fall through to the MEDIUM threshold (≥2 hits on the
// same apex with a name match + verb).
const FIRM_DOMAIN_RE = /\.(vc|capital|ventures|fund|partners)$|(vc|ventures|capital|partners|fund)/i;

// Verbs that bind a person to a firm in a search snippet. "founder", "founding
// partner", "general partner", etc. Used as the verb-attestation signal —
// without this we'd promote board-of-directors mentions ("Josh Oeding Added
// to Board of Directors - Emprise Bank") into firm rows.
const FIRM_VERB_RE =
  /\b(founder|founded|founding\s+partner|general\s+partner|managing\s+partner|gp\s+at|partner\s+at|managing\s+director|principal\s+at|operating\s+partner)\b/i;

// Best-effort firm name extraction from a hit's title/description. Catches
// "Plow Ventures", "Sequoia Capital", "First Round Capital", "Tenzing
// Capital". Returns null for firms without a recognized suffix (a16z,
// Benchmark) — those land in the firm row with firm_name=null and get
// filled by the phase-1 scrape of the homepage.
function extractFirmNameHint(text: string): string | null {
  const m = /\b([A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+){0,3}\s+(?:VC|Ventures|Capital|Partners|Fund))\b/.exec(
    text,
  );
  return m ? m[1] : null;
}

function apexDomain(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function isDirectoryHost(domain: string): boolean {
  if (DIRECTORY_HOSTS.has(domain)) return true;
  if (/\.edu$|\.gov$/i.test(domain)) return true;
  // News-ish hostnames — broad heuristic, intentionally loose. False
  // positives here just mean we miss a discovery; we'd rather under-discover
  // than spawn rows for The New York Times.
  if (/\b(news|times|post|herald|tribune|gazette|review|today)\b/i.test(domain)) return true;
  // Banks and consultancies that occasionally show up in board-membership
  // hits but aren't VC firms.
  if (/bank|insurance/.test(domain)) return true;
  return false;
}

export type DiscoveredFirm = {
  apex_domain: string;          // e.g. "plowvc.com" — also the firms_by_domain doc ID
  website: string;              // full URL to seed the firm row's row.website
  firm_name_hint: string | null;
  signal: "strong" | "medium";  // strong: 1 hit with all signals; medium: ≥2 hits same apex
  parent_hit_title: string;     // evidence trail — kept on the firm row's quality_flags
};

type Annotated = {
  hit: SearchHit;
  apex: string;
  nameMatch: boolean;
  firmVerb: boolean;
  firmHost: boolean;
};

export function extractDiscoveredFirm(raw: unknown, row: Row): DiscoveredFirm | null {
  // Only run for person-type rows (or unknown — they often turn out to be
  // people). A row whose website is already set has its own homepage to
  // scrape; we'd be inventing a parallel firm row for nothing. A row
  // already pointing at a linked firm — even via this same routine on a
  // prior step — doesn't need a second discovery.
  const isPerson = PERSON_TYPES.has(row.investor_type);
  if (!isPerson && row.investor_type !== "unknown") return null;
  if (row.linked_firm_id != null) return null;
  if (typeof row.website === "string" && /^https?:\/\//i.test(row.website)) return null;
  const personName = normalizeForMatch(row.name);
  if (!personName) return null;

  const data = raw && typeof raw === "object" ? (raw as { data?: unknown }).data : null;
  const hits = parseHits(data).slice(0, FIRM_HITS_TO_CONSIDER);
  if (hits.length === 0) return null;

  const annotated: Annotated[] = [];
  for (const hit of hits) {
    const apex = apexDomain(hit.url);
    if (!apex) continue;
    if (isDirectoryHost(apex)) continue;
    const blob = normalizeForMatch(`${hit.title} ${hit.description}`);
    const rawBlob = `${hit.title} ${hit.description}`;
    annotated.push({
      hit,
      apex,
      nameMatch: tokenSubsetMatch(personName, blob),
      firmVerb: FIRM_VERB_RE.test(rawBlob),
      firmHost: FIRM_DOMAIN_RE.test(apex),
    });
  }
  if (annotated.length === 0) return null;

  // STRONG: a single hit that satisfies all three signals — name match,
  // explicit founder/GP verb, and a hostname that looks like a VC firm
  // (vc/capital/ventures TLD or substring).
  const strong = annotated.find((a) => a.nameMatch && a.firmVerb && a.firmHost);
  if (strong) {
    return {
      apex_domain: strong.apex,
      website: `https://${strong.apex}`,
      firm_name_hint: extractFirmNameHint(
        `${strong.hit.title} ${strong.hit.description}`,
      ),
      signal: "strong",
      parent_hit_title: strong.hit.title.slice(0, 200),
    };
  }

  // MEDIUM: the same apex appears in ≥2 name-matched hits and at least one
  // of them has a firm verb. Catches "Benchmark", "Sequoia", "a16z" — firms
  // whose hostname doesn't carry the obvious VC tokens but whose presence
  // across multiple snippets confirms it's the firm.
  const counts = new Map<string, Annotated[]>();
  for (const a of annotated) {
    if (!a.nameMatch) continue;
    const arr = counts.get(a.apex) ?? [];
    arr.push(a);
    counts.set(a.apex, arr);
  }
  for (const group of counts.values()) {
    if (group.length < 2) continue;
    if (!group.some((g) => g.firmVerb)) continue;
    const first = group[0];
    return {
      apex_domain: first.apex,
      website: `https://${first.apex}`,
      firm_name_hint: extractFirmNameHint(
        `${first.hit.title} ${first.hit.description}`,
      ),
      signal: "medium",
      parent_hit_title: first.hit.title.slice(0, 200),
    };
  }

  return null;
}
