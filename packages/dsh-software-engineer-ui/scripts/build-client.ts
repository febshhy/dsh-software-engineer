import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

// A dependency-free linker for these deliberately import-free browser modules.
// Keep Node-only observer/transport code out of the browser artifact.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modules = await Promise.all(
  [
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
    "protocol",
    "context.render",
    "graph",
    "diagrams",
    "view.phases",
    "view",
    "client",
    "browser",
  ].map(async (name) => {
    const source = await readFile(path.join(root, `dist/src/${name}.js`), "utf8");
    return source
      .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, "")
      .replace(/^export\s+\*\s+from\s+["'][^"']+["'];\s*/gm, "")
      .replace(/^export\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];\s*/gm, "")
      .replace(/^export\s+\{[^}]*\};\s*$/gm, "")
      .replace(/^export /gm, "");
  })
);
const css = await readFile(path.join(root, "src/view.module.css"), "utf8");
for (const id of ["dsh-software-engineer", "dsh-software-engineer-ui"] as const) {
  const output = `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory(require){\nconst React = require('react');\nconst PANEL_CSS = ${JSON.stringify(css)};\n${modules.join("\n")}\nreturn { inject: ['slots', 'sidebarRight', 'locale'], apply: applyBrowser };\n}});\n`;
  await writeFile(
    path.join(root, id === "dsh-software-engineer" ? "dist/client.js" : "dist/client-standalone.js"),
    output
  );
}
