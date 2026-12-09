"use client";

import { useEffect, useRef, useState } from "react";
import { MinusIcon, PlayIcon, PlusIcon } from "lucide-react";
import { toast } from "sonner";
import type { Row } from "@/lib/firestore/schema";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { DISPLAY_STEP_MAX_PER_ROW } from "@/lib/limits";
import {
  newActivityId,
  startActivity,
  updateActivity,
} from "@/lib/activity/store";

type StepResponse =
  | { stepId: string; status: "done" | "skipped"; merged?: string[]; stop_reason?: string | null; skipped_reason?: string | null }
  | { stepId: string; status: "error"; error?: string }
  | { error: string; code?: string; paused_tool?: string; paused_kind?: string; paused_reason?: string };

const SCRAPE_COUNT_MIN = 1;
const SCRAPE_COUNT_MAX = 15;
const SCRAPE_COUNT_DEFAULT = 3;
const SCRAPE_COUNT_STORAGE_KEY = "vc-tower:play-scrape-count";
const MAX_STEPS_PER_ROW = 12; // loop safety; server caps are lower

function clampCount(n: number): number {
  if (!Number.isFinite(n)) return SCRAPE_COUNT_DEFAULT;
  return Math.max(SCRAPE_COUNT_MIN, Math.min(SCRAPE_COUNT_MAX, Math.floor(n)));
}

export function PlayScrapeButton({ rows }: { rows: Row[] }) {
  const { user } = useAuth();
  const [running, setRunning] = useState(false);
  const [scrapeCount, setScrapeCount] = useState(SCRAPE_COUNT_DEFAULT);
  const activeRef = useRef(false);

  // Hydrate from localStorage after mount so SSR markup stays stable.
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(SCRAPE_COUNT_STORAGE_KEY);
      if (raw == null) return;
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) setScrapeCount(clampCount(parsed));
    } catch {
      // localStorage unavailable (private mode, etc.) — fall back to default
    }
  }, []);

  const updateScrapeCount = (next: number) => {
    const clamped = clampCount(next);
    setScrapeCount(clamped);
    try {
      window.localStorage.setItem(SCRAPE_COUNT_STORAGE_KEY, String(clamped));
    } catch {
      // ignore — preference will simply not persist
    }
  };

  async function stepOnce(rowId: string, token: string): Promise<StepResponse> {
    // Batch Play always runs Phase 1 (basic firecrawl + web_search). Phase 2
    // is opt-in from the drawer — we don't want one Play click to start
    // burning LinkedIn/Grok budget across every row in the pool.
    const res = await fetch("/api/step?phase=phase_1", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ rowId }),
    });
    return (await res.json()) as StepResponse;
  }

  async function bumpBatch(rowId: string, mergedThisRun: boolean, token: string): Promise<void> {
    // Fire-and-forget: a failed bump is non-fatal (the worst case is a row
    // that should have entered dead_letter stays as "partial" one batch
    // longer). We still await so concurrent scrapeRow calls can't race the
    // Firestore row update with a dashboard re-render.
    try {
      await fetch("/api/step/bump-batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ rowId, merged_this_run: mergedThisRun, phase: "phase_1" }),
      });
    } catch {
      // swallow — dead-letter is a hint, not a correctness guarantee
    }
  }

  async function scrapeRow(row: Row): Promise<void> {
    if (!user) return;
    const activityId = newActivityId(row.id);
    startActivity({
      id: activityId,
      rowId: row.id,
      rowName: row.name ?? row.firm_name ?? row.id,
      source: "play",
      triggeredBy: user.uid,
      total: MAX_STEPS_PER_ROW,
      phase: "phase_1",
    });

    let mergedThisRun = false;
    const finalize = async () => {
      if (!user) return;
      try {
        const token = await user.getIdToken();
        await bumpBatch(row.id, mergedThisRun, token);
      } catch {
        // no token available — skip
      }
    };
    for (let i = 0; i < MAX_STEPS_PER_ROW; i++) {
      if (!activeRef.current) {
        updateActivity(activityId, { status: "stopped" });
        await finalize();
        return;
      }
      let body: StepResponse;
      try {
        const token = await user.getIdToken();
        body = await stepOnce(row.id, token);
      } catch (e) {
        updateActivity(activityId, { status: "error", detail: (e as Error).message });
        await finalize();
        return;
      }
      if ("error" in body && !("status" in body)) {
        // Global pause tripped by this row or a sibling — halt every parallel
        // scraper immediately so we don't keep spending against a dead
        // provider while the operator tops up credits.
        if (body.code === "system_paused") {
          activeRef.current = false;
          updateActivity(activityId, {
            status: "paused",
            detail: `${body.paused_tool ?? "upstream"} ${body.paused_kind ?? "error"}: ${body.paused_reason ?? body.error}`,
          });
          // Don't bumpBatch on pause — the batch was interrupted, not ended.
          return;
        }
        updateActivity(activityId, { status: "error", detail: body.error });
        await finalize();
        return;
      }
      if ("status" in body) {
        updateActivity(activityId, { step: i + 1 });
        if (body.status !== "error") {
          // Only done/skipped responses carry a `merged` array (the error
          // variant doesn't). Narrow before reading it.
          const merged = body.merged;
          if (Array.isArray(merged) && merged.length > 0) {
            mergedThisRun = true;
          }
        }
        if (body.status === "error") {
          updateActivity(activityId, { status: "error", detail: body.error ?? "error" });
          await finalize();
          return;
        }
        if (body.status === "skipped") {
          updateActivity(activityId, {
            status: "skipped",
            detail: body.skipped_reason ?? "budget reached",
          });
          await finalize();
          return;
        }
        if (body.stop_reason) {
          updateActivity(activityId, { status: "done", detail: body.stop_reason });
          await finalize();
          return;
        }
      }
    }
    updateActivity(activityId, { status: "cap", detail: "reached step cap" });
    await finalize();
  }

  async function onPlay() {
    if (!user || running) return;
    // Pool filter is Phase-1 focused: skip rows whose Phase 1 is already
    // terminal. A row that's phase_1_status="partial" is still eligible
    // (Play can squeeze another firecrawl subpage out of it); one that's
    // "complete"/"dead_site"/"error_only" is not.
    //
    // Exception: rows ingested with missing_fields=[] (typically contact_only
    // rows linked to a firm) get marked scrape_status="complete" without ever
    // running firecrawl. We detect that via phase_1_budget_cents_used===0 and
    // re-include them so the homepage gets at least one scrape pass.
    const isWebsiteUsable = (r: Row) => {
      if (typeof r.website !== "string" || !/^https?:\/\//i.test(r.website)) return false;
      try {
        const host = new URL(r.website).hostname.toLowerCase();
        return host !== "linkedin.com" && !host.endsWith(".linkedin.com");
      } catch {
        return false;
      }
    };
    const neverScrapedButHasWebsite = (r: Row) =>
      (r.phase_1_budget_cents_used ?? 0) === 0 && isWebsiteUsable(r);

    const pool = rows.filter((r) => {
      const p1 = r.phase_1_status ?? null;
      if (p1 === "complete" || p1 === "dead_site" || p1 === "error_only") {
        return false;
      }
      // Back-compat: rows written before phase fields existed still rely on
      // the legacy scrape_status signal.
      if (p1 === null) {
        if (
          (r.scrape_status === "complete" && !neverScrapedButHasWebsite(r)) ||
          r.scrape_status === "dead_letter" ||
          r.scrape_status === "exhausted"
        ) {
          return false;
        }
      }
      if (r.scrape_status === "dead_letter") return false;
      return (r.total_steps ?? 0) < DISPLAY_STEP_MAX_PER_ROW;
    });
    if (pool.length === 0) {
      toast.warning("No rows available to scrape.");
      return;
    }
    const picks = pickRandom(pool, scrapeCount);
    setRunning(true);
    activeRef.current = true;
    try {
      await Promise.all(picks.map((r) => scrapeRow(r)));
    } finally {
      activeRef.current = false;
      setRunning(false);
    }
  }

  function onStop() {
    activeRef.current = false;
  }

  const decDisabled = running || !user || scrapeCount <= SCRAPE_COUNT_MIN;
  const incDisabled = running || !user || scrapeCount >= SCRAPE_COUNT_MAX;

  return (
    <div className="flex items-center gap-1.5">
      <Button
        size="sm"
        variant={running ? "outline" : "default"}
        onClick={running ? onStop : onPlay}
        disabled={!user}
        title={running ? "Stop scraping after current step" : `Scrape ${scrapeCount} random rows in parallel`}
      >
        <PlayIcon className="size-3.5" />
        {running ? "Stop" : `Play · ${scrapeCount}`}
      </Button>
      <div
        className="inline-flex h-8 items-stretch overflow-hidden rounded-md border border-input"
        role="group"
        aria-label="Parallel scrape count"
      >
        <button
          type="button"
          onClick={() => updateScrapeCount(scrapeCount - 1)}
          disabled={decDisabled}
          aria-label="Decrease parallel scrapes"
          title={`Fewer parallel scrapes (min ${SCRAPE_COUNT_MIN})`}
          className="flex w-7 items-center justify-center text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <MinusIcon className="size-3.5" />
        </button>
        <span
          className="flex min-w-7 items-center justify-center border-x border-input px-1.5 text-xs tabular-nums"
          aria-live="polite"
          aria-label={`${scrapeCount} parallel scrapes`}
        >
          {scrapeCount}
        </span>
        <button
          type="button"
          onClick={() => updateScrapeCount(scrapeCount + 1)}
          disabled={incDisabled}
          aria-label="Increase parallel scrapes"
          title={`More parallel scrapes (max ${SCRAPE_COUNT_MAX})`}
          className="flex w-7 items-center justify-center text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <PlusIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

function pickRandom<T>(pool: T[], n: number): T[] {
  const copy = pool.slice();
  const out: T[] = [];
  while (copy.length > 0 && out.length < n) {
    const i = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(i, 1)[0]);
  }
  return out;
}
