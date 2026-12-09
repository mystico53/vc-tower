"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Row } from "@/lib/firestore/schema";

type CellState =
  | { kind: "untouched" }
  | { kind: "error" }
  | { kind: "incomplete" }
  | { kind: "stuck" }          // hit STEP_MAX_PER_ROW with missing_fields still pending
  | { kind: "exhausted" }      // vcsheet consulted, nothing more worth trying; skipped by play pool
  | { kind: "dead_letter" }    // empty-batch streak exceeded; skipped by play pool
  | { kind: "progress"; score: number };

function cellStateFor(row: Row): CellState {
  // Dead-letter and stuck-at-cap are row-level terminal conditions that sit
  // outside the phase split; keep them reading from the legacy scrape_status.
  if (row.scrape_status === "dead_letter") return { kind: "dead_letter" };
  if (row.scrape_status === "stuck_at_cap") return { kind: "stuck" };

  // Prefer phase_1_status once it has been written. It gives a cleaner signal
  // than the legacy scrape_status (which mixes Phase 1 and Phase 2 outcomes).
  const p1 = row.phase_1_status ?? null;
  if (p1 !== null) {
    if (p1 === "error_only") return { kind: "error" };
    if (p1 === "dead_site") return { kind: "incomplete" };
    // Color by richness (informational depth) for any non-terminal status,
    // including "complete". A row that hits completeness=100 with one-line
    // answers should still read as light/grey; only paragraphs + thesis +
    // sectors push the tile dark green.
    return { kind: "progress", score: richnessScore(row) };
  }

  // Back-compat path for rows written before Phase 1 tracking existed.
  if (row.scrape_status === "error_only") return { kind: "error" };
  if (row.scrape_status === "exhausted") return { kind: "exhausted" };
  if (row.scrape_status === "dead_site") return { kind: "incomplete" };
  if ((row.total_steps ?? 0) === 0 && !row.last_enriched_at) {
    return { kind: "untouched" };
  }
  return { kind: "progress", score: richnessScore(row) };
}

function richnessScore(row: Row): number {
  return Math.max(0, Math.min(100, row.richness_score ?? 0));
}

function phase2Completed(row: Row): boolean {
  return row.phase_2_status === "complete";
}

function textColorFor(state: CellState): string {
  switch (state.kind) {
    case "untouched":
      return "rgba(0,0,0,0.35)";
    case "stuck":
    case "exhausted":
      return "rgba(0,0,0,0.4)";
    case "error":
    case "dead_letter":
    case "incomplete":
      return "rgba(255,255,255,0.65)";
    case "progress": {
      const l = 90 - 70 * (state.score / 100);
      return l > 55 ? "rgba(0,0,0,0.35)" : "rgba(255,255,255,0.65)";
    }
  }
}

function fillFor(state: CellState): string {
  switch (state.kind) {
    case "untouched":
      return "#e5e7eb";
    case "error":
      return "#dc2626";
    case "incomplete":
      // Tombstone: near-black tile, with a white Latin cross drawn on top
      // by a separate canvas pass. Was yellow (#facc15) before — operators
      // read that as "warning, in progress" rather than "dead end."
      return "#111827";
    case "stuck":
      // amber — deliberately between yellow (incomplete/dead-site) and red
      // (error_only). "Stuck" is different from "error" because the row has
      // real progress; different from "incomplete" because there's a
      // concrete unblock action (reset or bump the cap).
      return "#f97316";
    case "dead_letter":
      // gray — "we're done trying." Visually recedes from the grid so the
      // operator's eye skips to live rows. The row is skipped by the play
      // pool so running steps on it requires manual reset.
      return "#6b7280";
    case "exhausted":
      // muted green — "best-effort done." Visually distinct from stuck
      // (orange, needs intervention) and dead_letter (gray, never-merged).
      // The row had real extractions, VCSheet was the last structured
      // source to try, and it's been tried. Play pool skips these.
      return "#86efac";
    case "progress": {
      // HSL interp: pure grey at 0, dark green at 100. Saturation grows with
      // richness so a tile that's been deeply enriched reads as saturated
      // green while a barely-touched row sits visually next to "untouched".
      const t = state.score / 100;
      const h = 140;
      const s = 70 * t;       // 0 → 70
      const l = 90 - 70 * t;  // 90 → 20
      return `hsl(${h} ${s}% ${l}%)`;
    }
  }
}

function drawTombstoneCross(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  // Latin cross: vertical bar ~70% of height, horizontal arm ~50% of width
  // and positioned ~30% down the vertical bar (the canonical tombstone shape).
  // Caller is expected to set strokeStyle/lineWidth.
  const cx = x + w / 2;
  const vh = h * 0.7;
  const aw = w * 0.5;
  const top = y + (h - vh) / 2;
  const bottom = top + vh;
  const armY = top + vh * 0.3;
  const xPx = Math.round(cx) + 0.5;
  const armYPx = Math.round(armY) + 0.5;
  ctx.beginPath();
  ctx.moveTo(xPx, top);
  ctx.lineTo(xPx, bottom);
  ctx.moveTo(cx - aw / 2, armYPx);
  ctx.lineTo(cx + aw / 2, armYPx);
  ctx.stroke();
}

const COLS = 100;

// vcsheet-imported rows have ids like "vcsheet_<slug>", which would render as
// long unreadable strings on the grid. For those, fall back to the row's
// 1-indexed position so every tile shows a short number like the SQLite rows.
function labelFor(row: Row, index: number): string {
  return Number.isFinite(Number(row.id)) ? row.id : String(index + 1);
}

type Geometry = {
  cellW: number;
  cellH: number;
  gap: number;
  cols: number;
  rows: number;
  width: number;
  height: number;
};

function computeGeometry(container: { width: number; height: number }, cellCount: number): Geometry {
  const cols = COLS;
  const rows = Math.max(1, Math.ceil(cellCount / cols));
  const gap = 1;
  const cellW = Math.max(2, Math.floor((container.width - (cols - 1) * gap) / cols));
  const cellH = Math.max(2, Math.floor((container.height - (rows - 1) * gap) / rows));
  const width = cols * cellW + (cols - 1) * gap;
  const height = rows * cellH + (rows - 1) * gap;
  return { cellW, cellH, gap, cols, rows, width, height };
}

function cellXY(index: number, g: Geometry): { x: number; y: number } {
  const c = index % g.cols;
  const r = Math.floor(index / g.cols);
  return { x: c * (g.cellW + g.gap), y: r * (g.cellH + g.gap) };
}

function indexAt(px: number, py: number, g: Geometry, cellCount: number): number | null {
  const c = Math.floor(px / (g.cellW + g.gap));
  const r = Math.floor(py / (g.cellH + g.gap));
  if (c < 0 || c >= g.cols || r < 0) return null;
  // bail if inside the inter-cell gap
  const localX = px - c * (g.cellW + g.gap);
  const localY = py - r * (g.cellH + g.gap);
  if (localX >= g.cellW || localY >= g.cellH) return null;
  const idx = r * g.cols + c;
  if (idx >= cellCount) return null;
  return idx;
}

export function ScrapeGrid({
  rows,
  runningRowIds,
  onSelect,
  headerActions,
}: {
  rows: Row[];
  runningRowIds: Set<string>;
  onSelect: (row: Row) => void;
  headerActions?: React.ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [geom, setGeom] = useState<Geometry | null>(null);
  const [hover, setHover] = useState<{ index: number; clientX: number; clientY: number } | null>(null);

  // Display order: ascending by numeric id, so cell position is stable and
  // matches the SQLite row id (1 → top-left, then left-to-right, top-to-bottom).
  const sortedRows = useMemo(() => {
    return [...rows].sort((a, b) => {
      const ai = Number(a.id);
      const bi = Number(b.id);
      if (Number.isFinite(ai) && Number.isFinite(bi)) return ai - bi;
      return a.id.localeCompare(b.id);
    });
  }, [rows]);

  // Rebuild geometry on container resize.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setGeom(computeGeometry({ width: rect.width, height: rect.height }, sortedRows.length));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sortedRows.length]);

  // Keep a ref to current running ids so the RAF loop reads the latest set
  // without re-binding. Same for rows.
  const runningRef = useRef(runningRowIds);
  const rowsRef = useRef(sortedRows);
  const hoverRef = useRef<number | null>(null);
  useEffect(() => { runningRef.current = runningRowIds; }, [runningRowIds]);
  useEffect(() => { rowsRef.current = sortedRows; }, [sortedRows]);
  useEffect(() => { hoverRef.current = hover?.index ?? null; }, [hover]);

  // Draw loop. Runs at ~20fps so the orange active-cell outline can pulse.
  useEffect(() => {
    if (!geom) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(geom.width * dpr);
    canvas.height = Math.round(geom.height * dpr);
    canvas.style.width = `${geom.width}px`;
    canvas.style.height = `${geom.height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    let last = 0;
    const draw = (ts: number) => {
      if (ts - last < 50) {
        raf = requestAnimationFrame(draw);
        return;
      }
      last = ts;
      ctx.clearRect(0, 0, geom.width, geom.height);
      const currentRows = rowsRef.current;
      const running = runningRef.current;
      // Fill
      for (let i = 0; i < currentRows.length; i++) {
        const { x, y } = cellXY(i, geom);
        ctx.fillStyle = fillFor(cellStateFor(currentRows[i]));
        ctx.fillRect(x, y, geom.cellW, geom.cellH);
      }
      // Tombstone cross overlay for dead sites. Drawn before id labels so the
      // rotated id (along the bottom edge) sits on top and stays legible.
      const canShowCross = geom.cellW >= 4 && geom.cellH >= 4;
      if (canShowCross) {
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1;
        for (let i = 0; i < currentRows.length; i++) {
          const state = cellStateFor(currentRows[i]);
          if (state.kind !== "incomplete") continue;
          const { x, y } = cellXY(i, geom);
          drawTombstoneCross(ctx, x, y, geom.cellW, geom.cellH);
        }
      }
      // Row id labels, rotated -90° (read bottom-to-top). Only drawn when
      // the cell is tall/wide enough that the text is legible.
      const canShowIds = geom.cellW >= 8 && geom.cellH >= 16;
      if (canShowIds) {
        ctx.save();
        ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (let i = 0; i < currentRows.length; i++) {
          const row = currentRows[i];
          const state = cellStateFor(row);
          const { x, y } = cellXY(i, geom);
          ctx.fillStyle = textColorFor(state);
          ctx.save();
          ctx.translate(x + geom.cellW / 2, y + geom.cellH - 2);
          ctx.rotate(-Math.PI / 2);
          ctx.fillText(labelFor(row, i), 0, 0);
          ctx.restore();
        }
        ctx.restore();
      }
      // Phase 2 complete marker: a small indigo dot inside the cell so the
      // operator can scan which rows have been deep-enriched at a glance.
      // Only drawn when the cell is large enough for the dot to be legible.
      const canShowP2Dot = geom.cellW >= 6 && geom.cellH >= 6;
      if (canShowP2Dot) {
        ctx.fillStyle = "rgba(79, 70, 229, 0.9)"; // indigo-600
        for (let i = 0; i < currentRows.length; i++) {
          if (!phase2Completed(currentRows[i])) continue;
          const { x, y } = cellXY(i, geom);
          const r = Math.max(1, Math.floor(Math.min(geom.cellW, geom.cellH) * 0.18));
          const cx = x + geom.cellW - r - 1;
          const cy = y + r + 1;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      // Running cells: enlarge to ~2x and pulse. Drawn after the base grid so
      // they overlap their neighbors. Hover (drawn next) still wins z-order.
      if (running.size > 0) {
        // Phase 0..1, full cycle ~1.4s. Used by both the size pulse and the
        // halo so they breathe together rather than cross-fade.
        const phase01 = 0.5 + 0.5 * Math.sin(ts / 220);
        const strokePhase = 0.4 + 0.6 * phase01;
        // Visible breathing: 1.6x → 2.4x. The earlier 1.9–2.1x range was too
        // subtle to read against the static neighbors.
        const scale = 1.6 + 0.8 * phase01;
        for (let i = 0; i < currentRows.length; i++) {
          const row = currentRows[i];
          if (!running.has(row.id)) continue;
          const state = cellStateFor(row);
          const { x, y } = cellXY(i, geom);
          const w = geom.cellW * scale;
          const h = geom.cellH * scale;
          const cx = x + geom.cellW / 2;
          const cy = y + geom.cellH / 2;
          const px = cx - w / 2;
          const py = cy - h / 2;
          ctx.fillStyle = fillFor(state);
          ctx.fillRect(px, py, w, h);
          if (state.kind === "incomplete" && w >= 4 && h >= 4) {
            ctx.strokeStyle = "rgba(255,255,255,0.85)";
            ctx.lineWidth = 1;
            drawTombstoneCross(ctx, px, py, w, h);
          }
          ctx.strokeStyle = `rgba(249, 115, 22, ${strokePhase.toFixed(3)})`;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(px + 0.75, py + 0.75, w - 1.5, h - 1.5);
          // Redraw the id label sized to the enlarged cell so it stays legible.
          if (w >= 12 && h >= 16) {
            ctx.save();
            ctx.font = `${Math.max(9, Math.floor(Math.min(w, h) * 0.22))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillStyle = textColorFor(state);
            ctx.translate(cx, py + h - 3);
            ctx.rotate(-Math.PI / 2);
            ctx.fillText(labelFor(row, i), 0, 0);
            ctx.restore();
          }
          // Re-draw the P2 marker on the enlarged cell so it doesn't sit at
          // the original (now hidden) corner.
          if (phase2Completed(row)) {
            const r = Math.max(2, Math.floor(Math.min(w, h) * 0.1));
            ctx.fillStyle = "rgba(79, 70, 229, 0.9)";
            ctx.beginPath();
            ctx.arc(px + w - r - 2, py + r + 2, r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      // Hover highlight: inflate the cell and repaint in an accent color so
      // it visibly "lifts" off the grid. Drawn last so it overlaps neighbors.
      const hoverIdx = hoverRef.current;
      if (hoverIdx != null && hoverIdx < currentRows.length) {
        const row = currentRows[hoverIdx];
        const { x, y } = cellXY(hoverIdx, geom);
        const grow = 4;
        const hx = x - grow;
        const hy = y - grow;
        const hw = geom.cellW + grow * 2;
        const hh = geom.cellH + grow * 2;
        ctx.fillStyle = "#3b82f6"; // blue-500 accent
        ctx.fillRect(hx, hy, hw, hh);
        ctx.strokeStyle = "rgba(15,23,42,0.95)";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(hx + 0.75, hy + 0.75, hw - 1.5, hh - 1.5);
        // redraw the id label larger and white on the accent fill
        ctx.save();
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "rgba(255,255,255,0.95)";
        ctx.translate(hx + hw / 2, hy + hh - 3);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(labelFor(row, hoverIdx), 0, 0);
        ctx.restore();
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [geom]);

  const hoveredRow = useMemo(() => {
    if (!hover) return null;
    return sortedRows[hover.index] ?? null;
  }, [hover, sortedRows]);

  const legend = (
    <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
      <LegendSwatch color="hsl(140 0% 90%)" label="richness 0" border />
      <LegendSwatch color="hsl(140 35% 55%)" label="richness 50" />
      <LegendSwatch color="hsl(140 70% 20%)" label="richness 100" />
      <TombstoneSwatch label="dead site" />
      <LegendSwatch color="#dc2626" label="error" />
      <LegendSwatch color="#f97316" label="stuck" />
      <LegendSwatch color="#6b7280" label="dead letter" />
      <span className="ml-2 inline-flex items-center gap-1">
        <span className="h-2.5 w-2.5 rounded-sm border border-orange-500" />
        running
      </span>
      <span className="inline-flex items-center gap-1">
        <span className="size-1.5 rounded-full bg-indigo-600" />
        P2 complete
      </span>
    </div>
  );

  return (
    <div className="flex h-full flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="text-xs text-muted-foreground">
            {rows.length.toLocaleString()} rows · {runningRowIds.size} running
          </div>
          {headerActions}
        </div>
        {legend}
      </div>
      <div ref={containerRef} className="relative flex-1 overflow-hidden rounded-sm border border-muted-foreground/30 bg-muted/20">
        {geom && (
          <canvas
            ref={canvasRef}
            className="block cursor-pointer"
            onMouseMove={(e) => {
              const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
              const idx = indexAt(e.clientX - rect.left, e.clientY - rect.top, geom, sortedRows.length);
              if (idx == null) setHover(null);
              else setHover({ index: idx, clientX: e.clientX, clientY: e.clientY });
            }}
            onMouseLeave={() => setHover(null)}
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
              const idx = indexAt(e.clientX - rect.left, e.clientY - rect.top, geom, sortedRows.length);
              if (idx == null) return;
              const row = sortedRows[idx];
              if (row) onSelect(row);
            }}
          />
        )}
        {hoveredRow && hover && (
          <CellTooltip row={hoveredRow} clientX={hover.clientX} clientY={hover.clientY} />
        )}
      </div>
    </div>
  );
}

function LegendSwatch({ color, label, border = false }: { color: string; label: string; border?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span
        className="h-2.5 w-2.5 rounded-sm"
        style={{ background: color, outline: border ? "1px solid var(--border)" : undefined }}
      />
      {label}
    </span>
  );
}

function TombstoneSwatch({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <svg width={10} height={10} className="rounded-sm" aria-hidden>
        <rect width={10} height={10} fill="#111827" />
        <line x1={5} y1={1.5} x2={5} y2={8.5} stroke="white" strokeWidth={1} />
        <line x1={2.5} y1={3.5} x2={7.5} y2={3.5} stroke="white" strokeWidth={1} />
      </svg>
      {label}
    </span>
  );
}

function CellTooltip({ row, clientX, clientY }: { row: Row; clientX: number; clientY: number }) {
  const state = cellStateFor(row);
  const stateLabel =
    state.kind === "untouched" ? "untouched" :
    state.kind === "error" ? "error" :
    state.kind === "stuck" ? "stuck at cap" :
    state.kind === "dead_letter" ? "dead letter" :
    state.kind === "exhausted" ? "exhausted" :
    state.kind === "incomplete" ? "dead site" :
    `richness ${Math.round(state.score)}`;
  const p1 = row.phase_1_status ?? "—";
  const p2 = row.phase_2_status ?? "not_started";
  return (
    <div
      className="pointer-events-none fixed z-10 rounded-md border bg-popover px-2 py-1.5 text-xs shadow-md"
      style={{ left: clientX + 12, top: clientY + 12, maxWidth: 260 }}
    >
      <div className="font-medium">{row.name ?? row.firm_name ?? "(unnamed)"}</div>
      <div className="text-muted-foreground">
        {stateLabel} · {row.total_steps ?? 0} steps
        {row.scrape_status_reason ? ` · ${row.scrape_status_reason}` : ""}
      </div>
      <div className="text-muted-foreground">
        P1 {p1} · P2 {p2}
      </div>
      {row.missing_fields.length > 0 && (
        <div className="text-muted-foreground">missing: {row.missing_fields.join(", ")}</div>
      )}
    </div>
  );
}
