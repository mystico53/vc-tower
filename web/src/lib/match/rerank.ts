import OpenAI from "openai";
import { z } from "zod";
import { env } from "@/lib/env";
import type { Row } from "@/lib/firestore/schema";
import type { DeckQuery } from "@/lib/match/deck-extract";
import { saneCheck, type FitSignals, type StartupProfile } from "@/lib/match/fit";

// LLM reranker: reads the startup and the top retrieved investors side by
// side and grades each one as a target for THIS round, with a one-line
// reason. Retrieval (vectors + keywords + structured fit) decides who gets
// read; this decides the final order and gives the user something to act on.
//
// Soft-fails per batch: a failed batch leaves its rows ungraded and they
// keep their retrieval order.

export type FitVerdict = "strong" | "good" | "plausible" | "weak" | "misfit";

export type RerankFit = {
  score: number; // 0..100
  verdict: FitVerdict;
  reason: string;
  concern: string | null;
  // How many grading passes produced a score, and the gap between the lowest
  // and highest. A gap of 25+ means the passes disagreed: treat the score as
  // unreliable and read the record yourself.
  passes?: number;
  spread?: number;
  // Each pass's own score, in pass order (pass A, pass B).
  pass_scores?: number[];
  // The mean before the check-size cap lowered it (set by run-match).
  capped_from?: number;
};

// Passes that differ by at least this much are flagged as unreliable.
export const UNRELIABLE_SPREAD = 25;

export function verdictFor(score: number): FitVerdict {
  if (score >= 80) return "strong";
  if (score >= 65) return "good";
  if (score >= 45) return "plausible";
  if (score >= 25) return "weak";
  return "misfit";
}

const SYSTEM_PROMPT = `You are helping a founder decide which investors to approach for a specific funding round. You get the startup and a numbered list of investor records from a database. Grade each investor as a target for THIS round.

Score 0-100 = how likely this investor is a realistic and worthwhile target. Weigh, in this order:
1. Stage: do they invest at this stage? Read it from the "stage fit" line.
2. Check size: can their check fit this round (as a lead or as a participant)? Read it from the "check fit" line. A typical check inside the round is a plus. If their MINIMUM check is above the whole round, they would have to take more than all of it: score at most 70 and name that as the concern.
3. Thesis and sector: do they back this kind of product? Use thesis, sector labels, thesis points and portfolio companies. Portfolio companies similar to the startup are the strongest evidence. The portfolio is listed most relevant first. A "backs comparables" line names portfolio companies that are direct comparables of the startup, matched by name in stored data: that is the strongest evidence there is.
4. Geography: do they invest where the startup is?

Bands:
- 80-100: explicit evidence on stage AND on thesis/sector, nothing contradicting.
- 65-79: stage fits and the thesis/sector is a reasonable match (or a strong thesis match with stage not stated).
- 45-64: could fit, but the evidence is thin or generic (generalist, vague thesis).
- 25-44: weak — little connects this investor to the startup.
- 0-24: contradicted — different sector focus, wrong stage, wrong geography, a mandate the startup doesn't meet, or not really an investor.

Rules:
- A "stage fit: likely" line means a neighbouring stage is stored. Treat it as a probable fit that is not confirmed: take at most 10 points off the score the investor would get with a confirmed stage. It is never a contradiction and never a reason for a score under 45.
- A "check fit: as the lead only" line means the stored minimum equals the top of the round. The investor can still do the round by leading it. Name it as the concern and take at most 10 points off; it is never a contradiction and never a reason for a score under 45. Only a minimum ABOVE the round caps the score.
- "backs comparables" entries carry the stored description. If the description shows a different company that only shares the name, ignore that entry.
- A "not comparables" line lists portfolio companies that share a comparable's name but are a different company. Never call them comparables, never name them in the reason and never raise the score for them.
- A company counts as one of the startup's comparables only when the "backs comparables" line names it. A portfolio company whose name merely matches a comparable named by the startup is not evidence on its own.
- Stage and check size are facts, not judgments. The "stage fit" and "check fit" lines are computed from stored data: use them exactly as given. Never infer a stage or a check size from the thesis text, from the firm's reputation or from memory, and never state one that those lines do not give. When a line says "unknown", it is unknown: do not write that the stage or check fits.
- Stage specialists count. An investor dedicated to this exact stage who explicitly backs founders in the startup's situation (pre-traction, pre-revenue, solo or first-time founders, first check) is a good target even with a generalist thesis: 65-79 when stage and check clearly fit, higher only with sector evidence too.
- Grade each investor on its own against the bands above. The other investors in the list must not change its score: the same record should get the same score whatever it is listed next to.
- Within a band, place the score by how much concrete evidence there is; do not default to the middle of the band.
- Missing data is not evidence of fit. If the record is too thin to judge, score at most 55.
- Judge from the record first. For a well-known firm you may add well-established public knowledge about its thesis or sector focus to fill gaps; mark it with "known for". This never applies to stage or check size. Never invent facts about an investor you don't recognise.
- A record for a person may carry their fund's description; treat it as that fund's focus.
- reason: at most 30 words, concrete, naming the evidence. When portfolio companies resemble the startup (same kind of product or buyer), name the one or two closest; that is the evidence a founder can use in outreach. Do not name portfolio companies that are not similar. concern: the main doubt in at most 15 words, or null.

Respond with ONLY a JSON object: {"results":[{"i":<number>,"score":<0-100>,"reason":"...","concern":"..."|null}, ...]} with one entry per investor.`;

const ResultSchema = z.object({
  i: z.coerce.number(),
  score: z.coerce.number(),
  reason: z.string().catch(""),
  concern: z.string().nullable().optional().catch(null),
});

// Tolerant read of the grader's answer: accepts {"results":[...]} or a bare
// array, and drops single malformed entries instead of the whole batch.
function parseResults(text: string): z.infer<typeof ResultSchema>[] {
  const json: unknown = JSON.parse(text);
  const list = Array.isArray(json)
    ? json
    : json && typeof json === "object"
      ? Object.values(json).find(Array.isArray)
      : null;
  if (!Array.isArray(list)) throw new Error("reranker returned an unexpected shape");
  const out = [];
  for (const item of list) {
    const parsed = ResultSchema.safeParse(item);
    if (parsed.success && Number.isFinite(parsed.data.score)) out.push(parsed.data);
  }
  if (out.length === 0) throw new Error("reranker returned no usable grades");
  return out;
}

function clip(s: string | null | undefined, n: number): string | null {
  if (typeof s !== "string") return null;
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length === 0) return null;
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

const usd = (n: number | null | undefined) =>
  typeof n === "number" ? `$${n.toLocaleString("en-US")}` : "?";

export function describeStartup(pitch: string, q: DeckQuery | null): string {
  if (!q) return clip(pitch, 3000) ?? "";
  const lines = [
    `Product: ${q.product_summary}`,
    `Stage: ${q.stage ?? "not stated"}`,
    `Raising: ${
      q.ask_usd
        ? q.ask_min_usd && q.ask_min_usd < q.ask_usd
          ? `${usd(q.ask_min_usd)} to ${usd(q.ask_usd)}`
          : usd(q.ask_usd)
        : "not stated"
    }`,
    `HQ: ${q.hq_country ?? "not stated"}`,
    `Sectors: ${[...q.sectors_l1, ...q.sectors_l2].join(", ") || "not stated"}`,
  ];
  if (q.team_summary) lines.push(`Team: ${q.team_summary}`);
  if (q.traction_summary) lines.push(`Traction: ${q.traction_summary}`);
  if (q.startup_theses.length > 0) lines.push(`Why it wins: ${q.startup_theses.join("; ")}`);
  if (q.comparables.length > 0) lines.push(`Comparable companies: ${q.comparables.join(", ")}`);
  return lines.join("\n");
}

// Stage and check size as plain statements of what is stored, so the grader
// repeats facts instead of guessing them.
export function stageFact(row: Row, signals: FitSignals, profile: StartupProfile | null): string | null {
  if (!profile?.stage || signals.stage === "n/a") return null;
  const want = profile.stage.replace(/_/g, "-");
  const stored = (Array.isArray(row.stages) ? row.stages : []).map((s) => s.replace(/_/g, "-")).join(", ");
  if (signals.stage === "match") return `stage fit: yes, ${want} is among the stored stages (${stored})`;
  if (signals.stage === "adjacent") {
    return `stage fit: likely, stored stages are ${stored}; ${want} is the neighbouring stage and is not listed itself (funds at a neighbouring stage often do this one; not a mismatch, but not confirmed)`;
  }
  if (signals.stage === "mismatch") return `stage fit: no, stored stages are ${stored}`;
  return `stage fit: unknown, no stage is stored for this investor`;
}

export function checkFact(row: Row, profile: StartupProfile | null): string | null {
  const ask = profile?.ask_max_usd ?? null;
  const { min, max } = saneCheck(row);
  if (min === null && max === null) return "check fit: unknown, no check size is stored for this investor";
  const range = `${min !== null ? usd(min) : "?"}–${max !== null ? usd(max) : "?"}`;
  if (!ask) return `check fit: stored check size is ${range}; the round size is not stated`;
  if (min !== null && min > ask) return `check fit: no, stored minimum check ${usd(min)} is above the whole ${usd(ask)} round`;
  const round =
    profile?.ask_min_usd && profile.ask_min_usd < ask ? `${usd(profile.ask_min_usd)} to ${usd(ask)}` : usd(ask);
  if (min !== null && min === ask) {
    return `check fit: as the lead only, stored minimum check ${usd(min)} equals the top of the ${round} round (they would take all of it)`;
  }
  return `check fit: yes, stored check size ${range} fits inside the ${round} round`;
}

export type GradeContext = {
  profile: StartupProfile | null;
  // Per row id: the portfolio in reading order (most relevant first) and the
  // startup's comparables found in it.
  portfolio?: Map<string, NonNullable<Row["portfolio_companies"]>>;
  // Entries read "Notion" or "Notion (stored description)".
  comparablesHeld?: Map<string, string[]>;
  // Portfolio companies that only share a comparable's name.
  lookalikes?: Map<string, string[]>;
};

function describeInvestor(i: number, row: Row, signals: FitSignals, ctx?: GradeContext): string {
  const list = <T,>(v: T[] | null | undefined): T[] => (Array.isArray(v) ? v : []);
  const check = saneCheck(row);
  const lines = [
    `#${i} ${row.firm_name ?? row.name ?? "(unnamed)"}${
      row.name && row.firm_name && row.name !== row.firm_name ? ` (${row.name})` : ""
    } — ${row.investor_type ?? "unknown"}`,
    `stages: ${list(row.stages).join(", ") || "not stored"} | check: ${
      check.min !== null || check.max !== null ? `${usd(check.min)}–${usd(check.max)}` : "not stored"
    } | HQ: ${row.hq_country ?? "?"} | invests in: ${list(row.countries_invest).slice(0, 10).join(", ") || "not stated"}`,
    `sectors: ${[...list(row.sectors_l1), ...list(row.sectors_l2)].slice(0, 16).join(", ") || "not stated"}`,
  ];
  if (ctx) {
    const stage = stageFact(row, signals, ctx.profile);
    if (stage) lines.push(stage);
    const checkLine = checkFact(row, ctx.profile);
    if (checkLine) lines.push(checkLine);
  }
  const held = ctx?.comparablesHeld?.get(row.id) ?? [];
  if (held.length > 0) lines.push(`backs comparables: ${held.join("; ")}`);
  const lookalikes = ctx?.lookalikes?.get(row.id) ?? [];
  if (lookalikes.length > 0) lines.push(`not comparables (same name, different company): ${lookalikes.join("; ")}`);
  const thesis = clip(row.thesis, 400);
  if (thesis) lines.push(`thesis: ${thesis}`);
  const background = clip(row.background, thesis ? 300 : 500);
  if (background && background !== thesis) lines.push(`background: ${background}`);
  const points = list(row.thesis_points).slice(0, 6);
  if (points.length > 0) lines.push(`thesis points: ${points.map((p) => clip(p, 120)).join(" | ")}`);
  // Described companies first: a name alone tells the grader little, and a
  // long list would otherwise push the described ones out of the cut.
  // With grading context the caller has already put the most relevant first.
  const allPortfolio = list(row.portfolio_companies);
  const portfolio = (
    ctx?.portfolio?.get(row.id) ?? [
      ...allPortfolio.filter((c) => c.description),
      ...allPortfolio.filter((c) => !c.description),
    ]
  ).slice(0, 20);
  if (portfolio.length > 0) {
    lines.push(
      `portfolio (${allPortfolio.length} stored${ctx?.portfolio?.has(row.id) ? ", most relevant first" : ""}): ${portfolio
        .map((c) => (c.description ? `${c.name} (${clip(c.description, 70)})` : c.name))
        .join(", ")}`,
    );
  }
  if (signals.sector_overlap.length > 0) lines.push(`sector overlap: ${signals.sector_overlap.join(", ")}`);
  return lines.join("\n");
}

const BATCH = 25;
// Each investor is graded this many times, in different groupings, and the
// scores are averaged. A single pass moves a firm by 5-15 points from run to
// run depending on what it happens to be listed next to.
const PASSES = 2;

type Candidate = { row: Row; signals: FitSignals };
type Grade = { score: number; reason: string; concern: string | null };

export async function rerankCandidates(
  startup: string,
  candidates: Candidate[],
  ctx?: GradeContext,
): Promise<{ fits: Map<string, RerankFit>; errors: string[] }> {
  const fits = new Map<string, RerankFit>();
  const errors: string[] = [];
  if (candidates.length === 0) return { fits, errors };

  const client = new OpenAI({
    apiKey: env.XAI_API_KEY,
    baseURL: env.XAI_BASE_URL,
    timeout: 45_000,
    maxRetries: 1,
  });

  const grades = new Map<string, Grade[]>();

  async function gradeBatch(batch: Candidate[]): Promise<void> {
    // Retried with a pause: a failed batch otherwise leaves 25 investors
    // ungraded, and "model at capacity" (429) usually clears within seconds.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 3000 * attempt));
      try {
        const res = await client.chat.completions.create({
          model: env.RERANK_MODEL,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: `STARTUP\n${startup}\n\nINVESTORS\n${batch
                .map((c, i) => describeInvestor(i + 1, c.row, c.signals, ctx))
                .join("\n\n")}`,
            },
          ],
        });
        for (const r of parseResults(res.choices[0]?.message.content ?? "")) {
          const c = batch[r.i - 1];
          if (!c) continue;
          const list = grades.get(c.row.id) ?? [];
          list.push({
            score: Math.max(0, Math.min(100, r.score)),
            reason: r.reason.trim().slice(0, 300),
            concern: r.concern ? r.concern.trim().slice(0, 200) : null,
          });
          grades.set(c.row.id, list);
        }
        return;
      } catch (e) {
        if (attempt === 2) errors.push((e as Error).message ?? String(e));
      }
    }
  }

  const jobs: Promise<void>[] = [];
  for (let pass = 0; pass < PASSES; pass += 1) {
    // Pass 0 keeps retrieval order; later passes regroup by row id so every
    // investor sits among different neighbours.
    const order =
      pass === 0
        ? candidates
        : [...candidates].sort((a, b) => a.row.id.localeCompare(b.row.id)).reverse();
    const offset = pass === 0 ? 0 : Math.floor(BATCH / 2);
    const lead = order.slice(0, offset);
    if (lead.length > 0) jobs.push(gradeBatch(lead));
    for (let i = offset; i < order.length; i += BATCH) jobs.push(gradeBatch(order.slice(i, i + BATCH)));
  }
  await Promise.all(jobs);

  // Catch-up: anyone still short of a full set of passes (failed batch, or
  // the model skipped an entry) is graded again, so no investor is left
  // ungraded because of a passing outage.
  for (let round = 0; round < 2; round += 1) {
    const short = candidates.filter((c) => (grades.get(c.row.id)?.length ?? 0) < PASSES);
    if (short.length === 0) break;
    if (round > 0) await new Promise((r) => setTimeout(r, 8000));
    const retry: Promise<void>[] = [];
    for (let i = 0; i < short.length; i += BATCH) retry.push(gradeBatch(short.slice(i, i + BATCH)));
    await Promise.all(retry);
  }
  // Errors only matter if someone ended up with no grade at all.
  if (candidates.every((c) => (grades.get(c.row.id)?.length ?? 0) > 0)) errors.length = 0;

  for (const [id, list] of grades) {
    const score = Math.round(list.reduce((n, g) => n + g.score, 0) / list.length);
    // Keep the wording of the more cautious pass; it is the one that names the doubt.
    const cautious = [...list].sort((a, b) => a.score - b.score)[0];
    const withReason = list.find((g) => g.reason.length > 0) ?? cautious;
    // Prefer the wording that names portfolio companies: it is the part a
    // founder can use in outreach.
    const citesPortfolio = list.find((g) => /portfolio/i.test(g.reason));
    const scores = list.map((g) => g.score);
    fits.set(id, {
      score,
      verdict: verdictFor(score),
      reason: citesPortfolio?.reason || cautious.reason || withReason.reason,
      concern: cautious.concern ?? list.find((g) => g.concern)?.concern ?? null,
      passes: list.length,
      pass_scores: scores,
      spread: Math.round(Math.max(...scores) - Math.min(...scores)),
    });
  }
  return { fits, errors };
}
