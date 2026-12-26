import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

// A dependency-free linker for these deliberately import-free browser modules.
// Keep Node-only observer/transport code out of the browser artifact.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleNames = [
  "context",
  "extract",
  "core.types",
  "core.snapshot",
  "core",
  "viewmodel",
  "messages",
  "layout",
  "protocol.syntax",
  "protocol.fsm",
  "protocol.lint",
  "protocol.views",
  "protocol.svg",
  "protocol",
  "context.render",
  "graph",
  "diagrams.insights",
  "diagrams",
  "view.phases.sections",
  "view.phases",
  "view",
  "client",
  "browser.diagrams.nav",
  "browser.diagrams",
  "browser.diagrams.pan",
  "browser.files",
  "browser.rpc",
  "browser",
];
const moduleSet = new Set(moduleNames);
const localImportRe = /^import[\s\S]*?from\s+["']\.\/([^"']+?)(?:\.js)?["'];/gm;

function compactBundleJs(source: string): string {
  let out = "";
  let quote: string | null = null;
  let lineStart = true;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        i += 1;
        out += source[i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      lineStart = false;
      out += ch;
      continue;
    }
    if (lineStart && (ch === " " || ch === "\t")) {
      continue;
    }
    if (ch === "\n") {
      if (!lineStart) {
        out += "\n";
      }
      lineStart = true;
      continue;
    }
    lineStart = false;
    out += ch;
  }
  return out;
}

const modules = await Promise.all(
  moduleNames.map(async (name) => {
    const source = await readFile(path.join(root, `dist/src/${name}.js`), "utf8");
    for (const match of source.matchAll(localImportRe)) {
      const dep = match[1];
      if (!dep || !moduleSet.has(dep)) {
        throw new Error(
          `Client bundle module "${name}" imports missing module "${dep}" — add it to build-client.ts`,
        );
      }
    }
    return compactBundleJs(
      source
        .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, "")
        .replace(/^export\s+\*\s+from\s+["'][^"']+["'];\s*/gm, "")
        .replace(/^export\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];\s*/gm, "")
        .replace(/^export\s+\{[^}]*\};\s*$/gm, "")
        .replace(/^export /gm, ""),
    );
  }),
);
const rawCss = await readFile(path.join(root, "src/view.module.css"), "utf8");
const css = rawCss
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\s+/g, " ")
  .replace(/\s*([{}:;,>~+])\s*/g, "$1")
  .replace(/;}/g, "}")
  .trim();
for (const id of ["dsh-software-engineer", "dsh-software-engineer-ui"] as const) {
  const output = `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory(require){\nconst React = require('react');\nconst PANEL_CSS = ${JSON.stringify(css)};\n${modules.join("\n")}\nreturn { inject: ['slots', 'sidebarRight', 'locale'], apply: applyBrowser };\n}});\n`;
  await writeFile(
    path.join(
      root,
      id === "dsh-software-engineer" ? "dist/client.js" : "dist/client-standalone.js",
    ),
    output,
  );
}
