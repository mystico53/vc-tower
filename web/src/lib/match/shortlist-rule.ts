// Who is on a run's shortlist. One rule for the table, the history list and
// the scripts. No imports, so client components can use it.

export const SHORTLIST_MIN_GRADE = 65;

// On the shortlist = kept by hand, or graded 65+ and not excluded by hand.
// In an averaged run (several match runs folded into one, see
// scripts/full-match-run.mts `average`) the grade is the mean over the runs
// that graded the firm, and a firm graded in fewer than `minRuns` of them
// does not qualify on its grade: one lucky run is not a stable result.
export function isShortlisted(
  result: { fit_score?: number | null; run_scores?: number[] },
  mark: { status?: string | null } | undefined,
  minRuns?: number | null,
): boolean {
  if (mark?.status === "keep") return true;
  if (mark?.status === "excluded") return false;
  if ((result.fit_score ?? 0) < SHORTLIST_MIN_GRADE) return false;
  return !minRuns || (result.run_scores ?? []).length >= minRuns;
}
