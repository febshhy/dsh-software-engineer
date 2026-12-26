import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NAMED_SUITES = new Set([
  "unit",
  "conformance",
  "integration",
  "smoke",
  "fuzz",
  "pbt",
  "mbt",
  "golden",
  "regression",
]);

const args = process.argv.slice(2);
let root = path.join(process.cwd(), "dist-test");
let suite = "all";
let explicitFiles: string[] | null = null;

for (const a of args) {
  const eqIdx = a.indexOf("=");
  const flag = eqIdx > 0 ? a.slice(0, eqIdx) : a;
  const val = eqIdx > 0 ? a.slice(eqIdx + 1) : "";
  switch (flag) {
    case "--root":
      root = path.resolve(val);
      break;
    case "--suite":
      suite = val;
      break;
    case "--files":
      explicitFiles = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      break;
  }
}

function listJsFiles(dir: string, suffix = ".test.js"): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => path.join(dir, f));
}

function resolveTestRunPlan(): { readonly files: string[]; readonly runSmokeGateFirst: boolean } {
  if (explicitFiles && explicitFiles.length > 0) {
    return { files: explicitFiles.map((rel) => path.join(root, rel)), runSmokeGateFirst: false };
  }
  if (suite === "fitness") {
    return {
      files: listJsFiles(path.join(root, "dev", "fitness"), ".test.js"),
      runSmokeGateFirst: false,
    };
  }
  if (NAMED_SUITES.has(suite)) {
    return {
      files: listJsFiles(path.join(root, "dev", "tests"), `.${suite}.test.js`),
      runSmokeGateFirst: false,
    };
  }
  const allDevTests = listJsFiles(path.join(root, "dev", "tests"), ".test.js");
  const smokeFiles = allDevTests.filter((f) => f.endsWith(".smoke.test.js"));
  const restDevTests = allDevTests.filter((f) => !f.endsWith(".smoke.test.js"));
  return {
    files: [...restDevTests, ...listJsFiles(path.join(root, "dev", "fitness"), ".test.js")],
    runSmokeGateFirst: smokeFiles.length > 0,
  };
}

const { files, runSmokeGateFirst } = resolveTestRunPlan();

if (files.length === 0 && !runSmokeGateFirst) {
  console.error(`No compiled test files found for suite="${suite}" under ${root}`);
  process.exit(1);
}

if (runSmokeGateFirst) {
  const selfPath = fileURLToPath(import.meta.url);
  const smokeRes = spawnSync(process.execPath, [selfPath, `--root=${root}`, "--suite=smoke"], {
    encoding: "utf8",
  });
  if (smokeRes.stdout) {
    process.stdout.write(smokeRes.stdout);
  }
  if (smokeRes.stderr) {
    process.stderr.write(smokeRes.stderr);
  }
  if (smokeRes.status !== 0) {
    console.error("Smoke gate failed — aborting deeper suites.");
    process.exit(smokeRes.status ?? 1);
  }
}

for (const file of files) {
  await import(pathToFileURL(file).href);
}
