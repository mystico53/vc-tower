import type { Row } from "@/lib/firestore/schema";
import { cosineSim, embedTexts } from "@/lib/embed";
import { tokenize } from "@/lib/match/bm25";

// Portfolio evidence for the matcher.
//
// An investor who already backs a company like the startup is the best target
// there is, but the retrieval score barely looks at portfolios: it compares
// the pitch with the investor's own thesis text. This module finds those
// investors directly, in two ways:
//
//   1. Comparable holders: the stored portfolio contains one of the startup's
//      comparable companies (named in the pitch or passed by the caller).
//   2. Portfolio neighbours: one of the described portfolio companies is
//      semantically close to the startup's product.
//
// run-match.ts sends both groups to the grader whatever their retrieval rank,
// and shows the grader each investor's most relevant companies first.

type Company = NonNullable<Row["portfolio_companies"]>[number];

const DOMAIN_LIKE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Products whose name alone is ambiguous or whose domain differs from the
// name. `domains` identify the product when a stored company has a website
// (most imported names are bare domains); `names` are accepted for entries
// stored as a plain name. `ambiguous` marks names shared with other well-known
// companies (bolt.com payments, rewind.com backups): those match on the listed
// domains only, the others also match a website whose first label is the name
// (anytype.com as well as anytype.io). A product missing from this table is matched on its
// squashed name against the stored name or the first label of its domain.
//
// `describedAs` is for a name shared by many companies where the product's own
// domain is not known: an entry stored without a website then only counts
// when its description reads like the product.
const KNOWN_PRODUCTS: {
  label: string;
  aliases: string[];
  domains: string[];
  names: string[];
  ambiguous?: boolean;
  describedAs?: RegExp;
}[] = [
  { label: "Notion", aliases: ["notion"], domains: ["notion.so", "notion.com"], names: ["notion", "notionlabs"] },
  { label: "Miro", aliases: ["miro"], domains: ["miro.com", "realtimeboard.com"], names: ["miro", "realtimeboard"] },
  { label: "Anytype", aliases: ["anytype"], domains: ["anytype.io"], names: ["anytype"] },
  { label: "Tana", ambiguous: true, aliases: ["tana"], domains: ["tana.inc"], names: ["tana"] },
  { label: "Mem", ambiguous: true, aliases: ["mem", "memai"], domains: ["mem.ai"], names: ["mem", "memai", "memlabs"] },
  { label: "Reflect", ambiguous: true, aliases: ["reflect"], domains: ["reflect.app"], names: ["reflect", "reflectnotes"] },
  { label: "Raycast", aliases: ["raycast"], domains: ["raycast.com"], names: ["raycast"] },
  { label: "Warp", ambiguous: true, aliases: ["warp"], domains: ["warp.dev"], names: ["warp"] },
  { label: "Coda", ambiguous: true, aliases: ["coda"], domains: ["coda.io"], names: ["coda"] },
  { label: "Craft", ambiguous: true, aliases: ["craft", "craftdocs"], domains: ["craft.do"], names: ["craftdocs"] },
  { label: "Heptabase", aliases: ["heptabase"], domains: ["heptabase.com"], names: ["heptabase"] },
  { label: "Muse", ambiguous: true, aliases: ["muse"], domains: ["museapp.com"], names: ["museapp"] },
  { label: "Kosmik", aliases: ["kosmik"], domains: ["kosmik.app"], names: ["kosmik"] },
  { label: "Superhuman", aliases: ["superhuman"], domains: ["superhuman.com"], names: ["superhuman"] },
  {
    label: "The Browser Company",
    ambiguous: true,
    aliases: ["browsercompany", "thebrowsercompany", "browsercompanyarcdia", "arc", "dia", "arcbrowser", "diabrowser"],
    domains: ["thebrowser.company", "arc.net", "diabrowser.com"],
    names: ["thebrowsercompany", "browsercompany", "thebrowsercompanyofnewyork", "arcbrowser", "diabrowser"],
  },
  { label: "Granola", aliases: ["granola"], domains: ["granola.ai", "granola.so"], names: ["granola"] },
  { label: "Lindy", aliases: ["lindy"], domains: ["lindy.ai"], names: ["lindy", "lindyai"] },
  { label: "Manus", ambiguous: true, aliases: ["manus"], domains: ["manus.im"], names: ["manus", "manusai"] },
  { label: "Replit", aliases: ["replit"], domains: ["replit.com", "repl.it"], names: ["replit"] },
  { label: "Lovable", aliases: ["lovable"], domains: ["lovable.dev", "lovable.app"], names: ["lovable"] },
  { label: "Bolt", ambiguous: true, aliases: ["bolt", "boltnew"], domains: ["bolt.new", "stackblitz.com"], names: ["boltnew", "stackblitz"] },
  {
    label: "Cursor",
    aliases: ["cursor", "anysphere"],
    domains: ["cursor.com", "cursor.sh", "cursor.so", "anysphere.co", "anysphere.inc"],
    names: ["cursor", "anysphere", "cursorai"],
  },
  {
    label: "Cognition",
    aliases: ["cognition", "cognitionlabs", "cognitionai"],
    domains: ["cognition.ai", "cognition-labs.com", "devin.ai"],
    names: ["cognition", "cognitionlabs", "cognitionai"],
  },
  {
    label: "Windsurf",
    aliases: ["windsurf", "codeium"],
    domains: ["windsurf.com", "windsurf.ai", "codeium.com"],
    names: ["windsurf", "codeium"],
  },
  { label: "Linear", ambiguous: true, aliases: ["linear"], domains: ["linear.app"], names: ["linear"] },
  { label: "Glean", ambiguous: true, aliases: ["glean"], domains: ["glean.com"], names: ["glean"] },
  { label: "Rewind", ambiguous: true, aliases: ["rewind", "rewindai"], domains: ["rewind.ai", "limitless.ai"], names: ["rewindai"] },
  { label: "Figma", aliases: ["figma"], domains: ["figma.com"], names: ["figma"] },
  // The comparable is the canvas workbench for AI coding agents. The stored
  // portfolios hold six other Manifolds (manifold.xyz NFT tools, manifold.bio,
  // manifold.ai life sciences, manifold.markets, manifold.co, Manifold
  // Freight); none of them is it, so every stored website is rejected.
  {
    label: "Manifold",
    ambiguous: true,
    aliases: ["manifold"],
    domains: [],
    names: ["manifold"],
    describedAs: /\b(canvas|workbench|workspace|coding agents?|ai agents?)\b/i,
  },
];

type Matcher = { label: string; domains: string[]; names: Set<string>; strict: boolean; describedAs?: RegExp };

// Turn comparable names ("Notion", "Browser Company/Arc/Dia") into matchers.
export function comparableMatchers(names: string[]): Matcher[] {
  const out = new Map<string, Matcher>();
  for (const raw of names) {
    // "Browser Company/Arc/Dia" names one company three ways.
    for (const part of [raw, ...raw.split("/")]) {
      const key = squash(part.replace(/^the\s+/i, ""));
      if (key.length < 2) continue;
      const known = KNOWN_PRODUCTS.find((p) => p.aliases.includes(key));
      if (known) {
        out.set(known.label, {
          label: known.label,
          domains: known.domains,
          names: new Set(known.names),
          strict: known.ambiguous === true,
          describedAs: known.describedAs,
        });
      } else if (part === raw && !raw.includes("/")) {
        out.set(raw.trim(), { label: raw.trim(), domains: [], names: new Set([key]), strict: false });
      }
    }
  }
  return [...out.values()];
}

function hostOfCompany(c: Company): string | null {
  const name = typeof c.name === "string" ? c.name.trim() : "";
  for (const candidate of [c.url, DOMAIN_LIKE.test(name) ? `https://${name}` : null]) {
    if (typeof candidate !== "string") continue;
    try {
      return new URL(candidate).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      // try the next one
    }
  }
  return null;
}

function matches(c: Company, m: Matcher): boolean {
  const name = typeof c.name === "string" ? c.name.trim() : "";
  if (!name) return false;
  const host = hostOfCompany(c);
  if (host && m.domains.some((d) => host === d || host.endsWith(`.${d}`))) return true;
  // A known product stored with a different website is another company of
  // the same name (bolt.com payments is not bolt.new).
  if (m.strict && host && !/(linkedin|crunchbase|twitter|x|ycombinator)\.[a-z.]+$/.test(host)) {
    return false;
  }
  if (!DOMAIN_LIKE.test(name) && m.names.has(squash(name))) {
    return !m.describedAs || m.describedAs.test(typeof c.description === "string" ? c.description : "");
  }
  return !m.strict && host !== null && m.names.has(squash(host.split(".")[0]));
}

// Which of the comparables this investor's stored portfolio contains.
export function comparablesHeld(row: Row, matchers: Matcher[]): { label: string; company: Company }[] {
  const list = Array.isArray(row.portfolio_companies) ? row.portfolio_companies : [];
  if (list.length === 0 || matchers.length === 0) return [];
  const out: { label: string; company: Company }[] = [];
  for (const m of matchers) {
    const company = list.find((c) => matches(c, m));
    if (company) out.push({ label: m.label, company });
  }
  return out;
}

// Portfolio companies that share an ambiguous comparable's name but are a
// different company (manifold.xyz, Manifold Bio, Manifold Freight for the
// comparable "Manifold"). The grader is shown these as NOT comparables: the
// pitch names the comparable, so it otherwise takes the namesake as evidence.
export function comparableLookalikes(row: Row, matchers: Matcher[]): string[] {
  const list = Array.isArray(row.portfolio_companies) ? row.portfolio_companies : [];
  const out: string[] = [];
  // A company stored with the investor's own website as its link (a portfolio
  // page that links back to itself) says nothing about which company it is.
  const own = hostOfCompany({ name: "", url: row.website?.includes("://") ? row.website : `https://${row.website ?? ""}` });
  for (const m of matchers) {
    if (!m.strict) continue;
    for (const c of list) {
      if (matches(c, m)) continue;
      if (own && hostOfCompany(c) === own) continue;
      const name = typeof c.name === "string" ? c.name.trim() : "";
      const keys = [squash(name), squash(name.split(".")[0]), squash(hostOfCompany(c)?.split(".")[0] ?? "")];
      const same = [...m.names].some((n) => keys.some((k) => k === n || (n.length >= 6 && k.startsWith(n))));
      if (!same) continue;
      const d = typeof c.description === "string" ? c.description.replace(/\s+/g, " ").trim() : "";
      const site = hostOfCompany(c);
      out.push(`${name}${site && site !== name.toLowerCase() ? ` [${site}]` : ""}${d ? ` (${d.length > 80 ? `${d.slice(0, 80)}…` : d})` : ""}`);
    }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// Portfolio neighbours

const MIN_DESCRIPTION_CHARS = 25;
// Descriptions sent to the embedding model per run. A keyword pass picks
// them, so the cost stays a fraction of a cent whatever the corpus size.
const NEIGHBOUR_POOL = 500;
const EMBED_BATCH = 100;

export type PortfolioNeighbour = { name: string; description: string; similarity: number };

// Keyword relevance of every described company to the query (BM25 over the
// descriptions). Used to pick the embedding pool and to order portfolios.
function keywordScores(rows: Row[], queryText: string): Map<string, number> {
  const docs: { key: string; tokens: string[] }[] = [];
  const df = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    for (const c of Array.isArray(row.portfolio_companies) ? row.portfolio_companies : []) {
      const d = typeof c.description === "string" ? c.description.trim() : "";
      if (d.length < MIN_DESCRIPTION_CHARS) continue;
      const tokens = tokenize(d);
      for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1);
      total += tokens.length;
      docs.push({ key: `${row.id}\u0000${c.name}`, tokens });
    }
  }
  const avg = docs.length > 0 ? total / docs.length : 1;
  const terms = [...new Set(tokenize(queryText))]
    .map((t) => {
      const n = df.get(t) ?? 0;
      return { t, idf: n === 0 ? 0 : Math.log(1 + (docs.length - n + 0.5) / (n + 0.5)) };
    })
    .filter((x) => x.idf > 0);
  const out = new Map<string, number>();
  for (const doc of docs) {
    let score = 0;
    for (const { t, idf } of terms) {
      const f = doc.tokens.filter((x) => x === t).length;
      if (f > 0) score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * doc.tokens.length) / avg));
    }
    if (score > 0) out.set(doc.key, score);
  }
  return out;
}

export type PortfolioEvidence = {
  // Keyword relevance per company, key = rowId + "\0" + company name.
  keyword: Map<string, number>;
  // Per row: its described companies closest in meaning to the startup.
  neighbours: Map<string, PortfolioNeighbour[]>;
  error: string | null;
};

// productText: what the startup makes, in a sentence or two.
export async function portfolioEvidence(
  rows: Row[],
  productText: string,
  keywordText: string,
): Promise<PortfolioEvidence> {
  const keyword = keywordScores(rows, keywordText);
  const neighbours = new Map<string, PortfolioNeighbour[]>();
  // Top companies by keyword relevance; the same description held by several
  // investors is embedded once.
  const byDescription = new Map<string, { rowId: string; name: string }[]>();
  const descriptionOf = new Map<string, string>();
  for (const row of rows) {
    for (const c of Array.isArray(row.portfolio_companies) ? row.portfolio_companies : []) {
      if (typeof c.description === "string") descriptionOf.set(`${row.id}\u0000${c.name}`, c.description.trim());
    }
  }
  for (const [key] of [...keyword.entries()].sort((a, b) => b[1] - a[1])) {
    const description = descriptionOf.get(key);
    if (!description) continue;
    const [rowId, name] = key.split("\u0000");
    const holders = byDescription.get(description);
    if (holders) holders.push({ rowId, name });
    else if (byDescription.size < NEIGHBOUR_POOL) byDescription.set(description, [{ rowId, name }]);
  }
  const texts = [...byDescription.keys()];
  if (texts.length === 0) return { keyword, neighbours, error: null };
  try {
    const [query] = await embedTexts([productText]);
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH);
      const vectors = await embedTexts(batch);
      batch.forEach((description, j) => {
        const similarity = cosineSim(query.vector, vectors[j].vector);
        for (const { rowId, name } of byDescription.get(description) ?? []) {
          const list = neighbours.get(rowId) ?? [];
          list.push({ name, description, similarity });
          neighbours.set(rowId, list);
        }
      });
    }
    for (const list of neighbours.values()) list.sort((a, b) => b.similarity - a.similarity);
    return { keyword, neighbours, error: null };
  } catch (e) {
    // Without vectors the keyword order still helps the grader.
    return { keyword, neighbours: new Map(), error: (e as Error).message };
  }
}

// How a held comparable is shown to the grader: with the stored description
// when there is one, so a different company of the same name can be told apart.
export function describeHeld(held: { label: string; company: Company }[]): string[] {
  return held.map((h) => {
    const d = typeof h.company.description === "string" ? h.company.description.replace(/\s+/g, " ").trim() : "";
    return d ? `${h.label} (${d.length > 80 ? `${d.slice(0, 80)}…` : d})` : h.label;
  });
}

// The investor's portfolio in the order the grader should read it: held
// comparables, then companies closest in meaning, then keyword matches, then
// the other described companies, then bare names.
export function orderPortfolio(
  row: Row,
  held: { label: string; company: Company }[],
  evidence: PortfolioEvidence | null,
): Company[] {
  const list = Array.isArray(row.portfolio_companies) ? row.portfolio_companies : [];
  const heldSet = new Set(held.map((h) => h.company));
  const near = new Map((evidence?.neighbours.get(row.id) ?? []).map((n) => [n.name, n.similarity]));
  const rank = (c: Company): number => {
    if (heldSet.has(c)) return 1000;
    const sim = near.get(c.name);
    if (sim !== undefined) return 100 + sim;
    const kw = evidence?.keyword.get(`${row.id}\u0000${c.name}`);
    if (kw) return 10 + Math.min(kw, 80);
    return c.description ? 1 : 0;
  };
  return list
    .map((c, i) => ({ c, i, r: rank(c) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map((x) => x.c);
}
