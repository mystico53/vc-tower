import { cn } from "@/lib/utils";
import type { Phase1Status, Phase2Status } from "@/lib/firestore/schema";

// Single-source color map shared by the row detail drawer, the row table,
// and the scrape grid tooltip. Keep the visual language identical in all
// three surfaces so operators can scan phase state without re-learning the
// palette per view.

// "imported" is a synthetic variant — there's no such Phase1Status enum value.
// Surfaced when row.from_vcsheet === true and no orchestrator step has run on
// top of the import, so the UI doesn't claim "Complete" for data that was bulk
// imported rather than scraped.
type Phase1Variant = Phase1Status | "running" | "not_started" | "imported";
type Phase2Variant = Phase2Status | "running";
type PhaseVariant = Phase1Variant | Phase2Variant;

type PhaseLabel = "Phase 1" | "Phase 2";

export type PhaseStatusChipProps = {
  phase: PhaseLabel;
  status: PhaseVariant | null;
  reason?: string | null;
  // Visual emphasis for the dot. "solid" = filled circle (active / terminal),
  // "ring" = hollow circle (not started). Defaults to solid for any non-null
  // status, ring for not_started/null.
  dot?: "solid" | "ring";
  className?: string;
};

const LABELS: Record<PhaseVariant, string> = {
  running: "Running",
  not_started: "Not started",
  complete: "Complete",
  partial: "Partial",
  dead_site: "Dead site",
  error_only: "Error",
  skipped: "Skipped",
  imported: "Imported",
};

// Tailwind color tokens per variant. Kept in string form (not cva) because
// each cell needs independent text + bg + border + dot classes.
const COLORS: Record<
  PhaseVariant | "null",
  { text: string; bg: string; border: string; dot: string }
> = {
  complete: {
    text: "text-emerald-700 dark:text-emerald-300",
    bg: "bg-emerald-500/10",
    border: "border-emerald-500/30",
    dot: "bg-emerald-500",
  },
  partial: {
    text: "text-sky-700 dark:text-sky-300",
    bg: "bg-sky-500/10",
    border: "border-sky-500/30",
    dot: "bg-sky-500",
  },
  running: {
    text: "text-orange-700 dark:text-orange-300",
    bg: "bg-orange-500/10",
    border: "border-orange-500/30",
    dot: "bg-orange-500 animate-pulse",
  },
  dead_site: {
    text: "text-red-700 dark:text-red-300",
    bg: "bg-red-500/10",
    border: "border-red-500/30",
    dot: "bg-red-500",
  },
  error_only: {
    text: "text-amber-700 dark:text-amber-300",
    bg: "bg-amber-500/10",
    border: "border-amber-500/30",
    dot: "bg-amber-500",
  },
  skipped: {
    text: "text-slate-700 dark:text-slate-300",
    bg: "bg-slate-500/10",
    border: "border-slate-500/30",
    dot: "bg-slate-500",
  },
  imported: {
    text: "text-violet-700 dark:text-violet-300",
    bg: "bg-violet-500/10",
    border: "border-violet-500/30",
    dot: "bg-violet-500",
  },
  not_started: {
    text: "text-muted-foreground",
    bg: "bg-muted/40",
    border: "border-border",
    dot: "bg-muted-foreground/40",
  },
  null: {
    text: "text-muted-foreground",
    bg: "bg-muted/40",
    border: "border-border",
    dot: "bg-muted-foreground/40",
  },
};

export function PhaseStatusChip({
  phase,
  status,
  reason,
  dot,
  className,
}: PhaseStatusChipProps) {
  const key = (status ?? "null") as PhaseVariant | "null";
  const palette = COLORS[key] ?? COLORS.null;
  const label = status ? LABELS[status] ?? status : "Not started";
  const dotStyle = dot ?? (status && status !== "not_started" ? "solid" : "ring");

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium",
        palette.bg,
        palette.border,
        palette.text,
        className,
      )}
      title={reason ? `${phase}: ${label} · ${reason}` : `${phase}: ${label}`}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          dotStyle === "solid"
            ? palette.dot
            : cn("border", palette.border, "bg-transparent"),
        )}
      />
      <span className="text-muted-foreground/80">{phase}</span>
      <span>·</span>
      <span>{label}</span>
      {reason && (
        <span className="text-muted-foreground/70 text-[10px]">· {reason}</span>
      )}
    </span>
  );
}

// Compact variant for dense UIs (row table cells). Shows "P1 ✓" or "P2 ·"
// with the same palette but without the full label.
export function PhaseStatusPip({
  phase,
  status,
  className,
}: {
  phase: "P1" | "P2";
  status: PhaseVariant | null;
  className?: string;
}) {
  const key = (status ?? "null") as PhaseVariant | "null";
  const palette = COLORS[key] ?? COLORS.null;
  const glyph =
    status === "complete"
      ? "✓"
      : status === "imported"
      ? "↓"
      : status === "dead_site" || status === "error_only"
      ? "✕"
      : status === "running"
      ? "●"
      : status === "partial"
      ? "◐"
      : status === "skipped"
      ? "–"
      : "○";
  const label = status ? LABELS[status] ?? status : "Not started";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium tabular-nums",
        palette.bg,
        palette.border,
        palette.text,
        className,
      )}
      title={`${phase === "P1" ? "Phase 1" : "Phase 2"}: ${label}`}
    >
      <span className="opacity-70">{phase}</span>
      <span className={cn(status === "running" && "animate-pulse")}>{glyph}</span>
    </span>
  );
}
