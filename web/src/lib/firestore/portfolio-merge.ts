// Merge a newly extracted portfolio list into the one already on a row.
//
// Nothing already known is overwritten: for a company present on both sides,
// only empty fields (url, fund, logo, description) are filled in. Companies
// are matched by name OR by website domain, because imports often store the
// domain as the name ("intercom.com") while the firm's own page says
// "Intercom" — matching on the name alone listed such companies twice.

export type PortfolioCompany = {
  name: string;
  url?: string | null;
  fund?: string | null;
  logo_url?: string | null;
  description?: string | null;
};

const DOMAIN_LIKE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const cleanUrl = (u: unknown): string | null =>
  typeof u === "string" && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
const cleanText = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, max) : null;

function hostLabel(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".");
  // "app.acme.co.uk" → "acme"; "acme.com" → "acme"; "acme.ai" → "acme".
  const tldParts = parts.length > 2 && parts[parts.length - 2].length <= 3 ? 2 : 1;
  return parts[Math.max(0, parts.length - tldParts - 1)] ?? host;
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function bareHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Every identity a company can be recognised by.
export function companyKeys(
  name: string,
  url: string | null | undefined,
  sharedHosts?: ReadonlySet<string>,
): string[] {
  const keys = new Set<string>();
  const trimmed = name.trim();
  if (DOMAIN_LIKE.test(trimmed)) keys.add(squash(hostLabel(trimmed)));
  else keys.add(squash(trimmed));
  if (url) {
    {
      const host = bareHost(url);
      // Shared hosts say nothing about which company this is: social sites, or
      // the investor's own site when it links each company to /portfolio/<slug>.
      if (
        host &&
        !sharedHosts?.has(host) &&
        !/(^|\.)(linkedin|crunchbase|twitter|x|facebook|apple|google|github|notion)\.[a-z.]+$/i.test(host)
      ) {
        keys.add(squash(hostLabel(host)));
      }
    }
  }
  keys.delete("");
  return [...keys];
}

function fill(base: PortfolioCompany, extra: PortfolioCompany): PortfolioCompany {
  // A bare domain is a poor name; take the real one when the other side has it.
  const name =
    DOMAIN_LIKE.test(base.name.trim()) && !DOMAIN_LIKE.test(extra.name.trim()) ? extra.name : base.name;
  return {
    ...base,
    name,
    url: base.url ?? extra.url ?? null,
    fund: base.fund ?? extra.fund ?? null,
    logo_url: base.logo_url ?? extra.logo_url ?? null,
    description: base.description ?? extra.description ?? null,
  };
}

export function mergePortfolio(
  existing: PortfolioCompany[],
  incomingRaw: unknown[],
  opts: { allowAdditions: boolean },
): { list: PortfolioCompany[]; changed: boolean; added: number } {
  // A host that several differently named companies point at is not an
  // identity (typically the investor's own /portfolio/<slug> pages).
  const namesByHost = new Map<string, Set<string>>();
  for (const raw of [...existing, ...incomingRaw]) {
    const c = raw as { name?: unknown; url?: unknown } | null;
    if (!c || typeof c.name !== "string" || typeof c.url !== "string") continue;
    const host = bareHost(c.url);
    if (!host) continue;
    const nameKey = DOMAIN_LIKE.test(c.name.trim()) ? squash(hostLabel(c.name.trim())) : squash(c.name);
    const names = namesByHost.get(host) ?? new Set<string>();
    names.add(nameKey);
    namesByHost.set(host, names);
  }
  const sharedHosts = new Set(
    [...namesByHost].filter(([, names]) => names.size > 2).map(([host]) => host),
  );

  const list: PortfolioCompany[] = [];
  const indexByKey = new Map<string, number>();
  const place = (c: PortfolioCompany, mayAdd: boolean): boolean => {
    const keys = companyKeys(c.name, c.url, sharedHosts);
    const hit = keys.map((k) => indexByKey.get(k)).find((i) => i !== undefined);
    if (hit !== undefined) {
      list[hit] = fill(list[hit], c);
      for (const k of companyKeys(list[hit].name, list[hit].url, sharedHosts)) indexByKey.set(k, hit);
      return false;
    }
    if (!mayAdd) return false;
    list.push(c);
    for (const k of keys) indexByKey.set(k, list.length - 1);
    return true;
  };

  // Existing entries first (this also folds duplicates left by earlier merges).
  for (const c of existing) {
    if (typeof c?.name === "string" && c.name.trim().length > 0) place({ ...c, name: c.name.trim() }, true);
  }

  let added = 0;
  for (const raw of incomingRaw) {
    const p = raw as Record<string, unknown> | null;
    if (!p || typeof p.name !== "string" || p.name.trim().length === 0) continue;
    const company: PortfolioCompany = {
      name: p.name.trim(),
      url: cleanUrl(p.url),
      fund: cleanText(p.fund, 120),
      logo_url: cleanUrl(p.logo_url),
      description: cleanText(p.description, 300),
    };
    if (place(company, opts.allowAdditions)) added += 1;
  }

  const changed =
    list.length !== existing.length ||
    list.some((c, i) => {
      const e = existing[i];
      return (
        !e ||
        c.name !== e.name ||
        (c.url ?? null) !== (e.url ?? null) ||
        (c.fund ?? null) !== (e.fund ?? null) ||
        (c.logo_url ?? null) !== (e.logo_url ?? null) ||
        (c.description ?? null) !== (e.description ?? null)
      );
    });
  return { list, changed, added };
}
