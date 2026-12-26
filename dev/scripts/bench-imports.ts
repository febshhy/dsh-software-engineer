// pnpm run build:test && node dist-test/dev/scripts/bench-imports.js
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyCoreImportBoundary } from "../../packages/dsh-software-engineer/src/host.trace.js";

const source = "packages/dsh-software-engineer/src";
const files = fs
  .readdirSync(source)
  .filter((name) => /^core\..*\.ts$/.test(name))
  .sort()
  .map((name) => ({ name, text: fs.readFileSync(path.join(source, name), "utf8") }));
assert.ok(files.length > 0);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-imports-"));
const results = { changed: [] as number[], unchanged: [] as number[], oneEdit: [] as number[] };

function check(samples: number[], round: number) {
  const start = performance.now();
  const result = verifyCoreImportBoundary(dir, ["."]);
  const elapsed = performance.now() - start;
  assert.ok(result.ok, result.ok ? undefined : result.error);
  if (round >= 5) {
    samples.push(elapsed);
  }
}

try {
  for (let round = 0; round < 36; round++) {
    // Change every content fingerprint without changing the import graph.
    for (const { name, text } of files) {
      fs.writeFileSync(path.join(dir, name), `${text}\n// round ${round}`);
    }
    check(results.changed, round);
    check(results.unchanged, round);
    fs.appendFileSync(path.join(dir, "core.pipeline.ts"), "\n// edited");
    check(results.oneEdit, round);
  }
  console.log(`${files.length} files; 5 warmups, 31 samples per workload, file writes excluded`);
  for (const [workload, samples] of Object.entries(results)) {
    samples.sort((a, b) => a - b);
    console.log(
      `${workload}: median ${samples[15]!.toFixed(3)} ms, p95 ${samples[29]!.toFixed(3)} ms`,
    );
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
