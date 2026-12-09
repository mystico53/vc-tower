"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ListIcon,
  PauseIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react";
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
  | {
      stepId: string;
      status: "done" | "skipped";
      merged?: string[];
      stop_reason?: string | null;
      skipped_reason?: string | null;
    }
  | { stepId: string; status: "error"; error?: string }
  | {
      error: string;
      code?: string;
      paused_tool?: string;
      paused_kind?: string;
      paused_reason?: string;
    };

type QueueState = "idle" | "running" | "paused" | "stopping";

const QUEUE_SIZE_OPTIONS = [25, 50, 100, 250] as const;
const QUEUE_SIZE_DEFAULT = 100;
const QUEUE_SIZE_STORAGE_KEY = "vc-tower:queue-scrape-size";
const QUEUE_CONCURRENCY = 3;
const MAX_STEPS_PER_ROW = 12;
const PAUSE_POLL_MS = 200;

function clampSize(n: number): number {
  if (!Number.isFinite(n)) return QUEUE_SIZE_DEFAULT;
  const min = QUEUE_SIZE_OPTIONS[0];
  const max = QUEUE_SIZE_OPTIONS[QUEUE_SIZE_OPTIONS.length - 1];
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function isWebsiteUsable(r: Row): boolean {
  if (typeof r.website !== "string" || !/^https?:\/\//i.test(r.website)) return false;
  try {
    const host = new URL(r.website).hostname.toLowerCase();
    return host !== "linkedin.com" && !host.endsWith(".linkedin.com");
  } catch {
    return false;
  }
}

// Pool filter mirrors PlayScrapeButton — keep them in sync so the queue picks
// from the same eligibility set as a single Play click.
function isPoolEligible(r: Row): boolean {
  const p1 = r.phase_1_status ?? null;
  if (p1 === "complete" || p1 === "dead_site" || p1 === "error_only") return false;
  const neverScrapedButHasWebsite =
    (r.phase_1_budget_cents_used ?? 0) === 0 && isWebsiteUsable(r);
  if (p1 === null) {
    if (
      (r.scrape_status === "complete" && !neverScrapedButHasWebsite) ||
      r.scrape_status === "dead_letter" ||
      r.scrape_status === "exhausted"
    ) {
      return false;
    }
  }
  if (r.scrape_status === "dead_letter") return false;
  return (r.total_steps ?? 0) < DISPLAY_STEP_MAX_PER_ROW;
}

function shuffle<T>(arr: T[]): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function QueueScrapeButton({ rows }: { rows: Row[] }) {
  const { user } = useAuth();
  const [state, setState] = useState<QueueState>("idle");
  const [size, setSize] = useState(QUEUE_SIZE_DEFAULT);
  const [done, setDone] = useState(0);
  const [running, setRunning] = useState(0);
  const [total, setTotal] = useState(0);

  // Refs accessed by workers — refs see synchronous updates, state doesn't.
  const stateRef = useRef<QueueState>("idle");
  const queueRef = useRef<Row[]>([]);
  const doneRef = useRef(0);
  const runningRef = useRef(0);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(QUEUE_SIZE_STORAGE_KEY);
      if (raw == null) return;
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) setSize(clampSize(parsed));
    } catch {
      // localStorage unavailable
    }
  }, []);

  const updateSize = (next: number) => {
    const clamped = clampSize(next);
    setSize(clamped);
    try {
      window.localStorage.setItem(QUEUE_SIZE_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  };

  const eligibleCount = useMemo(() => rows.filter(isPoolEligible).length, [rows]);

  async function stepOnce(rowId: string, token: string): Promise<StepResponse> {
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

  async function bumpBatch(
    rowId: string,
    mergedThisRun: boolean,
    token: string,
  ): Promise<void> {
    try {
      await fetch("/api/step/bump-batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          rowId,
          merged_this_run: mergedThisRun,
          phase: "phase_1",
        }),
      });
    } catch {
      // non-fatal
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
        // ignore
      }
    };

    for (let i = 0; i < MAX_STEPS_PER_ROW; i++) {
      // Honour stop mid-row (the in-flight step still completes, but no more
      // are issued for this row).
      if (stateRef.current === "stopping" || stateRef.current === "idle") {
        updateActivity(activityId, { status: "stopped" });
        await finalize();
        return;
      }
      let body: StepResponse;
      try {
        const token = await user.getIdToken();
        body = await stepOnce(row.id, token);
      } catch (e) {
        updateActivity(activityId, {
          status: "error",
          detail: (e as Error).message,
        });
        await finalize();
        return;
      }
      if ("error" in body && !("status" in body)) {
        if (body.code === "system_paused") {
          // Upstream pause: halt the whole queue so we stop spending against a
          // dead provider. Operator can resume after topping up.
          stateRef.current = "paused";
          setState("paused");
          updateActivity(activityId, {
            status: "paused",
            detail: `${body.paused_tool ?? "upstream"} ${
              body.paused_kind ?? "error"
            }: ${body.paused_reason ?? body.error}`,
          });
          return;
        }
        updateActivity(activityId, { status: "error", detail: body.error });
        await finalize();
        return;
      }
      if ("status" in body) {
        updateActivity(activityId, { step: i + 1 });
        if (body.status !== "error") {
          const merged = body.merged;
          if (Array.isArray(merged) && merged.length > 0) mergedThisRun = true;
        }
        if (body.status === "error") {
          updateActivity(activityId, {
            status: "error",
            detail: body.error ?? "error",
          });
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

  async function worker() {
    while (true) {
      // Block while paused; exit on stopping/idle. Note: stateRef may flip back
      // to "running" if the operator resumes, so we loop.
      while (stateRef.current === "paused") {
        await sleep(PAUSE_POLL_MS);
      }
      if (stateRef.current !== "running") return;
      const next = queueRef.current.shift();
      if (!next) return;
      runningRef.current += 1;
      setRunning(runningRef.current);
      try {
        await scrapeRow(next);
      } finally {
        runningRef.current -= 1;
        setRunning(runningRef.current);
        doneRef.current += 1;
        setDone(doneRef.current);
      }
    }
  }

  async function onRun() {
    if (!user || state !== "idle") return;
    const pool = rows.filter(isPoolEligible);
    if (pool.length === 0) {
      toast.warning("No rows available to scrape.");
      return;
    }
    const picks = shuffle(pool).slice(0, size);
    queueRef.current = picks;
    doneRef.current = 0;
    runningRef.current = 0;
    setDone(0);
    setRunning(0);
    setTotal(picks.length);
    stateRef.current = "running";
    setState("running");
    const workers = Array.from({ length: QUEUE_CONCURRENCY }, () => worker());
    try {
      await Promise.all(workers);
    } finally {
      // All workers exited — either queue drained, stopped, or upstream paused.
      // Reset to idle unless we ended on "paused" (kept so the operator still
      // sees the state, even though the queue is empty by now). TS can't infer
      // that workers mutate stateRef async; the cast restores the union.
      const final = stateRef.current as QueueState;
      if (final !== "paused") {
        stateRef.current = "idle";
        setState("idle");
        queueRef.current = [];
      }
    }
  }

  function onPause() {
    if (state !== "running") return;
    stateRef.current = "paused";
    setState("paused");
  }

  function onResume() {
    if (state !== "paused") return;
    // If workers already drained (e.g. upstream pause hit at queue end), there
    // are no workers to wake — just go back to idle.
    if (queueRef.current.length === 0 && runningRef.current === 0) {
      stateRef.current = "idle";
      setState("idle");
      return;
    }
    stateRef.current = "running";
    setState("running");
  }

  function onStop() {
    if (state === "idle") return;
    stateRef.current = "stopping";
    setState("stopping");
    queueRef.current = [];
  }

  const canRun = state === "idle" && eligibleCount > 0 && !!user;
  const showPauseResume = state === "running" || state === "paused";
  const showStop = state !== "idle";

  return (
    <div
      className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-1.5 py-0.5"
      role="group"
      aria-label="Queue scrape"
    >
      <ListIcon className="size-3.5 text-muted-foreground" />
      <span className="text-xs font-medium text-muted-foreground">Queue</span>

      {state === "idle" ? (
        <select
          aria-label="Queue size"
          className="h-7 rounded-md border border-input bg-background px-1.5 text-xs tabular-nums"
          value={size}
          onChange={(e) => updateSize(Number(e.target.value))}
        >
          {QUEUE_SIZE_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      ) : (
        <span className="inline-flex h-7 items-center px-1 text-xs tabular-nums text-muted-foreground">
          {done}/{total}
          {running > 0 && (
            <span className="ml-1 text-orange-600 dark:text-orange-400">
              · {running} live
            </span>
          )}
        </span>
      )}

      {state === "idle" && (
        <Button
          size="sm"
          variant="default"
          onClick={onRun}
          disabled={!canRun}
          title={
            !user
              ? "Sign in to run a queue"
              : eligibleCount === 0
              ? "No eligible rows"
              : `Queue ${size} rows · ${QUEUE_CONCURRENCY} in parallel`
          }
        >
          <PlayIcon className="size-3.5" />
          Run
        </Button>
      )}

      {showPauseResume && (
        <Button
          size="sm"
          variant="outline"
          onClick={state === "paused" ? onResume : onPause}
          title={state === "paused" ? "Resume queue" : "Pause after in-flight rows"}
        >
          {state === "paused" ? (
            <>
              <PlayIcon className="size-3.5" />
              Resume
            </>
          ) : (
            <>
              <PauseIcon className="size-3.5" />
              Pause
            </>
          )}
        </Button>
      )}

      {showStop && (
        <Button
          size="sm"
          variant="destructive"
          onClick={onStop}
          disabled={state === "stopping"}
          title="Stop queue · in-flight rows will still finish their current step"
        >
          <SquareIcon className="size-3.5" />
          {state === "stopping" ? "Stopping…" : "Stop"}
        </Button>
      )}
    </div>
  );
}
