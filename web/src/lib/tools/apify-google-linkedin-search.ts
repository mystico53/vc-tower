import { env } from "@/lib/env";

export type LinkedInCandidate = {
  url: string;
  title: string | null;
  description: string | null;
};

export type SearchResult =
  | { ok: true; candidates: LinkedInCandidate[]; query: string }
  | { ok: false; error: string };

// Build a Google query that scopes to LinkedIn /in/ profile URLs and pins the
// person + organization in quotes so we don't drift to namesakes.
export function buildPeopleQuery(name: string, organization: string): string {
  const parts = [
    `site:linkedin.com/in/`,
    `"${name.trim()}"`,
    organization.trim() ? `"${organization.trim()}"` : "",
  ].filter(Boolean);
  return parts.join(" ");
}

// Pull /in/ URLs from a Google-search-scraper result blob. The actor's output
// shape has shifted across versions (organicResults vs results vs items) so we
// scan defensively.
function collectLinkedInUrls(payload: unknown): LinkedInCandidate[] {
  const out: LinkedInCandidate[] = [];
  const seen = new Set<string>();

  function visitItem(item: unknown) {
    if (!item || typeof item !== "object") return;
    const obj = item as Record<string, unknown>;
    const url =
      typeof obj.url === "string"
        ? obj.url
        : typeof obj.link === "string"
        ? obj.link
        : null;
    if (!url) return;
    if (!/linkedin\.com\/in\//i.test(url)) return;
    const key = url.toLowerCase().replace(/\/+$/, "");
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      url,
      title:
        (typeof obj.title === "string" && obj.title) ||
        (typeof obj.name === "string" && obj.name) ||
        null,
      description:
        (typeof obj.description === "string" && obj.description) ||
        (typeof obj.snippet === "string" && obj.snippet) ||
        null,
    });
  }

  function walk(value: unknown) {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
      return;
    }
    if (typeof value !== "object") return;
    visitItem(value);
    for (const v of Object.values(value as Record<string, unknown>)) walk(v);
  }

  walk(payload);
  return out;
}

export async function searchLinkedInProfilesViaGoogle(
  name: string,
  organization: string,
): Promise<SearchResult> {
  const actorId = env.APIFY_GOOGLE_SEARCH_ACTOR;
  const token = env.APIFY_TOKEN;
  const query = buildPeopleQuery(name, organization);

  const endpoint = `https://api.apify.com/v2/acts/${actorId.replace(
    "/",
    "~",
  )}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}`;

  // Send a permissive input — Apify's google-search-scraper accepts `queries`
  // as a newline-separated string. Other compatible actors usually read the
  // same field, so this works across the obvious replacements.
  const input = {
    queries: query,
    resultsPerPage: 10,
    maxPagesPerQuery: 1,
    languageCode: "en",
    countryCode: "us",
    saveHtml: false,
    saveHtmlToKeyValueStore: false,
  };

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch (e) {
    return { ok: false, error: `apify network error: ${(e as Error).message}` };
  }

  const text = await res.text();
  if (!res.ok) {
    return {
      ok: false,
      error: `apify ${res.status}: ${text.slice(0, 300)}`,
    };
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }

  const candidates = collectLinkedInUrls(body).slice(0, 8);
  return { ok: true, candidates, query };
}
