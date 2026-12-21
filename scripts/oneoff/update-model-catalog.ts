/**
 * Refresh the bundled models.dev capability snapshot used as an offline fallback
 * before the daily cleanup cron populates AppSettings.modelCatalog.
 *
 * Usage (on host, not inside the Docker image):
 *   npx tsx scripts/oneoff/update-model-catalog.ts
 */

import fs from "node:fs/promises";
import path from "node:path";
import {
  MODELS_DEV_API_URL,
  SNAPSHOT_PROVIDERS,
  trimModelCatalog,
} from "@/lib/ai/catalog/trim";

const OUTPUT_PATH = path.resolve(
  process.cwd(),
  "src/lib/ai/catalog/snapshot.json"
);

async function main() {
  console.log(`Fetching ${MODELS_DEV_API_URL}...`);
  const res = await fetch(MODELS_DEV_API_URL, {
    signal: AbortSignal.timeout(30_000),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const raw = await res.json();
  const trimmed = trimModelCatalog(raw, SNAPSHOT_PROVIDERS);

  const json = JSON.stringify(trimmed);
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, json + "\n", "utf8");

  const providerCount = Object.keys(trimmed).length;
  const modelCount = Object.values(trimmed).reduce(
    (sum, p) => sum + Object.keys(p.models).length,
    0
  );
  console.log(
    `Wrote ${OUTPUT_PATH} (${providerCount} providers, ${modelCount} models, ${(Buffer.byteLength(json) / 1024).toFixed(1)} KB)`
  );
}

main().catch((err) => {
  console.error("Failed to update model catalog:", err);
  process.exit(1);
});
