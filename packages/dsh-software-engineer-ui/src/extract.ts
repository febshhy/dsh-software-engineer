// Pure Wave 0..5 deliverable extractors & snapshot extra parsers (Zero DOM, Zero I/O, Zero Async).

import {
  contextDomainObjects,
  contextExamples,
  contextStrings,
  type ContextDomainObject,
  type ContextExample,
} from "./context.js";

export interface ContextRequirement {
  readonly id: string;
  readonly domain?: string;
  readonly object?: string;
  readonly statement: string;
  readonly source?: string;
  readonly acceptanceCount: number;
}

export interface UiContextSummary {
  readonly problem?: string;
  readonly projectType?: string;
  readonly guiPresent?: boolean;
  readonly toolchain?: string;
  readonly verificationTier?: string;
  readonly inScope: readonly string[];
  readonly outOfScope: readonly string[];
  readonly constraints: readonly string[];
  readonly boundaries: readonly string[];
  readonly facts: readonly string[];
  readonly assumptions: readonly string[];
  readonly openQuestions: readonly string[];
  readonly requirements: readonly ContextRequirement[];
  readonly examples: readonly ContextExample[];
  readonly domainObjects: readonly ContextDomainObject[];
}

export interface UiResearchSummary {
  readonly knownCount: number;
  readonly unknownCount: number;
  readonly contestedCount: number;
  readonly verifiedClaims: number;
  readonly disputedClaims: number;
  readonly coverageGaps: number;
  readonly refCounts?: { readonly repo: number; readonly ref: number; readonly doc: number };
  readonly threads: readonly { readonly slug: string; readonly synopsis?: string; readonly gapCount: number; readonly questionCount: number }[];
}

export interface UiOverviewDigest {
  readonly modules: readonly { readonly name: string; readonly action: string; readonly summary?: string }[];
  readonly frs: readonly { readonly id: string; readonly statement: string; readonly status: "addressed" | "gap" }[];
  readonly invariants: readonly { readonly name: string; readonly derivation?: string; readonly sec?: boolean; readonly fvRequired?: boolean }[];
}

export interface UiArchitectureModule {
  readonly name: string;
  readonly action: string;
  readonly types: readonly string[];
  readonly errors: readonly string[];
  readonly ports: readonly string[];
}

export interface UiArchitectureDigest {
  readonly modules: readonly UiArchitectureModule[];
  readonly errorBuckets: Readonly<Record<"ParseError" | "DomainError" | "InfraError" | "Defect", number>>;
  readonly surfaces: readonly { readonly name: string; readonly type: string; readonly consumer?: string }[];
  readonly securityFindings: readonly string[];
}

export interface UiSurfaceDigest {
  readonly file: string;
  readonly type: string;
  readonly job?: string;
  readonly surfaces: readonly string[];
  readonly voidStates: { readonly loading: boolean; readonly empty: boolean; readonly error: boolean; readonly denied: boolean };
}

export interface UiReviewDigest {
  readonly verdict: "PASS" | "FAIL" | "UNKNOWN";
  readonly blockers: readonly string[];
  readonly gaps: readonly string[];
  readonly weakCount: number;
  readonly backArcTarget?: string;
  readonly passFindings: readonly { readonly area: string; readonly verdict: string; readonly blockers: number; readonly gaps: number }[];
}

export interface UiObservedTrace {
  readonly flowId: string;
  readonly trace: string;
  readonly sourcePath: string;
}

export interface UiGateMetric {
  readonly gate: string;
  readonly verdict?: string;
  readonly metrics: Readonly<Record<string, string | number>>;
}

export interface UiTimelineEvent {
  readonly seq: number;
  readonly label: string;
  readonly kind: "wave" | "rewind" | "attempt" | "gate" | "signoff" | "commit";
  readonly status?: string;
  readonly wave?: number;
}

export interface UiSnapshotExtras {
  readonly contextSummary?: UiContextSummary;
  readonly research?: UiResearchSummary;
  readonly overview?: UiOverviewDigest;
  readonly architecture?: UiArchitectureDigest;
  readonly surfaces?: readonly UiSurfaceDigest[];
  readonly review?: UiReviewDigest;
  readonly observedTraces?: readonly UiObservedTrace[];
  readonly gateMetrics?: readonly UiGateMetric[];
  readonly timeline?: readonly UiTimelineEvent[];
}

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, max = 160): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function strArr(v: unknown, maxItems = 24, maxLen = 160): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (out.length >= maxItems) break;
    const s = str(item, maxLen);
    if (s) out.push(s);
  }
  return out;
}

function safeJsonParse(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractSection(md: string, headingRe: RegExp): string {
  const lines = md.split(/\r?\n/);
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+)$/.exec(lines[i]!);
    if (!m) continue;
    if (start === -1) {
      if (headingRe.test(m[2]!.trim())) {
        start = i + 1;
        level = m[1]!.length;
      }
    } else if (m[1]!.length <= level) {
      return lines.slice(start, i).join("\n").trim();
    }
  }
  return start === -1 ? "" : lines.slice(start).join("\n").trim();
}

function parseMarkdownTable(section: string, maxRows = 32): string[][] {
  const rows: string[][] = [];
  let headerSeen = false;
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
    const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim().replace(/`/g, ""));
    if (cells.every((c) => /^:?-+:?$/.test(c))) {
      headerSeen = true;
      continue;
    }
    if (!headerSeen) continue;
    rows.push(cells);
    if (rows.length >= maxRows) break;
  }
  return rows;
}

function parseBullets(section: string, maxItems = 16, maxLen = 160): string[] {
  const items: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!m) continue;
    const cleaned = m[1]!.trim().replace(/[*`]/g, "");
    if (!cleaned || /^none\.?$/i.test(cleaned)) continue;
    items.push(cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned);
    if (items.length >= maxItems) break;
  }
  return items;
}

function splitChips(cell: string | undefined, max = 8): string[] {
  if (!cell || /^[-—none]+$/i.test(cell.trim())) return [];
  return cell
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^none$/i.test(s))
    .slice(0, max);
}

// ── Phase 0: .context ───────────────────────────────────────────────────────

export function parseContextDocument(text: string): UiContextSummary {
  const field = (name: string): string | undefined => {
    const m = new RegExp(`^${name}:[ \\t]*(.+)$`, "m").exec(text);
    return m?.[1]?.trim();
  };
  const problem = str(field("PROBLEM"), 240);
  const projectType = str(field("PROJECT_TYPE"), 32);
  const guiRaw = field("GUI_PRESENT");
  const guiPresent = guiRaw === "true" ? true : guiRaw === "false" ? false : undefined;
  const toolchain = str(field("TOOLCHAIN"), 32);
  const verificationTier = str(field("VERIFICATION_TIER"), 32);
  const inScope = contextStrings(safeJsonParse(field("IN_SCOPE")), 16, 2048);
  const outOfScope = contextStrings(safeJsonParse(field("OUT_OF_SCOPE")), 16, 2048);
  const constraints = contextStrings(safeJsonParse(field("CONSTRAINTS")), 16, 2048);
  const boundaries = contextStrings(safeJsonParse(field("BOUNDARIES")), 16, 2048);
  const facts = contextStrings(safeJsonParse(field("FACTS")), 16, 2048);
  const assumptions = contextStrings(safeJsonParse(field("ASSUMPTIONS")), 16, 2048);
  const openQuestions = contextStrings(safeJsonParse(field("OPEN_QUESTIONS")), 16, 2048);
  const rawReqs = safeJsonParse(field("REQUIREMENTS"));
  const examples = contextExamples(rawReqs);
  const domainObjects = contextDomainObjects(safeJsonParse(field("DOMAIN_OBJECTS")));
  const requirements: ContextRequirement[] = [];
  if (Array.isArray(rawReqs)) {
    for (const r of rawReqs.slice(0, 48)) {
      if (!isRec(r)) continue;
      const id = str(r.id, 32);
      const statement = str(r.statement, 160);
      if (!id || !statement) continue;
      const domain = str(r.domain, 48);
      const object = str(r.object, 48);
      const source = str(r.source, 64);
      const acceptanceCount = Array.isArray(r.acceptance) ? r.acceptance.length : 0;
      requirements.push({
        id,
        statement,
        acceptanceCount,
        ...(domain ? { domain } : {}),
        ...(object ? { object } : {}),
        ...(source ? { source } : {}),
      });
    }
  }
  return {
    ...(problem ? { problem } : {}),
    ...(projectType ? { projectType } : {}),
    ...(guiPresent !== undefined ? { guiPresent } : {}),
    ...(toolchain ? { toolchain } : {}),
    ...(verificationTier ? { verificationTier } : {}),
    inScope,
    outOfScope,
    constraints,
    boundaries,
    facts,
    assumptions,
    openQuestions,
    requirements,
    examples,
    domainObjects,
  };
}

// ── Wave 0: Exploration, Cross-Examination, Refs & Synthesis ────────────────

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
    const claims = parseMarkdownTable(extractSection(text, /Claim Inventory/i));
    for (const row of claims) {
      const st = row[1] ?? "";
      if (/\bVERIFIED\b/i.test(st)) verifiedClaims += 1;
      else if (/\bDISPUTED\b/i.test(st)) disputedClaims += 1;
    }
    const gaps = parseMarkdownTable(extractSection(text, /Coverage Gaps/i));
    coverageGaps += gaps.length;
  }
  let refCounts: { readonly repo: number; readonly ref: number; readonly doc: number } | undefined;
  if (docs.refIndex) {
    const rows = parseMarkdownTable(docs.refIndex, 128);
    let repo = 0, ref = 0, doc = 0;
    for (const row of rows) {
      const kind = (row[1] ?? "").toLowerCase();
      if (kind === "repo") repo += 1;
      else if (kind === "doc") doc += 1;
      else if (kind === "ref") ref += 1;
    }
    if (repo + ref + doc > 0) refCounts = { repo, ref, doc };
  }
  const threads = docs.threads.slice(0, 12).map(({ slug, text }) => {
    const synopsis = str(extractSection(text, /^Synopsis$/i).split(/\r?\n/)[0], 160);
    const gapCount = parseBullets(extractSection(text, /^Known Gaps$/i), 32).length;
    const questionCount = parseBullets(extractSection(text, /^Open Questions$/i), 32).length;
    return { slug, ...(synopsis ? { synopsis } : {}), gapCount, questionCount };
  });
  const hasAny = knownCount + unknownCount + contestedCount + verifiedClaims + disputedClaims + coverageGaps > 0 || Boolean(refCounts) || threads.length > 0;
  if (!hasAny) return undefined;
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

// ── Wave 1: 01-system-overview.md ───────────────────────────────────────────

export function parseOverviewMarkdown(text: string): UiOverviewDigest | undefined {
  const modRows = parseMarkdownTable(extractSection(text, /Module\s*\/\s*Crate Plan/i), 24);
  const modules = modRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 64),
      action: /modify/i.test(r[1] ?? "") ? "modify" : "create",
      ...(r[2] ? { summary: r[2].slice(0, 120) } : {}),
    }));
  const frRows = parseMarkdownTable(extractSection(text, /Functional Requirements/i), 48);
  const frs = frRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      id: r[0]!.slice(0, 32),
      statement: (r[1] ?? "").slice(0, 140),
      status: (/gap/i.test(r[3] ?? "") ? "gap" : "addressed") as "addressed" | "gap",
    }));
  const invSec = extractSection(text, /^Invariants$/i);
  const fvMatch = /FV_REQUIRED\s*[:=]\s*\[([^\]]*)\]/i.exec(invSec);
  const fvSet = new Set(
    (fvMatch?.[1] ?? "")
      .split(",")
      .map((s) => s.trim().replace(/^["'`]|["'`]$/g, ""))
      .filter(Boolean)
  );
  const invariants: { readonly name: string; readonly derivation?: string; readonly sec?: boolean; readonly fvRequired?: boolean }[] = [];
  for (const item of parseBullets(invSec, 16, 180)) {
    const m = /^([A-Za-z0-9_.-]+)\s*[:—–-]\s*(.+)$/.exec(item);
    const name = m ? m[1]! : item.split(/\s+/)[0]!;
    if (!name || /^(?:COVERAGE|DUPLICATION|DERIVATION|VERIFIABILITY|SECURITY|FV_REQUIRED)$/i.test(name)) continue;
    const sec = /\bSEC\b/.test(item);
    const deriv = /\b(shape|message-protocol|error|dependency|boundary|resource)\b/i.exec(item)?.[1]?.toLowerCase();
    invariants.push({
      name: name.slice(0, 64),
      ...(deriv ? { derivation: deriv } : {}),
      ...(sec ? { sec: true } : {}),
      ...(fvSet.has(name) ? { fvRequired: true } : {}),
    });
  }
  if (!modules.length && !frs.length && !invariants.length) return undefined;
  return { modules, frs, invariants };
}

// ── Wave 2: 02-app-architecture.md & 03..0N-*-surface.md ────────────────────

export function parseArchitectureMarkdown(text: string): UiArchitectureDigest | undefined {
  const modRows = parseMarkdownTable(extractSection(text, /Crate\s*\/\s*Module Implementation Plan/i), 24);
  const modules: UiArchitectureModule[] = modRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 64),
      action: /modify/i.test(r[1] ?? "") ? "modify" : "create",
      types: splitChips(r[2], 6),
      errors: splitChips(r[4], 6),
      ports: splitChips(r[5], 6),
    }));
  const errSec = extractSection(text, /Error Topology/i);
  const countBucket = (name: string): number => (errSec.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length;
  const errorBuckets = {
    ParseError: countBucket("ParseError"),
    DomainError: countBucket("DomainError"),
    InfraError: countBucket("InfraError"),
    Defect: countBucket("Defect"),
  };
  const surfRows = parseMarkdownTable(extractSection(text, /Surface Inventory/i), 16);
  const surfaces = surfRows
    .filter((r) => Boolean(r[0]))
    .map((r) => ({
      name: r[0]!.slice(0, 48),
      type: (r[1] ?? "derived").slice(0, 24),
      ...(r[2] ? { consumer: r[2].slice(0, 48) } : {}),
    }));
  const securityFindings = parseBullets(extractSection(text, /Security Findings/i), 12, 140);
  const hasErr = errorBuckets.ParseError + errorBuckets.DomainError + errorBuckets.InfraError + errorBuckets.Defect > 0;
  if (!modules.length && !hasErr && !surfaces.length && !securityFindings.length) return undefined;
  return { modules, errorBuckets, surfaces, securityFindings };
}

export function parseSurfaceMarkdown(file: string, text: string): UiSurfaceDigest | undefined {
  const typeMatch = /^\d+[-_]([a-z0-9]+)[-_]surface\.md$/i.exec(file);
  const type = typeMatch?.[1] ?? "surface";
  const job = str(extractSection(text, /^Job$/i).split(/\r?\n/)[0], 140);
  const surfaces = parseBullets(extractSection(text, /^Surfaces$/i), 12, 80);
  const voidSec = extractSection(text, /^Void States$/i);
  const voidStates = {
    loading: /\bloading\b/i.test(voidSec),
    empty: /\bempty\b/i.test(voidSec),
    error: /\berror\b/i.test(voidSec),
    denied: /\bdenied\b/i.test(voidSec),
  };
  if (!job && !surfaces.length && !voidSec) return undefined;
  return { file, type, ...(job ? { job } : {}), surfaces, voidStates };
}

// ── Wave 3: REVIEW.md & p*_review_*.md ──────────────────────────────────────

export function parseReviewMarkdown(
  reviewText: string | undefined,
  passDocs: readonly { readonly area: string; readonly text: string }[]
): UiReviewDigest | undefined {
  if (!reviewText && passDocs.length === 0) return undefined;
  const verdictRaw = reviewText?.match(/^##\s*Verdict\s*:\s*(PASS|FAIL)/im)?.[1]?.toUpperCase();
  const verdict: "PASS" | "FAIL" | "UNKNOWN" = verdictRaw === "PASS" || verdictRaw === "FAIL" ? verdictRaw : "UNKNOWN";
  const blockers = reviewText ? parseBullets(extractSection(reviewText, /^Blockers$/i), 12, 160) : [];
  const gaps = reviewText ? parseBullets(extractSection(reviewText, /^Gaps$/i), 12, 160) : [];
  const weakCount = reviewText ? parseBullets(extractSection(reviewText, /^Weak Specs$/i), 24, 160).length : 0;
  const backArcLine = reviewText ? extractSection(reviewText, /^Back-Arc Target$/i).split(/\r?\n/)[0]?.trim() : undefined;
  const backArcTarget = backArcLine && !/^none\.?$/i.test(backArcLine) ? backArcLine.slice(0, 120) : undefined;
  const passFindings = passDocs.slice(0, 12).map(({ area, text }) => {
    const pv = text.match(/^##\s*Verdict\s*:\s*(PASS|FAIL)/im)?.[1]?.toUpperCase() ?? "UNKNOWN";
    const rows = parseMarkdownTable(extractSection(text, /^Findings$/i), 32);
    let b = 0, g = 0;
    for (const row of rows) {
      const sev = (row[1] ?? "").toUpperCase();
      if (sev.includes("BLOCKER")) b += 1;
      else if (sev.includes("GAP")) g += 1;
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

// ── Wave 4: ADR metadata ────────────────────────────────────────────────────

export function parseAdrMetadata(text: string): { readonly date?: string; readonly scope?: string; readonly refs: readonly string[] } {
  const date = str(text.match(/^-\s*Date:\s*(.+)$/im)?.[1], 32);
  const scope = str(text.match(/^-\s*Scope:\s*(.+)$/im)?.[1]?.replace(/`/g, ""), 96);
  const refs = [...new Set((text.match(/\bADR-\d{3,}\b/g) ?? []))].slice(0, 8);
  return { ...(date ? { date } : {}), ...(scope ? { scope } : {}), refs };
}

// ── Wave 5: Gate OBSERVE telemetry ──────────────────────────────────────────

const METRIC_KEYS = [
  "TEST_PASSED", "TEST_FAILED", "TEST_IGNORED", "REGRESSIONS", "LINT_WARNS",
  "SIZE_DELTA", "PEAK_RSS", "COMPILE_TIME", "BENCH_PASS_FAIL",
  "STARTUP_MS", "FUZZ_CRASHES", "AUDIT_VULNS", "LEAKAGE_HITS",
] as const;

export function parseGateObserveMetrics(
  attempts: readonly { readonly role: string; readonly verdict?: string; readonly summary?: string; readonly invalidated?: boolean }[]
): readonly UiGateMetric[] {
  const byGate = new Map<string, UiGateMetric>();
  for (const a of attempts) {
    if (a.invalidated) continue;
    const gate = /^GATE_[A-Z]+$/.test(a.role) ? a.role : a.role.split(".").find((p) => /^GATE_[A-Z]+$/.test(p));
    if (!gate) continue;
    const metrics: Record<string, string | number> = {};
    const summary = a.summary ?? "";
    const jsonMatch = /\{[^{}]{2,2048}\}/.exec(summary);
    const parsed = safeJsonParse(jsonMatch?.[0]);
    if (isRec(parsed)) {
      for (const k of METRIC_KEYS) {
        const v = parsed[k];
        if (typeof v === "number" || typeof v === "string") metrics[k] = v;
      }
    } else {
      for (const k of METRIC_KEYS) {
        const m = new RegExp(`\\b${k}\\s*[:=]\\s*(-?\\d+(?:\\.\\d+)?|PASS|FAIL)\\b`, "i").exec(summary);
        if (m) metrics[k] = /^-?\d/.test(m[1]!) ? Number(m[1]!) : m[1]!.toUpperCase();
      }
    }
    if (Object.keys(metrics).length > 0 || a.verdict) {
      byGate.set(gate, { gate, ...(a.verdict ? { verdict: a.verdict } : {}), metrics });
    }
  }
  return [...byGate.values()];
}

// ── Boundary validation for snapshot extras (used by core.ts) ───────────────

export function parseSnapshotExtras(raw: Record<string, unknown>): UiSnapshotExtras {
  const out: {
    contextSummary?: UiContextSummary;
    research?: UiResearchSummary;
    overview?: UiOverviewDigest;
    architecture?: UiArchitectureDigest;
    surfaces?: UiSurfaceDigest[];
    review?: UiReviewDigest;
    observedTraces?: UiObservedTrace[];
    gateMetrics?: UiGateMetric[];
    timeline?: UiTimelineEvent[];
  } = {};

  if (isRec(raw.contextSummary)) {
    const c = raw.contextSummary;
    const reqs: ContextRequirement[] = Array.isArray(c.requirements)
      ? c.requirements
          .filter(isRec)
          .filter((r) => str(r.id, 32) && str(r.statement, 160))
          .slice(0, 48)
          .map((r) => ({
            id: str(r.id, 32)!,
            statement: str(r.statement, 160)!,
            acceptanceCount: typeof r.acceptanceCount === "number" ? Math.max(0, Math.floor(r.acceptanceCount)) : 0,
            ...(str(r.domain, 48) ? { domain: str(r.domain, 48)! } : {}),
            ...(str(r.object, 48) ? { object: str(r.object, 48)! } : {}),
            ...(str(r.source, 64) ? { source: str(r.source, 64)! } : {}),
          }))
      : [];
    out.contextSummary = {
      ...(str(c.problem, 240) ? { problem: str(c.problem, 240)! } : {}),
      ...(str(c.projectType, 32) ? { projectType: str(c.projectType, 32)! } : {}),
      ...(typeof c.guiPresent === "boolean" ? { guiPresent: c.guiPresent } : {}),
      ...(str(c.toolchain, 32) ? { toolchain: str(c.toolchain, 32)! } : {}),
      ...(str(c.verificationTier, 32) ? { verificationTier: str(c.verificationTier, 32)! } : {}),
      inScope: strArr(c.inScope),
      outOfScope: strArr(c.outOfScope),
      constraints: strArr(c.constraints),
      boundaries: strArr(c.boundaries),
      facts: strArr(c.facts),
      assumptions: strArr(c.assumptions),
      openQuestions: strArr(c.openQuestions),
      requirements: reqs,
      examples: contextExamples(c.examples),
      domainObjects: contextDomainObjects(c.domainObjects),
    };
  }

  if (isRec(raw.research)) {
    const r = raw.research;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const rc = isRec(r.refCounts) ? { repo: num(r.refCounts.repo), ref: num(r.refCounts.ref), doc: num(r.refCounts.doc) } : undefined;
    const threads = Array.isArray(r.threads)
      ? r.threads.filter(isRec).filter((t) => str(t.slug, 64)).slice(0, 12).map((t) => ({
          slug: str(t.slug, 64)!,
          ...(str(t.synopsis, 160) ? { synopsis: str(t.synopsis, 160)! } : {}),
          gapCount: num(t.gapCount),
          questionCount: num(t.questionCount),
        }))
      : [];
    out.research = {
      knownCount: num(r.knownCount),
      unknownCount: num(r.unknownCount),
      contestedCount: num(r.contestedCount),
      verifiedClaims: num(r.verifiedClaims),
      disputedClaims: num(r.disputedClaims),
      coverageGaps: num(r.coverageGaps),
      ...(rc ? { refCounts: rc } : {}),
      threads,
    };
  }

  if (isRec(raw.overview)) {
    const o = raw.overview;
    out.overview = {
      modules: Array.isArray(o.modules)
        ? o.modules.filter(isRec).filter((m) => str(m.name, 64)).slice(0, 24).map((m) => ({
            name: str(m.name, 64)!,
            action: str(m.action, 16) ?? "create",
            ...(str(m.summary, 120) ? { summary: str(m.summary, 120)! } : {}),
          }))
        : [],
      frs: Array.isArray(o.frs)
        ? o.frs.filter(isRec).filter((f) => str(f.id, 32)).slice(0, 48).map((f) => ({
            id: str(f.id, 32)!,
            statement: str(f.statement, 140) ?? "",
            status: f.status === "gap" ? "gap" : "addressed",
          }))
        : [],
      invariants: Array.isArray(o.invariants)
        ? o.invariants.filter(isRec).filter((inv) => str(inv.name, 64)).slice(0, 16).map((inv) => ({
            name: str(inv.name, 64)!,
            ...(str(inv.derivation, 32) ? { derivation: str(inv.derivation, 32)! } : {}),
            ...(inv.sec === true ? { sec: true } : {}),
            ...(inv.fvRequired === true ? { fvRequired: true } : {}),
          }))
        : [],
    };
  }

  if (isRec(raw.architecture)) {
    const a = raw.architecture;
    const eb = isRec(a.errorBuckets) ? a.errorBuckets : {};
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    out.architecture = {
      modules: Array.isArray(a.modules)
        ? a.modules.filter(isRec).filter((m) => str(m.name, 64)).slice(0, 24).map((m) => ({
            name: str(m.name, 64)!,
            action: str(m.action, 16) ?? "create",
            types: strArr(m.types, 8, 64),
            errors: strArr(m.errors, 8, 64),
            ports: strArr(m.ports, 8, 64),
          }))
        : [],
      errorBuckets: {
        ParseError: num(eb.ParseError),
        DomainError: num(eb.DomainError),
        InfraError: num(eb.InfraError),
        Defect: num(eb.Defect),
      },
      surfaces: Array.isArray(a.surfaces)
        ? a.surfaces.filter(isRec).filter((s) => str(s.name, 48)).slice(0, 16).map((s) => ({
            name: str(s.name, 48)!,
            type: str(s.type, 24) ?? "derived",
            ...(str(s.consumer, 48) ? { consumer: str(s.consumer, 48)! } : {}),
          }))
        : [],
      securityFindings: strArr(a.securityFindings, 12, 140),
    };
  }

  if (Array.isArray(raw.surfaces)) {
    const surfaces = raw.surfaces
      .filter(isRec)
      .filter((s) => str(s.file, 80) && str(s.type, 24))
      .slice(0, 12)
      .map((s) => {
        const vs = isRec(s.voidStates) ? s.voidStates : {};
        return {
          file: str(s.file, 80)!,
          type: str(s.type, 24)!,
          ...(str(s.job, 140) ? { job: str(s.job, 140)! } : {}),
          surfaces: strArr(s.surfaces, 12, 80),
          voidStates: { loading: vs.loading === true, empty: vs.empty === true, error: vs.error === true, denied: vs.denied === true },
        };
      });
    if (surfaces.length > 0) out.surfaces = surfaces;
  }

  if (isRec(raw.review)) {
    const rv = raw.review;
    out.review = {
      verdict: rv.verdict === "PASS" || rv.verdict === "FAIL" ? rv.verdict : "UNKNOWN",
      blockers: strArr(rv.blockers, 12, 160),
      gaps: strArr(rv.gaps, 12, 160),
      weakCount: typeof rv.weakCount === "number" && rv.weakCount >= 0 ? Math.floor(rv.weakCount) : 0,
      ...(str(rv.backArcTarget, 120) ? { backArcTarget: str(rv.backArcTarget, 120)! } : {}),
      passFindings: Array.isArray(rv.passFindings)
        ? rv.passFindings.filter(isRec).filter((p) => str(p.area, 48)).slice(0, 12).map((p) => ({
            area: str(p.area, 48)!,
            verdict: str(p.verdict, 16) ?? "UNKNOWN",
            blockers: typeof p.blockers === "number" ? Math.max(0, Math.floor(p.blockers)) : 0,
            gaps: typeof p.gaps === "number" ? Math.max(0, Math.floor(p.gaps)) : 0,
          }))
        : [],
    };
  }

  if (Array.isArray(raw.observedTraces)) {
    const traces = raw.observedTraces
      .filter(isRec)
      .filter((t) => str(t.flowId, 64) && typeof t.trace === "string" && t.trace.length > 0 && t.trace.length <= 16_384 && str(t.sourcePath, 160))
      .slice(0, 32)
      .map((t) => ({ flowId: str(t.flowId, 64)!, trace: t.trace as string, sourcePath: str(t.sourcePath, 160)! }));
    if (traces.length > 0) out.observedTraces = traces;
  }

  if (Array.isArray(raw.gateMetrics)) {
    const gms = raw.gateMetrics
      .filter(isRec)
      .filter((g) => str(g.gate, 32))
      .slice(0, 8)
      .map((g) => {
        const metrics: Record<string, string | number> = {};
        if (isRec(g.metrics)) {
          for (const [k, v] of Object.entries(g.metrics)) {
            if (typeof v === "number" || typeof v === "string") metrics[k] = v;
          }
        }
        return { gate: str(g.gate, 32)!, ...(str(g.verdict, 16) ? { verdict: str(g.verdict, 16)! } : {}), metrics };
      });
    if (gms.length > 0) out.gateMetrics = gms;
  }

  if (Array.isArray(raw.timeline)) {
    const validKinds = new Set(["wave", "rewind", "attempt", "gate", "signoff", "commit"]);
    const tl = raw.timeline
      .filter(isRec)
      .filter((e) => typeof e.seq === "number" && str(e.label, 80) && typeof e.kind === "string" && validKinds.has(e.kind))
      .slice(0, 48)
      .map((e) => ({
        seq: Math.floor(e.seq as number),
        label: str(e.label, 80)!,
        kind: e.kind as UiTimelineEvent["kind"],
        ...(str(e.status, 24) ? { status: str(e.status, 24)! } : {}),
        ...(typeof e.wave === "number" ? { wave: Math.floor(e.wave) } : {}),
      }));
    if (tl.length > 0) out.timeline = tl;
  }

  return out;
}
