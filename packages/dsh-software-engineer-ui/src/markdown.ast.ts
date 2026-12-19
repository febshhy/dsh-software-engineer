// Pure zero-dependency Markdown Lexer -> Parser -> AST (Zero DOM, Zero I/O, Zero Async).

export type MdToken =
  | { readonly kind: "heading"; readonly level: number; readonly text: string; readonly line: number }
  | { readonly kind: "fence"; readonly marker: string; readonly lang: string; readonly line: number }
  | { readonly kind: "tableRow"; readonly cells: readonly string[]; readonly separator: boolean; readonly line: number }
  | { readonly kind: "bullet"; readonly text: string; readonly ordered: boolean; readonly line: number }
  | { readonly kind: "blank"; readonly line: number }
  | { readonly kind: "text"; readonly text: string; readonly line: number };

export interface MdHeadingNode {
  readonly kind: "heading";
  readonly level: number;
  readonly text: string;
  readonly line: number;
}

export interface MdCodeFenceNode {
  readonly kind: "codeFence";
  readonly lang: string;
  readonly body: string;
  readonly line: number;
  readonly heading?: string;
  readonly leadingLine?: string;
}

export interface MdTableNode {
  readonly kind: "table";
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly line: number;
}

export interface MdListNode {
  readonly kind: "list";
  readonly items: readonly string[];
  readonly line: number;
}

export interface MdParagraphNode {
  readonly kind: "paragraph";
  readonly lines: readonly string[];
  readonly line: number;
}

export type MdBlockNode = MdHeadingNode | MdCodeFenceNode | MdTableNode | MdListNode | MdParagraphNode;

export interface MdSectionNode {
  readonly heading: MdHeadingNode;
  readonly blocks: readonly MdBlockNode[];
}

export interface MdDocumentAst {
  readonly blocks: readonly MdBlockNode[];
  readonly sections: readonly MdSectionNode[];
}

function splitTableCells(line: string): string[] {
  return line.slice(1, -1).split("|").map((c) => c.trim().replace(/`/g, ""));
}

/** Lex markdown source into line-level tokens with fence tracking (fenced lines stay raw text). */
export function lexMarkdown(source: string): readonly MdToken[] {
  const tokens: MdToken[] = [];
  const lines = source.split(/\r?\n/);
  let openFence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const line = i + 1;

    const fenceMatch = /^(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+-]*)[ \t]*$/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!openFence) {
        openFence = marker;
        tokens.push({ kind: "fence", marker: fenceMatch[1]!, lang: fenceMatch[2]!.toLowerCase(), line });
        continue;
      }
      if (marker === openFence && !fenceMatch[2]) {
        openFence = null;
        tokens.push({ kind: "fence", marker: fenceMatch[1]!, lang: "", line });
        continue;
      }
    }

    if (openFence) {
      tokens.push({ kind: "text", text: raw, line });
      continue;
    }

    if (!trimmed) {
      tokens.push({ kind: "blank", line });
      continue;
    }

    const headMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headMatch) {
      tokens.push({ kind: "heading", level: headMatch[1]!.length, text: headMatch[2]!.trim(), line });
      continue;
    }

    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 3) {
      const cells = splitTableCells(trimmed);
      const separator = cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
      tokens.push({ kind: "tableRow", cells, separator, line });
      continue;
    }

    const bulletMatch = /^\s*(?:([-*+])|(\d+[.)]))\s+(.+)$/.exec(raw);
    if (bulletMatch) {
      tokens.push({ kind: "bullet", ordered: Boolean(bulletMatch[2]), text: bulletMatch[3]!.trim(), line });
      continue;
    }

    tokens.push({ kind: "text", text: raw, line });
  }
  return tokens;
}

/** Parse markdown token stream into a structured AST of blocks and heading-scoped sections. */
export function parseMarkdownAst(source: string): MdDocumentAst {
  const tokens = lexMarkdown(source);
  const blocks: MdBlockNode[] = [];
  let lastHeading: string | undefined;
  let lastNonBlankText: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "blank") continue;

    if (tok.kind === "heading") {
      lastHeading = tok.text.replace(/[*`]/g, "").slice(0, 64);
      lastNonBlankText = undefined;
      blocks.push({ kind: "heading", level: tok.level, text: tok.text, line: tok.line });
      continue;
    }

    if (tok.kind === "fence") {
      const bodyLines: string[] = [];
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.kind !== "fence") {
        const inner = tokens[j]!;
        if (inner.kind === "text") bodyLines.push(inner.text);
        j += 1;
      }
      blocks.push({
        kind: "codeFence",
        lang: tok.lang,
        body: bodyLines.join("\n").trim(),
        line: tok.line,
        ...(lastHeading ? { heading: lastHeading } : {}),
        ...(lastNonBlankText ? { leadingLine: lastNonBlankText } : {}),
      });
      i = j;
      lastNonBlankText = undefined;
      continue;
    }

    if (tok.kind === "tableRow") {
      const next = tokens[i + 1];
      if (next?.kind === "tableRow" && next.separator) {
        const headers = tok.cells;
        const rows: (readonly string[])[] = [];
        let j = i + 2;
        while (j < tokens.length && tokens[j]!.kind === "tableRow") {
          const rowTok = tokens[j] as Extract<MdToken, { kind: "tableRow" }>;
          if (!rowTok.separator) rows.push(rowTok.cells);
          j += 1;
        }
        blocks.push({ kind: "table", headers, rows, line: tok.line });
        i = j - 1;
        lastNonBlankText = undefined;
        continue;
      }
    }

    if (tok.kind === "bullet") {
      const items: string[] = [tok.text];
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.kind === "bullet") {
        items.push((tokens[j] as Extract<MdToken, { kind: "bullet" }>).text);
        j += 1;
      }
      blocks.push({ kind: "list", items, line: tok.line });
      i = j - 1;
      lastNonBlankText = undefined;
      continue;
    }

    if (tok.kind === "text") {
      const lines: string[] = [tok.text];
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.kind === "text") {
        lines.push((tokens[j] as Extract<MdToken, { kind: "text" }>).text);
        j += 1;
      }
      lastNonBlankText = lines.at(-1)?.trim();
      blocks.push({ kind: "paragraph", lines, line: tok.line });
      i = j - 1;
    }
  }

  // Group blocks under heading-scoped sections (respecting heading depth hierarchy).
  const sections: MdSectionNode[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    if (blk.kind !== "heading") continue;
    const secBlocks: MdBlockNode[] = [];
    for (let j = i + 1; j < blocks.length; j++) {
      const next = blocks[j]!;
      if (next.kind === "heading" && next.level <= blk.level) break;
      secBlocks.push(next);
    }
    sections.push({ heading: blk, blocks: secBlocks });
  }

  return { blocks, sections };
}

export function findMdSection(ast: MdDocumentAst, headingRe: RegExp): MdSectionNode | undefined {
  return ast.sections.find((s) => headingRe.test(s.heading.text));
}

export function sectionTables(section: MdSectionNode | undefined, maxRows = 32): readonly (readonly string[])[] {
  if (!section) return [];
  const rows: (readonly string[])[] = [];
  for (const blk of section.blocks) {
    if (blk.kind !== "table") continue;
    for (const row of blk.rows) {
      rows.push(row);
      if (rows.length >= maxRows) return rows;
    }
  }
  return rows;
}

export function sectionBullets(section: MdSectionNode | undefined, maxItems = 16, maxLen = 160): string[] {
  if (!section) return [];
  const out: string[] = [];
  for (const blk of section.blocks) {
    if (blk.kind !== "list") continue;
    for (const item of blk.items) {
      const cleaned = item.replace(/[*`]/g, "").trim();
      if (!cleaned || /^none\.?$/i.test(cleaned)) continue;
      out.push(cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned);
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

export function sectionPlainText(section: MdSectionNode | undefined): string {
  if (!section) return "";
  const lines: string[] = [];
  for (const blk of section.blocks) {
    if (blk.kind === "paragraph") lines.push(...blk.lines);
    else if (blk.kind === "list") lines.push(...blk.items);
    else if (blk.kind === "table") lines.push(...blk.rows.map((r) => r.join(" | ")));
  }
  return lines.join("\n").trim();
}
