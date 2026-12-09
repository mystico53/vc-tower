// Recognise a firm's portfolio page among the links found on its homepage.
// Shared by the step runner (which keeps such links in discovered_links) and
// the Phase 1 rules (which pick one to scrape).

// Path segments that name a portfolio listing, best first.
const PORTFOLIO_SEGMENTS: RegExp[] = [
  /^portfolio(-companies)?$/,
  /^(our-)?(companies|investments?|startups)$/,
  /^(our-)?(portfolio|companies|investments)([-_][a-z]+){0,2}$/,
  /^(founders|ventures|family|backed)$/,
];

// Lower is better; null means "not a portfolio page". Only short paths count:
// /portfolio or /about/portfolio, not /portfolio/acme (one company's page) or
// /blog/our-investments-in-2024.
export function portfolioLinkRank(url: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.toLowerCase().split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > 2) return null;
  if (/^(blog|news|insights|posts?|articles?|press|jobs|careers)$/.test(segments[0])) return null;
  const last = segments[segments.length - 1].replace(/\.(html?|php|aspx?)$/, "");
  const rank = PORTFOLIO_SEGMENTS.findIndex((re) => re.test(last));
  if (rank < 0) return null;
  // A deeper path or a query string is a slightly worse bet than /portfolio.
  return rank * 10 + (segments.length - 1) * 2 + (parsed.search ? 1 : 0);
}

const bareHost = (h: string) => h.toLowerCase().replace(/^www\./, "");

// The best not-yet-scraped portfolio link on the firm's own site, or null.
export function pickPortfolioLink(
  links: string[],
  websiteHost: string,
  alreadyScraped: string[],
): string | null {
  const norm = (u: string) => u.replace(/[#?].*$/, "").replace(/\/$/, "").toLowerCase();
  const scraped = new Set(alreadyScraped.map(norm));
  const site = bareHost(websiteHost);
  let best: { url: string; rank: number } | null = null;
  for (const url of links) {
    let host: string;
    try {
      host = bareHost(new URL(url).hostname);
    } catch {
      continue;
    }
    if (host !== site && !host.endsWith(`.${site}`)) continue;
    if (scraped.has(norm(url))) continue;
    const rank = portfolioLinkRank(url);
    if (rank === null) continue;
    if (!best || rank < best.rank) best = { url, rank };
  }
  return best?.url ?? null;
}

export function isPortfolioPageUrl(url: unknown): boolean {
  return typeof url === "string" && portfolioLinkRank(url) !== null;
}

// One-page sites keep the portfolio as a section of the page and link to it
// with an anchor (/#portfolio, /#companies). True when the page text or its
// link list carries such an anchor.
const PORTFOLIO_ANCHOR = /#(our[-_]?)?(portfolio|companies|investments|startups)[-_a-z]*(?=[)\s"'>]|$)/i;
export function hasPortfolioSection(pageText: string | null | undefined, links: unknown): boolean {
  if (typeof pageText === "string" && PORTFOLIO_ANCHOR.test(pageText)) return true;
  return Array.isArray(links) && links.some((l) => typeof l === "string" && PORTFOLIO_ANCHOR.test(l));
}

// ---------------------------------------------------------------------------
// Finding the portfolio page when the homepage does not link to it (menus
// built by JavaScript, image-only navigation). Plain HTTP requests only: no
// scraping credits are spent until a page is known to exist.

const GUESS_PATHS = ["/portfolio", "/companies", "/investments"];
const PROBE_TIMEOUT_MS = 8000;
const PROBE_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

type Probe = { status: number; url: string; body: string; html: boolean } | null;

async function probe(url: string): Promise<Probe> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: PROBE_HEADERS,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const body = (await res.text()).slice(0, 2_000_000);
    return {
      status: res.status,
      url: res.url || url,
      body,
      html: (res.headers.get("content-type") ?? "").includes("html"),
    };
  } catch {
    return null;
  }
}

const locsOf = (xml: string): string[] =>
  [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => m[1].replace(/&amp;/g, "&"));

async function sitemapUrls(origin: string): Promise<{ urls: string[]; host: string | null }> {
  const first = await probe(`${origin}/sitemap.xml`);
  if (!first || first.status !== 200 || !/<loc>/i.test(first.body)) return { urls: [], host: null };
  // The site may have moved to another domain; its sitemap says which.
  let host: string | null = null;
  try {
    host = new URL(first.url).hostname;
  } catch {
    // keep null
  }
  const locs = locsOf(first.body);
  const children = locs.filter((l) => /\.xml(\?|$)/i.test(l));
  if (children.length === 0) return { urls: locs.slice(0, 5000), host };
  // A sitemap index: read a few child sitemaps, page-like ones first.
  const ordered = [
    ...children.filter((l) => /page|main|static|site/i.test(l)),
    ...children.filter((l) => !/page|main|static|site|post|blog|news|tag|categor|author/i.test(l)),
  ];
  const urls: string[] = [];
  for (const child of [...new Set(ordered)].slice(0, 3)) {
    const res = await probe(child);
    if (res && res.status === 200) urls.push(...locsOf(res.body));
  }
  return { urls: urls.slice(0, 5000), host };
}

// A page that answers 200 but is the site's "not found" page.
const SOFT_404 = /<title>[^<]*(404|not found|page missing|oops)[^<]*<\/title>/i;

// Look for the firm's portfolio page on its own site: first in the sitemap,
// then at the usual addresses. Returns null when none is found. `blind` is
// true when the site refused plain requests and the address is only a guess.
export async function probePortfolioUrl(
  website: string,
  alreadyScraped: string[],
): Promise<{ url: string; via: "sitemap" | "guess"; blind: boolean } | null> {
  let origin: string;
  let host: string;
  try {
    const parsed = new URL(website);
    origin = parsed.origin;
    host = parsed.hostname;
  } catch {
    return null;
  }
  const sitemap = await sitemapUrls(origin);
  const fromSitemap =
    pickPortfolioLink(sitemap.urls, host, alreadyScraped) ??
    (sitemap.host ? pickPortfolioLink(sitemap.urls, sitemap.host, alreadyScraped) : null);
  if (fromSitemap) return { url: fromSitemap, via: "sitemap", blind: false };

  const norm = (u: string) => u.replace(/[#?].*$/, "").replace(/\/$/, "").toLowerCase();
  const scraped = new Set(alreadyScraped.map(norm));
  // Sites that answer 200 for any address (single-page apps) can't be probed.
  const nonsense = await probe(`${origin}/zz-no-such-page-${host.length}7q`);
  const answersAnything = nonsense !== null && nonsense.status === 200;
  // Hosts that count as the firm's own site: the stored one, and the one its
  // pages redirect to when the firm moved domains (abstract.vc -> abstract.com).
  const ownHosts = new Set([bareHost(host)]);
  if (sitemap.host) ownHosts.add(bareHost(sitemap.host));
  try {
    if (nonsense) ownHosts.add(bareHost(new URL(nonsense.url).hostname));
  } catch {
    // keep the stored host only
  }
  let refused = 0;
  for (const path of GUESS_PATHS) {
    const guess = `${origin}${path}`;
    if (scraped.has(norm(guess))) continue;
    const res = await probe(guess);
    if (!res) continue;
    if ([401, 403, 429, 503].includes(res.status)) {
      refused += 1;
      continue;
    }
    if (res.status !== 200 || !res.html || answersAnything) continue;
    let finalPath = "/";
    try {
      const final = new URL(res.url);
      if (!ownHosts.has(bareHost(final.hostname))) continue;
      finalPath = final.pathname;
    } catch {
      continue;
    }
    // Redirected to the homepage, or a "not found" page served as 200.
    if (finalPath === "/" || finalPath === "" || SOFT_404.test(res.body) || res.body.length < 500) continue;
    if (portfolioLinkRank(res.url) === null || scraped.has(norm(res.url))) continue;
    return { url: res.url.replace(/[#?].*$/, ""), via: "guess", blind: false };
  }
  // Every guess was refused (bot protection): the scraper may still get in.
  const blindGuess = `${origin}${GUESS_PATHS[0]}`;
  if (refused === GUESS_PATHS.length && !scraped.has(norm(blindGuess))) {
    return { url: blindGuess, via: "guess", blind: true };
  }
  return null;
}
