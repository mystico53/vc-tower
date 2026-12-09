import type { Row } from "@/lib/firestore/schema";
import type { ExtractedDelta } from "./extract";

// Deterministic extraction from a linkedin_profile tool payload (apify
// supreme_coder/linkedin-profile-scraper). Maps known fields without an LLM
// call. Returns:
//  - `structured`: a compact projection of the profile for storage on
//    row.linkedin_profile_data and rendering in the drawer UI.
//  - `delta`: a Partial<ExtractedDelta> that flows through the existing merge
//    layer to populate background / hq_country / hq_address / logo_url.
// Caller (step-runner) merges this delta with the LLM extractor's delta
// (LLM wins on overlap) so deterministic acts as a guaranteed baseline.

type RawProfile = {
  headline?: unknown;
  geoLocationName?: unknown;
  countryCode?: unknown;
  followerCount?: unknown;
  publicIdentifier?: unknown;
  companyName?: unknown;
  companyLinkedinUrl?: unknown;
  currentCompany?: {
    name?: unknown;
    universalName?: unknown;
    url?: unknown;
    logoResolutionResult?: {
      vectorImage?: {
        rootUrl?: unknown;
        artifacts?: Array<{
          width?: unknown;
          fileIdentifyingUrlPathSegment?: unknown;
        }>;
      };
    } | null;
  } | null;
  positions?: Array<{
    title?: unknown;
    description?: unknown;
    company?: { name?: unknown; url?: unknown } | null;
    timePeriod?: {
      startDate?: { year?: unknown } | null;
      endDate?: { year?: unknown } | null | undefined;
    } | null;
  }> | null;
  skills?: Array<{ name?: unknown }> | null;
  educations?: Array<{
    schoolName?: unknown;
    degreeName?: unknown;
    fieldOfStudy?: unknown;
    timePeriod?: { endDate?: { year?: unknown } | null } | null;
  }> | null;
};

type LinkedinProfileData = NonNullable<Row["linkedin_profile_data"]>;

const INVESTOR_ROLE_PATTERN =
  /\b(founder|partner|gp|general partner|managing director|managing member|principal)\b/i;

function asTrimmedString(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t.slice(0, max) : null;
}

function asYear(v: unknown): number | null {
  return typeof v === "number" && v >= 1900 && v <= 2100 ? v : null;
}

function bestLogoUrl(raw: RawProfile): string | null {
  const v = raw.currentCompany?.logoResolutionResult?.vectorImage;
  const root = typeof v?.rootUrl === "string" ? v.rootUrl : null;
  const arts = Array.isArray(v?.artifacts) ? v!.artifacts : [];
  if (!root || arts.length === 0) return null;
  const usable = arts.filter(
    (a) => typeof a.fileIdentifyingUrlPathSegment === "string",
  );
  if (usable.length === 0) return null;
  // Prefer 400x400, otherwise the largest available artifact.
  const preferred =
    usable.find((a) => a.width === 400) ??
    usable.reduce((a, b) =>
      (typeof a.width === "number" ? a.width : 0) >
      (typeof b.width === "number" ? b.width : 0)
        ? a
        : b,
    );
  return `${root}${preferred.fileIdentifyingUrlPathSegment as string}`;
}

function buildPositions(raw: RawProfile): LinkedinProfileData["positions"] {
  const out: LinkedinProfileData["positions"] = [];
  for (const p of raw.positions ?? []) {
    const title = asTrimmedString(p?.title, 200);
    if (!title) continue;
    const isCurrent = !p?.timePeriod?.endDate;
    out.push({
      title,
      company_name: asTrimmedString(p?.company?.name, 200),
      description: asTrimmedString(p?.description, 1500),
      start_year: asYear(p?.timePeriod?.startDate?.year),
      end_year: asYear(p?.timePeriod?.endDate?.year),
      is_current: isCurrent,
    });
    if (out.length >= 12) break;
  }
  return out;
}

function buildSkills(raw: RawProfile): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw.skills ?? []) {
    const name = asTrimmedString(s?.name, 80);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 30) break;
  }
  return out;
}

function buildEducations(
  raw: RawProfile,
): LinkedinProfileData["educations"] {
  const out: LinkedinProfileData["educations"] = [];
  for (const e of raw.educations ?? []) {
    const school = asTrimmedString(e?.schoolName, 200);
    if (!school) continue;
    out.push({
      school,
      degree: asTrimmedString(e?.degreeName, 200),
      field: asTrimmedString(e?.fieldOfStudy, 200),
      end_year: asYear(e?.timePeriod?.endDate?.year),
    });
    if (out.length >= 6) break;
  }
  return out;
}

// Firm-narrative paragraphs from headline + matching position descriptions.
// Investor-role positions only (Founder / Partner / GP / Principal / MD) AND
// only currently-held — prior unrelated operating roles (Director-of-X at a
// non-investment company) are career history, not firm thesis, and should not
// pollute the embedding text.
function buildBackgroundParts(raw: RawProfile): string[] {
  const parts: string[] = [];
  const headline = asTrimmedString(raw.headline, 500);
  if (headline) parts.push(headline);
  for (const p of raw.positions ?? []) {
    const title = asTrimmedString(p?.title, 200);
    const description = asTrimmedString(p?.description, 1500);
    if (!title || !description) continue;
    const isCurrent = !p?.timePeriod?.endDate;
    if (!isCurrent) continue;
    if (!INVESTOR_ROLE_PATTERN.test(title)) continue;
    const company = asTrimmedString(p?.company?.name, 200);
    parts.push(company ? `${company}: ${description}` : description);
  }
  return parts;
}

export type LinkedinExtractResult = {
  structured: LinkedinProfileData;
  delta: Partial<ExtractedDelta>;
};

export function extractLinkedinProfile(
  raw: unknown,
): LinkedinExtractResult | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const profile = raw[0] as RawProfile | undefined;
  if (!profile || typeof profile !== "object") return null;

  const positions = buildPositions(profile);
  const currentCompanyName =
    asTrimmedString(profile.currentCompany?.name, 200) ??
    asTrimmedString(profile.companyName, 200);
  const currentCompanyLinkedin =
    asTrimmedString(profile.currentCompany?.url, 500) ??
    asTrimmedString(profile.companyLinkedinUrl, 500);

  // Pull current-company description from the matching positions[] entry —
  // LinkedIn nests company "About" text inside the person's position record.
  let currentCompanyDescription: string | null = null;
  if (currentCompanyName) {
    const key = currentCompanyName.toLowerCase();
    const match = positions.find(
      (p) =>
        p.is_current &&
        p.description !== null &&
        (p.company_name?.toLowerCase() ?? "") === key,
    );
    currentCompanyDescription = match?.description ?? null;
  }

  const structured: LinkedinProfileData = {
    headline: asTrimmedString(profile.headline, 500),
    geo_location: asTrimmedString(profile.geoLocationName, 200),
    current_company_name: currentCompanyName,
    current_company_description: currentCompanyDescription,
    current_company_linkedin: currentCompanyLinkedin,
    positions,
    skills: buildSkills(profile),
    educations: buildEducations(profile),
    followers:
      typeof profile.followerCount === "number" ? profile.followerCount : null,
    fetched_at: new Date().toISOString(),
  };

  const delta: Partial<ExtractedDelta> = {};

  if (
    typeof profile.countryCode === "string" &&
    /^[A-Z]{2}$/.test(profile.countryCode)
  ) {
    delta.hq_country = {
      value: profile.countryCode,
      confidence: 0.95,
      evidence_quote: `"countryCode": "${profile.countryCode}"`,
    };
  }
  if (structured.geo_location) {
    delta.hq_address = {
      value: structured.geo_location,
      confidence: 0.9,
      evidence_quote: `"geoLocationName": "${structured.geo_location}"`,
    };
  }
  const logo = bestLogoUrl(profile);
  if (logo && /^https?:\/\//i.test(logo) && logo.length <= 500) {
    delta.logo_url = {
      value: logo,
      confidence: 0.9,
      evidence_quote: `"logoResolutionResult"`,
    };
  }
  const bgParts = buildBackgroundParts(profile);
  if (bgParts.length > 0) {
    const background = bgParts.join(" · ").slice(0, 2500);
    delta.background = {
      value: background,
      confidence: 0.9,
      evidence_quote: bgParts[0].slice(0, 80),
    };
  }

  return { structured, delta };
}
