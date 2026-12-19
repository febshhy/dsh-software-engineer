import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isGateName,
  parseSnapshot,
  type UiAdrDigest,
  type UiArtifactLink,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type UiInvariantView,
  type UiProtocolBlock,
  type UiSnapshotExtras,
  type UiTimelineEvent,
  type UiWaveTask,
  type WaveTaskStage,
  type WorkflowUiSnapshot,
} from "./core.js";
import {
  parseAdrMetadata,
  parseArchitectureMarkdown,
  parseContextDocument,
  parseGateObserveMetrics,
  parseOverviewMarkdown,
  parseResearchDocs,
  parseReviewMarkdown,
  parseSurfaceMarkdown,
  type UiObservedTrace,
  type UiSurfaceDigest,
} from "./extract.js";

const MAX_HANDOFF_READ_BYTES = 131_072;
const MAX_JOURNAL_FRAME_BYTES = 524_288;
const INDEX_CACHE_TTL_MS = 2_000;
const MIGRATION_UNIT_ID = "MIGRATION";
const MIGRATION_GATES = ["GATE_BEH", "GATE_PERF", "GATE_RUN", "GATE_SEC", "GATE_DOCS"] as const;
const BAND_WAVE_ORDER: ReadonlyArray<readonly [string, number]> = [
  ["W0_EXPLORE", 0], ["W0_CHALLENGE", 0], ["W0_RESEARCH", 0],
  ["W1_OVERVIEW", 1],
  ["W2_DESIGN", 2], ["W2_VERIFY", 2],
  ["W3_REVIEW", 3], ["W3_FIX", 3],
  ["W4_HANDOFF", 4], ["W4_VERIFY", 4],
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

function statSafeRegularFile(rootReal: string, fullPath: string): { readonly safe: true; readonly mtimeMs: number; readonly size: number } | { readonly safe: false } {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { safe: false };
    const real = fs.realpathSync(fullPath);
    if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { safe: false };
    return { safe: true, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch {
    return { safe: false };
  }
}

function isSafeRegularFile(rootReal: string, fullPath: string): boolean {
  return statSafeRegularFile(rootReal, fullPath).safe;
}

function isSafeDir(rootReal: string, fullPath: string): boolean {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const real = fs.realpathSync(fullPath);
    return real === rootReal || real.startsWith(`${rootReal}${path.sep}`);
  } catch {
    return false;
  }
}

function parseHandoffJsonReadOnly(fullPath: string, sourcePath?: string): {
  readonly protocols?: readonly UiProtocolBlock[];
  readonly ok: boolean;
  readonly units: readonly UiHandoffUnit[];
  readonly summary?: UiHandoffSummary;
} {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HANDOFF_READ_BYTES) {
      return { ok: false, units: [] };
    }
    const text = fs.readFileSync(fullPath, "utf8").trim();
    if (!text.startsWith("{")) return { ok: false, units: [] };
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!Array.isArray(parsed.units)) return { ok: false, units: [] };
    const units: UiHandoffUnit[] = [];
    const protocols: UiProtocolBlock[] = [];
    for (const item of parsed.units) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
      const traces = item.protocolTraces;
      if (sourcePath && isRecord(traces) && traces.tag === "Traces" && Array.isArray(traces.flows)) {
        for (const flow of traces.flows.slice(0, 16)) {
          if (!isRecord(flow) || typeof flow.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(flow.id)) continue;
          if (typeof flow.trace !== "string" || !flow.trace.trim() || flow.trace.length > 16_384) continue;
          protocols.push({ sourcePath, label: `Expected test · ${item.id} · ${flow.id}`, text: flow.trace });
        }
      }
      const dependsOn = asStringArray(item.dependsOn);
      const requiredGates = Array.isArray(item.requiredGates) ? item.requiredGates.filter(isGateName) : [];
      const ri = isRecord(item.roleInputs) ? item.roleInputs : undefined;
      const codeWp = isRecord(ri?.code) ? asStringArray(ri.code.writePaths) : [];
      const testWp = isRecord(ri?.tests) ? asStringArray(ri.tests.writePaths) : [];
      const topWp = asStringArray(item.writePaths);
      const writePaths = [...new Set([...codeWp, ...testWp, ...topWp])];
      const frIds = asStringArray(item.frIds);
      const invariantSlugs = asStringArray(item.invariantSlugs);
      const domainShapes = asStringArray(item.domainShapes);
      const errorTypes = asStringArray(item.errorTypes);
      const portDeps = asStringArray(item.portDeps);
      const requirements = isRecord(ri?.code) ? asStringArray(ri.code.requirements).slice(0, 12) : [];
      const testCases = isRecord(ri?.tests) ? asStringArray(ri.tests.cases).slice(0, 12) : [];
      const gateCriteria: Record<string, readonly string[]> = {};
      if (isRecord(ri?.gates)) {
        for (const [gk, gv] of Object.entries(ri.gates)) {
          if (!isGateName(gk)) continue;
          const items = asStringArray(gv).slice(0, 8);
          if (items.length > 0) gateCriteria[gk] = items;
        }
      }
      const protocolReason = isRecord(traces) && traces.tag === "None" && typeof traces.reason === "string" && traces.reason.trim()
        ? traces.reason.trim().slice(0, 140) : undefined;
      units.push({
        id: item.id,
        ...(typeof item.slug === "string" && item.slug.trim() ? { slug: item.slug.trim() } : {}),
        ...(typeof item.waveGroup === "number" && Number.isInteger(item.waveGroup) ? { waveGroup: item.waveGroup } : {}),
        dependsOn,
        requiredGates,
        writePaths,
        ...(frIds.length > 0 ? { frIds } : {}),
        ...(invariantSlugs.length > 0 ? { invariantSlugs } : {}),
        ...(domainShapes.length > 0 ? { domainShapes } : {}),
        ...(errorTypes.length > 0 ? { errorTypes } : {}),
        ...(portDeps.length > 0 ? { portDeps } : {}),
        ...(codeWp.length > 0 ? { codePaths: codeWp } : {}),
        ...(testWp.length > 0 ? { testPaths: testWp } : {}),
        ...(requirements.length > 0 ? { requirements } : {}),
        ...(testCases.length > 0 ? { testCases } : {}),
        ...(Object.keys(gateCriteria).length > 0 ? { gateCriteria } : {}),
        ...(protocolReason ? { protocolReason } : {}),
        ...(sourcePath ? { handoffFile: path.basename(sourcePath) } : {}),
      });
    }
    const meta = isRecord(parsed.metadata) ? parsed.metadata : parsed;
    const frCoverage = asStringArray(meta.frCoverage);
    const verifiedInvariants = asStringArray(meta.verifiedInvariants);
    const deferredFrs = asStringArray(meta.deferredFrs);
    const summaryText = typeof meta.summary === "string" && meta.summary.trim().length > 0 ? meta.summary.trim() : undefined;
    const variant = typeof meta.variant === "string" && meta.variant.trim() ? meta.variant.trim() : undefined;
    const strategies = asStringArray(meta.strategies);
    const sequence = typeof meta.sequence === "number" && Number.isInteger(meta.sequence) ? meta.sequence : undefined;
    const summary: UiHandoffSummary | undefined =
      summaryText || frCoverage.length > 0 || verifiedInvariants.length > 0 || deferredFrs.length > 0 || variant
        ? {
            ...(summaryText ? { summary: summaryText } : {}),
            frCoverage, verifiedInvariants, deferredFrs,
            ...(variant ? { variant } : {}),
            ...(strategies.length > 0 ? { strategies } : {}),
            ...(sequence !== undefined ? { sequence } : {}),
          }
        : undefined;
    return { ok: true, units, protocols, ...(summary ? { summary } : {}) };
  } catch {
    return { ok: false, units: [] };
  }
}

function listDirFilesSafe(rootReal: string, dirPath: string, filter: (name: string) => boolean): string[] {
  if (!isSafeDir(rootReal, dirPath)) return [];
  try {
    return fs.readdirSync(dirPath).filter(filter).sort();
  } catch {
    return [];
  }
}

export interface SlotIndexResult extends UiSnapshotExtras {
  readonly artifacts: readonly UiArtifactLink[];
  readonly handoffUnits: readonly UiHandoffUnit[];
  readonly handoffSummary?: UiHandoffSummary;
  readonly protocols: readonly UiProtocolBlock[];
  readonly invariants: readonly UiInvariantView[];
  readonly adrs: readonly UiAdrDigest[];
}

function readSafeText(rootReal: string, fullPath: string, maxBytes = 65_536): string | undefined {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > maxBytes) return undefined;
  try { return fs.readFileSync(fullPath, "utf8"); } catch { return undefined; }
}

function readObservedTracesReadOnly(rootReal: string): readonly UiObservedTrace[] {
  const tracesDir = path.join(rootReal, ".dsh-traces");
  const files = listDirFilesSafe(rootReal, tracesDir, (f) => f.endsWith(".trace")).slice(0, 24);
  const out: UiObservedTrace[] = [];
  for (const file of files) {
    const text = readSafeText(rootReal, path.join(tracesDir, file), 16_384);
    if (text && text.trim()) out.push({ flowId: file.replace(/\.trace$/, ""), trace: text.trim(), sourcePath: `.dsh-traces/${file}` });
  }
  return out;
}

function extractSlotDigestsReadOnly(rootReal: string, slotFull: string): UiSnapshotExtras {
  const ctxText = readSafeText(rootReal, path.join(slotFull, ".context"), 16_384);
  const contextSummary = ctxText ? parseContextDocument(ctxText) : undefined;
  const scratchDir = path.join(slotFull, "scratchs");
  const scratchFiles = listDirFilesSafe(rootReal, scratchDir, (f) => f.endsWith(".md"));
  const explore = scratchFiles.filter((f) => /^c\d/i.test(f)).slice(0, 8).map((f) => readSafeText(rootReal, path.join(scratchDir, f), 32_768) ?? "").filter(Boolean);
  const reviews = scratchFiles.filter((f) => /^rc\d/i.test(f)).slice(0, 8).map((f) => readSafeText(rootReal, path.join(scratchDir, f), 32_768) ?? "").filter(Boolean);
  const refIndex = readSafeText(rootReal, path.join(rootReal, "ref", "INDEX.md"), 32_768);
  const researchDir = path.join(slotFull, "researchs");
  const threads = listDirFilesSafe(rootReal, researchDir, (f) => f.endsWith(".md")).slice(0, 8)
    .map((f) => ({ slug: f.replace(/\.md$/, ""), text: readSafeText(rootReal, path.join(researchDir, f), 32_768) ?? "" }))
    .filter((t) => Boolean(t.text));
  const research = parseResearchDocs({ explore, reviews, ...(refIndex ? { refIndex } : {}), threads });
  const designsDir = path.join(slotFull, "designs");
  const designFiles = listDirFilesSafe(rootReal, designsDir, (f) => f.endsWith(".md"));
  const overviewFile = designFiles.find((f) => /^01[-_.]/.test(f));
  const archFile = designFiles.find((f) => /^02[-_.]/.test(f));
  const overview = overviewFile ? parseOverviewMarkdown(readSafeText(rootReal, path.join(designsDir, overviewFile)) ?? "") : undefined;
  const architecture = archFile ? parseArchitectureMarkdown(readSafeText(rootReal, path.join(designsDir, archFile)) ?? "") : undefined;
  const surfaces: UiSurfaceDigest[] = [];
  for (const f of designFiles.filter((name) => /surface\.md$/i.test(name)).slice(0, 8)) {
    const parsed = parseSurfaceMarkdown(f, readSafeText(rootReal, path.join(designsDir, f)) ?? "");
    if (parsed) surfaces.push(parsed);
  }
  const reviewText = readSafeText(rootReal, path.join(slotFull, "REVIEW.md"), 32_768);
  const passDocs = scratchFiles.filter((f) => /^p\d/i.test(f)).slice(0, 8)
    .map((f) => ({ area: f.replace(/^p\d+[_-](?:review[_-])?/i, "").replace(/\.md$/, ""), text: readSafeText(rootReal, path.join(scratchDir, f), 32_768) ?? "" }))
    .filter((p) => Boolean(p.text));
  const review = parseReviewMarkdown(reviewText, passDocs);
  const observedTraces = readObservedTracesReadOnly(rootReal);
  return {
    ...(contextSummary ? { contextSummary } : {}),
    ...(research ? { research } : {}),
    ...(overview ? { overview } : {}),
    ...(architecture ? { architecture } : {}),
    ...(surfaces.length > 0 ? { surfaces } : {}),
    ...(review ? { review } : {}),
    ...(observedTraces.length > 0 ? { observedTraces } : {}),
  };
}

const MAX_PROTOCOL_FILE_BYTES = 65_536;
const MAX_PROTOCOL_BLOCKS = 8;
const MAX_PROTOCOL_BLOCK_CHARS = 4_000;
const MAX_CONTEXT_READ_BYTES = 8_192;
const MAX_WAVE_TASKS = 24;

function extractProtocolBlocksFromMarkdown(sourcePath: string, label: string, content: string): UiProtocolBlock[] {
  const blocks: UiProtocolBlock[] = [];
  const fenceRe = /```(?:text|txt|protocol)?[ \t]*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = fenceRe.exec(content)) !== null) {
    const body = match[1]?.trim();
    if (!body || body.length > MAX_PROTOCOL_BLOCK_CHARS) continue;
    if (!/\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(body)) continue;
    if (!/(?:->|→)/.test(body)) continue;
    idx += 1;
    const before = content.slice(Math.max(0, match.index - 600), match.index);
    const headings = [...before.matchAll(/^#{1,6}\s+(.+)$/gm)];
    const heading = headings.at(-1)?.[1]?.trim().replace(/[*`]/g, "").slice(0, 64);
    const modeMatch = before.match(/(?:^|\n)\s*(?:\*\*)?(Production|Tests)(?:\*\*)?\s*:?\s*$/i);
    const mode = modeMatch?.[1] ? ` (${modeMatch[1]})` : "";
    const blockLabel = heading ? `${label} · ${heading}${mode}` : idx === 1 ? `${label}${mode}` : `${label}${mode} #${idx}`;
    blocks.push({
      sourcePath,
      label: blockLabel,
      text: body,
    });
    if (blocks.length >= MAX_PROTOCOL_BLOCKS) break;
  }
  return blocks;
}

function extractSlotProtocolsReadOnly(rootReal: string, slotFull: string, slotDir: string): readonly UiProtocolBlock[] {
  const designsDir = path.join(slotFull, "designs");
  const files = listDirFilesSafe(rootReal, designsDir, (f) => f.endsWith(".md")).slice(0, 6);
  const results: UiProtocolBlock[] = [];
  for (const file of files) {
    if (results.length >= MAX_PROTOCOL_BLOCKS) break;
    const full = path.join(designsDir, file);
    const info = statSafeRegularFile(rootReal, full);
    if (!info.safe || info.size > MAX_PROTOCOL_FILE_BYTES) continue;
    try {
      const content = fs.readFileSync(full, "utf8");
      const found = extractProtocolBlocksFromMarkdown(`${slotDir}/designs/${file}`, file.replace(/\.md$/, ""), content);
      for (const b of found) {
        if (results.length >= MAX_PROTOCOL_BLOCKS) break;
        results.push(b);
      }
    } catch {
      // Ignore unreadable design files.
    }
  }
  return results;
}

function parseInvariantStatusReadOnly(rootReal: string, fullPath: string): "PROVED" | "FAILED" | "UNKNOWN" {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > MAX_CONTEXT_READ_BYTES) return "UNKNOWN";
  try {
    const text = fs.readFileSync(fullPath, "utf8");
    if (/\b(?:FAIL(?:ED)?|COUNTEREXAMPLE|VIOLAT(?:ED|ION)|DISPROVED)\b/i.test(text)) return "FAILED";
    if (/\b(?:PROVED|PASS(?:ED)?|VERIFIED|QED|NO\s+COUNTEREXAMPLE)\b/i.test(text)) return "PROVED";
    return "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function parseAdrDigestReadOnly(rootReal: string, fullPath: string, id: string, relPath: string): UiAdrDigest {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > MAX_CONTEXT_READ_BYTES) return { id, title: id, path: relPath };
  try {
    const text = fs.readFileSync(fullPath, "utf8");
    const heading = text.match(/^#\s+(?:ADR-\d+[:\s—–-]+)?(.+)$/m)?.[1]?.trim();
    const status = text.match(/^(?:\*\*)?Status(?:\*\*)?:\s*(.+)$/im)?.[1]?.trim();
    const title = heading ? (heading.length > 100 ? `${heading.slice(0, 97)}...` : heading) : id;
    const meta = parseAdrMetadata(text);
    const refs = meta.refs.filter((r) => r !== id);
    return {
      id,
      title,
      ...(status ? { status: status.slice(0, 32) } : {}),
      ...(meta.date ? { date: meta.date } : {}),
      ...(meta.scope ? { scope: meta.scope } : {}),
      ...(refs.length > 0 ? { refs } : {}),
      path: relPath,
    };
  } catch {
    return { id, title: id, path: relPath };
  }
}

/** Read-only workspace .wave/<slug> task discovery. */
export function indexWorkspaceTasksReadOnly(workspace: string): readonly UiWaveTask[] {
  try {
    const rootReal = fs.realpathSync(workspace);
    const waveRoot = path.join(rootReal, ".wave");
    if (!isSafeDir(rootReal, waveRoot)) return [];
    const entries = fs.readdirSync(waveRoot).filter((name) => !name.startsWith(".")).sort();
    const tasks: UiWaveTask[] = [];
    for (const slug of entries) {
      if (tasks.length >= MAX_WAVE_TASKS) break;
      const slotFull = path.join(waveRoot, slug);
      if (!isSafeDir(rootReal, slotFull)) continue;
      const slotDir = `.wave/${slug}`;
      const contextPath = path.join(slotFull, ".context");
      const contextInfo = statSafeRegularFile(rootReal, contextPath);
      const designFiles = listDirFilesSafe(rootReal, path.join(slotFull, "designs"), (f) => f.endsWith(".md"));
      const reviewInfo = statSafeRegularFile(rootReal, path.join(slotFull, "REVIEW.md"));
      const handoffFiles = listDirFilesSafe(rootReal, slotFull, (f) => /^\.\d{2}\.impl$/.test(f));
      let unitCount: number | undefined;
      const protocols: UiProtocolBlock[] = [...extractSlotProtocolsReadOnly(rootReal, slotFull, slotDir)];
      if (handoffFiles.length > 0) {
        const latestHandoff = handoffFiles[handoffFiles.length - 1]!;
        const parsed = parseHandoffJsonReadOnly(path.join(slotFull, latestHandoff), `${slotDir}/${latestHandoff}`);
        if (parsed.ok) {
          unitCount = parsed.units.length;
          protocols.push(...(parsed.protocols ?? []));
        }
      }
      const stage: WaveTaskStage =
        handoffFiles.length > 0 ? "Handoff"
          : reviewInfo.safe ? "Review"
            : designFiles.length > 0 ? "Designing"
              : contextInfo.safe ? "Context"
                : "Empty";
      const artifactCount =
        (contextInfo.safe ? 1 : 0) + designFiles.length + (reviewInfo.safe ? 1 : 0) + handoffFiles.length;
      let mtimeMs: number | undefined;
      try {
        mtimeMs = Math.floor(fs.lstatSync(slotFull).mtimeMs);
      } catch {
        mtimeMs = undefined;
      }
      const digests = extractSlotDigestsReadOnly(rootReal, slotFull);
      const ctx = digests.contextSummary;
      tasks.push({
        slug,
        slotDir,
        stage,
        ...digests,
        ...(ctx?.problem ? { problem: ctx.problem.length > 160 ? `${ctx.problem.slice(0, 157)}...` : ctx.problem } : {}),
        ...(ctx && ctx.examples.length > 0 ? { examples: ctx.examples } : {}),
        ...(ctx && ctx.domainObjects.length > 0 ? { domainObjects: ctx.domainObjects } : {}),
        ...(ctx && ctx.openQuestions.length > 0 ? { openQuestions: ctx.openQuestions } : {}),
        ...(protocols.length > 0 ? { protocols } : {}),
        artifactCount,
        handoffFiles,
        ...(contextInfo.safe ? { hasContext: true } : {}),
        ...(reviewInfo.safe ? { hasReview: true } : {}),
        ...(unitCount !== undefined ? { unitCount } : {}),
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      });
    }
    return tasks.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.slug.localeCompare(b.slug));
  } catch {
    return [];
  }
}

/** Lazy, strictly read-only wave-attributed .wave/<slot>/ artifact & handoff indexer. */
export function indexSlotArtifactsReadOnly(
  workspace: string,
  slotDir: string,
  preferredHandoffFile?: string
): SlotIndexResult {
  try {
    const rootReal = fs.realpathSync(workspace);
    const slotFull = path.resolve(rootReal, slotDir);
    if (!slotFull.startsWith(`${rootReal}${path.sep}`)) return { artifacts: [], handoffUnits: [], protocols: [], invariants: [], adrs: [] };

    const artifacts: UiArtifactLink[] = [];
    const pushIfSafe = (full: string, link: Omit<UiArtifactLink, "exists" | "mtimeMs">) => {
      const info = statSafeRegularFile(rootReal, full);
      if (info.safe) artifacts.push({ ...link, exists: true, mtimeMs: info.mtimeMs });
    };

    // W0: Context, global reference index, research docs, challenge/re-challenge scratch notes
    pushIfSafe(path.join(slotFull, ".context"), { kind: "context", label: "Context", path: `${slotDir}/.context`, wave: 0 });
    pushIfSafe(path.join(rootReal, "ref", "INDEX.md"), { kind: "context", label: "Global Ref Index", path: "ref/INDEX.md", wave: 0 });
    for (const file of listDirFilesSafe(rootReal, path.join(slotFull, "researchs"), (f) => f.endsWith(".md"))) {
      pushIfSafe(path.join(slotFull, "researchs", file), {
        kind: "context",
        label: file.replace(/\.md$/, ""),
        path: `${slotDir}/researchs/${file}`,
        wave: 0,
      });
    }
    const scratchFiles = listDirFilesSafe(rootReal, path.join(slotFull, "scratchs"), (f) => f.endsWith(".md"));
    for (const file of scratchFiles) {
      if (/^(?:c|rc)\d*/i.test(file)) {
        pushIfSafe(path.join(slotFull, "scratchs", file), {
          kind: "output",
          label: file.replace(/\.md$/, ""),
          path: `${slotDir}/scratchs/${file}`,
          wave: 0,
        });
      }
    }

    // W1 & W2: Design documents (01-* is W1 overview; 02+ are W2 deep designs)
    for (const file of listDirFilesSafe(rootReal, path.join(slotFull, "designs"), (f) => f.endsWith(".md"))) {
      const wave = /^01[-_.]/.test(file) ? 1 : 2;
      pushIfSafe(path.join(slotFull, "designs", file), {
        kind: "design",
        label: file.replace(/\.md$/, ""),
        path: `${slotDir}/designs/${file}`,
        wave,
      });
    }

    // W2: Formal proofs, benchmarks, fitness functions
    const invariants: UiInvariantView[] = [];
    const slotName = path.basename(slotDir);
    const provSlotDir = path.join(rootReal, "provness", slotName);
    if (slotName && isSafeDir(rootReal, provSlotDir)) {
      for (const inv of fs.readdirSync(provSlotDir).sort()) {
        const invDir = path.join(provSlotDir, inv);
        if (!isSafeDir(rootReal, invDir)) continue;
        const versions = fs.readdirSync(invDir).filter((v) => /^v\d+$/.test(v)).sort();
        const latest = versions[versions.length - 1];
        if (!latest) continue;
        const resultFull = path.join(invDir, latest, "result.md");
        const relPath = `provness/${slotName}/${inv}/${latest}/result.md`;
        pushIfSafe(resultFull, {
          kind: "proof",
          label: `Proof ${inv}/${latest}`,
          path: relPath,
          wave: 2,
        });
        if (isSafeRegularFile(rootReal, resultFull)) {
          const resultText = readSafeText(rootReal, resultFull, MAX_CONTEXT_READ_BYTES) ?? "";
          const stmt = resultText.match(/^##\s*Invariant\s*\n+([^\n]+)/im)?.[1]?.trim().slice(0, 140);
          const tool: "quint" | "bend2" | undefined = /\bquint\b/i.test(resultText) ? "quint" : /\bbend2\b/i.test(resultText) ? "bend2" : undefined;
          invariants.push({
            id: inv,
            version: latest,
            status: parseInvariantStatusReadOnly(rootReal, resultFull),
            path: relPath,
            ...(versions.length > 1 ? { versions } : {}),
            ...(inv.startsWith("app-") ? { appSurface: true } : {}),
            ...(tool ? { tool } : {}),
            ...(stmt ? { statement: stmt } : {}),
          });
        }
      }
    }
    for (const file of listDirFilesSafe(rootReal, path.join(rootReal, "benchmarks"), (f) => !f.startsWith(".")).slice(0, 8)) {
      pushIfSafe(path.join(rootReal, "benchmarks", file), {
        kind: "proof",
        label: `Benchmark ${file}`,
        path: `benchmarks/${file}`,
        wave: 2,
      });
    }
    for (const file of listDirFilesSafe(rootReal, path.join(rootReal, "fitness"), (f) => !f.startsWith(".")).slice(0, 8)) {
      pushIfSafe(path.join(rootReal, "fitness", file), {
        kind: "proof",
        label: `Fitness ${file}`,
        path: `fitness/${file}`,
        wave: 2,
      });
    }

    // W3: Review passes, consolidated REVIEW.md, ADRs
    for (const file of scratchFiles) {
      if (/^p\d/i.test(file)) {
        pushIfSafe(path.join(slotFull, "scratchs", file), {
          kind: "review",
          label: file.replace(/\.md$/, ""),
          path: `${slotDir}/scratchs/${file}`,
          wave: 3,
        });
      }
    }
    pushIfSafe(path.join(slotFull, "REVIEW.md"), { kind: "review", label: "Review", path: `${slotDir}/REVIEW.md`, wave: 3 });
    const adrs: UiAdrDigest[] = [];
    for (const file of listDirFilesSafe(rootReal, path.join(rootReal, "adr"), (f) => /^ADR-\d+\.md$/.test(f)).slice(-5)) {
      const id = file.replace(/\.md$/, "");
      const relPath = `adr/${file}`;
      const fullPath = path.join(rootReal, "adr", file);
      pushIfSafe(fullPath, {
        kind: "adr",
        label: id,
        path: relPath,
        wave: 3,
      });
      if (isSafeRegularFile(rootReal, fullPath)) {
        adrs.push(parseAdrDigestReadOnly(rootReal, fullPath, id, relPath));
      }
    }

    // W4: Implementation handoffs (.<NN>.impl)
    let handoffUnits: readonly UiHandoffUnit[] = [];
    let handoffSummary: UiHandoffSummary | undefined;
    const implFiles = listDirFilesSafe(rootReal, slotFull, (f) => /^\.\d{2}\.impl$/.test(f));
    const orderedImpl = preferredHandoffFile && implFiles.includes(preferredHandoffFile)
      ? [preferredHandoffFile, ...implFiles.filter((f) => f !== preferredHandoffFile)]
      : implFiles;
    for (const file of implFiles) {
      pushIfSafe(path.join(slotFull, file), { kind: "handoff", label: `Handoff ${file}`, path: `${slotDir}/${file}`, wave: 4 });
    }
    const protocols = [...extractSlotProtocolsReadOnly(rootReal, slotFull, slotDir)];
    for (const file of orderedImpl) {
      const full = path.join(slotFull, file);
      if (!isSafeRegularFile(rootReal, full)) continue;
      const parsed = parseHandoffJsonReadOnly(full, `${slotDir}/${file}`);
      if (parsed.ok) {
        protocols.push(...(parsed.protocols ?? []));
        handoffUnits = parsed.units;
        handoffSummary = parsed.summary
          ? { ...parsed.summary, ...(implFiles.length > 1 ? { fileCount: implFiles.length } : {}) }
          : undefined;
        break;
      }
    }

    // W5: Verification execution report
    pushIfSafe(path.join(rootReal, "tests", "EXECUTION.md"), {
      kind: "review",
      label: "Test Execution Report",
      path: "tests/EXECUTION.md",
      wave: 5,
    });

    const digests = extractSlotDigestsReadOnly(rootReal, slotFull);
    return { artifacts, handoffUnits, protocols, invariants, adrs, ...digests, ...(handoffSummary ? { handoffSummary } : {}) };
  } catch {
    return { artifacts: [], handoffUnits: [], protocols: [], invariants: [], adrs: [] };
  }
}

/** Strictly read-only cold-start hydration from RunJournal frames (SHA-256 verified). */
export function hydrateSnapshotFromJournalReadOnly(
  workspace: string,
  sessionId: string
): WorkflowUiSnapshot | null {
  try {
    const rootReal = fs.realpathSync.native(workspace);
    const scope = createHash("sha256").update(JSON.stringify([rootReal, sessionId])).digest("hex");
    const journalDir = path.join(rootReal, ".wave", ".dsh-workflows", scope);
    if (!isSafeDir(rootReal, journalDir)) return null;
    const readVerifiedFrame = (fileName: string): { readonly frame: Record<string, unknown>; readonly mtimeMs: number } | null => {
      const full = path.join(journalDir, fileName);
      const info = statSafeRegularFile(rootReal, full);
      if (!info.safe || info.size > MAX_JOURNAL_FRAME_BYTES) return null;
      const raw = fs.readFileSync(full, "utf8");
      const nl = raw.indexOf("\n");
      if (nl <= 0) return null;
      const header = raw.slice(0, nl).split(" ");
      if (header.length !== 2 || header[0] !== "v1") return null;
      const data = raw.slice(nl + 1);
      if (createHash("sha256").update(data, "utf8").digest("hex") !== header[1]) return null;
      const frame = JSON.parse(data) as unknown;
      return isRecord(frame) ? { frame, mtimeMs: info.mtimeMs } : null;
    };
    const frames = fs.readdirSync(journalDir).filter((f) => /^\d{16}\.frame$/.test(f)).sort();
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const verified = readVerifiedFrame(frames[i]!);
      if (!verified) continue;
      const { frame } = verified;
      if (typeof frame.sequence !== "number" || !isRecord(frame.record)) continue;
      const rec = frame.record;
      const st = isRecord(rec.state) ? rec.state : null;
      if (!st || typeof st.tag !== "string") continue;
      const currentRunId = typeof rec.runId === "string" ? rec.runId : null;
      let lastSignOffRewindAtMs: number | undefined;
      const timeline: UiTimelineEvent[] = [];
      if (currentRunId !== null) {
        const floor = Math.max(0, i - 31);
        for (let j = i; j >= floor; j -= 1) {
          const prior = j === i ? verified : readVerifiedFrame(frames[j]!);
          if (!prior || !isRecord(prior.frame.record)) continue;
          if (prior.frame.record.runId !== currentRunId) break;
          const ev = isRecord(prior.frame.event) ? prior.frame.event : undefined;
          const evTag = typeof ev?.tag === "string" ? ev.tag : undefined;
          if (evTag === "RewindToWave" && lastSignOffRewindAtMs === undefined) lastSignOffRewindAtMs = prior.mtimeMs;
          if (evTag && typeof prior.frame.sequence === "number") {
            const kind: UiTimelineEvent["kind"] =
              evTag === "RewindToWave" ? "rewind"
              : evTag.includes("Gate") ? "gate"
              : evTag.includes("SignOff") ? "signoff"
              : evTag.includes("Commit") ? "commit"
              : evTag.includes("Wave") || evTag.includes("Band") ? "wave"
              : "attempt";
            const evWave = typeof ev?.wave === "number" ? ev.wave : undefined;
            timeline.push({ seq: prior.frame.sequence, label: evTag, kind, ...(evWave !== undefined ? { wave: evWave } : {}) });
          }
        }
        timeline.reverse();
      }
      const plan = isRecord(rec.pipelinePlan) ? rec.pipelinePlan : undefined;
      const bands = BAND_WAVE_ORDER.flatMap(([band, wave]) => {
        const entry = plan && isRecord(plan[band]) ? plan[band] : null;
        if (!entry) return [];
        const nodes = Array.isArray(entry.nodes)
          ? entry.nodes.filter(isRecord).map((n) => n.nodeId).filter((id): id is string => typeof id === "string")
          : [];
        return [{
          band,
          wave,
          completed: entry.completed === true,
          nodeIds: nodes,
          ...(typeof entry.skipReason === "string" ? { skipReason: entry.skipReason } : {}),
        }];
      });
      const scopesMap = isRecord(st.workerScopes) ? st.workerScopes : {};
      const attemptsObj = isRecord(rec.attempts) ? rec.attempts : {};
      const attempts = Object.entries(attemptsObj).flatMap(([attemptId, v]) => {
        if (!isRecord(v) || typeof v.nodeId !== "string" || typeof v.role !== "string") return [];
        const binding = isRecord(v.binding) ? v.binding : undefined;
        const settled = v.status === "settled";
        const active = v.status === "running" || v.status === "reserved";
        const wsEntry = active && typeof v.name === "string" && isRecord(scopesMap[v.name]) ? (scopesMap[v.name] as Record<string, unknown>) : undefined;
        const ws = wsEntry && isRecord(wsEntry.writeScope) ? wsEntry.writeScope : undefined;
        const writeScope = ws ? (ws.tag === "ReadOnly" ? "read-only" : asStringArray(ws.prefixes).join(", ")) : undefined;
        return [{
          attemptId,
          name: typeof v.name === "string" ? v.name : v.nodeId,
          nodeId: v.nodeId,
          role: v.role,
          status: typeof v.status === "string" ? v.status : "settled",
          ...(settled && typeof v.verdict === "string" ? { verdict: v.verdict } : {}),
          ...(settled && typeof v.result === "string" ? { result: v.result } : {}),
          ...(settled && typeof v.contentVerdict === "string" ? { contentVerdict: v.contentVerdict } : {}),
          ...(binding && typeof binding.provider === "string" ? { provider: binding.provider } : {}),
          ...(binding && typeof binding.model === "string" ? { model: binding.model } : {}),
          ...(binding && typeof binding.reasoningEffort === "string" ? { effort: binding.reasoningEffort } : {}),
          ...(settled && typeof v.outputFile === "string" ? { outputFile: v.outputFile } : {}),
          ...(settled && typeof v.summary === "string" ? { summary: v.summary } : {}),
          ...(v.invalidated === true ? { invalidated: true } : {}),
          ...(writeScope ? { writeScope } : {}),
        }];
      });
      const activeScopes = Object.entries(attemptsObj)
        .filter(([, v]) => isRecord(v) && (v.status === "running" || v.status === "reserved"))
        .map(([attemptId, v]) => {
          const a = v as Record<string, unknown>;
          const wsEntry = typeof a.name === "string" && isRecord(scopesMap[a.name]) ? (scopesMap[a.name] as Record<string, unknown>) : undefined;
          const ws = wsEntry && isRecord(wsEntry.writeScope) ? wsEntry.writeScope : undefined;
          const scopeText = ws
            ? ws.tag === "ReadOnly"
              ? "read-only"
              : asStringArray(ws.prefixes).join(", ")
            : (typeof a.nodeId === "string" ? a.nodeId : attemptId);
          return {
            sessionId: typeof a.sessionId === "string" ? a.sessionId : attemptId,
            role: typeof a.role === "string" ? a.role : "worker",
            scope: scopeText,
          };
        });
      const handoff = isRecord(rec.handoff) ? rec.handoff : undefined;
      const unitOutcome = st.tag === "Impl" && isRecord(st.unitOutcome) && typeof st.unitOutcome.tag === "string" ? st.unitOutcome.tag : undefined;
      const verificationTier = typeof st.verificationTier === "string" ? st.verificationTier : undefined;
      const lastRewind = st.tag === "Pipeline" && isRecord(st.lastRewind) && typeof st.lastRewind.wave === "number" && typeof st.lastRewind.reason === "string"
        ? { wave: st.lastRewind.wave, reason: st.lastRewind.reason }
        : undefined;
      const continuation = st.tag === "Impl" && typeof st.continuation === "string" ? st.continuation : undefined;
      const unitStatuses = st.tag === "Impl" && typeof st.activeUnit === "string" && unitOutcome
        ? { [st.activeUnit]: unitOutcome }
        : undefined;
      const parsed = parseSnapshot({
        schemaVersion: 1,
        sequence: frame.sequence,
        runId: st.tag === "Idle" ? null : (typeof rec.runId === "string" ? rec.runId : null),
        stateTag: st.tag,
        worktreeStage: "all",
        ...(verificationTier ? { verificationTier } : {}),
        ...(typeof st.slotDir === "string" ? { slotDir: st.slotDir } : {}),
        ...(st.tag === "Pipeline" && typeof st.wave === "number" ? { wave: st.wave, ...(lastRewind ? { lastRewind } : {}) } : {}),
        ...(st.tag === "WaitingSignOff" && typeof st.afterWave === "number" ? { afterWave: st.afterWave } : {}),
        ...(st.tag === "Impl" && typeof st.activeUnit === "string" ? { unitId: st.activeUnit, ...(unitOutcome ? { unitOutcome } : {}), ...(continuation ? { continuation } : {}), ...(unitStatuses ? { unitStatuses } : {}) } : st.tag === "Migration" ? { unitId: MIGRATION_UNIT_ID } : {}),
        ...(handoff && typeof handoff.fileName === "string" ? { handoffFile: handoff.fileName } : {}),
        ...(handoff && typeof handoff.unitIndex === "number" ? { handoffUnitIndex: handoff.unitIndex } : {}),
        ...(typeof st.gateEpoch === "number" ? { epoch: st.gateEpoch } : {}),
        requiredGates: st.tag === "Impl" ? st.requiredGates : st.tag === "Migration" ? MIGRATION_GATES : [],
        passedGates: st.tag === "Impl" || st.tag === "Migration" ? st.passedGates : [],
        ...(st.tag === "Halted" && typeof st.reason === "string" ? { haltReason: st.reason } : {}),
        ...(lastSignOffRewindAtMs !== undefined ? { lastSignOffRewindAtMs } : {}),
        bands,
        attempts,
        handoffUnits: [],
        artifacts: [],
        activeScopes,
        failureSummary: {
          consecutiveFailureCount: typeof st.consecutiveFailureCount === "number" ? st.consecutiveFailureCount : 0,
          lastErrorSig: typeof st.lastErrorSig === "string" ? st.lastErrorSig : null,
          ...(st.tag === "Impl" && isGateName(st.lastFailedGate) ? { lastFailedGate: st.lastFailedGate } : {}),
        },
        ...(timeline.length > 0 ? { timeline } : {}),
        ...(() => {
          const gm = parseGateObserveMetrics(attempts);
          return gm.length > 0 ? { gateMetrics: gm } : {};
        })(),
      });
      if (parsed.ok) return parsed.value;
    }
    return null;
  } catch {
    return null;
  }
}
