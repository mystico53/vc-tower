import { env } from "@/lib/env";
import { classifyUpstreamError } from "./classify-error";
import { classifyContent } from "./classify-content";
import { scrapeDirect, scrapeWithJina } from "./jina";
import type { ToolResult } from "./types";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// Wix/Squarespace landings and other JS-heavy sites often return near-empty
// markdown but populate good SEO/OG metadata in the page head. Fold those
// title/description fields into the markdown so both classifyContent() and
// the downstream extractor can see the firm's tagline/thesis instead of
// treating the page as empty. Only kicks in when the body itself is short
// (≤ 2000 raw chars) so we don't append boilerplate to pages that already
// have real content.
const ENRICH_BODY_LIMIT = 2000;

function enrichMarkdownWithMetadata(markdown: string, metadata: unknown): string {
  if (markdown.length > ENRICH_BODY_LIMIT) return markdown;
  if (!metadata || typeof metadata !== "object") return markdown;
  const m = metadata as Record<string, unknown>;
  const seen = new Set<string>();
  const lines: string[] = [];
  const push = (label: string, value: unknown) => {
    if (typeof value !== "string") return;
    const t = value.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    lines.push(`${label}: ${t}`);
  };
  // Title-ish fields first, then descriptions. Set dedupe collapses the
  // common case where title === ogTitle === twitter:title.
  push("Title", m.title);
  push("Title", m.ogTitle);
  push("Title", m["og:title"]);
  push("Title", m["twitter:title"]);
  push("Description", m.description);
  push("Description", m.ogDescription);
  push("Description", m["og:description"]);
  push("Description", m["twitter:description"]);
  if (lines.length === 0) return markdown;
  return `${markdown}\n\n---\nPage metadata:\n${lines.join("\n")}`;
}

// A Jina success that returns empty-content / js_required / auth_wall markdown
// is no better than a firecrawl one — surface the same classified error_kind
// so decide() reacts the same way. Kept local to firecrawl.ts because Jina is
// only ever called as a firecrawl fallback.
function classifyJinaSuccess(fallback: ToolResult): ToolResult {
  if (!fallback.ok) return fallback;
  const kind = classifyContent(fallback.markdown);
  if (!kind) return fallback;
  return {
    ok: false,
    cost_cents: fallback.cost_cents,
    raw: fallback.raw,
    error: `${fallback.raw_source ?? "fallback"} ${kind}`,
    raw_source: fallback.raw_source ?? "jina",
    error_kind: kind,
  };
}

// Firecrawl v2 /scrape: returns LLM-friendly markdown for a single URL.
// Cost: ~1¢ per successful page (rough).
// On 429, 5xx, or network error, falls back to Jina (free) and flags raw_source.
// 5xx includes Firecrawl's internal proxy/tunnel errors (SCRAPE_SITE_ERROR,
// ERR_TUNNEL_CONNECTION_FAILED) which are transient and typically succeed via
// Jina's independent fetch path.
// directOnly: skip Firecrawl and fetch the page ourselves (free, no
// JavaScript). For runs made while Firecrawl credits are exhausted.
export async function scrapeWebsite(url: string, opts: { directOnly?: boolean } = {}): Promise<ToolResult> {
  if (opts.directOnly) return classifyJinaSuccess(await scrapeDirect(url));
  const first = await scrapeOnce(url, 0);
  // A page that came back empty or asking for JavaScript is usually built in
  // the browser. Read it once more, giving its scripts time to run. This is a
  // second paid request, so it is only made for those two outcomes.
  if (
    !first.ok &&
    first.raw_source === "firecrawl" &&
    (first.error_kind === "js_required" || first.error_kind === "empty_content")
  ) {
    const second = await scrapeOnce(url, JS_WAIT_MS);
    const cost = first.cost_cents + second.cost_cents;
    if (second.ok) return { ...second, cost_cents: cost };
    return { ...first, cost_cents: cost };
  }
  return first;
}

const JS_WAIT_MS = 6000;
// Firecrawl answers 429 above about three parallel requests; that clears in
// seconds, so wait and ask again before giving the page to the fallback reader.
const RATE_LIMIT_WAITS_MS = [4000, 9000];

async function scrapeOnce(url: string, waitForMs: number): Promise<ToolResult> {
  const apiKey = env.FIRECRAWL_API_KEY;

  let res: Response;
  try {
    const request = () =>
      fetch("https://api.firecrawl.dev/v2/scrape", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          url,
          formats: ["markdown", "links"],
          // Include nav + footer so /team, /portfolio, /about links on Squarespace-
          // style sites actually show up in `links`. Slightly noisier markdown, but
          // the extractor tolerates it and the orchestrator needs those URLs.
          onlyMainContent: false,
          ...(waitForMs > 0 ? { waitFor: waitForMs } : {}),
        }),
      });
    res = await request();
    for (const wait of RATE_LIMIT_WAITS_MS) {
      if (res.status !== 429) break;
      await new Promise((r) => setTimeout(r, wait));
      res = await request();
    }
  } catch (e) {
    // Network failure — fall back to Jina.
    const fallback = classifyJinaSuccess(await scrapeWithJina(url));
    return {
      ...fallback,
      error: fallback.ok ? undefined : `firecrawl network error + jina failed: ${(e as Error).message}`,
      error_kind: fallback.ok ? undefined : fallback.error_kind ?? "network",
    };
  }

  if (res.status === 429 || res.status >= 500) {
    // Rate limit or transient Firecrawl proxy/tunnel error — fall back to Jina.
    const fallback = classifyJinaSuccess(await scrapeWithJina(url));
    if (!fallback.ok) {
      return {
        ...fallback,
        error: `firecrawl ${res.status} + jina ${fallback.error_kind ?? "failed"}: ${fallback.error ?? "unknown"}`,
      };
    }
    return fallback;
  }

  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    const bodyStr = JSON.stringify(body);
    return {
      ok: false,
      cost_cents: 0,
      raw: body,
      error: `firecrawl ${res.status}: ${bodyStr.slice(0, 300)}`,
      raw_source: "firecrawl",
      error_kind: classifyUpstreamError(res.status, bodyStr),
    };
  }

  // Firecrawl sometimes returns HTTP 200 with { success: false, code, error } in
  // the body — DNS failures, tunnel errors, etc. Without this check we'd bill a
  // cent and hand the extractor empty markdown, and the decider would happily
  // retry sibling subpaths on the same unreachable host.
  const bodyObj = (body ?? {}) as { success?: boolean; code?: string; error?: string; data?: { markdown?: string } };
  if (bodyObj.success === false) {
    const code = typeof bodyObj.code === "string" ? bodyObj.code : "unknown";
    const errText = typeof bodyObj.error === "string" ? bodyObj.error : JSON.stringify(body).slice(0, 300);
    // DNS failures are terminal for the whole hostname — Jina would hit the
    // same resolver. Skip fallback and surface dead_host so the orchestrator
    // can blacklist the host.
    if (code === "SCRAPE_DNS_RESOLUTION_ERROR") {
      const host = hostOf(url);
      return {
        ok: false,
        cost_cents: 0,
        raw: body,
        // Don't truncate — firecrawl's full message includes "Possible causes:
        // (1) typo, (2) new domain, (3) DNS misconfig" which is useful context
        // when eyeballing failures. failStep caps at 2000 chars anyway.
        error: `firecrawl ${code}: ${errText}`,
        raw_source: "firecrawl",
        error_kind: "dead_host",
        error_detail: host ? { host } : undefined,
      };
    }
    // Other in-body failures (site errors, tunnel issues) — try Jina before
    // giving up, same as with 5xx.
    const fallback = classifyJinaSuccess(await scrapeWithJina(url));
    if (fallback.ok) return fallback;
    return {
      ok: false,
      cost_cents: 0,
      raw: body,
      error: `firecrawl ${code}: ${errText.slice(0, 200)} + jina ${fallback.error_kind ?? "failed"}: ${fallback.error ?? "unknown"}`,
      raw_source: "firecrawl",
      error_kind: fallback.error_kind ?? "other",
    };
  }

  // Firecrawl success. Response shape: { success: true, data: { markdown, metadata, ... } }
  const data = (bodyObj.data ?? {}) as {
    markdown?: string;
    metadata?: { statusCode?: number } & Record<string, unknown>;
  };
  const rawMarkdown = typeof data.markdown === "string" ? data.markdown : "";
  const originStatus = typeof data.metadata?.statusCode === "number" ? data.metadata.statusCode : null;

  // Firecrawl proxied successfully but the origin returned an error page.
  // Without this check, a 404 landing on every subpath (e.g. silkcapital.net)
  // reads to us as "scrape worked, page empty" — we bill 1¢ and the decider
  // keeps guessing /about, /team, /thesis, burning budget on a broken host.
  // Firecrawl does bill for origin 4xx, so we keep cost_cents:1 to reflect real spend.
  if (originStatus !== null && originStatus >= 400) {
    // Origin 502/503/504 + Cloudflare 521-523 mean the origin's gateway/upstream
    // is down — Jina would hit the same broken origin. Treat as dead_host so the
    // hostname is blacklisted and we don't burn another cent on subpaths.
    const isOriginDown =
      originStatus === 502 ||
      originStatus === 503 ||
      originStatus === 504 ||
      originStatus === 521 ||
      originStatus === 522 ||
      originStatus === 523;
    if (isOriginDown) {
      const host = hostOf(url);
      return {
        ok: false,
        cost_cents: 1,
        raw: body,
        error: `firecrawl origin ${originStatus}`,
        raw_source: "firecrawl",
        error_kind: "dead_host",
        error_detail: host ? { host } : undefined,
      };
    }
    // The site refused the scraper (401/403/429). A plain request from here
    // sometimes gets through; it is free, so try it before giving up.
    if (originStatus === 401 || originStatus === 403 || originStatus === 429) {
      const fallback = classifyJinaSuccess(await scrapeWithJina(url));
      if (fallback.ok) return { ...fallback, cost_cents: 1 };
    }
    return {
      ok: false,
      cost_cents: 1,
      raw: body,
      error: `firecrawl origin ${originStatus}`,
      raw_source: "firecrawl",
      error_kind: "other",
    };
  }

  // Fold SEO/OG metadata into the markdown when the body is sparse — Wix /
  // Squarespace landings often render almost-empty bodies but carry the firm
  // tagline + thesis in head tags. Both the classifier and the extractor see
  // the same augmented content.
  const markdown = enrichMarkdownWithMetadata(rawMarkdown, data.metadata);

  // Classify "200 OK but useless" cases. A page that Firecrawl fetched
  // without error but returned near-empty, login-walled, or JS-stub markdown
  // is either (a) JS-rendered and needs a different tool, (b) paywalled, or
  // (c) a redirect stub. Surface a specific error_kind so decide() can pivot
  // tools on the first hit instead of burning the 2-zero-extraction dead-site
  // cycle before giving up. Firecrawl still billed 1¢, so cost_cents stays.
  const contentKind = classifyContent(markdown);
  if (contentKind) {
    return {
      ok: false,
      cost_cents: 1,
      raw: body,
      error: `firecrawl ${contentKind}`,
      raw_source: "firecrawl",
      error_kind: contentKind,
    };
  }

  return {
    ok: true,
    cost_cents: 1,
    raw: body,
    markdown,
    raw_source: "firecrawl",
  };
}
