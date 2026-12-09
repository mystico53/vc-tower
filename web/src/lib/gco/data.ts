import { readFileSync } from "node:fs";
import path from "node:path";

export type OrgRow = {
  id: string;
  category: string;
  city: string;
  organization: string;
  person: string;
  role: string;
  decisionAuthority: string;
  fundingSignal: string;
  painPoint: string;
  conversationHook: string;
  contactChannel: string;
  sourceUrls: string;
  warmIntroPath: string;
};

export type OrgPerson = Pick<
  OrgRow,
  | "person"
  | "role"
  | "decisionAuthority"
  | "fundingSignal"
  | "painPoint"
  | "conversationHook"
  | "contactChannel"
  | "sourceUrls"
  | "warmIntroPath"
>;

export type OrgGroup = {
  id: string;
  category: string;
  city: string;
  organization: string;
  people: OrgPerson[];
};

const FIELD_ORDER: ReadonlyArray<keyof Omit<OrgRow, "id">> = [
  "category",
  "city",
  "organization",
  "person",
  "role",
  "decisionAuthority",
  "fundingSignal",
  "painPoint",
  "conversationHook",
  "contactChannel",
  "sourceUrls",
  "warmIntroPath",
];

let cache: OrgRow[] | null = null;

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function isSeparatorLine(cells: string[]): boolean {
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseTable(md: string): OrgRow[] {
  const lines = md.split(/\r?\n/);
  const tableLines = lines.filter((l) => /^\s*\|.*\|\s*$/.test(l));
  if (tableLines.length < 3) return [];

  const splitRow = (line: string): string[] => {
    const trimmed = line.trim();
    const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
    return inner.split("|").map((c) => c.trim());
  };

  // First line is header, second is separator. Skip both.
  const [, separatorLine, ...rowLines] = tableLines;
  const sepCells = splitRow(separatorLine);
  if (!isSeparatorLine(sepCells)) {
    // Defensive — file shape changed.
    return [];
  }

  const rows: OrgRow[] = [];
  rowLines.forEach((line, idx) => {
    const cells = splitRow(line);
    if (cells.length !== FIELD_ORDER.length) {
      // Skip malformed rows but don't crash the page.
      return;
    }
    const record: Partial<OrgRow> = {};
    FIELD_ORDER.forEach((field, i) => {
      record[field] = cells[i];
    });
    const id = `${idx}-${slug(record.organization ?? "")}-${slug(
      record.person ?? "",
    )}`;
    rows.push({ id, ...(record as Omit<OrgRow, "id">) });
  });
  return rows;
}

export function loadGcoRows(): OrgRow[] {
  if (cache) return cache;
  const filePath = path.resolve(
    process.cwd(),
    "..",
    "german cultural outreach",
    "German Cultural Outreach.md",
  );
  const md = readFileSync(filePath, "utf8");
  cache = parseTable(md);
  return cache;
}

// Group rows by (organization, city). Many rows in the markdown represent
// different people inside the same org — e.g. Spector Books has three
// contacts. The table view shows one row per org; the drawer lists every
// person under that org with their per-row details.
export function loadGcoGroups(): OrgGroup[] {
  const rows = loadGcoRows();
  const byKey = new Map<string, OrgGroup>();
  for (const r of rows) {
    const key = `${r.organization}__${r.city}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        id: `${slug(r.organization)}-${slug(r.city)}` || `org-${byKey.size}`,
        category: r.category,
        city: r.city,
        organization: r.organization,
        people: [],
      };
      byKey.set(key, group);
    }
    group.people.push({
      person: r.person,
      role: r.role,
      decisionAuthority: r.decisionAuthority,
      fundingSignal: r.fundingSignal,
      painPoint: r.painPoint,
      conversationHook: r.conversationHook,
      contactChannel: r.contactChannel,
      sourceUrls: r.sourceUrls,
      warmIntroPath: r.warmIntroPath,
    });
  }
  return [...byKey.values()];
}
