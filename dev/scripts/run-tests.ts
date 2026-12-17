import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface TestCaseRecord {
  type: string;
  id: string;
  desc: string;
  status: "PASS" | "FAIL";
  durationMs: number | null;
}

const args = process.argv.slice(2);
let root = path.join(process.cwd(), "dist-test");
let suite = "all";
let explicitFiles: string[] | null = null;
let writeDoc = false;

for (const a of args) {
  if (a.startsWith("--root=")) root = path.resolve(a.slice("--root=".length));
  else if (a.startsWith("--suite=")) suite = a.slice("--suite=".length);
  else if (a === "--write-doc") writeDoc = true;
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

const tapChunks: string[] = [];
if (writeDoc) {
  const origWrite = process.stdout.write.bind(process.stdout);
  const patchedWrite: typeof process.stdout.write = (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    tapChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    if (typeof encodingOrCb === "function") {
      return origWrite(chunk, encodingOrCb);
    }
    return origWrite(chunk, encodingOrCb, cb);
  };
  process.stdout.write = patchedWrite;

  process.on("exit", () => {
    try {
      writeExecutionDoc(tapChunks.join(""));
    } catch (err) {
      console.error("Failed to write dev/tests/EXECUTION.md:", err);
    }
  });
}

function classifyCase(title: string): { type: string; id: string; desc: string } {
  const m = /^(Smoke|Conformance|Integration|Fuzz|Regression|Fitness)\s+([^:]+):\s*(.+)$/.exec(title);
  if (m && m[1] && m[2] && m[3]) {
    return { type: m[1], id: m[2].trim(), desc: m[3].trim() };
  }
  return { type: "Other", id: "-", desc: title };
}

function writeExecutionDoc(tap: string): void {
  const lines = tap.split(/\r?\n/);
  const cases: TestCaseRecord[] = [];
  let totalDurationMs = 0;
  let sawDuration = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = /^(ok|not ok)\s+\d+\s+-\s+(.+)$/.exec(line);
    if (m && m[1] && m[2]) {
      const status: "PASS" | "FAIL" = m[1] === "ok" ? "PASS" : "FAIL";
      const title = m[2].trim();
      let durationMs: number | null = null;
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
        const nextLine = lines[j] ?? "";
        const dm = /^\s*duration_ms:\s*([0-9.]+)/.exec(nextLine);
        if (dm && dm[1]) {
          durationMs = Number(dm[1]);
          break;
        }
        if (nextLine.trim() === "...") break;
      }
      cases.push({ ...classifyCase(title), status, durationMs });
      continue;
    }
    const td = /^#\s*duration_ms\s+([0-9.]+)/.exec(line);
    if (td && td[1]) {
      totalDurationMs += Number(td[1]);
      sawDuration = true;
    }
  }

  const passed = cases.filter((c) => c.status === "PASS").length;
  const failed = cases.length - passed;
  const order = ["Smoke", "Conformance", "Integration", "Regression", "Fuzz", "Fitness", "Other"] as const;
  const byType = new Map<string, TestCaseRecord[]>();
  for (const t of order) byType.set(t, []);
  for (const c of cases) byType.get(c.type)?.push(c);

  const docPath = path.join(process.cwd(), "dev", "tests", "EXECUTION.md");
  let existingMutationBlock =
    "<!-- MUTATION_START -->\n_Run `npm run test:mutate` to populate live AST mutation metrics._\n<!-- MUTATION_END -->";
  if (fs.existsSync(docPath)) {
    const prev = fs.readFileSync(docPath, "utf8");
    const mm = /<!-- MUTATION_START -->[\s\S]*?<!-- MUTATION_END -->/.exec(prev);
    if (mm) existingMutationBlock = mm[0];
  }

  const nowIso = new Date().toISOString();
  const durStr = sawDuration ? `${totalDurationMs.toFixed(1)} ms` : "n/a";

  const out: string[] = [];
  out.push("# Test Execution Report");
  out.push("");
  out.push("> Auto-generated by `dev/scripts/run-tests.ts` & `dev/scripts/mutate.ts` (ISO/IEC/IEEE 29119-3 aligned). Do not hand-edit.");
  out.push("");
  out.push("## Summary");
  out.push("");
  out.push(`- **Status**: **${failed === 0 ? "PASS" : "FAIL"}** (${passed}/${cases.length} passed, ${failed} failed)`);
  out.push(`- **Duration**: ${durStr} (fail-fast smoke gate + composed runner)`);
  out.push(`- **Environment**: Node ${process.version} · ${os.platform()}/${os.arch()} · ${nowIso}`);
  out.push("- **Commands**: `npm test` · `npm run test:smoke` · `npm run test:conformance` · `npm run test:fitness` · `npm run test:mutate`");
  out.push("");
  out.push("| Suite Type | Cases | Passed | Failed | Sum Time |");
  out.push("| :--- | ---: | ---: | ---: | ---: |");
  for (const t of order) {
    const list = byType.get(t);
    if (!list || list.length === 0) continue;
    const p = list.filter((c) => c.status === "PASS").length;
    const f = list.length - p;
    const sumMs = list.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);
    out.push(`| ${t} | ${list.length} | ${p} | ${f} | ${sumMs.toFixed(1)} ms |`);
  }
  out.push("");
  out.push("## AST Mutation Testing");
  out.push("");
  out.push(existingMutationBlock);
  out.push("");
  out.push("## Execution Log");
  out.push("");

  for (const t of order) {
    const list = byType.get(t);
    if (!list || list.length === 0) continue;
    out.push(`### ${t}`);
    out.push("");
    out.push("| ID | Behaviour Verified | Time | Status |");
    out.push("| :--- | :--- | ---: | :--- |");
    for (const c of list) {
      const ms = c.durationMs !== null ? `${c.durationMs.toFixed(1)} ms` : "-";
      out.push(`| \`${c.id}\` | ${c.desc.replace(/\|/g, "\\|")} | ${ms} | **${c.status}** |`);
    }
    out.push("");
  }

  fs.writeFileSync(docPath, `${out.join("\n").trimEnd()}\n`, "utf8");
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
