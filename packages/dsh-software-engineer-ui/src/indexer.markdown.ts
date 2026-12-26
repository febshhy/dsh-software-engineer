// Host-side CommonMark/GFM deliverable extractor powered by `marked` (0 transitive deps).

import { Lexer, type Token, type Tokens } from "marked";
import type { UiProtocolBlock } from "./core.js";
import type {
  UiArchitectureDigest,
  UiArchitectureModule,
  UiOverviewDigest,
  UiResearchSummary,
  UiReviewDigest,
  UiSurfaceDigest,
} from "./extract.js";
import { stripBlankEdgeLines } from "./protocol.syntax.js";

const MAX_PROTOCOL_BLOCKS = 32;
const MAX_PROTOCOL_BLOCK_CHARS = 32_768;

export interface MarkedSection {
  readonly heading: string;
  readonly depth: number;
  readonly tokens: readonly Token[];
}

function cleanText(raw: string, maxLen?: number): string {
  const cleaned = raw.replace(/[*`]/g, "").trim();
  if (maxLen !== undefined && cleaned.length > maxLen) {
    return `${cleaned.slice(0, maxLen - 3)}...`;
  }
  return cleaned;
}

function str(v: string | undefined, max = 160): string | undefined {
  if (!v) {
    return undefined;
  }
  const t = v.trim();
  if (!t) {
    return undefined;
  }
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function splitChips(cell: string | undefined, max = 8): string[] {
  if (!cell || /^[-—none]+$/i.test(cell.trim())) {
    return [];
  }
  return cell
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^none$/i.test(s))
    .slice(0, max);
}

/** Lex markdown via `marked` (GFM enabled) and group tokens into heading-scoped sections. */
export function lexMarkedSections(source: string): {
  readonly tokens: readonly Token[];
  readonly sections: readonly MarkedSection[];
} {
  const tokens = Lexer.lex(source, { gfm: true, breaks: false });
  const sections: MarkedSection[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type !== "heading") {
      continue;
    }
    const h = tok as Tokens.Heading;
    const body: Token[] = [];
    for (let j = i + 1; j < tokens.length; j++) {
      const next = tokens[j]!;
      if (next.type === "heading" && (next as Tokens.Heading).depth <= h.depth) {
        break;
      }
      body.push(next);
    }
    sections.push({ heading: h.text.trim(), depth: h.depth, tokens: body });
  }
  return { tokens, sections };
}

function findSection(sections: readonly MarkedSection[], re: RegExp): MarkedSection | undefined {
  return sections.find((s) => re.test(s.heading));
}

function tableRowsFromTokens(tokens: readonly Token[], maxRows = 32): string[][] {
  const rows: string[][] = [];
  for (const tok of tokens) {
    if (tok.type !== "table") {
      continue;
    }
    const tbl = tok as Tokens.Table;
    for (const row of tbl.rows) {
      rows.push(row.map((cell) => cleanText(cell.text)));
      if (rows.length >= maxRows) {
        return rows;
      }
    }
  }
  return rows;
}

function bulletsFromTokens(tokens: readonly Token[], maxItems = 16, maxLen = 160): string[] {
  const out: string[] = [];
  for (const tok of tokens) {
    if (tok.type !== "list") {
      continue;
    }
    const list = tok as Tokens.List;
    for (const item of list.items) {
      const cleaned = cleanText(item.text.split(/\r?\n/)[0] ?? "");
      if (!cleaned || /^none\.?$/i.test(cleaned)) {
        continue;
      }
      out.push(cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned);
      if (out.length >= maxItems) {
        return out;
      }
    }
  }
  return out;
}

export interface TextExtractor<T> {
  readonly extract: (item: T, lines: string[]) => void;
}

function collectText<T>(items: readonly T[], extractor: TextExtractor<T>): string {
  const lines: string[] = [];
  for (const item of items) {
    extractor.extract(item, lines);
  }
  return lines.join("\n").trim();
}

const TOKEN_TEXT_HANDLERS: Readonly<Record<string, (tok: Token, lines: string[]) => void>> = {
  paragraph: (tok, lines) => lines.push((tok as Tokens.Paragraph).text),
  text: (tok, lines) => lines.push((tok as Tokens.Paragraph).text),
  list: (tok, lines) => {
    for (const item of (tok as Tokens.List).items) {
      lines.push(item.text);
    }
  },
  table: (tok, lines) => {
    for (const row of (tok as Tokens.Table).rows) {
      lines.push(row.map((c) => c.text).join(" | "));
    }
  },
};

const MARKED_TOKEN_TEXT_EXTRACTOR: TextExtractor<Token> = {
  extract: (tok, lines) => {
    const handler = Object.hasOwn(TOKEN_TEXT_HANDLERS, tok.type)
      ? TOKEN_TEXT_HANDLERS[tok.type]
      : undefined;
    handler?.(tok, lines);
  },
};

function plainTextFromTokens(tokens: readonly Token[]): string {
  return collectText(tokens, MARKED_TOKEN_TEXT_EXTRACTOR);
}

export function extractProtocolBlocksFromMarkdown(
  sourcePath: string,
  label: string,
  content: string,
): UiProtocolBlock[] {
  const blocks: UiProtocolBlock[] = [];
  const tokens = Lexer.lex(content, { gfm: true, breaks: false });
  interface ProtocolScanState {
    lastHeading: string | undefined;
    lastLead: string | undefined;
    idx: number;
    readonly labelCounts: Map<string, number>;
  }
  const scan: ProtocolScanState = {
    lastHeading: undefined,
    lastLead: undefined,
    idx: 0,
    labelCounts: new Map(),
  };
  const tokenHandlers: Readonly<Record<string, (tok: Token) => void>> = {
    space: () => {},
    heading: function onHeading(tok) {
      scan.lastHeading = cleanText((tok as Tokens.Heading).text, 64);
      scan.lastLead = undefined;
    },
    paragraph: function onParagraph(tok) {
      const lines = (tok as Tokens.Paragraph).text.trim().split(/\r?\n/);
      scan.lastLead = lines.at(-1)?.trim();
    },
    text: function onText(tok) {
      const lines = (tok as Tokens.Paragraph).text.trim().split(/\r?\n/);
      scan.lastLead = lines.at(-1)?.trim();
    },
    code: function onCode(tok) {
      const code = tok as Tokens.Code;
      const lang = (code.lang ?? "").trim().toLowerCase();
      if (lang && lang !== "text" && lang !== "txt" && lang !== "protocol") {
        scan.lastLead = undefined;
        return;
      }
      const body = stripBlankEdgeLines(code.text);
      if (!body.trim() || body.length > MAX_PROTOCOL_BLOCK_CHARS) {
        scan.lastLead = undefined;
        return;
      }
      if (!/\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(body) || !/(?:->|→)/.test(body)) {
        scan.lastLead = undefined;
        return;
      }
      scan.idx += 1;
      const modeMatch = scan.lastLead?.match(/^(?:\*\*)?(Production|Tests)(?:\*\*)?\s*:?$/i);
      const mode = modeMatch?.[1] ? ` (${modeMatch[1]})` : "";
      let baseLabel = `${label}${mode} #${scan.idx}`;
      if (scan.lastHeading) {
        baseLabel = `${label} · ${scan.lastHeading}${mode}`;
      } else if (scan.idx === 1) {
        baseLabel = `${label}${mode}`;
      }
      const seenCount = (scan.labelCounts.get(baseLabel) ?? 0) + 1;
      scan.labelCounts.set(baseLabel, seenCount);
      const blockLabel = seenCount > 1 ? `${baseLabel} #${seenCount}` : baseLabel;
      blocks.push({ sourcePath, label: blockLabel, text: body });
      scan.lastLead = undefined;
    },
  };

  for (const tok of tokens) {
    const handler = Object.hasOwn(tokenHandlers, tok.type) ? tokenHandlers[tok.type] : undefined;
    if (handler) {
      handler(tok);
      if (blocks.length >= MAX_PROTOCOL_BLOCKS) {
        break;
      }
    } else {
      scan.lastLead = undefined;
    }
  }
  return blocks;
}

export function parseResearchDocs(docs: {
  readonly explore: readonly string[];
  readonly reviews: readonly string[];
  readonly refIndex?: string;
  readonly threads: readonly { readonly slug: string; readonly text: string }[];
}): UiResearchSummary | undefined {
  let knownCount = 0;
  let unknownCount = 0;
  let contestedCount = 0;
  for (const text of docs.explore) {
    knownCount += (text.match(/\bKNOWN\b/g) ?? []).length;
    unknownCount += (text.match(/\bUNKNOWN\b/g) ?? []).length;
    contestedCount += (text.match(/\bCONTESTED\b/g) ?? []).length;
  }
  let verifiedClaims = 0;
  let disputedClaims = 0;
  let coverageGaps = 0;
  for (const text of docs.reviews) {
    const { sections } = lexMarkedSections(text);
    const claims = tableRowsFromTokens(findSection(sections, /Claim Inventory/i)?.tokens ?? []);
    for (const row of claims) {
      const st = row[1] ?? "";
      if (/\bVERIFIED\b/i.test(st)) {
        verifiedClaims += 1;
      } else if (/\bDISPUTED\b/i.test(st)) {
        disputedClaims += 1;
      }
    }
    coverageGaps += tableRowsFromTokens(
      findSection(sections, /Coverage Gaps/i)?.tokens ?? [],
    ).length;
  }
  let refCounts: { readonly repo: number; readonly ref: number; readonly doc: number } | undefined;
  if (docs.refIndex) {
    const { tokens } = lexMarkedSections(docs.refIndex);
    const rows = tableRowsFromTokens(tokens, 128);
    const counts: Record<"repo" | "ref" | "doc", number> = { repo: 0, ref: 0, doc: 0 };
    for (const row of rows) {
      const kind = (row[1] ?? "").toLowerCase();
      if (Object.hasOwn(counts, kind)) {
        counts[kind as "repo" | "ref" | "doc"] += 1;
      }
    }
    if (counts.repo + counts.ref + counts.doc > 0) {
      refCounts = counts;
    }
  }
  const threads = docs.threads.slice(0, 12).map(({ slug, text }) => {
    const { sections } = lexMarkedSections(text);
    const synopsis = str(
      plainTextFromTokens(findSection(sections, /^Synopsis$/i)?.tokens ?? []).split(/\r?\n/)[0],
      160,
    );
    const gapCount = bulletsFromTokens(
      findSection(sections, /^Known Gaps$/i)?.tokens ?? [],
      32,
    ).length;
    const questionCount = bulletsFromTokens(
      findSection(sections, /^Open Questions$/i)?.tokens ?? [],
      32,
    ).length;
    return { slug, ...(synopsis ? { synopsis } : {}), gapCount, questionCount };
  });
  const hasAny =
    knownCount + unknownCount + contestedCount + verifiedClaims + disputedClaims + coverageGaps > 0
    || Boolean(refCounts)
    || threads.length > 0;
  if (!hasAny) {
    return undefined;
  }
  return {
    knownCount,
    unknownCount,
    contestedCount,
    verifiedClaims,
    disputedClaims,
    coverageGaps,
    ...(refCounts ? { refCounts } : {}),
    threads,
  };
}

export function parseOverviewMarkdown(text: string): UiOverviewDigest | undefined {
  const { sections } = lexMarkedSections(text);
  const modRows = tableRowsFromTokens(
    findSection(sections, /Module\s*\/\s*Crate Plan/i)?.tokens ?? [],
    24,
  );
  const modules = modRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 64),
      action: /modify/i.test(r[1] ?? "") ? "modify" : "create",
      ...(r[2] ? { summary: r[2].slice(0, 120) } : {}),
    }));
  const frRows = tableRowsFromTokens(
    findSection(sections, /Functional Requirements/i)?.tokens ?? [],
    48,
  );
  const frs = frRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      id: r[0]!.slice(0, 32),
      statement: (r[1] ?? "").slice(0, 140),
      status: (/gap/i.test(r[3] ?? "") ? "gap" : "addressed") as "addressed" | "gap",
    }));
  const invTokens = findSection(sections, /^Invariants$/i)?.tokens ?? [];
  const invSec = plainTextFromTokens(invTokens);
  const fvMatch = /FV_REQUIRED\s*[:=]\s*\[([^\]]*)\]/i.exec(invSec);
  const fvSet = new Set(
    (fvMatch?.[1] ?? "")
      .split(",")
      .map((s) => s.trim().replace(/^["'`]|["'`]$/g, ""))
      .filter(Boolean),
  );
  const invariants: {
    readonly name: string;
    readonly derivation?: string;
    readonly sec?: boolean;
    readonly fvRequired?: boolean;
  }[] = [];
  for (const item of bulletsFromTokens(invTokens, 16, 180)) {
    const m = /^([A-Za-z0-9_.-]+)\s*[:—–-]\s*(.+)$/.exec(item);
    const name = m ? m[1]! : item.split(/\s+/)[0]!;
    if (
      !name
      || /^(?:COVERAGE|DUPLICATION|DERIVATION|VERIFIABILITY|SECURITY|FV_REQUIRED)$/i.test(name)
    ) {
      continue;
    }
    const sec = /\bSEC\b/.test(item);
    const deriv = /\b(shape|message-protocol|error|dependency|boundary|resource)\b/i
      .exec(item)?.[1]
      ?.toLowerCase();
    invariants.push({
      name: name.slice(0, 64),
      ...(deriv ? { derivation: deriv } : {}),
      ...(sec ? { sec: true } : {}),
      ...(fvSet.has(name) ? { fvRequired: true } : {}),
    });
  }
  if (!modules.length && !frs.length && !invariants.length) {
    return undefined;
  }
  return { modules, frs, invariants };
}

export function parseArchitectureMarkdown(text: string): UiArchitectureDigest | undefined {
  const { sections } = lexMarkedSections(text);
  const modRows = tableRowsFromTokens(
    findSection(sections, /Crate\s*\/\s*Module Implementation Plan/i)?.tokens ?? [],
    24,
  );
  const modules: UiArchitectureModule[] = modRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 64),
      action: /modify/i.test(r[1] ?? "") ? "modify" : "create",
      types: splitChips(r[2], 6),
      errors: splitChips(r[4], 6),
      ports: splitChips(r[5], 6),
    }));
  const errSec = plainTextFromTokens(findSection(sections, /Error Topology/i)?.tokens ?? []);
  const errorBuckets = { ParseError: 0, DomainError: 0, InfraError: 0, Defect: 0 };
  for (const m of errSec.matchAll(/\b(ParseError|DomainError|InfraError|Defect)\b/g)) {
    const bucket = m[1] as keyof typeof errorBuckets;
    errorBuckets[bucket] += 1;
  }
  const surfRows = tableRowsFromTokens(
    findSection(sections, /Surface Inventory/i)?.tokens ?? [],
    16,
  );
  const surfaces = surfRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 48),
      type: (r[1] ?? "derived").slice(0, 24),
      ...(r[2] ? { consumer: r[2].slice(0, 48) } : {}),
    }));
  const securityFindings = bulletsFromTokens(
    findSection(sections, /Security Findings/i)?.tokens ?? [],
    12,
    140,
  );
  const hasErr =
    errorBuckets.ParseError
      + errorBuckets.DomainError
      + errorBuckets.InfraError
      + errorBuckets.Defect
    > 0;
  if (!modules.length && !hasErr && !surfaces.length && !securityFindings.length) {
    return undefined;
  }
  return { modules, errorBuckets, surfaces, securityFindings };
}

export function parseSurfaceMarkdown(file: string, text: string): UiSurfaceDigest | undefined {
  const { sections } = lexMarkedSections(text);
  const typeMatch = /^\d+[-_]([a-z0-9]+)[-_]surface\.md$/i.exec(file);
  const type = typeMatch?.[1] ?? "surface";
  const job = str(
    plainTextFromTokens(findSection(sections, /^Job$/i)?.tokens ?? []).split(/\r?\n/)[0],
    140,
  );
  const surfaces = bulletsFromTokens(findSection(sections, /^Surfaces$/i)?.tokens ?? [], 12, 80);
  const voidSec = plainTextFromTokens(findSection(sections, /^Void States$/i)?.tokens ?? []);
  const voidStates = {
    loading: /\bloading\b/i.test(voidSec),
    empty: /\bempty\b/i.test(voidSec),
    error: /\berror\b/i.test(voidSec),
    denied: /\bdenied\b/i.test(voidSec),
  };
  if (!job && !surfaces.length && !voidSec) {
    return undefined;
  }
  return { file, type, ...(job ? { job } : {}), surfaces, voidStates };
}

export function parseReviewMarkdown(
  reviewText: string | undefined,
  passDocs: readonly { readonly area: string; readonly text: string }[],
): UiReviewDigest | undefined {
  if (!reviewText && passDocs.length === 0) {
    return undefined;
  }
  const rev = reviewText ? lexMarkedSections(reviewText) : undefined;
  const verdictSec = rev ? findSection(rev.sections, /^Verdict\s*:/i) : undefined;
  const verdictRaw = verdictSec?.heading.match(/Verdict\s*:\s*(PASS|FAIL)/i)?.[1]?.toUpperCase();
  const verdict: "PASS" | "FAIL" | "UNKNOWN" =
    verdictRaw === "PASS" || verdictRaw === "FAIL" ? verdictRaw : "UNKNOWN";
  const blockers = rev
    ? bulletsFromTokens(findSection(rev.sections, /^Blockers$/i)?.tokens ?? [], 12, 160)
    : [];
  const gaps = rev
    ? bulletsFromTokens(findSection(rev.sections, /^Gaps$/i)?.tokens ?? [], 12, 160)
    : [];
  const weakCount = rev
    ? bulletsFromTokens(findSection(rev.sections, /^Weak Specs$/i)?.tokens ?? [], 24, 160).length
    : 0;
  const backArcLine = rev
    ? plainTextFromTokens(findSection(rev.sections, /^Back-Arc Target$/i)?.tokens ?? [])
        .split(/\r?\n/)[0]
        ?.trim()
    : undefined;
  const backArcTarget =
    backArcLine && !/^none\.?$/i.test(backArcLine) ? backArcLine.slice(0, 120) : undefined;
  const passFindings = passDocs.slice(0, 12).map(({ area, text }) => {
    const { sections } = lexMarkedSections(text);
    const pv =
      findSection(sections, /^Verdict\s*:/i)
        ?.heading.match(/Verdict\s*:\s*(PASS|FAIL)/i)?.[1]
        ?.toUpperCase() ?? "UNKNOWN";
    const rows = tableRowsFromTokens(findSection(sections, /^Findings$/i)?.tokens ?? [], 32);
    let b = 0;
    let g = 0;
    for (const row of rows) {
      const sev = (row[1] ?? "").toUpperCase();
      if (sev.includes("BLOCKER")) {
        b += 1;
      } else if (sev.includes("GAP")) {
        g += 1;
      }
    }
    return { area: area.slice(0, 48), verdict: pv, blockers: b, gaps: g };
  });
  return {
    verdict,
    blockers,
    gaps,
    weakCount,
    ...(backArcTarget ? { backArcTarget } : {}),
    passFindings,
  };
}

export function parseAdrMetadata(text: string): {
  readonly date?: string;
  readonly scope?: string;
  readonly refs: readonly string[];
} {
  const date = str(text.match(/^-\s*Date:\s*(.+)$/im)?.[1], 32);
  const scope = str(text.match(/^-\s*Scope:\s*(.+)$/im)?.[1]?.replace(/`/g, ""), 96);
  const refs = [...new Set(text.match(/\bADR-\d{3,}\b/g) ?? [])].slice(0, 8);
  return { ...(date ? { date } : {}), ...(scope ? { scope } : {}), refs };
}
