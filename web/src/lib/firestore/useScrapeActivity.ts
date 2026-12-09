"use client";

// Live subscription over the dashboard's Activity feed.
//
// useScrapeActivity(visibleCount): streams the most-recent N docs ordered
// by startedAt desc. The pane grows N as the user scrolls (lazy load).
// Fetches one extra doc to know whether `hasMore` is true without paying
// for a separate count query.
//
// useRunningActivityCount(): independently subscribes to all `running`
// docs so the tab badge stays accurate even when the user hasn't scrolled
// the running entries into view.

import { useEffect, useState } from "react";
import {
  collection,
  limit as fsLimit,
  onSnapshot,
  orderBy,
  query,
  where,
  type DocumentData,
  type QuerySnapshot,
} from "firebase/firestore";
import { getClientDb } from "@/lib/firebase/client";
import {
  DEFAULT_PROJECT_ID,
  paths,
  ScrapeActivity,
} from "./schema";

const RUNNING_CAP = 100;

function parseActivity(raw: DocumentData & { id: string }): ScrapeActivity | null {
  const parsed = ScrapeActivity.safeParse(raw);
  if (parsed.success) return parsed.data;
  console.warn("[useScrapeActivity] parse failed", raw.id, parsed.error.issues);
  return null;
}

export type ActivityFeedResult = {
  items: ScrapeActivity[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
};

export function useScrapeActivity(
  visibleCount: number,
  projectId: string = DEFAULT_PROJECT_ID,
): ActivityFeedResult {
  const [items, setItems] = useState<ScrapeActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    setLoading(true);
    setError(null);
    const db = getClientDb();
    const q = query(
      collection(db, paths.scrapeActivities(projectId)),
      orderBy("startedAt", "desc"),
      fsLimit(visibleCount + 1),
    );
    const unsub = onSnapshot(
      q,
      (snap: QuerySnapshot) => {
        const out: ScrapeActivity[] = [];
        snap.forEach((d) => {
          const a = parseActivity({ id: d.id, ...d.data() });
          if (a) out.push(a);
        });
        setHasMore(out.length > visibleCount);
        setItems(out.slice(0, visibleCount));
        setLoading(false);
      },
      (err) => {
        console.error("[useScrapeActivity] snapshot error", err);
        setError(err.message);
        setLoading(false);
      },
    );
    return () => unsub();
  }, [projectId, visibleCount]);

  return { items, loading, error, hasMore };
}

export function useRunningActivityCount(
  projectId: string = DEFAULT_PROJECT_ID,
): number {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const db = getClientDb();
    // Single field equality + limit — no composite index required.
    const q = query(
      collection(db, paths.scrapeActivities(projectId)),
      where("status", "==", "running"),
      fsLimit(RUNNING_CAP),
    );
    const unsub = onSnapshot(
      q,
      (snap) => setCount(snap.size),
      (err) => console.error("[useRunningActivityCount] snapshot error", err),
    );
    return () => unsub();
  }, [projectId]);

  return count;
}
