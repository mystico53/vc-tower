"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import type { Row } from "@/lib/firestore/schema";
import { useAuth } from "@/components/auth-provider";
import { useAllRows } from "@/lib/firestore/useAllRows";
import { useLiveSteps } from "@/lib/firestore/useLiveSteps";
import { ActivityPane } from "@/components/dashboard/activity-pane";
import { ScrapeGrid } from "@/components/dashboard/scrape-grid";
import { IndicatorTiles } from "@/components/dashboard/indicator-tiles";
import { LiveLog } from "@/components/dashboard/live-log";
import { PlayScrapeButton } from "@/components/dashboard/play-scrape-button";
import { QueueScrapeButton } from "@/components/dashboard/queue-scrape-button";
import { SystemPauseBanner } from "@/components/dashboard/system-pause-banner";
import { RowDetailDrawer } from "@/components/row-detail-drawer";
import { useRunningActivityCount } from "@/lib/firestore/useScrapeActivity";

function FirestoreError({ message }: { message: string }) {
  const urlMatch = message.match(/https?:\/\/[^\s)]+/);
  const url = urlMatch?.[0];
  const isMissingIndex = /requires an index/i.test(message);
  const rest = url ? message.replace(url, "").trim() : message;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-300">
      <div className="font-medium">
        {isMissingIndex ? "Missing Firestore index" : "Firestore error"}
      </div>
      <div className="text-xs opacity-90">{rest}</div>
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex w-fit items-center gap-1 rounded-md border border-red-500/40 bg-background px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-500/10 dark:text-red-300"
        >
          {isMissingIndex ? "Create index in Firebase console" : "Open link"} ↗
        </a>
      )}
    </div>
  );
}

export default function DashboardPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [user, authLoading, router]);

  const { rows, loading: rowsLoading, error: rowsError } = useAllRows();
  const { steps, runningRowIds, completionsLast60s, error: stepsError } = useLiveSteps();

  const [selectedRow, setSelectedRow] = useState<Row | null>(null);
  const [tab, setTab] = useState<"logs" | "activity">("activity");
  const activityRunning = useRunningActivityCount();

  // Match ScrapeGrid's display order (ascending by numeric id) so drawer
  // prev/next walks the visible cells left-to-right, top-to-bottom.
  const sortedRows = useMemo(() => {
    return [...rows].sort((a, b) => {
      const ai = Number(a.id);
      const bi = Number(b.id);
      if (Number.isFinite(ai) && Number.isFinite(bi)) return ai - bi;
      return a.id.localeCompare(b.id);
    });
  }, [rows]);

  const selectedIndex = useMemo(
    () =>
      selectedRow ? sortedRows.findIndex((r) => r.id === selectedRow.id) : -1,
    [selectedRow, sortedRows],
  );
  const hasPrev = selectedIndex > 0;
  const hasNext = selectedIndex >= 0 && selectedIndex < sortedRows.length - 1;
  const navigateDrawer = (direction: "prev" | "next") => {
    if (selectedIndex < 0) return;
    const next = direction === "prev" ? selectedIndex - 1 : selectedIndex + 1;
    if (next < 0 || next >= sortedRows.length) return;
    setSelectedRow(sortedRows[next]);
  };

  if (authLoading || !user) {
    return (
      <main className="flex flex-1 items-center justify-center text-muted-foreground">
        Loading…
      </main>
    );
  }

  const combinedError = rowsError ?? stepsError;

  return (
    <main className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-3">
      {combinedError && <FirestoreError message={combinedError} />}
      <SystemPauseBanner />

      <div className="flex flex-1 gap-2 overflow-hidden">
        <section className="flex flex-1 flex-col">
          {rowsLoading && rows.length === 0 ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              loading rows…
            </div>
          ) : (
            <ScrapeGrid
              rows={rows}
              runningRowIds={runningRowIds}
              onSelect={(r) => setSelectedRow(r)}
              headerActions={
                <div className="flex items-center gap-2">
                  <PlayScrapeButton rows={rows} />
                  <QueueScrapeButton rows={rows} />
                </div>
              }
            />
          )}
        </section>
        <aside className="flex min-h-0 w-[20%] min-w-[320px] max-w-[440px] flex-col gap-2 overflow-hidden">
          <div className="shrink-0">
            <IndicatorTiles
              rows={rows}
              runningRowIds={runningRowIds}
              completionsLast60s={completionsLast60s}
            />
          </div>
          <div className="flex shrink-0 items-center gap-1 border-b text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <button
              type="button"
              onClick={() => setTab("activity")}
              className={`-mb-px inline-flex items-center gap-1 border-b-2 px-2 py-1.5 transition-colors ${
                tab === "activity"
                  ? "border-foreground text-foreground"
                  : "border-transparent hover:text-foreground"
              }`}
            >
              Activity
              {activityRunning > 0 && (
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-orange-500/15 text-[9px] font-semibold text-orange-600 dark:text-orange-400">
                  {activityRunning}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setTab("logs")}
              className={`-mb-px border-b-2 px-2 py-1.5 transition-colors ${
                tab === "logs"
                  ? "border-foreground text-foreground"
                  : "border-transparent hover:text-foreground"
              }`}
            >
              Logs
            </button>
          </div>
          <div className="relative min-h-0 flex-1">
            {tab === "logs" ? (
              <LiveLog steps={steps} rows={rows} onSelectRow={setSelectedRow} />
            ) : (
              <ActivityPane rows={rows} onSelectRow={setSelectedRow} />
            )}
          </div>
        </aside>
      </div>

      <RowDetailDrawer
        row={selectedRow}
        open={selectedRow !== null}
        onOpenChange={(o) => {
          if (!o) setSelectedRow(null);
        }}
        devMode={process.env.NODE_ENV !== "production"}
        onNavigate={navigateDrawer}
        hasPrev={hasPrev}
        hasNext={hasNext}
      />
    </main>
  );
}
