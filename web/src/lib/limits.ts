// Display-side caps. Server enforces the real numbers via env.ts
// (STEP_MAX_PER_ROW, STEP_BUDGET_CENTS_PER_ROW). If you change those
// envs, update these too so the drawer's budget meter matches.
export const DISPLAY_STEP_MAX_PER_ROW = 7;
export const DISPLAY_STEP_BUDGET_CENTS_PER_ROW = 16;
// Per-phase display caps — mirrors STEP_BUDGET_CENTS_PHASE_{1,2} in env.ts.
export const DISPLAY_STEP_BUDGET_CENTS_PHASE_1 = 4;
export const DISPLAY_STEP_BUDGET_CENTS_PHASE_2 = 12;
