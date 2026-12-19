import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { importSpecifiers } from "../../packages/dsh-software-engineer/src/host.imports.js";
import { verifyCoreImportBoundary } from "../../packages/dsh-software-engineer/src/host.trace.js";

const declarations = `
  // import "node:fs";
  /* import x from 'node:net' */
  const example = 'import "node:http"';
  const pattern = /import "node:tls"/;
  const doc = \`require('node:os')\`;
  import "node:fs"; import x from "./pure";
  import type { A, B as C } from './types';
  import d, * as ns from './mixed';
  import { x as y } /* note */ from "./shell";
`;

test("Core import policy ignores examples but checks every statement in order", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-imports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = (source: string) => {
    fs.writeFileSync(path.join(dir, "core.ts"), source);
    return verifyCoreImportBoundary(dir, ["core.ts", "."]);
  };
  assert.ok(check(`// import "node:fs";\nconst example = 'require("fs")';`).ok);
  const bad = check(declarations);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error, "CORE_BOUNDARY_VIOLATION:core.ts:node:fs");
  assert.deepEqual([...importSpecifiers("js", declarations)], ["node:fs", "./pure", "./types", "./mixed", "./shell"]);
});

test("Repeated checks use current bytes even with unchanged size and mtime", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "core.ts");
  const check = (name: string) => {
    fs.writeFileSync(file, `import "${name}";`);
    fs.utimesSync(file, 1700000000, 1700000000);
    return verifyCoreImportBoundary(dir, ["core.ts"]);
  };
  assert.ok(check("ok").ok);
  assert.ok(check("ok").ok);
  const violation = check("os");
  assert.equal(violation.ok, false);
  if (!violation.ok) assert.equal(violation.error, "CORE_BOUNDARY_VIOLATION:core.ts:os");
  assert.ok(check("ok").ok);
});

test("Identical bytes are checked against each language's own import policy", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-lang-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["core.ts", "core.go"]) fs.writeFileSync(path.join(dir, name), 'import "io/fs";');
  assert.ok(verifyCoreImportBoundary(dir, ["core.ts"]).ok);
  const violation = verifyCoreImportBoundary(dir, ["core.go"]);
  assert.equal(violation.ok, false);
  if (!violation.ok) assert.equal(violation.error, "CORE_BOUNDARY_VIOLATION:core.go:io/fs");
});

test("Static specifiers include re-exports, calls and template expressions", () => {
  const source = `export * as h from './host'; export {a} from './store';
    const a = import(/* note */ 'node:fs', { with: {} });
    const b = \`value: \${require("node:\\x6es")}\`;
    const c = require(\`node:net\`);`;
  assert.deepEqual([...importSpecifiers("js", source)], ["./host", "./store", "node:fs", "node:ns", "node:net"]);
});

test("Language-specific imports preserve aliases, groups and source order", () => {
  assert.deepEqual([...importSpecifiers("go", 'import (alias "os"; /* "net" */ _ `io/fs`)')], ["os", "io/fs"]);
  assert.deepEqual(
    [...importSpecifiers("rs", "/* use std::fs; */ pub use std::{fmt, net::TcpStream as T};")],
    ["std::fmt", "std::net::TcpStream"]
  );
  assert.deepEqual(
    [...importSpecifiers("py", '"""\nimport os\n"""\nimport a as b, socket\nfrom .host import x')],
    ["a", "socket", ".host"]
  );
});

test("Tree-sitter agrees on TypeScript import declaration sources", (t) => {
  const rule = `id: imports
language: TypeScript
rule:
  kind: string
  inside:
    kind: import_statement
    field: source
severity: info`;
  const result = spawnSync("ast-grep", ["scan", "--inline-rules", rule, "--stdin", "--json=compact"], {
    input: declarations,
    encoding: "utf8",
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") return t.skip("TOOL_MISSING:ast-grep");
  assert.equal(result.status, 0, result.stderr);
  const nodes: { text: string }[] = JSON.parse(result.stdout);
  assert.deepEqual(
    [...importSpecifiers("js", declarations)],
    nodes.map((node) => node.text.slice(1, -1))
  );
});
