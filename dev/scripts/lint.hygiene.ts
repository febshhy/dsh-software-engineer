import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type ReportFn = (rel: string, line: number, col: number, rule: string, msg: string) => void;

export function runRepoHygieneChecks(root: string, report: ReportFn): void {
  // CSS compliance checks for packages/dsh-software-engineer-ui/src/view.module.css
  const cssRel = "packages/dsh-software-engineer-ui/src/view.module.css";
  const cssPath = path.join(root, cssRel);
  if (fs.existsSync(cssPath)) {
    const css = fs.readFileSync(cssPath, "utf8");
    const lines = css.split("\n");
    lines.forEach((line, idx) => {
      const stripped = line.replace(/\/\*.*?\*\//g, "");
      if (/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|:\s*(?:white|black)\b/i.test(stripped)) {
        report(cssRel, idx + 1, 1, "no-literal-colors", `Literal color forbidden in view.module.css: ${line.trim()}`);
      }
    });
    for (const required of [
      "@container",
      "@media (pointer: coarse)",
      "@media (prefers-reduced-motion: reduce)",
      "@media (forced-colors: active)",
    ]) {
      if (!css.includes(required)) {
        report(cssRel, 1, 1, "require-a11y-css-guards", `Missing required DSH/WCAG CSS guard: ${required}`);
      }
    }
  }

  // Ensure cross-package protocol syntax mirror stays byte-identical (no symlinks)
  const coreProtoPath = path.join(root, "packages/dsh-software-engineer/src/core.protocol.ts");
  const uiProtoPath = path.join(root, "packages/dsh-software-engineer-ui/src/protocol.syntax.ts");
  if (fs.existsSync(coreProtoPath) && fs.existsSync(uiProtoPath)) {
    const uiStat = fs.lstatSync(uiProtoPath);
    if (uiStat.isSymbolicLink()) {
      report(
        "packages/dsh-software-engineer-ui/src/protocol.syntax.ts",
        1,
        1,
        "no-tracked-symlink",
        "Cross-package symlinks break Windows checkouts; keep a synced regular file instead."
      );
    } else if (fs.readFileSync(coreProtoPath, "utf8") !== fs.readFileSync(uiProtoPath, "utf8")) {
      report(
        "packages/dsh-software-engineer-ui/src/protocol.syntax.ts",
        1,
        1,
        "protocol-syntax-sync",
        "protocol.syntax.ts drifted from packages/dsh-software-engineer/src/core.protocol.ts; sync both files."
      );
    }
  }

  // Ban .mjs/.cjs everywhere (including dist/), ban .js outside build outputs, and ban source symlinks
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir || !fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, "/");
      const inDist =
        rel === "dist" ||
        rel === "dist-test" ||
        rel.startsWith("dist/") ||
        rel.startsWith("dist-test/") ||
        rel.includes("/dist/");
      if (entry.isSymbolicLink() && !inDist) {
        report(rel, 1, 1, "no-tracked-symlink", "Tracked source symlinks are forbidden for cross-platform safety.");
      } else if (entry.isDirectory()) {
        if (!inDist && rel.startsWith("packages/") && (entry.name === "tests" || entry.name === "__tests__")) {
          report(rel, 1, 1, "no-tests-in-packages", "Tests are forbidden under packages/; keep all tests in dev/.");
        }
        stack.push(full);
      } else if (!inDist && rel.startsWith("packages/") && /\.(?:test|spec)\.[a-z]+$/i.test(entry.name)) {
        report(rel, 1, 1, "no-tests-in-packages", "Test files are forbidden under packages/; keep all tests in dev/.");
      } else if (
        !inDist &&
        rel.startsWith("dev/tests/") &&
        /\.test\.ts$/.test(entry.name) &&
        !/\.(?:smoke|integration|fuzz|conformance)\.test\.ts$/.test(entry.name)
      ) {
        report(
          rel,
          1,
          1,
          "no-unit-tests",
          "Standalone unit test files are forbidden; use smoke, integration, fuzz, conformance, or fitness suites in dev/."
        );
      } else if (
        !inDist &&
        (rel.startsWith("dev/tests/") || rel.startsWith("dev/fitness/")) &&
        entry.name.endsWith(".ts")
      ) {
        const src = fs.readFileSync(full, "utf8");
        if (/\b(?:mock\.(?:method|fn|module)|jest\.mock|vi\.mock|sinon\.)/.test(src)) {
          report(
            rel,
            1,
            1,
            "no-mock-ceremony",
            "Internal mocking frameworks are forbidden in dev/ tests; test deep-module public boundaries or real seams."
          );
        }
      } else if (
        !inDist &&
        !rel.startsWith(".wave/") &&
        (rel.startsWith("packages/") || rel.startsWith("adr/")) &&
        entry.name.endsWith(".md")
      ) {
        const md = fs.readFileSync(full, "utf8");
        if (/^[ \t]*```mermaid\b/im.test(md)) {
          report(
            rel,
            1,
            1,
            "no-mermaid-in-docs",
            "Mermaid fences are forbidden in prompts, skills, and ADRs; use plain-text message-protocol."
          );
        }
      } else if (/\.(?:mjs|cjs)$/.test(entry.name)) {
        report(rel, 1, 1, "no-mjs-cjs", ".mjs and .cjs files are strictly banned; use .ts.");
      } else if (!inDist && entry.name.endsWith(".js")) {
        report(rel, 1, 1, "ts-first-class", "Use .ts instead of .js for workspace source, scripts, and tests.");
      }
    }
  }

  // Ban any git-tracked build outputs (dist/, dist-test/, packages/*/dist/)
  try {
    const tracked = execFileSync("git", ["ls-files", "--", "dist", "dist-test", "packages/*/dist"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    if (tracked) {
      for (const file of tracked.split(/\r?\n/).filter(Boolean)) {
        report(file, 1, 1, "no-tracked-dist", "Build artifacts (dist/, dist-test/) must never be committed to git.");
      }
    }
  } catch {
    // Ignore when running outside a git worktree (e.g. extracted tarball)
  }
}
