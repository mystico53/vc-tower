// Quick liveness probe for the API keys in .env.local. Reads the file, hits a
// cheap endpoint per provider, prints only the HTTP status. Never echoes key
// material. Run: `node scripts/check-keys.mjs` from the web/ directory.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

// Mirror Next.js precedence: .env.development.local overrides .env.local.
function load(file) {
  const p = resolve(here, "..", file);
  try {
    return Object.fromEntries(
      readFileSync(p, "utf8")
        .split(/\r?\n/)
        .filter((l) => l && !l.startsWith("#") && l.includes("="))
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
        })
    );
  } catch {
    return {};
  }
}
const env = { ...load(".env.local"), ...load(".env.development.local") };

async function probe(label, url, init) {
  try {
    const r = await fetch(url, init);
    const ok = r.status >= 200 && r.status < 300;
    let detail = "";
    if (!ok) {
      const body = await r.text();
      // Trim noise; surface error message but never echo any auth header.
      detail = " " + body.slice(0, 200).replace(/\s+/g, " ");
    }
    console.log(`${label.padEnd(12)} ${r.status} ${ok ? "OK" : "FAIL"}${detail}`);
  } catch (e) {
    console.log(`${label.padEnd(12)} ERR ${e?.message ?? e}`);
  }
}

const checks = [
  {
    label: "Gemini",
    skip: !env.GEMINI_API_KEY,
    run: () =>
      probe(
        "Gemini",
        "https://generativelanguage.googleapis.com/v1beta/openai/models",
        { headers: { Authorization: `Bearer ${env.GEMINI_API_KEY}` } }
      ),
  },
  {
    label: "xAI",
    skip: !env.XAI_API_KEY,
    run: () =>
      probe("xAI", "https://api.x.ai/v1/models", {
        headers: { Authorization: `Bearer ${env.XAI_API_KEY}` },
      }),
  },
  {
    label: "Firecrawl",
    skip: !env.FIRECRAWL_API_KEY,
    // /v1/team/credit-usage is a cheap auth-only check (no scrape charge).
    run: () =>
      probe("Firecrawl", "https://api.firecrawl.dev/v1/team/credit-usage", {
        headers: { Authorization: `Bearer ${env.FIRECRAWL_API_KEY}` },
      }),
  },
  {
    label: "Apify",
    skip: !env.APIFY_TOKEN,
    run: () =>
      probe(
        "Apify",
        `https://api.apify.com/v2/users/me?token=${encodeURIComponent(env.APIFY_TOKEN)}`,
        {}
      ),
  },
  {
    label: "DashScope",
    skip: !env.DASHSCOPE_API_KEY,
    run: () =>
      probe(
        "DashScope",
        (env.DASHSCOPE_BASE_URL ?? "https://dashscope-intl.aliyuncs.com/compatible-mode/v1") +
          "/models",
        { headers: { Authorization: `Bearer ${env.DASHSCOPE_API_KEY}` } }
      ),
  },
];

for (const c of checks) {
  if (c.skip) {
    console.log(`${c.label.padEnd(12)} SKIP (key not set)`);
    continue;
  }
  await c.run();
}
