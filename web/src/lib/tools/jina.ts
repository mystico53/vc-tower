import type { ToolErrorKind, ToolResult } from "./types";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// Origin-dead signals Jina's underlying headless browser surfaces in the
// failure body: TCP-level rejection, DNS miss, Cloudflare 521-523 (origin
// down). When we see any of these the hostname is unreachable from any
// scraping path, not just Jina — surface dead_host so the orchestrator
// can blacklist it.
const DEAD_HOST_BODY_RE =
  /ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_RESET|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|\b52[123]\b/i;

function classifyJinaFailure(status: number, body: string): ToolErrorKind | undefined {
  if (DEAD_HOST_BODY_RE.test(body)) return "dead_host";
  // Cloudflare-style origin-down statuses returned by Jina itself.
  if (status === 521 || status === 522 || status === 523) return "dead_host";
  return undefined;
}

// ---------------------------------------------------------------------------
// Direct reader: fetch the page ourselves and turn the HTML into plain text
// with markdown links. No JavaScript is run, so it only helps on pages that
// are served as HTML — but it is free and needs no account.

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export function htmlToText(html: string, baseUrl: string): string {
  const abs = (href: string): string | null => {
    try {
      const u = new URL(href, baseUrl);
      return /^https?:$/.test(u.protocol) ? u.toString() : null;
    } catch {
      return null;
    }
  };
  const meta: string[] = [];
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1];
  if (title?.trim()) meta.push(`Title: ${decodeEntities(title).trim()}`);
  const desc = html
    .match(/<meta[^>]*(?:name|property)=["'](?:description|og:description)["'][^>]*>/i)?.[0]
    ?.match(/content=(?:"([^"]*)"|'([^']*)')/i);
  if (desc) meta.push(`Description: ${decodeEntities(desc[1] ?? desc[2] ?? "").trim()}`);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<img\b[^>]*\balt=(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (_, a, b) => ` ${a ?? b ?? ""} `)
    .replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_, a, b, inner) => {
      const url = abs(decodeEntities(a ?? b ?? ""));
      const text = String(inner).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      return url ? ` [${text}](${url}) ` : ` ${text} `;
    })
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|ul|ol|table)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .split("\n")
    .map((l) => l.replace(/[ \t\r]+/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");
  return meta.length > 0 ? `${meta.join("\n")}\n\n${text}` : text;
}

export async function scrapeDirect(url: string): Promise<ToolResult> {
  const host = hostOf(url);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
      },
    });
    const html = (await res.text()).slice(0, 3_000_000);
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) {
      return {
        ok: false,
        cost_cents: 0,
        raw: { status: res.status, body: html.slice(0, 500), reader: "direct" },
        error: `direct fetch ${res.status}`,
        raw_source: "direct",
        error_kind: classifyJinaFailure(res.status, ""),
      };
    }
    const body = htmlToText(html, res.url || url);
    return {
      ok: true,
      cost_cents: 0,
      raw: { status: res.status, body, reader: "direct" },
      markdown: body,
      raw_source: "direct",
    };
  } catch (e) {
    const msg = (e as Error).message + String((e as { cause?: { code?: string } }).cause?.code ?? "");
    const dead = DEAD_HOST_BODY_RE.test(msg);
    return {
      ok: false,
      cost_cents: 0,
      raw: null,
      error: `direct fetch failed: ${msg}`,
      raw_source: "direct",
      error_kind: dead ? "dead_host" : "network",
      error_detail: dead && host ? { host } : undefined,
    };
  }
}

// Free fallback when Firecrawl is rate-limited or fails. Jina Reader runs the
// page's JavaScript and returns markdown, but it stopped serving anonymous
// requests (401), so it is only used when JINA_API_KEY is set. Without a key,
// or when Jina refuses, the page is fetched directly instead.
export async function scrapeWithJina(url: string): Promise<ToolResult> {
  const key = process.env.JINA_API_KEY;
  if (!key) return scrapeDirect(url);
  const viaJina = await readWithJina(url, key);
  if (viaJina.ok || viaJina.error_kind === "dead_host") return viaJina;
  const direct = await scrapeDirect(url);
  return direct.ok ? direct : viaJina;
}

async function readWithJina(url: string, key: string): Promise<ToolResult> {
  const target = `https://r.jina.ai/${url}`;
  const host = hostOf(url);
  try {
    const res = await fetch(target, {
      headers: { Accept: "text/plain", Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(45_000),
    });
    const body = await res.text();
    if (!res.ok) {
      const errorKind = classifyJinaFailure(res.status, body);
      return {
        ok: false,
        cost_cents: 0,
        raw: { status: res.status, body: body.slice(0, 500) },
        error: `jina ${res.status}`,
        raw_source: "jina",
        error_kind: errorKind,
        error_detail: errorKind === "dead_host" && host ? { host } : undefined,
      };
    }
    return {
      ok: true,
      cost_cents: 0,
      raw: { status: res.status, body },
      markdown: body,
      raw_source: "jina",
    };
  } catch (e) {
    // Network-layer fetch failure to r.jina.ai itself — usually our network,
    // not the target host. Don't classify as dead_host on this branch.
    return {
      ok: false,
      cost_cents: 0,
      raw: null,
      error: `jina fetch failed: ${(e as Error).message}`,
      raw_source: "jina",
      error_kind: "network",
    };
  }
}
