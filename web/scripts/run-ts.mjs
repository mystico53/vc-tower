#!/usr/bin/env node
// Runs a TypeScript script from web/scripts with the app's module aliases
// (`@/lib/...`) and the same env precedence as `next dev`:
// .env.development.local (synced secrets) overrides .env.local.
//
// Usage (from web/):
//   node --env-file=.env.local scripts/run-ts.mjs scripts/<file>.mts [args...]

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [script, ...rest] = process.argv.slice(2);
if (!script) {
  console.error("usage: run-ts.mjs scripts/<file>.mts [args...]");
  process.exit(1);
}

const env = { ...process.env };
for (const file of [".env.local", ".env.development.local"]) {
  const p = path.join(webDir, file);
  if (existsSync(p)) Object.assign(env, parseEnv(readFileSync(p, "utf8")));
}

const res = spawnSync(
  process.execPath,
  [
    path.join(webDir, "node_modules/tsx/dist/cli.mjs"),
    "--tsconfig",
    path.join(webDir, "tsconfig.json"),
    script,
    ...rest,
  ],
  { cwd: webDir, env, stdio: "inherit" },
);
process.exit(res.status ?? 1);
