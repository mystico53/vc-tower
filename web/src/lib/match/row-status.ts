import type { Row } from "@/lib/firestore/schema";

// The live facts about a firm that the shortlist table shows next to its
// saved grade: whether it was scraped and how much portfolio data it has.
export type RowStatus = {
  exists: boolean;
  scraped: boolean;
  total_steps: number;
  scrape_status: string | null;
  portfolio_count: number;
  portfolio_described: number;
  website: string | null;
  stages: string[];
  check_min_usd: number | null;
  check_max_usd: number | null;
};

export function rowStatus(row: Partial<Row> & { id: string }): RowStatus {
  const portfolio = Array.isArray(row.portfolio_companies) ? row.portfolio_companies : [];
  return {
    exists: true,
    scraped: (row.total_steps ?? 0) > 0,
    total_steps: row.total_steps ?? 0,
    scrape_status: row.scrape_status ?? null,
    portfolio_count: portfolio.length,
    portfolio_described: portfolio.filter((c) => c?.description).length,
    website: row.website ?? null,
    stages: Array.isArray(row.stages) ? row.stages : [],
    check_min_usd: typeof row.check_min_usd === "number" ? row.check_min_usd : null,
    check_max_usd: typeof row.check_max_usd === "number" ? row.check_max_usd : null,
  };
}
