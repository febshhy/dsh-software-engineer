// AST-based block & scope readability formatter: ensures blank lines separate top-level multi-line declarations and nested function scopes.

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const SCAN_DIRS = [
  "packages/dsh-software-engineer/src",
  "packages/dsh-software-engineer-ui/src",
  "dev/tests",
  "dev/fitness",
  "dev/scripts",
  "packages/dsh-software-engineer-ui/scripts",
];

function collectTsFiles(dir: string): string[] {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (entry.isDirectory() || !entry.name.endsWith(".ts")) {
      continue;
    }
    out.push(path.join(full, entry.name));
  }
  return out.sort();
}

function isTopLevelBlockDecl(stmt: ts.Statement): boolean {
  return (
    ts.isFunctionDeclaration(stmt)
    || ts.isInterfaceDeclaration(stmt)
    || ts.isTypeAliasDeclaration(stmt)
    || ts.isClassDeclaration(stmt)
  );
}

function lineSpan(sf: ts.SourceFile, node: ts.Node): number {
  return (
    sf.getLineAndCharacterOfPosition(node.getEnd()).line
    - sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
    + 1
  );
}

function firstLineWithLeadingComments(sf: ts.SourceFile, src: string, node: ts.Node): number {
  const start = node.getStart(sf);
  const ranges = ts.getLeadingCommentRanges(src, node.getFullStart());
  if (ranges && ranges.length > 0) {
    return sf.getLineAndCharacterOfPosition(ranges[0]!.pos).line;
  }
  return sf.getLineAndCharacterOfPosition(start).line;
}

function formatBlockSpacing(filePath: string): boolean {
  const src = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.ES2023, true);
  const insertBeforeLines = new Set<number>();

  function checkStatementList(stmts: ts.NodeArray<ts.Statement>, isTopLevel: boolean): void {
    for (let i = 1; i < stmts.length; i++) {
      const prev = stmts[i - 1]!;
      const cur = stmts[i]!;
      let needsBlank = false;
      if (isTopLevel) {
        if (ts.isImportDeclaration(prev) && ts.isImportDeclaration(cur)) {
          continue;
        }
        if (ts.isVariableStatement(prev) && ts.isVariableStatement(cur)) {
          continue;
        }
        if (
          (isTopLevelBlockDecl(prev) && lineSpan(sf, prev) >= 3)
          || (isTopLevelBlockDecl(cur) && lineSpan(sf, cur) >= 3)
        ) {
          needsBlank = true;
        }
      } else if (ts.isFunctionDeclaration(prev) || ts.isFunctionDeclaration(cur)) {
        needsBlank = true;
      }
      if (!needsBlank) {
        continue;
      }
      const prevEndLine = sf.getLineAndCharacterOfPosition(prev.getEnd()).line;
      const curStartLine = firstLineWithLeadingComments(sf, src, cur);
      if (curStartLine - prevEndLine < 2) {
        insertBeforeLines.add(curStartLine);
      }
    }
  }

  checkStatementList(sf.statements, true);

  function walk(node: ts.Node): void {
    if (ts.isBlock(node)) {
      checkStatementList(node.statements, false);
    }
    ts.forEachChild(node, walk);
  }

  walk(sf);
  if (insertBeforeLines.size === 0) {
    return false;
  }

  const lines = src.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (insertBeforeLines.has(i) && out.length > 0 && out[out.length - 1]!.trim() !== "") {
      out.push("");
    }
    out.push(lines[i]!);
  }
  const next = out.join("\n");
  if (next === src) {
    return false;
  }
  fs.writeFileSync(filePath, next, "utf8");
  return true;
}

let changed = 0;
for (const file of SCAN_DIRS.flatMap(collectTsFiles)) {
  if (formatBlockSpacing(file)) {
    changed += 1;
  }
}
console.log(`Block/scope formatter checked files (${changed} updated).`);
