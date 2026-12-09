import type { Firestore } from "firebase-admin/firestore";
import { DEFAULT_PROJECT_ID, paths } from "@/lib/firestore/schema";

// Fill in one-line descriptions for a firm's portfolio companies that have a
// website but no description, from each company's own <meta description>.
// Plain HTTP fetches: no scraping credits and no LLM. Fill-only — an existing
// description is never changed. Same logic as
// scripts/fill-portfolio-descriptions.mjs, for one row.

const DOMAIN_LIKE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const JUNK =
  /just a moment|attention required|access denied|domain (is )?for sale|buy this domain|parked|coming soon|page not found|404|enable javascript|log ?in|sign ?in to|cookie|captcha|website is under construction|squarespace|wix\.com|godaddy/i;

type Company = { name: string; url?: string | null; description?: string | null; [k: string]: unknown };

function decode(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function metaDescription(html: string): string | null {
  const head = html.slice(0, 200_000);
  for (const key of [
    'name=["\']description["\']',
    'property=["\']og:description["\']',
    'name=["\']twitter:description["\']',
  ]) {
    const tag = head.match(new RegExp(`<meta[^>]*${key}[^>]*>`, "i"))?.[0];
    const content = tag?.match(/content=(?:"([^"]*)"|'([^']*)')/i);
    const text = decode(content?.[1] ?? content?.[2] ?? "");
    if (text.length >= 25) return text;
  }
  return null;
}

// The investor's own site (e.g. /portfolio/acme) is not the company's site.
function companyUrl(c: Company, firmHost: string | null): string | null {
  const name = typeof c.name === "string" ? c.name.trim() : "";
  const candidates = [c.url, DOMAIN_LIKE.test(name) ? `https://${name}` : null];
  for (const u of candidates) {
    if (typeof u !== "string") continue;
    try {
      const parsed = new URL(u);
      const host = parsed.hostname.replace(/^www\./, "");
      if (firmHost && (host === firmHost || host.endsWith(`.${firmHost}`))) continue;
      if (/(linkedin|crunchbase|twitter|x|facebook|ycombinator|github|apple|google)\.[a-z.]+$/i.test(host)) continue;
      return `${parsed.protocol}//${parsed.hostname}/`;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

async function describe(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
      headers: { "user-agent": "Mozilla/5.0 (compatible; description-fetch/1.0)", accept: "text/html" },
    });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return null;
    const text = metaDescription(await res.text());
    if (!text || JUNK.test(text)) return null;
    return text.length > 220 ? `${text.slice(0, 217).replace(/\s+\S*$/, "")}…` : text;
  } catch {
    return null;
  }
}

export async function fillPortfolioDescriptions(
  db: Firestore,
  rowId: string,
  perFirm = 40,
): Promise<{ companies: number; tried: number; filled: number; described: number }> {
  const ref = db.doc(paths.row(DEFAULT_PROJECT_ID, rowId));
  const row = (await ref.get()).data();
  const list: Company[] = Array.isArray(row?.portfolio_companies) ? row.portfolio_companies : [];
  const before = list.filter((c) => c.description).length;
  if (list.length === 0) return { companies: 0, tried: 0, filled: 0, described: 0 };
  let firmHost: string | null = null;
  try {
    firmHost = new URL(String(row?.website)).hostname.replace(/^www\./, "");
  } catch {
    // no usable website
  }
  const todo = list
    .map((c, i) => ({ i, url: c.description ? null : companyUrl(c, firmHost) }))
    .filter((t): t is { i: number; url: string } => t.url !== null)
    .slice(0, perFirm);
  const next = list.map((c) => ({ ...c }));
  let filled = 0;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (cursor < todo.length) {
        const t = todo[cursor++];
        const text = await describe(t.url);
        if (text) {
          next[t.i].description = text;
          filled += 1;
        }
      }
    }),
  );
  if (filled > 0) await ref.update({ portfolio_companies: next });
  return { companies: list.length, tried: todo.length, filled, described: before + filled };
}
