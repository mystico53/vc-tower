// Quick local sanity check for computeRichnessScore.
// Run: node web/scripts/smoke-richness.mjs

function computeRichnessScore(row) {
  let score = 0;
  const bgWords = row.background ? row.background.trim().split(/\s+/).filter(Boolean).length : 0;
  if (bgWords >= 251) score += 25;
  else if (bgWords >= 81) score += 20;
  else if (bgWords >= 1) score += 10;

  const tpCount = Array.isArray(row.thesis_points) ? row.thesis_points.length : 0;
  if (tpCount >= 5) score += 25;
  else if (tpCount >= 3) score += 20;
  else if (tpCount >= 1) score += 10;

  const l2Count = Array.isArray(row.sectors_l2) ? row.sectors_l2.length : 0;
  if (l2Count >= 3) score += 15;
  else if (l2Count >= 1) score += 8;

  const stagesCount = Array.isArray(row.stages) ? row.stages.length : 0;
  if (stagesCount >= 1) score += 12;

  if (row.check_min_usd != null && row.check_max_usd != null) score += 11;

  const ciCount = Array.isArray(row.countries_invest) ? row.countries_invest.length : 0;
  if (ciCount >= 4) score += 12;
  else if (ciCount >= 2) score += 8;
  else if (ciCount >= 1) score += 4;

  return Math.min(100, score);
}

function bars(score) {
  if (score >= 95) return "FFFFF";
  if (score >= 80) return "FFFF.";
  if (score >= 60) return "FFF..";
  if (score >= 40) return "FF...";
  if (score >= 20) return "F....";
  return ".....";
}

const rich = {
  background: "Lorem ipsum ".repeat(60),
  thesis_points: ["a", "b", "c", "d", "e", "f"],
  sectors_l2: ["fintech", "ai", "saas", "infra"],
  stages: ["pre_seed", "seed"],
  check_min_usd: 100000,
  check_max_usd: 500000,
  countries_invest: ["US", "DE", "FR", "UK", "ES"],
};

const moderate = {
  background: "Short bio with about thirty words describing the firm. ".repeat(3),
  thesis_points: ["a", "b"],
  sectors_l2: ["fintech", "ai"],
  stages: ["seed"],
  check_min_usd: 100000,
  check_max_usd: null,
  countries_invest: ["US"],
};

const sparse = {
  background: null,
  thesis_points: [],
  sectors_l2: [],
  stages: [],
  check_min_usd: null,
  check_max_usd: null,
  countries_invest: ["US"],
};

const empty = {
  background: null,
  thesis_points: [],
  sectors_l2: [],
  stages: [],
  check_min_usd: null,
  check_max_usd: null,
  countries_invest: [],
};

for (const [name, row] of [["rich", rich], ["moderate", moderate], ["sparse", sparse], ["empty", empty]]) {
  const s = computeRichnessScore(row);
  console.log(name.padEnd(10), String(s).padStart(3), bars(s));
}
