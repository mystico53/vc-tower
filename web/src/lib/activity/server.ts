// Server-side ScrapeActivity writers. Mirrors web/src/lib/activity/store.ts
// but uses firebase-admin so server endpoints (harness, batch script via
// future API surface) can write into the same Activity feed the dashboard
// reads.

import type { Firestore } from "firebase-admin/firestore";
import {
  paths,
  type ActivitySource,
  type ActivityStatus,
  type ScrapePhase,
} from "@/lib/firestore/schema";

export type ServerActivityStartInput = {
  id: string;
  rowId: string;
  rowName: string;
  source: ActivitySource;
  triggeredBy: string | null;
  total: number;
  phase: ScrapePhase;
};

export type ServerActivityPatch = {
  status?: ActivityStatus;
  step?: number;
  detail?: string | null;
};

export function newActivityId(rowId: string): string {
  const t = Date.now();
  const r = Math.random().toString(36).slice(2, 8);
  return `${rowId}-${t}-${r}`;
}

export async function startActivity(
  db: Firestore,
  projectId: string,
  input: ServerActivityStartInput,
): Promise<void> {
  const now = new Date().toISOString();
  await db.doc(paths.scrapeActivity(projectId, input.id)).set({
    id: input.id,
    rowId: input.rowId,
    rowName: input.rowName,
    source: input.source,
    triggeredBy: input.triggeredBy,
    status: "running" satisfies ActivityStatus,
    step: 0,
    total: input.total,
    detail: null,
    phase: input.phase,
    startedAt: now,
    updatedAt: now,
  });
}

export async function updateActivity(
  db: Firestore,
  projectId: string,
  id: string,
  patch: ServerActivityPatch,
): Promise<void> {
  const payload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (patch.status !== undefined) payload.status = patch.status;
  if (patch.step !== undefined) payload.step = patch.step;
  if (patch.detail !== undefined) payload.detail = patch.detail;
  await db.doc(paths.scrapeActivity(projectId, id)).set(payload, { merge: true });
}
