import fs from "node:fs";
import path from "node:path";
import {
  isGateName,
  isRecord,
  type UiAdrDigest,
  type UiArtifactLink,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type UiInvariantView,
  type UiProtocolBlock,
  type UiSnapshotExtras,
  type UiWaveTask,
  type WaveTaskStage,
} from "./core.js";
import { parseContextDocument, type UiObservedTrace, type UiSurfaceDigest } from "./extract.js";
import {
  extractProtocolBlocksFromMarkdown,
  parseAdrMetadata,
  parseArchitectureMarkdown,
  parseOverviewMarkdown,
  parseResearchDocs,
  parseReviewMarkdown,
  parseSurfaceMarkdown,
} from "./indexer.markdown.js";
import { stripBlankEdgeLines } from "./protocol.syntax.js";

const MAX_HANDOFF_READ_BYTES = 524_288;
const MAX_CONTEXT_FILE_BYTES = 131_072;

function isFsMissingOrAccessError(err: unknown): boolean {
  if (!isRecord(err) || typeof err.code !== "string") return false;
  return (
    err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES" || err.code === "ELOOP"
  );
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
}

function statSafeRegularFile(
  rootReal: string,
  fullPath: string,
):
  | { readonly safe: true; readonly mtimeMs: number; readonly size: number }
  | { readonly safe: false } {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return { safe: false };
    const real = fs.realpathSync(fullPath);
    if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { safe: false };
    return { safe: true, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch (err) {
    if (!isFsMissingOrAccessError(err)) throw err;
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
  } catch (err) {
    if (!isFsMissingOrAccessError(err)) throw err;
    return false;
  }
}

function collectUnitTraceFlows(
  unitId: string,
  sourcePath: string,
  traces: unknown,
  out: UiProtocolBlock[],
): void {
  if (!isRecord(traces) || traces.tag !== "Traces" || !Array.isArray(traces.flows)) return;
  for (const flow of traces.flows.slice(0, 32)) {
    if (
      !isRecord(flow)
      || typeof flow.id !== "string"
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(flow.id)
    ) {
      continue;
    }
    if (typeof flow.trace !== "string" || !flow.trace.trim() || flow.trace.length > 32_768) {
      continue;
    }
    out.push({
      sourcePath,
      label: `Expected test · ${unitId} · ${flow.id}`,
      text: flow.trace,
    });
  }
}

function collectGateCriteria(gates: unknown): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  if (!isRecord(gates)) return out;
  for (const [gk, gv] of Object.entries(gates)) {
    if (!isGateName(gk)) continue;
    const items = asStringArray(gv).slice(0, 8);
    if (items.length > 0) out[gk] = items;
  }
  return out;
}

function parseHandoffJsonReadOnly(
  fullPath: string,
  sourcePath?: string,
): {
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
      if (sourcePath) collectUnitTraceFlows(item.id, sourcePath, traces, protocols);
      const dependsOn = asStringArray(item.dependsOn);
      const requiredGates = Array.isArray(item.requiredGates)
        ? item.requiredGates.filter(isGateName)
        : [];
      const ri = isRecord(item.roleInputs) ? item.roleInputs : undefined;
      const codeWp = isRecord(ri?.code) ? asStringArray(ri.code.writePaths) : [];
      const testWp = isRecord(ri?.tests) ? asStringArray(ri.tests.writePaths) : [];
      const writePaths = [...new Set([...codeWp, ...testWp])];
      const frIds = asStringArray(item.frIds);
      const invariantSlugs = asStringArray(item.invariantSlugs);
      const domainShapes = asStringArray(item.domainShapes);
      const errorTypes = asStringArray(item.errorTypes);
      const portDeps = asStringArray(item.portDeps);
      const requirements = isRecord(ri?.code)
        ? asStringArray(ri.code.requirements).slice(0, 12)
        : [];
      const testCases = isRecord(ri?.tests) ? asStringArray(ri.tests.cases).slice(0, 12) : [];
      const gateCriteria = collectGateCriteria(ri?.gates);
      const protocolReason =
        isRecord(traces)
        && traces.tag === "None"
        && typeof traces.reason === "string"
        && traces.reason.trim()
          ? traces.reason.trim().slice(0, 140)
          : undefined;
      units.push({
        id: item.id,
        ...(typeof item.slug === "string" && item.slug.trim() ? { slug: item.slug.trim() } : {}),
        ...(typeof item.waveGroup === "number" && Number.isInteger(item.waveGroup)
          ? { waveGroup: item.waveGroup }
          : {}),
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
    const meta = isRecord(parsed.metadata) ? parsed.metadata : undefined;
    const frCoverage = meta ? asStringArray(meta.frCoverage) : [];
    const verifiedInvariants = meta ? asStringArray(meta.verifiedInvariants) : [];
    const deferredFrs = meta ? asStringArray(meta.deferredFrs) : [];
    const summaryText =
      meta && typeof meta.summary === "string" && meta.summary.trim().length > 0
        ? meta.summary.trim()
        : undefined;
    const variant =
      meta && typeof meta.variant === "string" && meta.variant.trim()
        ? meta.variant.trim()
        : undefined;
    const strategies = meta ? asStringArray(meta.strategies) : [];
    const sequence =
      meta && typeof meta.sequence === "number" && Number.isInteger(meta.sequence)
        ? meta.sequence
        : undefined;
    const summary: UiHandoffSummary | undefined =
      summaryText
      || frCoverage.length > 0
      || verifiedInvariants.length > 0
      || deferredFrs.length > 0
      || variant
        ? {
            ...(summaryText ? { summary: summaryText } : {}),
            frCoverage,
            verifiedInvariants,
            deferredFrs,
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

function listDirFilesSafe(
  rootReal: string,
  dirPath: string,
  filter: (name: string) => boolean,
): string[] {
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

const MAX_TEXT_MEMO_ENTRIES = 512;

function createTextMemoCache(maxEntries: number): {
  readonly get: (fullPath: string, mtimeMs: number, size: number) => string | undefined;
  readonly set: (fullPath: string, mtimeMs: number, size: number, text: string) => void;
} {
  const cache = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number; readonly text: string }
  >();
  return {
    get(fullPath, mtimeMs, size) {
      const hit = cache.get(fullPath);
      if (!hit || hit.mtimeMs !== mtimeMs || hit.size !== size) return undefined;
      cache.delete(fullPath);
      cache.set(fullPath, hit);
      return hit.text;
    },
    set(fullPath, mtimeMs, size, text) {
      if (cache.has(fullPath)) cache.delete(fullPath);
      else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(fullPath, { mtimeMs, size, text });
    },
  };
}

const textMemo = createTextMemoCache(MAX_TEXT_MEMO_ENTRIES);

function readSafeText(rootReal: string, fullPath: string, maxBytes = 262_144): string | undefined {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > maxBytes) return undefined;
  const cached = textMemo.get(fullPath, info.mtimeMs, info.size);
  if (cached !== undefined) return cached;
  try {
    const text = fs.readFileSync(fullPath, "utf8");
    textMemo.set(fullPath, info.mtimeMs, info.size, text);
    return text;
  } catch {
    return undefined;
  }
}

function readObservedTracesReadOnly(rootReal: string): readonly UiObservedTrace[] {
  const tracesDir = path.join(rootReal, ".dsh-traces");
  const files = listDirFilesSafe(rootReal, tracesDir, (f) => f.endsWith(".trace")).slice(0, 48);
  const out: UiObservedTrace[] = [];
  for (const file of files) {
    const text = readSafeText(rootReal, path.join(tracesDir, file), 32_768);
    if (text && text.trim()) {
      out.push({
        flowId: file.replace(/\.trace$/, ""),
        trace: stripBlankEdgeLines(text),
        sourcePath: `.dsh-traces/${file}`,
      });
    }
  }
  return out;
}

function extractSlotDigestsReadOnly(rootReal: string, slotFull: string): UiSnapshotExtras {
  const ctxText = readSafeText(rootReal, path.join(slotFull, ".context"), MAX_CONTEXT_FILE_BYTES);
  const contextSummary = ctxText ? parseContextDocument(ctxText) : undefined;
  const scratchDir = path.join(slotFull, "scratchs");
  const scratchFiles = listDirFilesSafe(rootReal, scratchDir, (f) => f.endsWith(".md"));
  const explore = scratchFiles
    .filter((f) => /^c\d/i.test(f))
    .slice(0, 8)
    .map((f) => readSafeText(rootReal, path.join(scratchDir, f), 131_072) ?? "")
    .filter(Boolean);
  const reviews = scratchFiles
    .filter((f) => /^rc\d/i.test(f))
    .slice(0, 8)
    .map((f) => readSafeText(rootReal, path.join(scratchDir, f), 131_072) ?? "")
    .filter(Boolean);
  const refIndex = readSafeText(rootReal, path.join(rootReal, "ref", "INDEX.md"), 131_072);
  const researchDir = path.join(slotFull, "researchs");
  const threads = listDirFilesSafe(rootReal, researchDir, (f) => f.endsWith(".md"))
    .slice(0, 12)
    .map((f) => ({
      slug: f.replace(/\.md$/, ""),
      text: readSafeText(rootReal, path.join(researchDir, f), 131_072) ?? "",
    }))
    .filter((t) => Boolean(t.text));
  const research = parseResearchDocs({
    explore,
    reviews,
    ...(refIndex ? { refIndex } : {}),
    threads,
  });
  const designsDir = path.join(slotFull, "designs");
  const designFiles = listDirFilesSafe(rootReal, designsDir, (f) => f.endsWith(".md"));
  const overviewFile = designFiles.find((f) => /^01[-_.]/.test(f));
  const archFile = designFiles.find((f) => /^02[-_.]/.test(f));
  const overview = overviewFile
    ? parseOverviewMarkdown(readSafeText(rootReal, path.join(designsDir, overviewFile)) ?? "")
    : undefined;
  const architecture = archFile
    ? parseArchitectureMarkdown(readSafeText(rootReal, path.join(designsDir, archFile)) ?? "")
    : undefined;
  const surfaces: UiSurfaceDigest[] = [];
  for (const f of designFiles.filter((name) => /surface\.md$/i.test(name)).slice(0, 24)) {
    const parsed = parseSurfaceMarkdown(f, readSafeText(rootReal, path.join(designsDir, f)) ?? "");
    if (parsed) surfaces.push(parsed);
  }
  const reviewText = readSafeText(rootReal, path.join(slotFull, "REVIEW.md"), 131_072);
  const passDocs = scratchFiles
    .filter((f) => /^p\d/i.test(f))
    .slice(0, 12)
    .map((f) => ({
      area: f.replace(/^p\d+[_-](?:review[_-])?/i, "").replace(/\.md$/, ""),
      text: readSafeText(rootReal, path.join(scratchDir, f), 131_072) ?? "",
    }))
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

const MAX_PROTOCOL_FILE_BYTES = 262_144;
const MAX_PROTOCOL_BLOCKS = 32;
const MAX_CONTEXT_READ_BYTES = 65_536;
const MAX_WAVE_TASKS = 24;

function extractSlotProtocolsReadOnly(
  rootReal: string,
  slotFull: string,
  slotDir: string,
): readonly UiProtocolBlock[] {
  const designsDir = path.join(slotFull, "designs");
  const files = listDirFilesSafe(rootReal, designsDir, (f) => f.endsWith(".md")).slice(0, 24);
  const results: UiProtocolBlock[] = [];
  for (const file of files) {
    if (results.length >= MAX_PROTOCOL_BLOCKS) break;
    const full = path.join(designsDir, file);
    const info = statSafeRegularFile(rootReal, full);
    if (!info.safe || info.size > MAX_PROTOCOL_FILE_BYTES) continue;
    try {
      const content = fs.readFileSync(full, "utf8");
      const found = extractProtocolBlocksFromMarkdown(
        `${slotDir}/designs/${file}`,
        file.replace(/\.md$/, ""),
        content,
      );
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

function detectProofTool(resultText: string): "quint" | "bend2" | "pbt_fuzz" | undefined {
  if (/\bquint\b/i.test(resultText)) return "quint";
  if (/\bbend2\b/i.test(resultText)) return "bend2";
  if (/\b(?:pbt_fuzz|pbt|hegel|fast-check|proptest|hypothesis|fuzz)\b/i.test(resultText)) {
    return "pbt_fuzz";
  }
  return undefined;
}

function parseInvariantStatusReadOnly(
  rootReal: string,
  fullPath: string,
): "PROVED" | "FAILED" | "UNKNOWN" {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > MAX_CONTEXT_READ_BYTES) return "UNKNOWN";
  try {
    const text = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "");
    const explicitVerdict =
      /^##[ \t]+Verdict:[ \t]*(PROVED|UNVERIFIED|COUNTEREXAMPLE|PASS|FAIL(?:ED)?)\b/im.exec(text);
    if (explicitVerdict) {
      const v = explicitVerdict[1]!.toUpperCase();
      if (v === "PROVED" || v === "PASS") return "PROVED";
      if (v === "COUNTEREXAMPLE" || v === "FAIL" || v === "FAILED") return "FAILED";
      return "UNKNOWN";
    }
    if (/\b(?:FAIL(?:ED)?|COUNTEREXAMPLE|VIOLAT(?:ED|ION)|DISPROVED)\b/i.test(text)) {
      return "FAILED";
    }
    if (/\b(?:PROVED|PASS(?:ED)?|VERIFIED|QED|NO\s+COUNTEREXAMPLE)\b/i.test(text)) return "PROVED";
    return "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

function parseAdrDigestReadOnly(
  rootReal: string,
  fullPath: string,
  id: string,
  relPath: string,
): UiAdrDigest {
  const info = statSafeRegularFile(rootReal, fullPath);
  if (!info.safe || info.size > MAX_CONTEXT_READ_BYTES) return { id, title: id, path: relPath };
  try {
    const text = fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "");
    const heading = text.match(/^#\s+(?:ADR-\d+[:\s—–-]+)?(.+)$/m)?.[1]?.trim();
    const status = text.match(/^(?:\*\*)?Status(?:\*\*)?:\s*(.+)$/im)?.[1]?.trim();
    let title = id;
    if (heading) title = heading.length > 100 ? `${heading.slice(0, 97)}...` : heading;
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
    const entries = fs
      .readdirSync(waveRoot)
      .filter((name) => !name.startsWith("."))
      .sort();
    const tasks: UiWaveTask[] = [];
    for (const slug of entries) {
      if (tasks.length >= MAX_WAVE_TASKS) break;
      const slotFull = path.join(waveRoot, slug);
      if (!isSafeDir(rootReal, slotFull)) continue;
      const slotDir = `.wave/${slug}`;
      const contextPath = path.join(slotFull, ".context");
      const contextInfo = statSafeRegularFile(rootReal, contextPath);
      const designFiles = listDirFilesSafe(rootReal, path.join(slotFull, "designs"), (f) =>
        f.endsWith(".md"),
      );
      const reviewInfo = statSafeRegularFile(rootReal, path.join(slotFull, "REVIEW.md"));
      const handoffFiles = listDirFilesSafe(rootReal, slotFull, (f) => /^\.\d{2}\.impl$/.test(f));
      let unitCount: number | undefined;
      const protocols: UiProtocolBlock[] = [
        ...extractSlotProtocolsReadOnly(rootReal, slotFull, slotDir),
      ];
      if (handoffFiles.length > 0) {
        const latestHandoff = handoffFiles[handoffFiles.length - 1]!;
        const parsed = parseHandoffJsonReadOnly(
          path.join(slotFull, latestHandoff),
          `${slotDir}/${latestHandoff}`,
        );
        if (parsed.ok) {
          unitCount = parsed.units.length;
          protocols.push(...(parsed.protocols ?? []));
        }
      }

      function resolveTaskStage(): WaveTaskStage {
        if (handoffFiles.length > 0) return "Handoff";
        if (reviewInfo.safe) return "Review";
        if (designFiles.length > 0) return "Designing";
        if (contextInfo.safe) return "Context";
        return "Empty";
      }

      const stage = resolveTaskStage();
      const artifactCount =
        (contextInfo.safe ? 1 : 0)
        + designFiles.length
        + (reviewInfo.safe ? 1 : 0)
        + handoffFiles.length;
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
        ...(ctx?.problem
          ? { problem: ctx.problem.length > 160 ? `${ctx.problem.slice(0, 157)}...` : ctx.problem }
          : {}),
        ...(ctx && ctx.domainObjects.length > 0 ? { domainObjects: ctx.domainObjects } : {}),
        ...(protocols.length > 0 ? { protocols } : {}),
        artifactCount,
        handoffFiles,
        ...(contextInfo.safe ? { hasContext: true } : {}),
        ...(reviewInfo.safe ? { hasReview: true } : {}),
        ...(unitCount !== undefined ? { unitCount } : {}),
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      });
    }
    return tasks.sort(
      (a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || a.slug.localeCompare(b.slug),
    );
  } catch {
    return [];
  }
}

/** Lazy, strictly read-only wave-attributed .wave/<slot>/ artifact & handoff indexer. */
export function indexSlotArtifactsReadOnly(
  workspace: string,
  slotDir: string,
  preferredHandoffFile?: string,
): SlotIndexResult {
  try {
    const rootReal = fs.realpathSync(workspace);
    const slotFull = path.resolve(rootReal, slotDir);
    if (!slotFull.startsWith(`${rootReal}${path.sep}`)) {
      return { artifacts: [], handoffUnits: [], protocols: [], invariants: [], adrs: [] };
    }

    const artifacts: UiArtifactLink[] = [];
    const pushIfSafe = (full: string, link: Omit<UiArtifactLink, "exists" | "mtimeMs">) => {
      const info = statSafeRegularFile(rootReal, full);
      if (info.safe) artifacts.push({ ...link, exists: true, mtimeMs: info.mtimeMs });
    };

    // W0: Context, global reference index, research docs, challenge/re-challenge scratch notes
    pushIfSafe(path.join(slotFull, ".context"), {
      kind: "context",
      label: "Context",
      path: `${slotDir}/.context`,
      wave: 0,
    });
    pushIfSafe(path.join(rootReal, "ref", "INDEX.md"), {
      kind: "context",
      label: "Global Ref Index",
      path: "ref/INDEX.md",
      wave: 0,
    });
    for (const file of listDirFilesSafe(rootReal, path.join(slotFull, "researchs"), (f) =>
      f.endsWith(".md"),
    )) {
      pushIfSafe(path.join(slotFull, "researchs", file), {
        kind: "context",
        label: file.replace(/\.md$/, ""),
        path: `${slotDir}/researchs/${file}`,
        wave: 0,
      });
    }
    const scratchFiles = listDirFilesSafe(rootReal, path.join(slotFull, "scratchs"), (f) =>
      f.endsWith(".md"),
    );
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
    for (const file of listDirFilesSafe(rootReal, path.join(slotFull, "designs"), (f) =>
      f.endsWith(".md"),
    )) {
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
        const versions = fs
          .readdirSync(invDir)
          .filter((v) => /^v\d+$/.test(v))
          .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
        const latest = versions[versions.length - 1];
        if (!latest) continue;
        const resultFull = path.join(invDir, latest, "result.md");
        const relPath = `provness/${slotName}/${inv}/${latest}/result.md`;
        pushIfSafe(resultFull, {
          kind: "proof",
          label: `Proof ${inv}/${latest}`,
          path: relPath,
          wave: inv.startsWith("app-") ? 3 : 2,
        });
        if (isSafeRegularFile(rootReal, resultFull)) {
          const resultText = readSafeText(rootReal, resultFull, MAX_CONTEXT_READ_BYTES) ?? "";
          const stmt = resultText
            .match(/^##\s*(?:Invariant|Statement(?:\s*&\s*Assumptions)?)\s*\n+([^\n]+)/im)?.[1]
            ?.trim()
            .slice(0, 140);
          const tool = detectProofTool(resultText);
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
    for (const file of listDirFilesSafe(
      rootReal,
      path.join(rootReal, "benchmarks"),
      (f) => !f.startsWith("."),
    ).slice(0, 8)) {
      pushIfSafe(path.join(rootReal, "benchmarks", file), {
        kind: "proof",
        label: `Benchmark ${file}`,
        path: `benchmarks/${file}`,
        wave: 2,
      });
    }
    for (const file of listDirFilesSafe(
      rootReal,
      path.join(rootReal, "fitness"),
      (f) => !f.startsWith("."),
    ).slice(0, 8)) {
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
    pushIfSafe(path.join(slotFull, "REVIEW.md"), {
      kind: "review",
      label: "Review",
      path: `${slotDir}/REVIEW.md`,
      wave: 3,
    });
    const adrs: UiAdrDigest[] = [];
    for (const file of listDirFilesSafe(rootReal, path.join(rootReal, "adr"), (f) =>
      /^ADR-\d+\.md$/.test(f),
    ).slice(-5)) {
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
    const orderedImpl =
      preferredHandoffFile && implFiles.includes(preferredHandoffFile)
        ? [preferredHandoffFile, ...implFiles.filter((f) => f !== preferredHandoffFile)]
        : implFiles;
    for (const file of implFiles) {
      pushIfSafe(path.join(slotFull, file), {
        kind: "handoff",
        label: `Handoff ${file}`,
        path: `${slotDir}/${file}`,
        wave: 4,
      });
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
    return {
      artifacts,
      handoffUnits,
      protocols,
      invariants,
      adrs,
      ...digests,
      ...(handoffSummary ? { handoffSummary } : {}),
    };
  } catch {
    return { artifacts: [], handoffUnits: [], protocols: [], invariants: [], adrs: [] };
  }
}

export {
  hydrateSnapshotFromJournalReadOnly,
  hydrateSnapshotFromJournalReadOnlyAsync,
  parseVerifiedJournalFrame,
} from "./indexer.journal.js";
