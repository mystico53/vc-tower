"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  ExternalLinkIcon,
  Loader2Icon,
  RotateCcwIcon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  personName: string;
  organization: string;
  // Stable per-contact identity. Sent to the dive API so the result is
  // persisted at gco_person_linkedin/{personKey} and remembered across
  // sessions.
  personKey: string;
  // If a pointer already exists for this contact, the drawer passes the
  // chosen URL down so the modal skips search and goes straight to scrape.
  prefillUrl?: string | null;
  // Notifies the drawer when the dive completed/changed so it can refresh
  // its pointer map without a full reload.
  onScrapeComplete?: (info: {
    url: string;
    fetched_at: string;
    fullName: string | null;
    headline: string | null;
  }) => void;
};

type Candidate = {
  url: string;
  title: string | null;
  description: string | null;
};

type SearchResponse = {
  cached: boolean;
  fetched_at: string;
  query: string;
  candidates: Candidate[];
};

type DiveResponse = {
  cached: boolean;
  fetched_at: string;
  url: string;
  raw: unknown;
};

export function GcoLinkedinModal({
  open,
  onOpenChange,
  personName,
  organization,
  personKey,
  prefillUrl,
  onScrapeComplete,
}: Props) {
  const { user } = useAuth();
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState<SearchResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [scraping, setScraping] = useState(false);
  const [scrape, setScrape] = useState<DiveResponse | null>(null);
  const [scrapeError, setScrapeError] = useState<string | null>(null);

  const [manualUrl, setManualUrl] = useState("");
  const ranOnceFor = useRef<string | null>(null);

  const runSearch = useCallback(
    async (force = false) => {
      if (!user || !personName) return;
      setSearching(true);
      setSearchError(null);
      try {
        const token = await user.getIdToken();
        const res = await fetch("/api/gco/linkedin-search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            name: personName,
            organization,
            force,
          }),
        });
        const body = (await res.json()) as
          | SearchResponse
          | { error: string };
        if (!res.ok || "error" in body) {
          setSearchError("error" in body ? body.error : `HTTP ${res.status}`);
          return;
        }
        setSearch(body);
        if (!body.cached) {
          toast.success(
            body.candidates.length === 0
              ? "Search ran but found no LinkedIn matches."
              : `Found ${body.candidates.length} candidate${body.candidates.length === 1 ? "" : "s"}.`,
          );
        }
      } catch (e) {
        setSearchError((e as Error).message);
      } finally {
        setSearching(false);
      }
    },
    [user, personName, organization],
  );

  const runScrape = useCallback(
    async (url: string, force = false) => {
      if (!user) return;
      const trimmed = url.trim();
      if (!trimmed) return;
      setScraping(true);
      setScrapeError(null);
      try {
        const token = await user.getIdToken();
        const res = await fetch("/api/gco/linkedin-dive", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            url: trimmed,
            force,
            personKey,
            personName,
            organization,
          }),
        });
        const body = (await res.json()) as DiveResponse | { error: string };
        if (!res.ok || "error" in body) {
          setScrapeError("error" in body ? body.error : `HTTP ${res.status}`);
          return;
        }
        setScrape(body);
        if (onScrapeComplete) {
          const items = extractItems(body.raw);
          const profile = items[0] as Record<string, unknown> | undefined;
          const fullName = profile
            ? pickString(profile, [
                "fullName",
                "name",
                "full_name",
                "displayName",
              ]) ??
              [
                pickString(profile, ["firstName", "first_name"]),
                pickString(profile, ["lastName", "last_name"]),
              ]
                .filter(Boolean)
                .join(" ") ??
              null
            : null;
          const headline = profile
            ? pickString(profile, ["headline", "occupation", "title"])
            : null;
          onScrapeComplete({
            url: body.url,
            fetched_at: body.fetched_at,
            fullName: fullName || null,
            headline,
          });
        }
        toast.success(
          body.cached
            ? "Loaded LinkedIn profile from cache."
            : "LinkedIn scrape complete.",
        );
      } catch (e) {
        setScrapeError((e as Error).message);
      } finally {
        setScraping(false);
      }
    },
    [user, personKey, personName, organization, onScrapeComplete],
  );

  // On open: if a pointer URL is already saved for this contact, skip the
  // search step and go straight to fetching the (cached) profile. Otherwise
  // auto-run the candidate search.
  useEffect(() => {
    if (!open) return;
    const key = `${personName}__${organization}__${personKey}`;
    if (ranOnceFor.current === key) return;
    ranOnceFor.current = key;
    if (prefillUrl) {
      void runScrape(prefillUrl, false);
    } else {
      void runSearch(false);
    }
  }, [open, personName, organization, personKey, prefillUrl, runScrape, runSearch]);

  // Reset everything when modal closes so reopening is clean.
  useEffect(() => {
    if (!open) {
      setSearch(null);
      setSearchError(null);
      setSearching(false);
      setScrape(null);
      setScrapeError(null);
      setScraping(false);
      setManualUrl("");
      ranOnceFor.current = null;
    }
  }, [open]);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-[60] bg-black/40 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup
          className={cn(
            "fixed left-1/2 top-1/2 z-[60] flex max-h-[90vh] w-[min(94vw,760px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-0 rounded-xl border bg-background shadow-2xl outline-none duration-200",
            "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          )}
        >
          <header className="flex items-start justify-between gap-4 border-b px-6 py-4">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                <SparklesIcon className="size-3" />
                Stage 2 dive — LinkedIn
              </div>
              <DialogPrimitive.Title className="font-heading text-lg font-semibold leading-tight">
                {personName || "(unnamed)"}
              </DialogPrimitive.Title>
              {organization && (
                <p className="text-xs text-muted-foreground">{organization}</p>
              )}
            </div>
            <DialogPrimitive.Close
              render={<Button variant="ghost" size="icon-sm" aria-label="Close" />}
            >
              <XIcon className="size-4" />
            </DialogPrimitive.Close>
          </header>

          <div className="flex flex-1 flex-col overflow-hidden">
            {!scrape && (
              <SearchSection
                searching={searching}
                search={search}
                error={searchError}
                onSearchAgain={() => void runSearch(true)}
                onPick={(url) => void runScrape(url, false)}
                manualUrl={manualUrl}
                setManualUrl={setManualUrl}
                onRunManual={() => void runScrape(manualUrl, false)}
                scraping={scraping}
              />
            )}

            {(scrape || scrapeError) && (
              <ScrapeSection
                scraping={scraping}
                scrape={scrape}
                error={scrapeError}
                onRescrape={() => scrape && void runScrape(scrape.url, true)}
                onBack={() => {
                  setScrape(null);
                  setScrapeError(null);
                }}
              />
            )}
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function SearchSection({
  searching,
  search,
  error,
  onSearchAgain,
  onPick,
  manualUrl,
  setManualUrl,
  onRunManual,
  scraping,
}: {
  searching: boolean;
  search: SearchResponse | null;
  error: string | null;
  onSearchAgain: () => void;
  onPick: (url: string) => void;
  manualUrl: string;
  setManualUrl: (s: string) => void;
  onRunManual: () => void;
  scraping: boolean;
}) {
  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="flex items-center justify-between gap-3 border-b px-6 py-3 text-xs">
        <div className="flex items-center gap-2 text-muted-foreground">
          <SearchIcon className="size-3.5" />
          <span>Searching Google for site:linkedin.com/in/ profiles</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={onSearchAgain}
          disabled={searching || scraping}
          className="h-7"
        >
          <RotateCcwIcon className="size-3" />
          {searching ? "Searching…" : "Re-search"}
        </Button>
      </div>

      <div className="flex flex-col gap-3 px-6 py-5">
        {searching && !search && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" />
            Searching — typically 5–15 seconds…
          </div>
        )}

        {error && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            Search failed: {error}
          </div>
        )}

        {search && (
          <>
            {search.candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No LinkedIn profiles found for this query. Paste the URL
                manually below.
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {search.candidates.map((c, i) => (
                  <li key={i}>
                    <button
                      type="button"
                      onClick={() => onPick(c.url)}
                      disabled={scraping}
                      className="group flex w-full flex-col gap-1 rounded-md border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/20 hover:bg-accent/50 disabled:opacity-50"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <span className="line-clamp-2 text-sm font-medium leading-snug">
                          {c.title ?? prettyUrl(c.url)}
                        </span>
                        <SparklesIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
                      </div>
                      {c.description && (
                        <p className="line-clamp-2 text-xs text-muted-foreground">
                          {c.description}
                        </p>
                      )}
                      <span className="font-mono text-[11px] text-muted-foreground/80">
                        {prettyUrl(c.url)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center gap-2 pt-1 text-[11px] text-muted-foreground">
              <Badge
                variant="outline"
                className="h-5 rounded-sm text-[10px]"
              >
                {search.cached ? "cached" : "fresh"}
              </Badge>
              <span className="font-mono break-all">{search.query}</span>
            </div>
          </>
        )}
      </div>

      <div className="mt-auto border-t bg-muted/30 px-6 py-4">
        <div className="flex flex-col gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
            Or paste a LinkedIn URL
          </span>
          <div className="flex items-center gap-2">
            <Input
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="https://www.linkedin.com/in/<slug>/"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !scraping) onRunManual();
              }}
              className="h-8 flex-1 font-mono text-xs"
            />
            <Button
              size="sm"
              onClick={onRunManual}
              disabled={scraping || !manualUrl.trim()}
            >
              {scraping ? (
                <Loader2Icon className="size-4 animate-spin" />
              ) : (
                <SparklesIcon className="size-4" />
              )}
              Scrape
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ScrapeSection({
  scraping,
  scrape,
  error,
  onRescrape,
  onBack,
}: {
  scraping: boolean;
  scrape: DiveResponse | null;
  error: string | null;
  onRescrape: () => void;
  onBack: () => void;
}) {
  const items = extractItems(scrape?.raw);
  const profile = items[0] as Record<string, unknown> | undefined;

  return (
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="flex items-center justify-between gap-3 border-b px-6 py-3">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="h-7 text-xs text-muted-foreground"
        >
          ← Back to candidates
        </Button>
        {scrape && (
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <Badge
              variant="outline"
              className={cn(
                "h-5 rounded-sm text-[10px]",
                !scrape.cached &&
                  "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
              )}
            >
              {scrape.cached ? "cached" : "fresh"}
            </Badge>
            <span>fetched {formatTime(scrape.fetched_at)}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={onRescrape}
              disabled={scraping}
              className="h-7"
              title="Re-scrape (skip cache)"
            >
              <RotateCcwIcon className="size-3" />
              Re-scrape
            </Button>
          </div>
        )}
      </div>

      <div className="px-6 py-5">
        {error && (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            Scrape failed: {error}
          </div>
        )}
        {scraping && !profile && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" />
            Scraping LinkedIn — this typically takes 20–40 seconds…
          </div>
        )}
        {profile && <ProfileView profile={profile} url={scrape?.url ?? null} />}
      </div>
    </div>
  );
}

function ProfileView({
  profile,
  url,
}: {
  profile: Record<string, unknown>;
  url: string | null;
}) {
  const fullName =
    pickString(profile, ["fullName", "name", "full_name", "displayName"]) ??
    [
      pickString(profile, ["firstName", "first_name"]),
      pickString(profile, ["lastName", "last_name"]),
    ]
      .filter(Boolean)
      .join(" ") ??
    null;
  const headline = pickString(profile, ["headline", "occupation", "title"]);
  const location = pickString(profile, [
    "addressWithCountry",
    "geoLocationName",
    "location",
    "city",
  ]);
  const summary = pickString(profile, ["summary", "about", "description"]);
  const profileUrl =
    url ?? pickString(profile, ["url", "linkedinUrl", "profileUrl"]);
  const company = pickString(profile, [
    "companyName",
    "company",
    "currentCompany",
    "current_company",
  ]);

  const experience = pickArray(profile, [
    "experience",
    "experiences",
    "positions",
  ]);
  const education = pickArray(profile, ["education", "educations", "schools"]);
  const skills = pickArray(profile, ["skills", "skillNames"]);

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-1.5">
        {fullName && (
          <h3 className="font-heading text-xl font-semibold leading-tight">
            {fullName}
          </h3>
        )}
        {headline && <p className="text-sm">{headline}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {company && <span>{company}</span>}
          {location && <span>· {location}</span>}
          {profileUrl && (
            <a
              href={profileUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 hover:text-foreground"
            >
              open <ExternalLinkIcon className="size-3" />
            </a>
          )}
        </div>
      </section>

      {summary && (
        <Section label="Summary">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">
            {summary}
          </p>
        </Section>
      )}

      {experience.length > 0 && (
        <Section label={`Experience · ${experience.length}`}>
          <ol className="flex flex-col gap-3">
            {experience.slice(0, 12).map((e, i) => (
              <ExperienceItem key={i} item={e} />
            ))}
          </ol>
        </Section>
      )}

      {education.length > 0 && (
        <Section label={`Education · ${education.length}`}>
          <ol className="flex flex-col gap-2">
            {education.slice(0, 8).map((e, i) => (
              <EducationItem key={i} item={e} />
            ))}
          </ol>
        </Section>
      )}

      {skills.length > 0 && (
        <Section label={`Skills · ${skills.length}`}>
          <ul className="flex flex-wrap gap-1.5">
            {skills.slice(0, 24).map((s, i) => {
              const label =
                typeof s === "string"
                  ? s
                  : typeof s === "object" && s !== null
                  ? pickString(s as Record<string, unknown>, ["name", "skill"]) ??
                    null
                  : null;
              if (!label) return null;
              return (
                <li key={i}>
                  <Badge
                    variant="outline"
                    className="h-5 rounded-full text-[10px] font-normal"
                  >
                    {label}
                  </Badge>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <details className="rounded-md border bg-muted/20">
        <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground hover:text-foreground">
          Raw JSON
        </summary>
        <pre className="max-h-[40vh] overflow-auto px-3 pb-3 text-[11px] leading-relaxed">
          {JSON.stringify(profile, null, 2)}
        </pre>
      </details>
    </div>
  );
}

function Section({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h4 className="text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

function ExperienceItem({ item }: { item: unknown }) {
  if (typeof item !== "object" || item === null) return null;
  const obj = item as Record<string, unknown>;
  const title = pickString(obj, ["title", "position", "role"]);
  const company = pickString(obj, [
    "companyName",
    "company",
    "company_name",
    "subtitle",
  ]);
  const range = pickString(obj, [
    "date_range",
    "dateRange",
    "duration",
    "period",
  ]);
  const location = pickString(obj, ["location", "geoLocationName"]);
  const description = pickString(obj, ["description", "summary"]);

  return (
    <li className="flex flex-col gap-1 rounded-md border bg-card p-3">
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          {title && (
            <span className="text-sm font-medium leading-tight">{title}</span>
          )}
          {company && (
            <span className="text-xs text-muted-foreground">{company}</span>
          )}
        </div>
        {range && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {range}
          </span>
        )}
      </div>
      {location && (
        <span className="text-[11px] text-muted-foreground">{location}</span>
      )}
      {description && (
        <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-foreground/80">
          {description}
        </p>
      )}
    </li>
  );
}

function EducationItem({ item }: { item: unknown }) {
  if (typeof item !== "object" || item === null) return null;
  const obj = item as Record<string, unknown>;
  const school = pickString(obj, ["school", "schoolName", "title", "name"]);
  const degree = pickString(obj, [
    "degree",
    "degreeName",
    "fieldOfStudy",
    "field",
    "subtitle",
  ]);
  const range = pickString(obj, ["date_range", "dateRange", "period"]);
  return (
    <li className="flex items-baseline justify-between gap-2 text-sm">
      <div className="flex min-w-0 flex-col">
        {school && <span className="font-medium leading-tight">{school}</span>}
        {degree && (
          <span className="text-xs text-muted-foreground">{degree}</span>
        )}
      </div>
      {range && (
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {range}
        </span>
      )}
    </li>
  );
}

function extractItems(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    if (Array.isArray(r.items)) return r.items as unknown[];
  }
  return [];
}

function pickString(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function pickArray(
  obj: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): unknown[] {
  for (const k of keys) {
    const v = obj[k];
    if (Array.isArray(v)) return v;
  }
  return [];
}

function prettyUrl(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/+$/, "");
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}
