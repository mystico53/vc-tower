"use client";

import { useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  MailIcon,
  MessageCircleIcon,
  NetworkIcon,
  SparklesIcon,
  TrendingUpIcon,
  XIcon,
} from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GcoLinkedinModal } from "@/components/gco-linkedin-modal";
import { cn } from "@/lib/utils";
import type { OrgGroup, OrgPerson } from "@/lib/gco/data";

type LinkedinPointer = {
  url: string;
  fetched_at: string;
  full_name: string | null;
  headline: string | null;
};

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function makePersonKey(
  group: OrgGroup,
  index: number,
  person: OrgPerson,
): string {
  return [
    slugify(group.organization),
    slugify(group.city),
    index,
    slugify(person.person),
  ].join("__");
}

type GcoDetailDrawerProps = {
  group: OrgGroup | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

// "Same" / "Same X funding" / empty are placeholders that mean "see the
// other contacts in this org" — we collapse them rather than showing the
// literal word "Same" in the UI.
function isPlaceholder(v: string): boolean {
  const t = v.trim().toLowerCase();
  if (!t) return true;
  return t === "same" || /^same\b/.test(t);
}

function ensureHttp(url: string): string {
  const u = url.trim();
  if (!u) return u;
  if (/^https?:\/\//i.test(u)) return u;
  return `https://${u}`;
}

function prettyUrl(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/+$/, "");
}

function splitUrls(value: string): string[] {
  return value
    .split(/\s*;\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Across all contacts, pick the canonical value for a shared field. The
// markdown often has the full text on the first contact and "Same" on the
// rest; we choose the longest non-placeholder.
function pickShared(values: string[]): string {
  const real = values.filter((v) => !isPlaceholder(v));
  if (real.length === 0) return "";
  return real.sort((a, b) => b.length - a.length)[0];
}

function uniqStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (isPlaceholder(v)) continue;
    const key = v.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v.trim());
  }
  return out;
}

function uniqUrls(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    for (const u of splitUrls(v)) {
      const key = u.toLowerCase().replace(/\/+$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(u);
    }
  }
  return out;
}

export function GcoDetailDrawer({
  group,
  open,
  onOpenChange,
}: GcoDetailDrawerProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/30 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex h-full w-[min(60vw,900px)] max-w-none flex-col gap-0 border-l bg-background shadow-xl outline-none duration-200",
            "data-open:animate-in data-open:slide-in-from-right-full data-closed:animate-out data-closed:slide-out-to-right-full",
          )}
        >
          {group && <DrawerContent group={group} />}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function DrawerContent({ group }: { group: OrgGroup }) {
  const { user } = useAuth();
  const sharedFunding = pickShared(group.people.map((p) => p.fundingSignal));
  const sharedPain = pickShared(group.people.map((p) => p.painPoint));
  const sharedUrls = uniqUrls(group.people.map((p) => p.sourceUrls));
  const warmIntros = uniqStrings(group.people.map((p) => p.warmIntroPath));
  const hasOrgContext = Boolean(sharedFunding || sharedPain);
  const [diveTarget, setDiveTarget] = useState<{
    index: number;
    name: string;
    personKey: string;
  } | null>(null);
  const [pointers, setPointers] = useState<Record<string, LinkedinPointer>>({});

  // Batch-fetch any saved LinkedIn pointers for this org's contacts so we can
  // render "scraped" badges and pre-fill the dive modal.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const keys = group.people.map((p, i) => makePersonKey(group, i, p));
    (async () => {
      try {
        const token = await user.getIdToken();
        const res = await fetch("/api/gco/person-linkedin", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ keys }),
        });
        if (!res.ok) return;
        const body = (await res.json()) as {
          pointers: Record<string, LinkedinPointer>;
        };
        if (!cancelled) setPointers(body.pointers ?? {});
      } catch {
        // Non-fatal — drawer just won't show "scraped" badges this session.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, group]);

  return (
    <>
      <header className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b bg-background/95 px-8 py-6 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center gap-2 text-xs">
            {group.category && (
              <Badge
                variant="outline"
                className="h-5 rounded-sm font-mono text-[10px]"
              >
                {group.category}
              </Badge>
            )}
            <span className="text-muted-foreground">{group.city}</span>
            <span className="text-muted-foreground/40">·</span>
            <span className="text-muted-foreground">
              {group.people.length}{" "}
              {group.people.length === 1 ? "contact" : "contacts"}
            </span>
          </div>
          <DialogPrimitive.Title className="font-heading text-2xl font-semibold leading-tight tracking-tight">
            {group.organization || "(unnamed)"}
          </DialogPrimitive.Title>
        </div>
        <DialogPrimitive.Close
          render={<Button variant="ghost" size="icon-sm" aria-label="Close" />}
        >
          <XIcon className="size-4" />
        </DialogPrimitive.Close>
      </header>

      <div className="flex flex-1 flex-col overflow-y-auto">
        {hasOrgContext && (
          <section className="grid grid-cols-1 gap-x-8 gap-y-6 border-b bg-muted/20 px-8 py-7 md:grid-cols-2">
            {sharedFunding && (
              <ContextCell
                icon={<TrendingUpIcon className="size-3.5" />}
                label="Funding signal"
              >
                {sharedFunding}
              </ContextCell>
            )}
            {sharedPain && (
              <ContextCell
                icon={<AlertCircleIcon className="size-3.5" />}
                label="Pain point"
              >
                {sharedPain}
              </ContextCell>
            )}
          </section>
        )}

        <section className="flex flex-col gap-3 border-b px-8 py-7">
          <SectionLabel>People · {group.people.length}</SectionLabel>
          <div className="flex flex-col gap-2.5">
            {group.people.map((p, i) => {
              const personKey = makePersonKey(group, i, p);
              return (
                <ContactCard
                  key={i}
                  person={p}
                  pointer={pointers[personKey] ?? null}
                  onDive={() =>
                    setDiveTarget({ index: i, name: p.person, personKey })
                  }
                />
              );
            })}
          </div>
        </section>

        {(sharedUrls.length > 0 || warmIntros.length > 0) && (
          <section className="flex flex-col gap-7 px-8 py-7">
            {sharedUrls.length > 0 && (
              <div className="flex flex-col gap-2.5">
                <SectionLabel>Sources</SectionLabel>
                <ul className="flex flex-wrap gap-1.5">
                  {sharedUrls.map((u, i) => (
                    <UrlChip key={i} url={u} />
                  ))}
                </ul>
              </div>
            )}
            {warmIntros.length > 0 && (
              <div className="flex flex-col gap-2.5">
                <SectionLabel>Warm-intro paths</SectionLabel>
                <ul className="flex flex-col gap-1.5">
                  {warmIntros.map((w, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2 text-sm leading-relaxed"
                    >
                      <NetworkIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      <span>{w}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}
      </div>

      <GcoLinkedinModal
        open={diveTarget !== null}
        onOpenChange={(o) => {
          if (!o) setDiveTarget(null);
        }}
        personName={diveTarget?.name ?? ""}
        organization={group.organization}
        personKey={diveTarget?.personKey ?? ""}
        prefillUrl={
          diveTarget ? pointers[diveTarget.personKey]?.url ?? null : null
        }
        onScrapeComplete={(info) => {
          if (!diveTarget) return;
          setPointers((prev) => ({
            ...prev,
            [diveTarget.personKey]: {
              url: info.url,
              fetched_at: info.fetched_at,
              full_name: info.fullName,
              headline: info.headline,
            },
          }));
        }}
      />
    </>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
      {children}
    </h2>
  );
}

function ContextCell({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
        <span className="text-muted-foreground/80">{icon}</span>
        {label}
      </div>
      <p className="text-sm leading-relaxed text-foreground/90">{children}</p>
    </div>
  );
}

function ContactCard({
  person,
  pointer,
  onDive,
}: {
  person: OrgPerson;
  pointer: LinkedinPointer | null;
  onDive: () => void;
}) {
  const showHook =
    person.conversationHook && !isPlaceholder(person.conversationHook);
  const stars = (person.decisionAuthority.match(/★/g) ?? []).length;
  const totalStars = 3;
  const isScraped = Boolean(pointer);

  return (
    <article className="flex flex-col gap-3 rounded-lg border bg-card px-4 py-3.5 transition-colors hover:border-foreground/15">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="font-heading text-[15px] font-semibold leading-tight">
            {person.person || "(unnamed contact)"}
          </h3>
          {person.role && (
            <p className="text-xs text-muted-foreground">{person.role}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {stars > 0 && (
            <div
              className="flex items-center gap-0.5"
              title={`Decision authority ${stars}/${totalStars}`}
              aria-label={`Decision authority ${stars} of ${totalStars}`}
            >
              {Array.from({ length: totalStars }).map((_, i) => (
                <span
                  key={i}
                  className={cn(
                    "text-sm leading-none",
                    i < stars ? "text-amber-500" : "text-muted-foreground/25",
                  )}
                >
                  ★
                </span>
              ))}
            </div>
          )}
          <Button
            variant={isScraped ? "secondary" : "outline"}
            size="sm"
            onClick={onDive}
            disabled={!person.person}
            className="h-7 gap-1 px-2 text-[11px]"
            title={
              isScraped
                ? "Open saved LinkedIn dive (click to view, refetch, or change)"
                : "Search LinkedIn for this person"
            }
          >
            {isScraped ? (
              <CheckCircle2Icon className="size-3 text-emerald-500" />
            ) : (
              <SparklesIcon className="size-3" />
            )}
            {isScraped ? "LinkedIn ✓" : "LinkedIn dive"}
          </Button>
        </div>
      </div>

      {pointer && (pointer.full_name || pointer.headline) && (
        <a
          href={pointer.url}
          target="_blank"
          rel="noreferrer noopener"
          onClick={(e) => e.stopPropagation()}
          className="flex flex-col gap-0.5 rounded-md border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs transition-colors hover:bg-emerald-500/10"
        >
          {pointer.full_name && (
            <span className="font-medium text-foreground">
              {pointer.full_name}
            </span>
          )}
          {pointer.headline && (
            <span className="line-clamp-2 text-muted-foreground">
              {pointer.headline}
            </span>
          )}
          <span className="font-mono text-[10px] text-muted-foreground/80">
            {pointer.url
              .replace(/^https?:\/\//, "")
              .replace(/^www\./, "")
              .replace(/\/+$/, "")}
          </span>
        </a>
      )}

      {showHook && (
        <div className="flex items-start gap-2">
          <MessageCircleIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <p className="text-sm leading-relaxed text-foreground/90">
            {person.conversationHook}
          </p>
        </div>
      )}

      {person.contactChannel && (
        <div className="flex items-start gap-2 text-xs text-muted-foreground">
          <MailIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="break-words">{person.contactChannel}</span>
        </div>
      )}
    </article>
  );
}

function UrlChip({ url }: { url: string }) {
  return (
    <li>
      <a
        href={ensureHttp(url)}
        target="_blank"
        rel="noreferrer noopener"
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-foreground"
        title={url}
      >
        <span className="max-w-[320px] truncate">{prettyUrl(url)}</span>
        <ExternalLinkIcon className="size-3 shrink-0" />
      </a>
    </li>
  );
}
