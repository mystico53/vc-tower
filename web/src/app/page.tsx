"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { RowDrawerById } from "@/components/row-drawer-by-id";
import { RowTable } from "@/components/row-table";
import { useRows, type RowFilters } from "@/lib/firestore/useRows";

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

export default function Home() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [user, authLoading, router]);

  // Deep link from the Match shortlist: /?row=<id> opens that firm's drawer.
  const [linkedRowId, setLinkedRowId] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("row");
    if (id) queueMicrotask(() => setLinkedRowId(id));
  }, []);

  const [filters, setFilters] = useState<RowFilters>({ max: 200 });
  const { rows, loading, error, hasQuery, refresh } = useRows(filters);

  if (authLoading || !user) {
    return (
      <main className="flex flex-1 items-center justify-center text-muted-foreground">
        Loading…
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col gap-4 p-6">
      {error && <FirestoreError message={error} />}

      <RowTable
        rows={rows}
        filters={filters}
        onFiltersChange={setFilters}
        hasQuery={hasQuery}
        loading={loading}
        onRefresh={refresh}
      />
      <RowDrawerById
        rowId={linkedRowId}
        onClose={() => {
          setLinkedRowId(null);
          window.history.replaceState(null, "", "/");
        }}
      />
    </main>
  );
}
