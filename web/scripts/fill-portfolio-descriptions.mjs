#!/usr/bin/env node
// Fill in one-line descriptions for portfolio companies that have a website
// but no description, using each company's own <meta description> (or
// og:description). Plain HTTP fetches: no scraping credits, no LLM, and the
// text is the company's own wording rather than a model's guess.
// Fill-only: an existing description is never changed. Dry-run unless --write.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/fill-portfolio-descriptions.mjs <ids.json> [--write] [--per-firm 40]
import { readFileSync } from "node:fs";
import { initializeApp, cert, applicationDefault, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const [idsPath, ...rest] = process.argv.slice(2);
if (!idsPath) {
  console.error("usage: fill-portfolio-descriptions.mjs <ids.json> [--write] [--per-firm 40]");
  process.exit(1);
}
const write = rest.includes("--write");
const pf = rest.indexOf("--per-firm");
const perFirm = pf >= 0 ? Number.parseInt(rest[pf + 1], 10) : 40;

if (getApps().length === 0) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\n/g, "\n");
  initializeApp(
    projectId && clientEmail && privateKey
      ? { credential: cert({ projectId, clientEmail, privateKey }), projectId }
      : { credential: applicationDefault(), projectId },
  );
}
const db = getFirestore();

const DOMAIN_LIKE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const JUNK =
  /just a moment|attention required|access denied|domain (is )?for sale|buy this domain|parked|coming soon|page not found|404|enable javascript|log ?in|sign ?in to|cookie|captcha|website is under construction|squarespace|wix\.com|godaddy/i;

function decode(s) {
  return s
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ").trim();
}

function metaDescription(html) {
  const head = html.slice(0, 200_000);
  for (const key of ['name=["\']description["\']', 'property=["\']og:description["\']', 'name=["\']twitter:description["\']']) {
    const tag = head.match(new RegExp(`<meta[^>]*${key}[^>]*>`, "i"))?.[0];
    const content = tag?.match(/content=(?:"([^"]*)"|'([^']*)')/i);
    const text = decode(content?.[1] ?? content?.[2] ?? "");
    if (text.length >= 25) return text;
  }
  return null;
}

// The investor's own site (e.g. /portfolio/acme) is not the company's site.
function companyUrl(c, firmHost) {
  const candidates = [c.url, DOMAIN_LIKE.test(c.name.trim()) ? `https://${c.name.trim()}` : null];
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

async function describe(url) {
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

async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

const totals = { firms: 0, tried: 0, filled: 0 };
for (const id of JSON.parse(readFileSync(idsPath, "utf8"))) {
  const ref = db.doc(`projects/default/rows/${id}`);
  const row = (await ref.get()).data();
  const list = row?.portfolio_companies;
  if (!Array.isArray(list) || list.length === 0) continue;
  let firmHost = null;
  try { firmHost = new URL(row.website).hostname.replace(/^www\./, ""); } catch { /* none */ }
  const todo = list
    .map((c, i) => ({ i, url: c.description ? null : companyUrl(c, firmHost) }))
    .filter((t) => t.url)
    .slice(0, perFirm);
  if (todo.length === 0) continue;
  const next = list.map((c) => ({ ...c }));
  let filled = 0;
  await pool(todo, 8, async (t) => {
    const text = await describe(t.url);
    if (text) { next[t.i].description = text; filled += 1; }
  });
  const before = list.filter((c) => c.description).length;
  totals.firms += 1; totals.tried += todo.length; totals.filled += filled;
  console.log(`${row.firm_name ?? row.name}: tried ${todo.length}, filled ${filled} | described ${before} -> ${before + filled} of ${list.length}`);
  if (write && filled > 0) await ref.update({ portfolio_companies: next });
}
console.log(`${write ? "wrote" : "dry run"}: ${totals.firms} firms, ${totals.filled}/${totals.tried} descriptions found`);
