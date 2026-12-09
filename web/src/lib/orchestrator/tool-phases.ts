import type { ScrapePhase } from "@/lib/firestore/schema";

// Phase assignment per tool. Kept in a standalone module (no OpenAI SDK,
// no env imports) so client code paths that need to reason about phase
// from a tool name (e.g. the drawer's step log) can import it without
// dragging the orchestrator's server-only dependencies into the bundle.
export const TOOL_PHASE: Record<string, ScrapePhase> = {
  firecrawl_website: "phase_1",
  web_search: "phase_1",
  linkedin_profile: "phase_2",
  linkedin_company: "phase_2",
  grok_x_lookup: "phase_2",
  vcsheet_lookup: "phase_2",
};

export function toolPhase(tool: string): ScrapePhase | null {
  return TOOL_PHASE[tool] ?? null;
}
