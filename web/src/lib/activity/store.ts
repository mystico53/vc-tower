"use client";

// Client-side write helpers for the Activity tab.
//
// Each scrape *batch* (Play 3 → 3 docs; drawer Deep Enrich → 1 doc) writes
// one ScrapeActivity doc on start and patches it as steps land. Reads happen
// via useScrapeActivity (Firestore subscription with growing `limit`).
//
// Writes are fire-and-forget so a slow Firestore round-trip never throttles
// the play loop. Errors are logged, not thrown — the loss of an activity
// update is purely cosmetic (no row data depends on it).

import {
  doc,
  setDoc,
  updateDoc,
  type DocumentData,
} from "firebase/firestore";
import { getClientDb } from "@/lib/firebase/client";
import {
  DEFAULT_PROJECT_ID,
  paths,
  type ActivitySource,
  type ActivityStatus,
  type ScrapePhase,
} from "@/lib/firestore/schema";

export type { ActivityStatus, ActivitySource } from "@/lib/firestore/schema";

export type ActivityStartInput = {
  id: string;
  rowId: string;
  rowName: string;
  source: ActivitySource;
  triggeredBy: string | null;
  total: number;
  phase: ScrapePhase;
};

export type ActivityPatch = {
  status?: ActivityStatus;
  step?: number;
  detail?: string | null;
};

// Generate a stable id for a new activity batch. row_id-startedAt-rand keeps
// concurrent batches from the same row distinct, and uses ISO time so id
// alphabetical ≈ chronological (handy for ad-hoc Firestore console browsing).
export function newActivityId(rowId: string): string {
  const t = Date.now();
  const r = Math.random().toString(36).slice(2, 8);
  return `${rowId}-${t}-${r}`;
}

export function startActivity(
  input: ActivityStartInput,
  projectId: string = DEFAULT_PROJECT_ID,
): void {
  const now = new Date().toISOString();
  const payload: DocumentData = {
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
  };
  void (async () => {
    try {
      const db = getClientDb();
      await setDoc(doc(db, paths.scrapeActivity(projectId, input.id)), payload);
    } catch (e) {
      console.warn("[activity] startActivity failed", e);
    }
  })();
}

export function updateActivity(
  id: string,
  patch: ActivityPatch,
  projectId: string = DEFAULT_PROJECT_ID,
): void {
  const payload: DocumentData = {
    updatedAt: new Date().toISOString(),
  };
  if (patch.status !== undefined) payload.status = patch.status;
  if (patch.step !== undefined) payload.step = patch.step;
  if (patch.detail !== undefined) payload.detail = patch.detail;
  void (async () => {
    try {
      const db = getClientDb();
      await updateDoc(doc(db, paths.scrapeActivity(projectId, id)), payload);
    } catch (e) {
      console.warn("[activity] updateActivity failed", e);
    }
  })();
}
