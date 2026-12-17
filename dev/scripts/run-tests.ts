import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
let root = path.join(process.cwd(), "dist-test");
let suite = "all";
let explicitFiles: string[] | null = null;

for (const a of args) {
  if (a.startsWith("--root=")) root = path.resolve(a.slice("--root=".length));
  else if (a.startsWith("--suite=")) suite = a.slice("--suite=".length);
  else if (a.startsWith("--files=")) {
    explicitFiles = a
      .slice("--files=".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
}

function listJsFiles(dir: string, suffix = ".test.js"): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => path.join(dir, f));
}

let files: string[] = [];
let runSmokeGateFirst = false;
if (explicitFiles && explicitFiles.length > 0) {
  files = explicitFiles.map((rel) => path.join(root, rel));
} else if (suite === "conformance") {
  files = listJsFiles(path.join(root, "dev", "tests"), ".conformance.test.js");
} else if (suite === "fitness") {
  files = listJsFiles(path.join(root, "dev", "fitness"), ".test.js");
} else if (suite === "smoke" || suite === "integration" || suite === "fuzz" || suite === "regression") {
  files = listJsFiles(path.join(root, "dev", "tests"), `.${suite}.test.js`);
} else {
  const allDevTests = listJsFiles(path.join(root, "dev", "tests"), ".test.js");
  const smokeFiles = allDevTests.filter((f) => f.endsWith(".smoke.test.js"));
  const restDevTests = allDevTests.filter((f) => !f.endsWith(".smoke.test.js"));
  runSmokeGateFirst = smokeFiles.length > 0;
  files = [
    ...restDevTests,
    ...listJsFiles(path.join(root, "dev", "fitness"), ".test.js"),
  ];
}

if (files.length === 0 && !runSmokeGateFirst) {
  console.error(`No compiled test files found for suite="${suite}" under ${root}`);
  process.exit(1);
}

// Fail-fast Smoke gate: when running --suite=all, run Smoke first and abort
// immediately before importing deeper suites if the shipped artifact fails smoke.
if (runSmokeGateFirst) {
  const selfPath = fileURLToPath(import.meta.url);
  const smokeRes = spawnSync(process.execPath, [selfPath, `--root=${root}`, "--suite=smoke"], {
    encoding: "utf8",
  });
  if (smokeRes.stdout) process.stdout.write(smokeRes.stdout);
  if (smokeRes.stderr) process.stderr.write(smokeRes.stderr);
  if (smokeRes.status !== 0) {
    console.error("Smoke gate failed — aborting deeper suites.");
    process.exit(smokeRes.status ?? 1);
  }
}

// Compose all remaining selected test modules into a single Node process so
// node:test runs them without per-file subprocess fork overhead.
for (const file of files) {
  await import(pathToFileURL(file).href);
}
