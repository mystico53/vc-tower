"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  SparklesIcon,
  Loader2Icon,
  ExternalLinkIcon,
  CheckIcon,
  CircleIcon,
  AlertCircleIcon,
  HistoryIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { RowDetailDrawer } from "@/components/row-detail-drawer";
import { RowDrawerById } from "@/components/row-drawer-by-id";
import { InvestorType, CanonicalStage, type Row } from "@/lib/firestore/schema";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ShortlistTable,
  type ShortlistLive,
  type ShortlistMark,
  type ShortlistResult,
} from "@/components/match/shortlist-table";
import { estimateFullMatchCost, formatCents, type CostEstimate } from "@/lib/match/costs";

// Rows graded by a normal run and by a "full shortlist" run (mirrors
// RERANK_TOP / RERANK_TOP_FULL in /api/match).
const GRADE_TOP = 50;
const GRADE_TOP_FULL = 150;

// Phase model for the "Matching" status panel.
//
// /api/match runs as one POST; the server isn't streaming yet, so the client
// can't observe true per-phase progress. Instead we drive the stepper from
// rough cost estimates: each phase has a typical duration, the timer
// auto-advances through them, and the LAST phase holds until the fetch
// actually resolves. The estimates are the floor — if the server is slow
// the stepper sits in the final phase rather than getting ahead of reality.
type Phase = "reading" | "extracting" | "embedding" | "scanning" | "ranking";

const PHASE_LABEL: Record<Phase, string> = {
  reading: "Reading your deck",
  extracting: "Extracting stage, sectors, ask",
  embedding: "Embedding query vector",
  scanning: "Scanning investor rows",
  ranking: "Ranking matches",
};

const PHASE_DETAIL: Record<Phase, string> = {
  reading: "validating + framing the input",
  extracting: "Grok JSON pass over deck text",
  embedding: "Gemini embedding-001 · 768d",
  scanning: "Firestore collection scan + filter",
  ranking: "similarity + keywords + fit, then LLM grading of the top firms (twice each)",
};

const PHASE_EST_MS: Record<Phase, number> = {
  reading: 150,
  extracting: 1500,
  embedding: 500,
  scanning: 800,
  ranking: 250,
};

// Reranker grade for one result (present when the run was graded).
type MatchFit = {
  score: number;
  verdict: "strong" | "good" | "plausible" | "weak" | "misfit";
  reason: string;
  concern: string | null;
};

function verdictClass(verdict: MatchFit["verdict"]): string {
  if (verdict === "strong") return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  if (verdict === "good") return "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30";
  if (verdict === "plausible") return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
  return "bg-muted text-muted-foreground border-border";
}

function phaseSequence(isDeck: boolean): Phase[] {
  return isDeck
    ? ["reading", "extracting", "embedding", "scanning", "ranking"]
    : ["reading", "embedding", "scanning", "ranking"];
}

function currentPhase(nowMs: number, seq: Phase[]): Phase {
  let cum = 0;
  for (const ph of seq) {
    cum += PHASE_EST_MS[ph];
    if (nowMs < cum) return ph;
  }
  return seq[seq.length - 1];
}

// The /match endpoint returns a trimmed row summary; this mirrors what we
// need to render. We reuse the full Row type when opening the drawer by
// merging the summary with a stub — the drawer's Firestore hook re-fetches
// the live doc, so missing fields fill themselves in.
type MatchRow = {
  id: string;
  name: string | null;
  firm_name: string | null;
  investor_type: string;
  website: string | null;
  linkedin: string | null;
  twitter: string | null;
  hq_country: string | null;
  countries_invest: string[];
  sectors_l1: string[];
  sectors_l2: string[];
  stages: string[];
  check_min_usd: number | null;
  check_max_usd: number | null;
  thesis: string | null;
  background: string | null;
  thesis_points: string[];
  portfolio_preview: Array<{ name: string; description: string | null }>;
  logo_url: string | null;
  phase_1_status: string | null;
  phase_2_status: string;
  completeness_score: number;
};

type DeckQuery = {
  stage: string | null;
  ask_usd: number | null;
  hq_country: string | null;
  geo_target: string[];
  sectors_l1: string[];
  sectors_l2: string[];
  product_summary: string;
  team_summary: string | null;
  traction_summary: string | null;
  startup_theses: string[];
};

type EffectiveFilters = {
  stages?: string[];
  hq_country?: string;
  investor_type?: string;
  check_min_usd?: number;
  check_max_usd?: number;
};

type MatchResult = {
  run_id?: string;
  created_at?: string;
  query: {
    pitch_length: number;
    mode: "fast" | "deck";
    embedding_model: string;
    embedding_dim: number;
    query_text_length: number;
  };
  extracted: DeckQuery | null;
  extract_error: string | null;
  effective_filters: EffectiveFilters;
  results: Array<{ row: MatchRow; score: number; fit?: MatchFit | null }>;
  reranked?: number;
  stats: {
    rows_scanned: number;
    rows_scored: number;
    rows_missing_embedding: number;
    rows_wrong_model: number;
    rows_filtered: number;
  };
};

// History list — the lightweight shape /api/match/history returns. Just
// enough to render the row in the sidebar; clicking loads the full run.
type HistoryItem = {
  id: string;
  createdAt: string;
  title: string;
  mode: "fast" | "deck";
  pitch_length: number;
  result_count: number;
  rows_scored: number;
  graded_count?: number;
  shortlisted?: number;
};

// A loaded past run. Has only the snapshot (firm_name/name/logo_url + score)
// per result — no thesis points, portfolio, etc. Sufficient for the list;
// the drawer re-fetches the live row when the user clicks Open.
type PastRun = {
  id: string;
  ownerUid: string;
  createdAt: string;
  pitch: string;
  pitch_length: number;
  mode: "fast" | "deck";
  embedding_model: string;
  embedding_dim: number;
  query_text_length: number;
  extracted: DeckQuery | null;
  extract_error: string | null;
  user_filters: EffectiveFilters;
  effective_filters: EffectiveFilters;
  results: ShortlistResult[];
  stats: MatchResult["stats"];
  title: string;
  marks?: Record<string, ShortlistMark>;
  averaged_runs?: number | null;
  shortlist_min_runs?: number | null;
  imported_from?: string | null;
  excluded_by_reason?: Record<string, number>;
};

function timeAgo(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  const diff = Date.now() - t;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 14) return `${day}d ago`;
  return new Date(iso).toLocaleDateString();
}

function formatCheck(min: number | null, max: number | null): string {
  if (min == null && max == null) return "";
  const fmt = (n: number) =>
    n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `$${Math.round(n / 1_000)}k` : `$${n}`;
  if (min != null && max != null) return `${fmt(min)}–${fmt(max)}`;
  return fmt((min ?? max) as number);
}

function scoreClass(score: number): string {
  if (score >= 0.75) return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  if (score >= 0.5) return "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30";
  if (score >= 0.3) return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
  return "bg-muted text-muted-foreground border-border";
}

function KpiCard({
  label,
  value,
  hint,
  accent,
}: {
  label: string;
  value: string;
  hint?: string;
  accent?: "primary";
}) {
  return (
    <div
      className={`flex flex-col gap-0.5 rounded-md border p-3 ${
        accent === "primary" ? "border-primary/40 bg-primary/5" : "bg-background"
      }`}
    >
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold tabular-nums leading-tight">{value}</span>
      {hint && <span className="text-[10px] text-muted-foreground/80">{hint}</span>}
    </div>
  );
}

export default function MatchPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [user, authLoading, router]);

  const [pitch, setPitch] = useState("");
  const [investorType, setInvestorType] = useState<string>("");
  const [stage, setStage] = useState<string>("");
  const [country, setCountry] = useState<string>("");
  const [limit, setLimit] = useState<number>(10);
  // Full shortlist run: grade the top 150 and open the result as a table.
  const [full, setFull] = useState(false);
  const [runTitle, setRunTitle] = useState("");
  // Cost confirmation shown before a run that spends money.
  const [confirmRun, setConfirmRun] = useState<CostEstimate | null>(null);

  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MatchResult | null>(null);
  const [selectedRow, setSelectedRow] = useState<Row | null>(null);

  // Past matches — list lives in the sidebar; pastRun is the one currently
  // being viewed (replaces the live result section when non-null).
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [pastRun, setPastRun] = useState<PastRun | null>(null);
  const [pastRunLoadingId, setPastRunLoadingId] = useState<string | null>(null);
  const [pastLive, setPastLive] = useState<Record<string, ShortlistLive>>({});
  const [pitchOpen, setPitchOpen] = useState(false);
  // Firm opened from the shortlist table (loaded by id).
  const [detailRowId, setDetailRowId] = useState<string | null>(null);

  // Progress tracking for the "Matching" status panel. `progress` is non-null
  // while a request is in flight or just completed; `result.elapsedMs` ends
  // up displayed alongside the KPI cards.
  const [progress, setProgress] = useState<{
    startedAt: number;
    nowMs: number;
    isDeck: boolean;
    finishedAt: number | null;
    error: string | null;
  } | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!progress || progress.finishedAt !== null) {
      if (tickRef.current) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
      return;
    }
    tickRef.current = setInterval(() => {
      setProgress((p) =>
        p && p.finishedAt === null ? { ...p, nowMs: Date.now() - p.startedAt } : p,
      );
    }, 100);
    return () => {
      if (tickRef.current) {
        clearInterval(tickRef.current);
        tickRef.current = null;
      }
    };
    // We deliberately only re-run on start/finish, not on every tick — the
    // effect itself drives the tick by mutating progress.nowMs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress?.startedAt, progress?.finishedAt]);

  const fetchHistory = useCallback(async () => {
    if (!user) return;
    setHistoryLoading(true);
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/match/history?limit=25", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { items: HistoryItem[] };
      setHistory(body.items);
    } catch {
      // Silent — history is non-critical. The toast on a failed match is
      // enough; we don't want to alarm the user just because the history
      // list couldn't load.
    } finally {
      setHistoryLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    // Defer to a microtask so the synchronous setHistoryLoading inside
    // fetchHistory doesn't cascade-render before the effect commits.
    queueMicrotask(() => {
      void fetchHistory();
    });
  }, [user, fetchHistory]);

  async function loadPastRun(id: string) {
    if (!user) return;
    setPastRunLoadingId(id);
    try {
      const token = await user.getIdToken();
      const res = await fetch(`/api/match/run?id=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = (await res.json()) as {
        run?: PastRun;
        live?: Record<string, ShortlistLive>;
        error?: string;
      };
      if (!res.ok || !body.run) {
        toast.error(body.error ?? `HTTP ${res.status}`);
        return;
      }
      setPastRun(body.run);
      setPastLive(body.live ?? {});
      setPitchOpen(false);
      setResult(null);
      setProgress(null);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setPastRunLoadingId(null);
    }
  }

  // "Re-run" rebuilds the input from the past run and clears the past view.
  // The user then hits Find investors as normal — produces a new MatchRun
  // doc; we don't mutate the original.
  function reusePastRun(p: PastRun) {
    setPitch(p.pitch);
    setInvestorType(p.user_filters.investor_type ?? "");
    setStage(p.user_filters.stages?.[0] ?? "");
    setCountry(p.user_filters.hq_country ?? "");
    setPastRun(null);
    setResult(null);
  }

  // Every run costs something (embeddings at least; grading in deck mode),
  // so "Find investors" first shows the estimate and waits for a yes.
  function askRunMatch() {
    if (!user) return;
    if (pitch.trim().length < 20) {
      toast.warning("Pitch is too short — 20+ characters please.");
      return;
    }
    const graded = full ? GRADE_TOP_FULL : pitch.length >= 80 ? GRADE_TOP : 0;
    setConfirmRun(
      graded > 0
        ? estimateFullMatchCost(graded)
        : { cents: 0.1, maxCents: null, detail: "one embedding call, no grading (short pitch)" },
    );
  }

  async function runMatch() {
    if (!user) return;
    const isDeck = pitch.length >= 80;
    setRunning(true);
    setResult(null);
    setPastRun(null);
    setProgress({
      startedAt: Date.now(),
      nowMs: 0,
      isDeck,
      finishedAt: null,
      error: null,
    });
    try {
      const token = await user.getIdToken();
      const filters: Record<string, unknown> = {};
      if (investorType) filters.investor_type = investorType;
      if (stage) filters.stages = [stage];
      if (country.trim()) filters.hq_country = country.trim().toUpperCase();
      const res = await fetch("/api/match", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          pitch,
          mode: "auto",
          limit,
          full: full || undefined,
          title: runTitle.trim() || undefined,
          filters: Object.keys(filters).length > 0 ? filters : undefined,
        }),
      });
      const body = (await res.json()) as MatchResult | { error: string };
      if (!res.ok || "error" in body) {
        const msg = "error" in body ? body.error : `HTTP ${res.status}`;
        setProgress((p) =>
          p ? { ...p, finishedAt: Date.now(), nowMs: Date.now() - p.startedAt, error: msg } : null,
        );
        toast.error(`Match failed: ${msg}`);
        return;
      }
      setProgress((p) =>
        p ? { ...p, finishedAt: Date.now(), nowMs: Date.now() - p.startedAt } : null,
      );
      void fetchHistory();
      if (full && body.run_id) {
        // A full run is a shortlist: open it straight in the table view.
        toast.success("Shortlist saved to Past matches.");
        await loadPastRun(body.run_id);
        return;
      }
      setResult(body);
      setPastRun(null);
      if (body.results.length === 0) {
        toast.warning(
          `No matches. ${body.stats.rows_scored} rows scored, ${body.stats.rows_missing_embedding} unembedded.`,
        );
      }
    } catch (e) {
      const msg = (e as Error).message;
      setProgress((p) =>
        p ? { ...p, finishedAt: Date.now(), nowMs: Date.now() - p.startedAt, error: msg } : null,
      );
      toast.error(`Match failed: ${msg}`);
    } finally {
      setRunning(false);
    }
  }

  if (authLoading || !user) {
    return (
      <main className="flex flex-1 items-center justify-center text-muted-foreground">Loading…</main>
    );
  }

  return (
    <main className="flex flex-1 flex-col gap-4 p-6">
      <section className="flex flex-col gap-2 rounded-md border bg-card">
        <button
          type="button"
          onClick={() => setHistoryOpen((v) => !v)}
          className="flex items-center justify-between gap-2 px-4 py-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
        >
          <span className="flex items-center gap-2">
            <HistoryIcon className="size-3.5" />
            Past matches
            {history.length > 0 && (
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-foreground/80">
                {history.length}
              </span>
            )}
            {historyLoading && <Loader2Icon className="size-3 animate-spin" />}
          </span>
          {historyOpen ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
        </button>
        {historyOpen && (
          <div className="border-t">
            {history.length === 0 ? (
              <p className="px-4 py-3 text-xs text-muted-foreground">
                No past matches yet — run one above to save it here.
              </p>
            ) : (
              <ul className="flex flex-col">
                {history.map((h) => {
                  const isActive = pastRun?.id === h.id;
                  const isLoading = pastRunLoadingId === h.id;
                  return (
                    <li
                      key={h.id}
                      className={`flex items-center justify-between gap-3 border-b px-4 py-2 last:border-b-0 ${
                        isActive ? "bg-primary/5" : "hover:bg-muted/30"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void loadPastRun(h.id)}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                      >
                        <span className="truncate text-xs font-medium">
                          {h.title || "(empty pitch)"}
                        </span>
                        <span className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                          <span>{timeAgo(h.createdAt)}</span>
                          <span>·</span>
                          <span>{h.mode} mode</span>
                          <span>·</span>
                          <span>
                            {h.graded_count
                              ? `${h.graded_count} graded · ${h.shortlisted ?? 0} shortlisted`
                              : `${h.result_count} results`}
                          </span>
                          <span>·</span>
                          <span>{h.rows_scored.toLocaleString()} scored</span>
                        </span>
                      </button>
                      {isLoading && <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3 rounded-md border bg-card p-4">
        <label className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Startup pitch or pitch-deck text
            </span>
            <span className="text-[10px] text-muted-foreground tabular-nums">
              {pitch.length} chars
              {pitch.length >= 600 ? " · deck mode" : " · fast mode"}
            </span>
          </div>
          <textarea
            value={pitch}
            onChange={(e) => setPitch(e.target.value)}
            rows={12}
            placeholder="Paste your full pitch-deck text (problem, product, team, traction, ask, geo). Long input auto-switches to deck mode: an LLM extracts stage / sectors / ask / geography, applies them as filters, and re-formats a structured summary for the embedding match. For a quick test, a single paragraph works too."
            className="min-h-[240px] rounded-md border border-input bg-background p-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </label>

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Investor type
            </span>
            <select
              className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              value={investorType}
              onChange={(e) => setInvestorType(e.target.value)}
            >
              <option value="">Any</option>
              {InvestorType.options.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Stage
            </span>
            <select
              className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              value={stage}
              onChange={(e) => setStage(e.target.value)}
            >
              <option value="">Any</option>
              {CanonicalStage.options.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              HQ country
            </span>
            <Input
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              placeholder="US"
              maxLength={4}
              className="h-8 w-20"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Limit
            </span>
            <select
              className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
            >
              <option value={5}>5</option>
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={50}>50</option>
            </select>
          </label>

          <div className="ml-auto flex items-center gap-2">
            <label
              className="flex items-center gap-1.5 text-xs"
              title="Grades the top 150 firms twice (as the audit scripts did), applies the check-size cap and flags, saves every graded firm to Past matches and opens it as a table."
            >
              <input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />
              Full shortlist (grade top {GRADE_TOP_FULL})
            </label>
            {full && (
              <Input
                value={runTitle}
                onChange={(e) => setRunTitle(e.target.value)}
                placeholder="Label for Past matches (optional)"
                maxLength={120}
                className="h-8 w-64"
              />
            )}
            <Button size="sm" onClick={askRunMatch} disabled={running || !user}>
              {running ? <Loader2Icon className="size-4 animate-spin" /> : <SparklesIcon className="size-4" />}
              {running ? "Matching…" : "Find investors"}
            </Button>
          </div>
        </div>
      </section>

      {progress && !result && (
        <section className="flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {progress.error ? (
                <AlertCircleIcon className="size-4 text-destructive" />
              ) : (
                <Loader2Icon className="size-4 animate-spin text-primary" />
              )}
              <h2 className="text-sm font-semibold tracking-tight">Matching</h2>
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                {progress.isDeck ? "deck mode" : "fast mode"}
              </span>
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              {(progress.nowMs / 1000).toFixed(1)}s
            </span>
          </div>

          {(() => {
            const seq = phaseSequence(progress.isDeck);
            const active = progress.error ? null : currentPhase(progress.nowMs, seq);
            const activeIdx = active ? seq.indexOf(active) : seq.length;
            return (
              <ol className="flex flex-col gap-1">
                {seq.map((ph, i) => {
                  const isDone = i < activeIdx;
                  const isActive = !progress.error && ph === active;
                  return (
                    <li
                      key={ph}
                      className={`flex items-start gap-3 rounded-md px-2 py-1.5 transition-colors ${
                        isActive ? "bg-primary/5" : ""
                      }`}
                    >
                      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                        {isDone ? (
                          <CheckIcon className="size-4 text-emerald-500" />
                        ) : isActive ? (
                          <Loader2Icon className="size-4 animate-spin text-primary" />
                        ) : (
                          <CircleIcon className="size-3 text-muted-foreground/40" />
                        )}
                      </span>
                      <span className="flex min-w-0 flex-col">
                        <span
                          className={`text-xs ${
                            isDone
                              ? "text-muted-foreground line-through decoration-muted-foreground/40"
                              : isActive
                                ? "font-medium text-foreground"
                                : "text-muted-foreground/70"
                          }`}
                        >
                          {PHASE_LABEL[ph]}
                        </span>
                        <span className="text-[10px] text-muted-foreground/80">
                          {PHASE_DETAIL[ph]}
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ol>
            );
          })()}

          {progress.error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
              {progress.error}
            </div>
          )}
        </section>
      )}

      {result && (
        <section className="flex flex-col gap-3">
          <div className="rounded-lg border bg-card p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckIcon className="size-4 text-emerald-500" />
                <h2 className="text-sm font-semibold tracking-tight">Match Summary</h2>
                <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                  {result.query.mode} mode
                </span>
              </div>
              <span className="text-xs tabular-nums text-muted-foreground">
                {progress ? `${(progress.nowMs / 1000).toFixed(1)}s · ` : ""}
                {result.query.embedding_model} ({result.query.embedding_dim}d)
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              <KpiCard
                label="Top results"
                value={result.results.length.toLocaleString()}
                hint={`of ${result.stats.rows_scored.toLocaleString()} scored`}
                accent="primary"
              />
              <KpiCard
                label="Scanned"
                value={result.stats.rows_scanned.toLocaleString()}
                hint="rows in collection"
              />
              <KpiCard
                label="Filtered out"
                value={result.stats.rows_filtered.toLocaleString()}
                hint="contradict stage / geo / check"
              />
              <KpiCard
                label="No embedding"
                value={result.stats.rows_missing_embedding.toLocaleString()}
                hint={
                  result.stats.rows_wrong_model > 0
                    ? `${result.stats.rows_wrong_model} on other model`
                    : "skip — needs enrichment"
                }
              />
              <KpiCard
                label="Embedded chars"
                value={result.query.query_text_length.toLocaleString()}
                hint={
                  result.query.mode === "deck"
                    ? `from ${result.query.pitch_length.toLocaleString()}-char deck`
                    : "raw pitch"
                }
              />
            </div>
          </div>
          {result.extracted && (
            <div className="flex flex-col gap-2 rounded-md border border-primary/30 bg-primary/5 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">
                  Extracted from your deck
                </span>
                <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  deck mode · embedded {result.query.query_text_length} chars
                </span>
              </div>
              <p className="text-foreground/90">{result.extracted.product_summary}</p>
              {(result.extracted.team_summary || result.extracted.traction_summary) && (
                <div className="flex flex-col gap-1 text-muted-foreground">
                  {result.extracted.team_summary && (
                    <div>
                      <span className="font-medium text-foreground/80">Team:</span>{" "}
                      {result.extracted.team_summary}
                    </div>
                  )}
                  {result.extracted.traction_summary && (
                    <div>
                      <span className="font-medium text-foreground/80">Traction:</span>{" "}
                      {result.extracted.traction_summary}
                    </div>
                  )}
                </div>
              )}
              {result.extracted.startup_theses.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {result.extracted.startup_theses.map((t, i) => (
                    <Badge key={i} variant="outline" className="text-[10px] font-normal">
                      {t}
                    </Badge>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {result.effective_filters.stages?.map((s) => (
                  <Badge key={`stage-${s}`} className="text-[10px]">
                    stage: {s}
                  </Badge>
                ))}
                {result.extracted.sectors_l1.map((s) => (
                  <Badge key={`l1-${s}`} variant="secondary" className="text-[10px]">
                    {s}
                  </Badge>
                ))}
                {result.extracted.sectors_l2.map((s) => (
                  <Badge key={`l2-${s}`} variant="outline" className="text-[10px]">
                    {s}
                  </Badge>
                ))}
                {result.effective_filters.hq_country && (
                  <Badge className="text-[10px]">
                    geo: {result.effective_filters.hq_country}
                  </Badge>
                )}
                {result.effective_filters.check_max_usd != null && (
                  <Badge className="text-[10px]">
                    check ≤ ${result.effective_filters.check_max_usd.toLocaleString()}
                  </Badge>
                )}
              </div>
            </div>
          )}
          {result.extract_error && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              Deck extraction failed ({result.extract_error}) — fell back to embedding the raw text.
            </div>
          )}
          <ul className="flex flex-col gap-2">
            {result.results.map(({ row, score, fit }) => (
              <li
                key={row.id}
                className="flex flex-col gap-2 rounded-md border bg-card p-3 transition-colors hover:bg-muted/30"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    {fit ? (
                      <span
                        title={`similarity ${score.toFixed(3)}`}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums ${verdictClass(fit.verdict)}`}
                      >
                        {fit.score} · {fit.verdict}
                      </span>
                    ) : (
                      <span
                        title="similarity only — not graded"
                        className={`inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums ${scoreClass(score)}`}
                      >
                        {score.toFixed(3)}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">
                        {row.firm_name ?? row.name ?? "(unnamed)"}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {row.investor_type}
                        {row.hq_country ? ` · ${row.hq_country}` : ""}
                        {row.stages.length > 0 ? ` · ${row.stages.join(", ")}` : ""}
                        {formatCheck(row.check_min_usd, row.check_max_usd)
                          ? ` · ${formatCheck(row.check_min_usd, row.check_max_usd)}`
                          : ""}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {row.website && (
                      <a
                        href={row.website}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        site <ExternalLinkIcon className="size-3" />
                      </a>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setSelectedRow(row as unknown as Row)}
                    >
                      Open
                    </Button>
                  </div>
                </div>
                {fit && (
                  <p className="text-xs text-foreground/90">
                    {fit.reason}
                    {fit.concern && (
                      <span className="text-amber-700 dark:text-amber-300"> · Concern: {fit.concern}</span>
                    )}
                  </p>
                )}
                {row.background && (
                  <p className="line-clamp-3 text-xs text-muted-foreground">{row.background}</p>
                )}
                {row.thesis_points.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {row.thesis_points.slice(0, 5).map((p, i) => (
                      <Badge key={i} variant="outline" className="text-[10px] font-normal">
                        {p}
                      </Badge>
                    ))}
                    {row.thesis_points.length > 5 && (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        +{row.thesis_points.length - 5} more
                      </Badge>
                    )}
                  </div>
                )}
                {row.portfolio_preview.length > 0 && (
                  <div className="text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground/80">Portfolio:</span>{" "}
                    {row.portfolio_preview.map((c) => c.name).join(", ")}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {pastRun && (
        <section className="flex flex-col gap-3">
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <HistoryIcon className="size-4 text-amber-600 dark:text-amber-400" />
                <div className="flex flex-col">
                  <span className="text-sm font-semibold tracking-tight">
                    {pastRun.title || "Past match"}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {timeAgo(pastRun.createdAt)} ·{" "}
                    {new Date(pastRun.createdAt).toLocaleString()} · {pastRun.mode} mode
                    {pastRun.imported_from ? ` · imported from ${pastRun.imported_from}` : ""}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => reusePastRun(pastRun)}>
                  Reuse pitch
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setPastRun(null)}
                  aria-label="Close past match"
                >
                  <XIcon className="size-4" />
                </Button>
              </div>
            </div>
            <p
              className={`mt-2 whitespace-pre-wrap text-xs text-muted-foreground ${pitchOpen ? "" : "line-clamp-3"}`}
            >
              {pastRun.pitch}
            </p>
            <button
              type="button"
              onClick={() => setPitchOpen((v) => !v)}
              className="mt-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {pitchOpen ? "Show less" : "Show full pitch"}
            </button>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Filters applied</span>
              {pastRun.effective_filters.stages?.map((s) => (
                <Badge key={`pf-stage-${s}`} className="text-[10px]">
                  stage: {s}
                </Badge>
              ))}
              {pastRun.effective_filters.hq_country && (
                <Badge className="text-[10px]">geo: {pastRun.effective_filters.hq_country}</Badge>
              )}
              {pastRun.effective_filters.check_max_usd != null && (
                <Badge className="text-[10px]">
                  round ≤ ${pastRun.effective_filters.check_max_usd.toLocaleString()}
                </Badge>
              )}
              {pastRun.effective_filters.investor_type && (
                <Badge className="text-[10px]">type: {pastRun.effective_filters.investor_type}</Badge>
              )}
              {Object.entries(pastRun.excluded_by_reason ?? {}).map(([why, n]) => (
                <Badge key={`pf-ex-${why}`} variant="outline" className="text-[10px] font-normal">
                  {why.replace(/_/g, " ")}: {n.toLocaleString()}
                </Badge>
              ))}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <KpiCard
                label="Saved results"
                value={pastRun.results.length.toLocaleString()}
                accent="primary"
              />
              <KpiCard
                label="Scanned"
                value={pastRun.stats.rows_scanned.toLocaleString()}
                hint={`${pastRun.stats.rows_scored.toLocaleString()} scored`}
              />
              <KpiCard
                label="Filtered"
                value={pastRun.stats.rows_filtered.toLocaleString()}
              />
              <KpiCard
                label="Embedded chars"
                value={pastRun.query_text_length.toLocaleString()}
                hint={`${pastRun.embedding_model} · ${pastRun.embedding_dim}d`}
              />
            </div>
          </div>

          {pastRun.results.length === 0 ? (
            <div className="rounded-md border bg-card p-4 text-xs text-muted-foreground">
              This run produced no results.
            </div>
          ) : (
            <ShortlistTable
              runId={pastRun.id}
              user={user}
              results={pastRun.results}
              marks={pastRun.marks ?? {}}
              live={pastLive}
              averagedRuns={pastRun.averaged_runs ?? null}
              minRuns={pastRun.shortlist_min_runs ?? null}
              onResults={(results) => setPastRun((p) => (p ? { ...p, results } : p))}
              onMarks={(marks) => setPastRun((p) => (p ? { ...p, marks } : p))}
              onLive={setPastLive}
              onOpenRow={(r) => setDetailRowId(r.rowId)}
            />
          )}
        </section>
      )}

      <Dialog open={confirmRun !== null} onOpenChange={(o) => !o && setConfirmRun(null)}>
        <DialogContent className="sm:max-w-md">
          {confirmRun && (
            <>
              <DialogHeader>
                <DialogTitle>{full ? "Run the full shortlist pipeline?" : "Find investors?"}</DialogTitle>
                <DialogDescription>
                  {full
                    ? `Embeds the pitch, drops firms that contradict its stage, geography or check size, then grades the top ${GRADE_TOP_FULL} twice with the check-size cap and flags. Takes about two minutes. The result is saved to Past matches.`
                    : "Embeds the pitch, applies the filters and ranks the firms. The result is saved to Past matches."}
                </DialogDescription>
              </DialogHeader>
              <div className="rounded-md border bg-muted/40 p-3 text-xs">
                <div className="text-sm font-semibold">Estimated cost: {formatCents(confirmRun.cents)}</div>
                <div className="mt-1 text-muted-foreground">{confirmRun.detail}</div>
              </div>
              <DialogFooter>
                <Button variant="outline" size="sm" onClick={() => setConfirmRun(null)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setConfirmRun(null);
                    void runMatch();
                  }}
                >
                  <SparklesIcon className="size-4" />
                  Run
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <RowDrawerById rowId={detailRowId} onClose={() => setDetailRowId(null)} />

      <RowDetailDrawer
        row={selectedRow}
        open={selectedRow !== null}
        onOpenChange={(o) => {
          if (!o) setSelectedRow(null);
        }}
        devMode={process.env.NODE_ENV !== "production"}
      />
    </main>
  );
}
