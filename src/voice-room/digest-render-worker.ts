import { readFileSync, writeFileSync } from "node:fs";
import type { DailyDigestPayload } from "./digest-generator.js";
import { renderDailyDigestCards } from "./digest-render.js";

interface RenderWorkerJob {
  readonly payload: DailyDigestPayload;
  readonly regularPath?: string;
  readonly boldPath?: string;
  readonly dataDir?: string;
}

async function main() {
  const [, , jobPath, out1Path, out2Path] = process.argv;
  if (!jobPath || !out1Path || !out2Path) {
    throw new Error("digest-render-worker-usage");
  }
  const job = JSON.parse(readFileSync(jobPath, "utf8")) as RenderWorkerJob;
  const cards = await renderDailyDigestCards(job.payload, {
    regularPath: job.regularPath,
    boldPath: job.boldPath,
    dataDir: job.dataDir,
  });
  writeFileSync(out1Path, cards[0]);
  writeFileSync(out2Path, cards[1]);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
