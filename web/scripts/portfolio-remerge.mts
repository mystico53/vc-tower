// Re-run the portfolio merge for rows in a pilot-scrape snapshot file, from the
// "before" list plus everything the scrape produced. Used to repair rows merged
// by an earlier, buggier version of the merge. Dry-run unless --write.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/portfolio-remerge.mts <snapshots.json> [--write]
import { readFileSync } from "node:fs";
import { getAdminDb } from "@/lib/firebase/admin";
import { DEFAULT_PROJECT_ID, paths } from "@/lib/firestore/schema";
import { mergePortfolio, type PortfolioCompany } from "@/lib/firestore/portfolio-merge";

const [snapPath, flag] = process.argv.slice(2);
const write = flag === "--write";
const db = getAdminDb();
let fixed = 0;
for (const r of JSON.parse(readFileSync(snapPath, "utf8"))) {
  const ref = db.doc(paths.row(DEFAULT_PROJECT_ID, r.id));
  const current = ((await ref.get()).get("portfolio_companies") ?? []) as PortfolioCompany[];
  const before = (r.before?.portfolio_companies ?? []) as PortfolioCompany[];
  const scraped = [...((r.after?.portfolio_companies ?? []) as PortfolioCompany[]), ...current];
  const { list } = mergePortfolio(before, scraped, { allowAdditions: true });
  const same = JSON.stringify(list) === JSON.stringify(current);
  if (same) continue;
  fixed += 1;
  const d = (l: PortfolioCompany[]) => l.filter((c) => c.description).length;
  console.log(`${write ? "rewriting" : "would rewrite"} ${r.name}: ${current.length} (${d(current)} described) -> ${list.length} (${d(list)} described)`);
  if (write) await ref.update({ portfolio_companies: list });
}
console.log(`${fixed} row(s) ${write ? "rewritten" : "differ"}`);
process.exit(0);
