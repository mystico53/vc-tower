"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import type { User } from "firebase/auth";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ExternalLinkIcon,
  FlagIcon,
  Loader2Icon,
  RefreshCwIcon,
  SparklesIcon,
} from "lucide-react";
import { toast } from "sonner";
import { SHORTLIST_MIN_GRADE, isShortlisted } from "@/lib/match/shortlist-rule";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  estimateEnrichCost,
  estimateGradeCost,
  formatCents,
  type CostEstimate,
} from "@/lib/match/costs";

// Shortlist view of one saved match run: a sortable table of every graded
// firm with the grader's evidence, plus the actions to refine it — enrich a
// firm, re-grade it against the saved pitch, and mark it reviewed / excluded
// / keep. Paid actions (enrich, re-grade) always show a cost estimate and
// wait for confirmation first.

export { SHORTLIST_MIN_GRADE };

export type ShortlistResult = {
  rowId: string;
  score: number;
  fit_score: number | null;
  fit_reason: string | null;
  firm_name: string | null;
  name: string | null;
  logo_url: string | null;
  rank?: number | null;
  verdict?: string | null;
  concern?: string | null;
  pass_scores?: number[];
  pass_scores_source?: "recorded" | "derived" | null;
  pass_spread?: number | null;
  capped_from?: number | null;
  cited_portfolio?: { name: string; description: string | null }[];
  flags?: string[];
  graded_at?: string | null;
  prev_fit_score?: number | null;
  website?: string | null;
  investor_type?: string | null;
  stages?: string[];
  check_min_usd?: number | null;
  check_max_usd?: number | null;
  // Averaged runs: the grade from each run that graded the firm.
  run_scores?: number[];
};

export type ShortlistMark = {
  status: "reviewed" | "excluded" | "keep" | null;
  note: string;
  updatedAt: string;
};

export type ShortlistLive = {
  exists: boolean;
  scraped?: boolean;
  total_steps?: number;
  scrape_status?: string | null;
  portfolio_count?: number;
  portfolio_described?: number;
  website?: string | null;
  stages?: string[];
  check_min_usd?: number | null;
  check_max_usd?: number | null;
};

type SortKey = "rank" | "firm" | "grade" | "range" | "check" | "flags" | "data" | "review";

type Pending =
  | { kind: "enrich"; rowIds: string[]; estimate: CostEstimate }
  | { kind: "regrade"; rowIds: string[]; estimate: CostEstimate };

function usd(n: number | null | undefined): string {
  if (n == null) return "?";
  if (n >= 1e6) return `$${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${Math.round(n / 1e3)}K`;
  return `$${n}`;
}

function gradeClass(score: number | null): string {
  if (score == null) return "bg-muted text-muted-foreground border-border";
  if (score >= 80) return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  if (score >= 65) return "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30";
  if (score >= 45) return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
  return "bg-muted text-muted-foreground border-border";
}

const MARK_LABEL: Record<NonNullable<ShortlistMark["status"]>, string> = {
  keep: "Keep",
  reviewed: "Reviewed",
  excluded: "Excluded",
};
const MARK_CLASS: Record<NonNullable<ShortlistMark["status"]>, string> = {
  keep: "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  reviewed: "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300",
  excluded: "border-red-500/50 bg-red-500/15 text-red-700 dark:text-red-300",
};

export function ShortlistTable({
  runId,
  user,
  results,
  marks,
  live,
  averagedRuns,
  minRuns,
  onResults,
  onMarks,
  onLive,
  onOpenRow,
}: {
  runId: string;
  user: User;
  results: ShortlistResult[];
  marks: Record<string, ShortlistMark>;
  live: Record<string, ShortlistLive>;
  // Set on an averaged run: how many match runs were averaged, and how many
  // must have graded a firm for its mean to count for the shortlist.
  averagedRuns?: number | null;
  minRuns?: number | null;
  onResults: (next: ShortlistResult[]) => void;
  onMarks: (next: Record<string, ShortlistMark>) => void;
  onLive: (next: Record<string, ShortlistLive>) => void;
  onOpenRow: (r: ShortlistResult) => void;
}) {
  const [minGrade, setMinGrade] = useState(false);
  const [hideFlagged, setHideFlagged] = useState(false);
  const [onlyShortlisted, setOnlyShortlisted] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "grade", dir: -1 });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Record<string, "enrich" | "regrade">>({});
  const [pending, setPending] = useState<Pending | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  // On the shortlist = kept by hand, or graded 65+ and not excluded by hand.
  const visible = useMemo(() => {
    const dataRank = (r: ShortlistResult) => {
      const l = live[r.rowId];
      return (l?.scraped ? 1000 : 0) + (l?.portfolio_described ?? 0);
    };
    const value = (r: ShortlistResult): number | string => {
      switch (sort.key) {
        case "rank":
          return r.rank ?? 1e9;
        case "firm":
          return (r.firm_name ?? r.name ?? "").toLowerCase();
        case "grade":
          return r.fit_score ?? -1;
        case "range": {
          const s = r.run_scores ?? [];
          return s.length ? Math.max(...s) - Math.min(...s) : -1;
        }
        case "check":
          return live[r.rowId]?.check_min_usd ?? r.check_min_usd ?? -1;
        case "flags":
          return (r.flags ?? []).length;
        case "data":
          return dataRank(r);
        case "review":
          return marks[r.rowId]?.status ?? "";
      }
    };
    return results
      .filter((r) => !minGrade || (r.fit_score ?? 0) >= SHORTLIST_MIN_GRADE)
      .filter((r) => !hideFlagged || (r.flags ?? []).length === 0)
      .filter((r) => !onlyShortlisted || isShortlisted(r, marks[r.rowId], minRuns))
      .sort((a, b) => {
        const va = value(a);
        const vb = value(b);
        const cmp = typeof va === "string" || typeof vb === "string" ? String(va).localeCompare(String(vb)) : va - vb;
        return cmp * sort.dir || (a.rank ?? 1e9) - (b.rank ?? 1e9);
      });
  }, [results, marks, live, minGrade, hideFlagged, onlyShortlisted, sort, minRuns]);

  const counts = useMemo(
    () => ({
      total: results.length,
      graded: results.filter((r) => r.fit_score != null).length,
      shortlisted: results.filter((r) => isShortlisted(r, marks[r.rowId], minRuns)).length,
      flagged: results.filter((r) => (r.flags ?? []).length > 0).length,
      reviewed: results.filter((r) => marks[r.rowId]?.status).length,
    }),
    [results, marks, minRuns],
  );

  async function post<T>(path: string, body: unknown): Promise<T> {
    const token = await user.getIdToken();
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  }

  async function saveMark(rowId: string, status: ShortlistMark["status"], note: string) {
    const prev = marks[rowId];
    const optimistic: ShortlistMark = { status, note, updatedAt: new Date().toISOString() };
    onMarks({ ...marks, [rowId]: optimistic });
    try {
      await post("/api/match/mark", { runId, rowId, status, note });
    } catch (e) {
      // Put the previous mark back so the table never shows an unsaved one.
      const next = { ...marks };
      if (prev) next[rowId] = prev;
      else delete next[rowId];
      onMarks(next);
      toast.error(`Could not save the mark: ${(e as Error).message}`);
    }
  }

  async function runRegrade(rowIds: string[]) {
    setBusy((b) => ({ ...b, ...Object.fromEntries(rowIds.map((id) => [id, "regrade" as const])) }));
    try {
      const out = await post<{ regraded: ShortlistResult[]; not_graded: string[] }>("/api/match/regrade", {
        runId,
        rowIds,
      });
      const byId = new Map(out.regraded.map((r) => [r.rowId, r]));
      onResults(results.map((r) => byId.get(r.rowId) ?? r));
      const moved = out.regraded
        .slice(0, 3)
        .map((r) => `${r.firm_name ?? r.name}: ${r.prev_fit_score ?? "–"} → ${r.fit_score}`)
        .join(", ");
      toast.success(
        `Re-graded ${out.regraded.length} firm${out.regraded.length === 1 ? "" : "s"}. ${moved}${out.regraded.length > 3 ? ", …" : ""}`,
      );
      if (out.not_graded.length > 0) toast.warning(`${out.not_graded.length} firm(s) got no grade; try again.`);
    } catch (e) {
      toast.error(`Re-grade failed: ${(e as Error).message}`);
    } finally {
      setBusy((b) => {
        const next = { ...b };
        for (const id of rowIds) delete next[id];
        return next;
      });
    }
  }

  async function runEnrich(rowId: string) {
    setBusy((b) => ({ ...b, [rowId]: "enrich" }));
    try {
      const out = await post<{
        live: ShortlistLive;
        before: ShortlistLive;
        spent_cents: number;
        steps: { tool: string | null; status: string }[];
        stopped: string | null;
        portfolio_fill: { filled: number };
      }>("/api/match/enrich", { rowId });
      onLive({ ...live, [rowId]: out.live });
      const gained = (out.live.portfolio_described ?? 0) - (out.before.portfolio_described ?? 0);
      const ran = out.steps.filter((s) => s.tool).length;
      toast.success(
        `Enriched: ${ran} scrape step${ran === 1 ? "" : "s"}, ${out.spent_cents}¢ spent, ` +
          `${gained} more described portfolio compan${gained === 1 ? "y" : "ies"}` +
          (out.stopped === "step_cap" || out.stopped === "budget_exhausted"
            ? ". This firm is at its scrape limit, so only the free description step ran."
            : ran === 0
              ? ". Nothing new to scrape for this firm."
              : ". Re-grade it to use the new data."),
      );
    } catch (e) {
      toast.error(`Enrich failed: ${(e as Error).message}`);
    } finally {
      setBusy((b) => {
        const next = { ...b };
        delete next[rowId];
        return next;
      });
    }
  }

  function confirmPending() {
    const p = pending;
    setPending(null);
    if (!p) return;
    if (p.kind === "regrade") void runRegrade(p.rowIds);
    else for (const id of p.rowIds) void runEnrich(id);
  }

  const header = (key: SortKey, label: string, className = "") => (
    <th className={`px-2 py-2 text-left font-medium ${className}`}>
      <button
        type="button"
        onClick={() => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "firm" || key === "rank" ? 1 : -1 }))}
        className="inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground"
      >
        {label}
        {sort.key === key && (sort.dir === 1 ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />)}
      </button>
    </th>
  );
  const plainHeader = (label: string, className = "") => (
    <th className={`px-2 py-2 text-left font-medium uppercase tracking-wide ${className}`}>{label}</th>
  );

  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(r.rowId));
  const nameOf = (id: string) => {
    const r = results.find((x) => x.rowId === id);
    return r?.firm_name ?? r?.name ?? id;
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border bg-card px-3 py-2 text-xs">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={minGrade} onChange={(e) => setMinGrade(e.target.checked)} />
          Grade {SHORTLIST_MIN_GRADE}+
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={hideFlagged} onChange={(e) => setHideFlagged(e.target.checked)} />
          Hide flagged
        </label>
        <label
          className="flex items-center gap-1.5"
          title={
            minRuns
              ? `Marked Keep, or a mean grade of ${SHORTLIST_MIN_GRADE}+ over at least ${minRuns} of the ${averagedRuns ?? "averaged"} runs and not marked Excluded`
              : `Marked Keep, or graded ${SHORTLIST_MIN_GRADE}+ and not marked Excluded`
          }
        >
          <input type="checkbox" checked={onlyShortlisted} onChange={(e) => setOnlyShortlisted(e.target.checked)} />
          Only shortlisted
        </label>
        <span className="text-muted-foreground">
          Showing {visible.length} of {counts.total} firms · {counts.graded} graded · {counts.shortlisted} shortlisted · {counts.flagged} flagged ·{" "}
          {counts.reviewed} marked
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={selected.size === 0}
            onClick={() =>
              setPending({ kind: "regrade", rowIds: [...selected], estimate: estimateGradeCost(selected.size) })
            }
          >
            <RefreshCwIcon className="size-3.5" />
            Re-grade selected{selected.size > 0 ? ` (${selected.size})` : ""}
          </Button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-md border bg-card">
        <table className="w-full min-w-[1500px] border-collapse text-xs">
          <thead className="border-b bg-muted/40 text-[10px] text-muted-foreground">
            <tr>
              <th className="w-8 px-2 py-2">
                <input
                  type="checkbox"
                  aria-label="Select all shown"
                  checked={allVisibleSelected}
                  onChange={(e) => {
                    const next = new Set(selected);
                    for (const r of visible) {
                      if (e.target.checked) next.add(r.rowId);
                      else next.delete(r.rowId);
                    }
                    setSelected(next);
                  }}
                />
              </th>
              {header("rank", "#", "w-10")}
              {header("firm", "Firm", "w-44")}
              {header("grade", averagedRuns ? "Mean grade" : "Grade", "w-24")}
              {averagedRuns ? header("range", "Range · runs", "w-28") : null}
              {plainHeader("Stages", "w-28")}
              {header("check", "Check", "w-24")}
              {plainHeader("Why")}
              {plainHeader("Concern", "w-44")}
              {plainHeader("Cited portfolio", "w-48")}
              {header("flags", "Flags", "w-40")}
              {header("data", "Data", "w-28")}
              {header("review", "Review", "w-52")}
              {plainHeader("Actions", "w-36")}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr>
                <td colSpan={averagedRuns ? 14 : 13} className="px-3 py-6 text-center text-muted-foreground">
                  No firms match these filters.
                </td>
              </tr>
            )}
            {visible.map((r) => {
              const l = live[r.rowId];
              const mark = marks[r.rowId];
              const website = l?.website ?? r.website ?? null;
              const stages = l?.stages?.length ? l.stages : (r.stages ?? []);
              const checkMin = l?.exists ? l.check_min_usd : r.check_min_usd;
              const checkMax = l?.exists ? l.check_max_usd : r.check_max_usd;
              const flags = r.flags ?? [];
              const passes = r.pass_scores ?? [];
              const runScores = r.run_scores ?? [];
              const working = busy[r.rowId];
              const note = notes[r.rowId] ?? mark?.note ?? "";
              return (
                <tr
                  key={r.rowId}
                  className={`border-b align-top last:border-b-0 ${
                    mark?.status === "excluded" ? "opacity-50" : ""
                  } ${selected.has(r.rowId) ? "bg-primary/5" : "hover:bg-muted/20"}`}
                >
                  <td className="px-2 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.firm_name ?? r.name ?? r.rowId}`}
                      checked={selected.has(r.rowId)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(r.rowId);
                        else next.delete(r.rowId);
                        setSelected(next);
                      }}
                    />
                  </td>
                  <td className="px-2 py-2 tabular-nums text-muted-foreground">{r.rank ?? "–"}</td>
                  <td className="px-2 py-2">
                    <Link
                      href={`/?row=${encodeURIComponent(r.rowId)}`}
                      className="font-medium text-foreground underline-offset-2 hover:underline"
                      title="Open this firm in Browse"
                    >
                      {r.firm_name ?? r.name ?? "(unnamed)"}
                    </Link>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
                      {website && (
                        <a
                          href={website}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="inline-flex items-center gap-0.5 hover:text-foreground"
                        >
                          {website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
                          <ExternalLinkIcon className="size-2.5" />
                        </a>
                      )}
                      <button type="button" className="hover:text-foreground" onClick={() => onOpenRow(r)}>
                        details
                      </button>
                    </div>
                  </td>
                  <td className="px-2 py-2">
                    <span
                      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${gradeClass(r.fit_score)}`}
                    >
                      {r.fit_score ?? "–"}
                    </span>
                    {!(averagedRuns && runScores.length > 0) && (
                    <div
                      className="mt-0.5 text-[10px] tabular-nums text-muted-foreground"
                      title={
                        r.pass_scores_source === "derived"
                          ? "Rebuilt from the saved mean and spread: the imported run did not keep each pass, so which is A and which is B is not known."
                          : undefined
                      }
                    >
                      {passes.length > 0
                        ? `A ${passes[0]} · B ${passes[1] ?? "–"}${r.pass_scores_source === "derived" ? " *" : ""}`
                        : r.pass_spread != null
                          ? `passes ±${r.pass_spread}`
                          : "passes not saved"}
                    </div>
                    )}
                    {r.capped_from != null && (
                      <div className="text-[10px] text-amber-700 dark:text-amber-300">capped from {r.capped_from}</div>
                    )}
                    {r.prev_fit_score != null && r.prev_fit_score !== r.fit_score && (
                      <div className="text-[10px] text-muted-foreground">was {r.prev_fit_score}</div>
                    )}
                  </td>
                  {averagedRuns ? (
                    <td
                      className="px-2 py-2 tabular-nums"
                      title={runScores.length > 0 ? `Grade in each run: ${runScores.join(", ")}` : undefined}
                    >
                      {runScores.length === 0 ? (
                        <span className="text-muted-foreground">–</span>
                      ) : (
                        <>
                          {Math.min(...runScores)}–{Math.max(...runScores)}
                          <div
                            className={`text-[10px] ${
                              minRuns && runScores.length < minRuns
                                ? "text-amber-700 dark:text-amber-300"
                                : "text-muted-foreground"
                            }`}
                          >
                            graded in {runScores.length} of {averagedRuns} runs
                          </div>
                        </>
                      )}
                    </td>
                  ) : null}
                  <td className="px-2 py-2 text-muted-foreground">{stages.join(", ") || "–"}</td>
                  <td className="px-2 py-2 tabular-nums">
                    {checkMin == null && checkMax == null ? "–" : `${usd(checkMin)}–${usd(checkMax)}`}
                  </td>
                  <td className="px-2 py-2 text-foreground/90">{r.fit_reason ?? "–"}</td>
                  <td className="px-2 py-2 text-amber-700 dark:text-amber-300">{r.concern ?? ""}</td>
                  <td className="px-2 py-2">
                    {(r.cited_portfolio ?? []).length === 0 ? (
                      <span className="text-muted-foreground">none cited</span>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {(r.cited_portfolio ?? []).map((c) => (
                          <li key={c.name}>
                            <span className="font-medium">{c.name}</span>
                            {c.description && (
                              <span className="text-muted-foreground" title={c.description}>
                                {" "}
                                — {c.description.length > 70 ? `${c.description.slice(0, 70)}…` : c.description}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    {flags.map((f) => (
                      <div key={f} className="flex items-start gap-1 text-red-700 dark:text-red-300">
                        <FlagIcon className="mt-0.5 size-3 shrink-0" />
                        <span>{f}</span>
                      </div>
                    ))}
                  </td>
                  <td className="px-2 py-2 text-muted-foreground">
                    {!l?.exists ? (
                      "row missing"
                    ) : (
                      <>
                        <div className={l.scraped ? "text-emerald-700 dark:text-emerald-300" : ""}>
                          {l.scraped ? "Scraped" : "Not scraped"}
                        </div>
                        <div>
                          {l.portfolio_count
                            ? `Portfolio: ${l.portfolio_described} of ${l.portfolio_count} described`
                            : "No portfolio data"}
                        </div>
                      </>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex gap-1">
                      {(["keep", "reviewed", "excluded"] as const).map((s) => (
                        <button
                          key={s}
                          type="button"
                          aria-pressed={mark?.status === s}
                          onClick={() => void saveMark(r.rowId, mark?.status === s ? null : s, note)}
                          className={`rounded-md border px-1.5 py-0.5 text-[10px] ${
                            mark?.status === s ? MARK_CLASS[s] : "border-border text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {MARK_LABEL[s]}
                        </button>
                      ))}
                    </div>
                    <input
                      value={note}
                      maxLength={500}
                      placeholder="Note…"
                      onChange={(e) => setNotes((n) => ({ ...n, [r.rowId]: e.target.value }))}
                      onBlur={() => {
                        if (note.trim() !== (mark?.note ?? "")) void saveMark(r.rowId, mark?.status ?? null, note.trim());
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      }}
                      className="mt-1 h-6 w-full rounded-md border border-input bg-background px-1.5 text-[11px]"
                    />
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex flex-col gap-1">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={Boolean(working) || !l?.exists}
                        onClick={() => setPending({ kind: "enrich", rowIds: [r.rowId], estimate: estimateEnrichCost(1) })}
                      >
                        {working === "enrich" ? <Loader2Icon className="size-3 animate-spin" /> : <SparklesIcon className="size-3" />}
                        {working === "enrich" ? "Enriching…" : "Enrich"}
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={Boolean(working) || !l?.exists}
                        onClick={() => setPending({ kind: "regrade", rowIds: [r.rowId], estimate: estimateGradeCost(1) })}
                      >
                        {working === "regrade" ? <Loader2Icon className="size-3 animate-spin" /> : <RefreshCwIcon className="size-3" />}
                        {working === "regrade" ? "Grading…" : "Re-grade"}
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-[10px] text-muted-foreground">
        * Pass grades marked with a star were rebuilt from the saved mean and spread. Re-grade a firm to record both passes exactly.
      </p>

      <Dialog open={pending !== null} onOpenChange={(o) => !o && setPending(null)}>
        <DialogContent className="sm:max-w-md">
          {pending && (
            <>
              <DialogHeader>
                <DialogTitle>
                  {pending.kind === "enrich"
                    ? `Enrich ${nameOf(pending.rowIds[0])}?`
                    : pending.rowIds.length === 1
                      ? `Re-grade ${nameOf(pending.rowIds[0])}?`
                      : `Re-grade ${pending.rowIds.length} firms?`}
                </DialogTitle>
                <DialogDescription>
                  {pending.kind === "enrich"
                    ? "Runs the scraper on this firm's website and portfolio page, then fills in portfolio company descriptions. Existing data is kept. A firm that is already fully scraped only gets the free description step."
                    : "Grades against the saved pitch using each firm's current data: two passes, averaged, with the check-size cap. The new grade replaces the old one; the old grade stays visible as “was”."}
                </DialogDescription>
              </DialogHeader>
              <div className="rounded-md border bg-muted/40 p-3 text-xs">
                <div className="text-sm font-semibold">
                  Estimated cost: {formatCents(pending.estimate.cents)}
                  {pending.estimate.maxCents != null && ` (at most ${formatCents(pending.estimate.maxCents).replace("about ", "")})`}
                </div>
                <div className="mt-1 text-muted-foreground">{pending.estimate.detail}</div>
              </div>
              <DialogFooter>
                <Button variant="outline" size="sm" onClick={() => setPending(null)}>
                  Cancel
                </Button>
                <Button size="sm" onClick={confirmPending}>
                  <CheckIcon className="size-3.5" />
                  {pending.kind === "enrich" ? "Enrich" : "Re-grade"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
