"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/auth-provider";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { GcoDetailDrawer } from "@/components/gco-detail-drawer";
import type { OrgGroup } from "@/lib/gco/data";

export default function GcoPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [user, authLoading, router]);

  const [groups, setGroups] = useState<OrgGroup[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<OrgGroup | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/gco");
        const body = (await res.json()) as
          | { groups: OrgGroup[] }
          | { error: string };
        if (cancelled) return;
        if (!res.ok || "error" in body) {
          setLoadError("error" in body ? body.error : `HTTP ${res.status}`);
          return;
        }
        setGroups(body.groups);
      } catch (e) {
        if (!cancelled) setLoadError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = useMemo(() => {
    if (!groups) return [];
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter((g) => {
      const haystack = [
        g.organization,
        g.city,
        ...g.people.map((p) => p.person),
        ...g.people.map((p) => p.role),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [groups, query]);

  if (authLoading || !user) {
    return (
      <main className="flex flex-1 items-center justify-center text-muted-foreground">
        Loading…
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col gap-4 p-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-heading text-xl font-semibold">
          German Cultural Outreach
        </h1>
        <p className="text-xs text-muted-foreground">
          Murmur Systems outreach list — click a row for full details.
        </p>
      </header>

      <div className="flex items-center gap-3">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by organization, city, person…"
          className="h-8 max-w-sm"
        />
        <span className="text-xs text-muted-foreground">
          {groups
            ? `${filtered.length}${filtered.length !== groups.length ? ` / ${groups.length}` : ""} organizations`
            : "loading…"}
        </span>
      </div>

      {loadError && (
        <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          Failed to load list: {loadError}
        </div>
      )}

      <div className="rounded-md border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-[60px]">Cat.</TableHead>
              <TableHead>Organization</TableHead>
              <TableHead className="w-[200px]">City</TableHead>
              <TableHead className="w-[100px] text-right">Contacts</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map((g) => (
              <TableRow
                key={g.id}
                onClick={() => setSelected(g)}
                className="cursor-pointer"
              >
                <TableCell>
                  {g.category && (
                    <Badge variant="outline" className="text-[10px]">
                      {g.category}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="font-medium">{g.organization}</TableCell>
                <TableCell className="text-muted-foreground">{g.city}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">
                  {g.people.length}
                </TableCell>
              </TableRow>
            ))}
            {groups && filtered.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={4}
                  className="py-8 text-center text-sm text-muted-foreground"
                >
                  No matches.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <GcoDetailDrawer
        group={selected}
        open={selected !== null}
        onOpenChange={(o) => {
          if (!o) setSelected(null);
        }}
      />
    </main>
  );
}
