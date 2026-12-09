"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CircleCheckIcon, CoinsIcon, SkullIcon, XIcon } from "lucide-react";
import { deleteDoc, doc } from "firebase/firestore";
import { toast } from "sonner";
import type { Row, ScrapeActivity, ActivityStatus } from "@/lib/firestore/schema";
import { DEFAULT_PROJECT_ID, paths } from "@/lib/firestore/schema";
import { getClientDb } from "@/lib/firebase/client";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/components/auth-provider";
import { useScrapeActivity } from "@/lib/firestore/useScrapeActivity";
import {
  newActivityId,
  startActivity,
  updateActivity,
} from "@/lib/activity/store";

const PAGE_SIZE = 20;

// Boost target — bumps a row's Phase 1 cap to 10¢ (env default is 4¢).
// Wired to the coin button in the activity card.
const BOOST_PHASE_1_BUDGET_CENTS = 10;
const BOOST_MAX_STEPS_PER_ROW = 12;

// True when the card represents a "budget exhausted" terminal state — the only
// shape where the coin button is useful (other errors aren't fixed by spend).
function isBudgetExhausted(item: ScrapeActivity): boolean {
  if (item.phase !== "phase_1") return false;
  const detail = (item.detail ?? "").toLowerCase();
  if (item.status === "error" && detail.includes("budget exhausted")) return true;
  if (item.status === "skipped" && detail.includes("budget")) return true;
  return false;
}

function statusLabel(s: ActivityStatus): string {
  switch (s) {
    case "running": return "scraping…";
    case "done": return "done";
    case "skipped": return "skipped";
    case "error": return "error";
    case "paused": return "paused";
    case "stopped": return "stopped";
    case "cap": return "step cap";
  }
}

function barColor(s: ActivityStatus): string {
  switch (s) {
    case "running": return "var(--primary)";
    case "done": return "#16a34a";
    case "skipped": return "#f59e0b";
    // Match the grid's dead-site tile (#111827) so an errored card reads as
    // "row tombstoned" rather than "transient failure, retry imminent."
    case "error": return "#111827";
    case "paused": return "#dc2626";
    case "stopped": return "#6b7280";
    case "cap": return "#f97316";
  }
}

// Mirror the grid tile gradient: grey at 0, dark green at 100. Used by the
// activity bar so the same row reads consistently across grid + activity card.
function richnessFill(score: number): string {
  const t = Math.max(0, Math.min(1, score / 100));
  const s = 70 * t;
  const l = 90 - 70 * t;
  return `hsl(140 ${s}% ${l}%)`;
}

function dismissActivity(id: string): void {
  void (async () => {
    try {
      const db = getClientDb();
      await deleteDoc(doc(db, paths.scrapeActivity(DEFAULT_PROJECT_ID, id)));
    } catch (e) {
      console.warn("[activity] dismiss failed", e);
    }
  })();
}

function ActivityCard({
  item,
  completenessScore,
  richnessScore,
  onDetails,
  onClose,
  onBoost,
  boosting,
}: {
  item: ScrapeActivity;
  completenessScore: number | null;
  richnessScore: number | null;
  onDetails: () => void;
  onClose: () => void;
  onBoost: (() => void) | null;
  boosting: boolean;
}) {
  // Bar reflects richness so the activity card matches the grid tile shading.
  // For terminal failures (error / paused / stopped) richness can be 0 — we
  // still want the bar to read as "this attempt ended," so fall back to the
  // status color at full width. Healthy rows use the richness gradient.
  const isTerminalFailure =
    item.status === "error" ||
    item.status === "paused" ||
    item.status === "stopped";
  const pct =
    richnessScore != null && !isTerminalFailure
      ? Math.max(0, Math.min(100, richnessScore))
      : item.status === "done" || isTerminalFailure
        ? 100
        : Math.min(100, (item.step / item.total) * 100);
  const fill =
    richnessScore != null && !isTerminalFailure
      ? richnessFill(richnessScore)
      : barColor(item.status);
  return (
    <div className="flex flex-col gap-2 rounded-md border bg-card p-2.5 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {item.status === "error" && (
              <SkullIcon
                className="size-3.5 shrink-0 text-foreground"
                aria-label="errored"
              />
            )}
            {item.status === "done" && (
              <CircleCheckIcon
                className="size-3.5 shrink-0 text-[#16a34a]"
                aria-label="done"
              />
            )}
            <span className="truncate text-sm font-medium">{item.rowName}</span>
            {completenessScore !== null && (
              <CompletenessChip
                score={completenessScore}
                running={item.status === "running"}
              />
            )}
          </div>
          <div className="text-[11px] text-muted-foreground">
            {statusLabel(item.status)} · {item.step}/{item.total} · {item.source}
            {richnessScore !== null ? ` · richness ${Math.round(richnessScore)}` : ""}
            {item.detail ? ` · ${item.detail}` : ""}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onBoost && (
            <Button
              size="xs"
              variant="outline"
              onClick={onBoost}
              disabled={boosting}
              title={`Bump Phase 1 budget to ${BOOST_PHASE_1_BUDGET_CENTS}¢ and keep scraping`}
              aria-label="Boost budget and keep scraping"
            >
              <CoinsIcon className="size-3" />
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={onDetails}>
            Details
          </Button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Dismiss"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded bg-muted">
        <div
          className="h-full transition-[width] duration-300"
          style={{ width: `${pct}%`, background: fill }}
        />
      </div>
    </div>
  );
}

function CompletenessChip({ score, running }: { score: number; running: boolean }) {
  const complete = score >= 100;
  const label = running ? "running" : complete ? "complete" : "dead";
  const bg = running ? "#2563eb" : complete ? "#16a34a" : "#111827";
  return (
    <span
      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
      style={{ background: bg }}
      title={`completeness ${score}%`}
    >
      {label}
    </span>
  );
}

export function ActivityPane({
  rows,
  onSelectRow,
}: {
  rows: Row[];
  onSelectRow: (row: Row) => void;
}) {
  const { user } = useAuth();
  // Initial window of PAGE_SIZE items, expand by PAGE_SIZE when the sentinel
  // near the bottom enters the viewport. New items at the top arrive via the
  // live subscription, no scroll change needed.
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const { items, loading, error, hasMore } = useScrapeActivity(visibleCount);
  // Track per-activity boost state so the coin button shows a disabled spinner
  // while the new scrape loop is running. Keyed by the source activity id, not
  // the row id — the same row can spawn multiple boosted runs over time.
  const [boostingIds, setBoostingIds] = useState<ReadonlySet<string>>(new Set());

  const sentinelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const rowById = useMemo(() => {
    const m = new Map<string, Row>();
    for (const r of rows) m.set(r.id, r);
    return m;
  }, [rows]);

  async function handleBoost(item: ScrapeActivity): Promise<void> {
    if (!user) return;
    const row = rowById.get(item.rowId);
    if (!row) {
      toast.error("Row not found in current view.");
      return;
    }
    setBoostingIds((s) => new Set(s).add(item.id));
    try {
      const token = await user.getIdToken();
      // Bump the per-row budget cap before kicking off the resumed loop. Done
      // server-side so a refresh mid-run still sees the elevated cap.
      const boostRes = await fetch("/api/step/boost-budget", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          rowId: row.id,
          phase: "phase_1",
          budgetCents: BOOST_PHASE_1_BUDGET_CENTS,
        }),
      });
      if (!boostRes.ok) {
        const body = (await boostRes.json().catch(() => ({}))) as { error?: string };
        toast.error(`Boost failed: ${body.error ?? boostRes.statusText}`);
        return;
      }

      // Spawn a new activity card for the boosted run so the original
      // "budget exhausted" record stays as history.
      const activityId = newActivityId(row.id);
      startActivity({
        id: activityId,
        rowId: row.id,
        rowName: row.name ?? row.firm_name ?? row.id,
        source: "manual",
        triggeredBy: user.uid,
        total: BOOST_MAX_STEPS_PER_ROW,
        phase: "phase_1",
      });
      updateActivity(activityId, {
        detail: `boosted to ${BOOST_PHASE_1_BUDGET_CENTS}¢`,
      });

      // Same loop shape as PlayScrapeButton.scrapeRow — we deliberately don't
      // share that loop because the activity bookkeeping diverges (no
      // bump-batch on a manual boost; we want to leave dead_letter logic
      // alone).
      for (let i = 0; i < BOOST_MAX_STEPS_PER_ROW; i++) {
        const stepToken = await user.getIdToken();
        let body:
          | { stepId: string; status: "done" | "skipped"; merged?: string[]; stop_reason?: string | null; skipped_reason?: string | null }
          | { stepId: string; status: "error"; error?: string }
          | { error: string; code?: string; paused_tool?: string; paused_kind?: string; paused_reason?: string };
        try {
          const res = await fetch("/api/step?phase=phase_1", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${stepToken}`,
            },
            body: JSON.stringify({ rowId: row.id }),
          });
          body = (await res.json()) as typeof body;
        } catch (e) {
          updateActivity(activityId, { status: "error", detail: (e as Error).message });
          return;
        }
        if ("error" in body && !("status" in body)) {
          if (body.code === "system_paused") {
            updateActivity(activityId, {
              status: "paused",
              detail: `${body.paused_tool ?? "upstream"} ${body.paused_kind ?? "error"}: ${body.paused_reason ?? body.error}`,
            });
            return;
          }
          updateActivity(activityId, { status: "error", detail: body.error });
          return;
        }
        if ("status" in body) {
          updateActivity(activityId, { step: i + 1 });
          if (body.status === "error") {
            updateActivity(activityId, { status: "error", detail: body.error ?? "error" });
            return;
          }
          if (body.status === "skipped") {
            updateActivity(activityId, {
              status: "skipped",
              detail: body.skipped_reason ?? "budget reached",
            });
            return;
          }
          if (body.stop_reason) {
            updateActivity(activityId, { status: "done", detail: body.stop_reason });
            return;
          }
        }
      }
      updateActivity(activityId, { status: "cap", detail: "reached step cap" });
    } finally {
      setBoostingIds((s) => {
        const next = new Set(s);
        next.delete(item.id);
        return next;
      });
    }
  }

  useEffect(() => {
    const el = sentinelRef.current;
    const root = scrollRef.current;
    if (!el || !root) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((c) => c + PAGE_SIZE);
        }
      },
      { root, rootMargin: "200px 0px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore, items.length]);

  const runningCount = items.reduce((n, it) => n + (it.status === "running" ? 1 : 0), 0);

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden rounded-md border bg-card">
      <div className="flex items-center justify-between border-b px-3 py-1.5">
        <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          Activity
        </div>
        <div className="text-[10px] text-muted-foreground">
          {runningCount > 0 ? `${runningCount} running · ` : ""}
          {items.length}
          {hasMore ? "+" : ""} loaded
        </div>
      </div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {error ? (
          <div className="p-3 text-xs text-red-500">{error}</div>
        ) : loading && items.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">loading…</div>
        ) : items.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">no scrape activity yet</div>
        ) : (
          <div className="flex flex-col gap-2 p-2">
            {items.map((item) => {
              const row = rowById.get(item.rowId);
              const canBoost = isBudgetExhausted(item) && Boolean(user) && Boolean(row);
              const completenessScore =
                typeof row?.completeness_score === "number"
                  ? Math.round(row.completeness_score)
                  : null;
              const richnessScore =
                typeof row?.richness_score === "number"
                  ? row.richness_score
                  : null;
              return (
                <ActivityCard
                  key={item.id}
                  item={item}
                  completenessScore={completenessScore}
                  richnessScore={richnessScore}
                  onDetails={() => {
                    if (row) onSelectRow(row);
                  }}
                  onClose={() => dismissActivity(item.id)}
                  onBoost={canBoost ? () => void handleBoost(item) : null}
                  boosting={boostingIds.has(item.id)}
                />
              );
            })}
            {hasMore && (
              <div ref={sentinelRef} className="py-2 text-center text-[11px] text-muted-foreground">
                loading more…
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
