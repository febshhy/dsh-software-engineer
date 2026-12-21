// Pure browser-safe snapshot extra types, .context parser, gate telemetry, and boundary validator (Zero DOM, Zero I/O, Zero Async).

import {
  contextDomainObjects,
  contextExamples,
  contextStrings,
  isMarkdownContextDocument,
  isRecord,
  parseMarkdownContextParts,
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
  readonly threads: readonly {
    readonly slug: string;
    readonly synopsis?: string;
    readonly gapCount: number;
    readonly questionCount: number;
  }[];
}

export interface UiOverviewDigest {
  readonly modules: readonly { readonly name: string; readonly action: string; readonly summary?: string }[];
  readonly frs: readonly { readonly id: string; readonly statement: string; readonly status: "addressed" | "gap" }[];
  readonly invariants: readonly {
    readonly name: string;
    readonly derivation?: string;
    readonly sec?: boolean;
    readonly fvRequired?: boolean;
  }[];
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
  readonly voidStates: {
    readonly loading: boolean;
    readonly empty: boolean;
    readonly error: boolean;
    readonly denied: boolean;
  };
}

export interface UiReviewDigest {
  readonly verdict: "PASS" | "FAIL" | "UNKNOWN";
  readonly blockers: readonly string[];
  readonly gaps: readonly string[];
  readonly weakCount: number;
  readonly backArcTarget?: string;
  readonly passFindings: readonly {
    readonly area: string;
    readonly verdict: string;
    readonly blockers: number;
    readonly gaps: number;
  }[];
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

export interface PrecomputedEdgeRoute {
  readonly from: number;
  readonly to: number;
  readonly points: readonly { readonly x: number; readonly y: number }[];
  readonly labelPos?: { readonly x: number; readonly y: number };
}

export interface PrecomputedGraphLayout {
  readonly engine: "elk";
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly {
    readonly label: string;
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }[];
  readonly edges: readonly PrecomputedEdgeRoute[];
  readonly clusters?: readonly {
    readonly name: string;
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  }[];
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
  readonly precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>;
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

// ── Phase 0: .context ───────────────────────────────────────────────────────

function parseContextFields(text: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon);
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || fields.has(key)) continue;
    const val = line.slice(colon + 1).trim();
    if (val) fields.set(key, val);
  }
  return fields;
}

export function parseContextDocument(text: string): UiContextSummary {
  if (isMarkdownContextDocument(text)) {
    const { problemText, domainObjects } = parseMarkdownContextParts(text);
    const problem = str(problemText, 1200);
    return {
      ...(problem ? { problem } : {}),
      inScope: [],
      outOfScope: [],
      constraints: [],
      boundaries: [],
      facts: [],
      assumptions: [],
      openQuestions: [],
      requirements: [],
      examples: [],
      domainObjects,
    };
  }
  const fields = parseContextFields(text);
  const field = (name: string): string | undefined => fields.get(name);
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
      if (!isRecord(r)) continue;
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

// ── Wave 5: Gate OBSERVE telemetry ──────────────────────────────────────────

const METRIC_KEYS = [
  "TEST_PASSED",
  "TEST_FAILED",
  "TEST_IGNORED",
  "REGRESSIONS",
  "LINT_WARNS",
  "SIZE_DELTA",
  "PEAK_RSS",
  "COMPILE_TIME",
  "BENCH_PASS_FAIL",
  "STARTUP_MS",
  "FUZZ_CRASHES",
  "AUDIT_VULNS",
  "LEAKAGE_HITS",
] as const;

export function parseGateObserveMetrics(
  attempts: readonly {
    readonly role: string;
    readonly verdict?: string;
    readonly summary?: string;
    readonly invalidated?: boolean;
  }[]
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
    if (isRecord(parsed)) {
      for (const k of METRIC_KEYS) {
        const v = parsed[k];
        if (typeof v === "number" || typeof v === "string") metrics[k] = v;
      }
    } else {
      const allowed = new Set<string>(METRIC_KEYS);
      for (const m of summary.matchAll(/\b([A-Z][A-Z0-9_]{2,32})\s*[:=]\s*(-?\d+(?:\.\d+)?|PASS|FAIL)\b/gi)) {
        const key = m[1]!.toUpperCase();
        if (!allowed.has(key) || key in metrics) continue;
        metrics[key] = /^-?\d/.test(m[2]!) ? Number(m[2]!) : m[2]!.toUpperCase();
      }
    }
    if (Object.keys(metrics).length > 0 || a.verdict) {
      byGate.set(gate, { gate, ...(a.verdict ? { verdict: a.verdict } : {}), metrics });
    }
  }
  return [...byGate.values()];
}

function parsePrecomputedLayouts(raw: unknown): Readonly<Record<string, PrecomputedGraphLayout>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, PrecomputedGraphLayout> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 96 || !k || !isRecord(v) || v.engine !== "elk") continue;
    if (
      typeof v.width !== "number" ||
      typeof v.height !== "number" ||
      !Array.isArray(v.nodes) ||
      !Array.isArray(v.edges)
    )
      continue;
    const nodes = v.nodes
      .filter(isRecord)
      .filter(
        (n) =>
          typeof n.label === "string" &&
          typeof n.x === "number" &&
          typeof n.y === "number" &&
          typeof n.w === "number" &&
          typeof n.h === "number"
      )
      .slice(0, 64)
      .map((n) => ({
        label: n.label as string,
        x: n.x as number,
        y: n.y as number,
        w: n.w as number,
        h: n.h as number,
      }));
    const edges = v.edges
      .filter(isRecord)
      .filter((e) => typeof e.from === "number" && typeof e.to === "number" && Array.isArray(e.points))
      .slice(0, 128)
      .map((e) => {
        const lp =
          isRecord(e.labelPos) && typeof e.labelPos.x === "number" && typeof e.labelPos.y === "number"
            ? { x: e.labelPos.x as number, y: e.labelPos.y as number }
            : undefined;
        return {
          from: e.from as number,
          to: e.to as number,
          points: (e.points as unknown[])
            .filter(isRecord)
            .filter((p) => typeof p.x === "number" && typeof p.y === "number")
            .map((p) => ({ x: p.x as number, y: p.y as number })),
          ...(lp ? { labelPos: lp } : {}),
        };
      });
    const clusters = Array.isArray(v.clusters)
      ? v.clusters
          .filter(isRecord)
          .filter(
            (c) =>
              typeof c.name === "string" &&
              typeof c.x === "number" &&
              typeof c.y === "number" &&
              typeof c.w === "number" &&
              typeof c.h === "number"
          )
          .slice(0, 16)
          .map((c) => ({
            name: c.name as string,
            x: c.x as number,
            y: c.y as number,
            w: c.w as number,
            h: c.h as number,
          }))
      : undefined;
    out[k] = {
      engine: "elk",
      width: v.width,
      height: v.height,
      nodes,
      edges,
      ...(clusters && clusters.length > 0 ? { clusters } : {}),
    };
    count += 1;
  }
  return count > 0 ? out : undefined;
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
    precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>;
  } = {};

  if (isRecord(raw.contextSummary)) {
    const c = raw.contextSummary;
    const reqs: ContextRequirement[] = Array.isArray(c.requirements)
      ? c.requirements
          .filter(isRecord)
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
      ...(str(c.problem, 1200) ? { problem: str(c.problem, 1200)! } : {}),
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

  if (isRecord(raw.research)) {
    const r = raw.research;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const rc = isRecord(r.refCounts)
      ? { repo: num(r.refCounts.repo), ref: num(r.refCounts.ref), doc: num(r.refCounts.doc) }
      : undefined;
    const threads = Array.isArray(r.threads)
      ? r.threads
          .filter(isRecord)
          .filter((t) => str(t.slug, 64))
          .slice(0, 12)
          .map((t) => ({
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

  if (isRecord(raw.overview)) {
    const o = raw.overview;
    out.overview = {
      modules: Array.isArray(o.modules)
        ? o.modules
            .filter(isRecord)
            .filter((m) => str(m.name, 64))
            .slice(0, 24)
            .map((m) => ({
              name: str(m.name, 64)!,
              action: str(m.action, 16) ?? "create",
              ...(str(m.summary, 120) ? { summary: str(m.summary, 120)! } : {}),
            }))
        : [],
      frs: Array.isArray(o.frs)
        ? o.frs
            .filter(isRecord)
            .filter((f) => str(f.id, 32))
            .slice(0, 48)
            .map((f) => ({
              id: str(f.id, 32)!,
              statement: str(f.statement, 140) ?? "",
              status: f.status === "gap" ? "gap" : "addressed",
            }))
        : [],
      invariants: Array.isArray(o.invariants)
        ? o.invariants
            .filter(isRecord)
            .filter((inv) => str(inv.name, 64))
            .slice(0, 16)
            .map((inv) => ({
              name: str(inv.name, 64)!,
              ...(str(inv.derivation, 32) ? { derivation: str(inv.derivation, 32)! } : {}),
              ...(inv.sec === true ? { sec: true } : {}),
              ...(inv.fvRequired === true ? { fvRequired: true } : {}),
            }))
        : [],
    };
  }

  if (isRecord(raw.architecture)) {
    const a = raw.architecture;
    const eb = isRecord(a.errorBuckets) ? a.errorBuckets : {};
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    out.architecture = {
      modules: Array.isArray(a.modules)
        ? a.modules
            .filter(isRecord)
            .filter((m) => str(m.name, 64))
            .slice(0, 24)
            .map((m) => ({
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
        ? a.surfaces
            .filter(isRecord)
            .filter((s) => str(s.name, 48))
            .slice(0, 16)
            .map((s) => ({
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
      .filter(isRecord)
      .filter((s) => str(s.file, 80) && str(s.type, 24))
      .slice(0, 12)
      .map((s) => {
        const vs = isRecord(s.voidStates) ? s.voidStates : {};
        return {
          file: str(s.file, 80)!,
          type: str(s.type, 24)!,
          ...(str(s.job, 140) ? { job: str(s.job, 140)! } : {}),
          surfaces: strArr(s.surfaces, 12, 80),
          voidStates: {
            loading: vs.loading === true,
            empty: vs.empty === true,
            error: vs.error === true,
            denied: vs.denied === true,
          },
        };
      });
    if (surfaces.length > 0) out.surfaces = surfaces;
  }

  if (isRecord(raw.review)) {
    const rv = raw.review;
    out.review = {
      verdict: rv.verdict === "PASS" || rv.verdict === "FAIL" ? rv.verdict : "UNKNOWN",
      blockers: strArr(rv.blockers, 12, 160),
      gaps: strArr(rv.gaps, 12, 160),
      weakCount: typeof rv.weakCount === "number" && rv.weakCount >= 0 ? Math.floor(rv.weakCount) : 0,
      ...(str(rv.backArcTarget, 120) ? { backArcTarget: str(rv.backArcTarget, 120)! } : {}),
      passFindings: Array.isArray(rv.passFindings)
        ? rv.passFindings
            .filter(isRecord)
            .filter((p) => str(p.area, 48))
            .slice(0, 12)
            .map((p) => ({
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
      .filter(isRecord)
      .filter(
        (t) =>
          str(t.flowId, 64) &&
          typeof t.trace === "string" &&
          t.trace.length > 0 &&
          t.trace.length <= 16_384 &&
          str(t.sourcePath, 160)
      )
      .slice(0, 32)
      .map((t) => ({ flowId: str(t.flowId, 64)!, trace: t.trace as string, sourcePath: str(t.sourcePath, 160)! }));
    if (traces.length > 0) out.observedTraces = traces;
  }

  if (Array.isArray(raw.gateMetrics)) {
    const gms = raw.gateMetrics
      .filter(isRecord)
      .filter((g) => str(g.gate, 32))
      .slice(0, 8)
      .map((g) => {
        const metrics: Record<string, string | number> = {};
        if (isRecord(g.metrics))
          for (const [k, v] of Object.entries(g.metrics))
            if (typeof v === "number" || typeof v === "string") metrics[k] = v;
        return { gate: str(g.gate, 32)!, ...(str(g.verdict, 16) ? { verdict: str(g.verdict, 16)! } : {}), metrics };
      });
    if (gms.length > 0) out.gateMetrics = gms;
  }

  if (Array.isArray(raw.timeline)) {
    const validKinds = new Set(["wave", "rewind", "attempt", "gate", "signoff", "commit"]);
    const tl = raw.timeline
      .filter(isRecord)
      .filter(
        (e) => typeof e.seq === "number" && str(e.label, 80) && typeof e.kind === "string" && validKinds.has(e.kind)
      )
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

  const precomputedLayouts = parsePrecomputedLayouts(raw.precomputedLayouts);
  if (precomputedLayouts) out.precomputedLayouts = precomputedLayouts;

  return out;
}
