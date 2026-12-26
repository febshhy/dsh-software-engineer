// Pure Wave 0..5 timeline, telemetry, insight cards, and revision delta renderers (Zero DOM, Zero I/O, Zero Async).

import { extractContextDiagrams } from "./context.render.js";
import type {
  UiAttemptView,
  UiContextSummary,
  UiGateMetric,
  UiResearchSummary,
  UiReviewDigest,
  UiSurfaceDigest,
  UiTimelineEvent,
  WorkflowUiSnapshot,
} from "./core.js";
import { diagramLabel, round1, wrapDiagramFrame } from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

export function renderTimelineAndTelemetry(
  timeline: readonly UiTimelineEvent[] | undefined,
  gateMetrics: readonly UiGateMetric[] | undefined,
  msg: MsgFn,
  prefix: string,
): string {
  const hasTimeline = Boolean(timeline && timeline.length > 1);
  const hasMetrics = Boolean(gateMetrics && gateMetrics.length > 0);
  if (!hasTimeline && !hasMetrics) {
    return "";
  }

  let timelineSvg = "";
  if (hasTimeline && timeline) {
    const items = timeline.slice(-24);
    const stepW = 92;
    const padX = 18;
    const width = padX * 2 + items.length * stepW;
    const height = 74;
    const timelineKindClass: Record<string, string> = {
      rewind: "timelineNodeRewind",
      gate: "timelineNodeGate",
      commit: "timelineNodeCommit",
    };

    function formatTimelineDuration(ms: number | undefined): string {
      if (ms === undefined || ms <= 0) {
        return "";
      }
      if (ms >= 60_000) {
        return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
      }
      if (ms >= 1_000) {
        return `${Math.round(ms / 100) / 10}s`;
      }
      return `${ms}ms`;
    }

    const nodes = items
      .map((ev, i) => {
        const cx = round1(padX + i * stepW + stepW / 2);
        const cy = 34;
        const cls = timelineKindClass[ev.kind] ?? "timelineNodeBase";
        const line =
          i > 0
            ? `<line class="protocolEdge" x1="${round1(cx - stepW + 8)}" y1="${cy}" x2="${round1(cx - 8)}" y2="${cy}" />`
            : "";
        const dur = formatTimelineDuration(ev.durationMs);
        const tag = [ev.wave !== undefined ? `W${ev.wave}` : "", ev.label, dur]
          .filter(Boolean)
          .join(" · ");
        const seqLabel = dur ? `#${ev.seq} · ${dur}` : `#${ev.seq}`;
        return `${line}<g class="${cls}"><title>${escapeHtml(`#${ev.seq} ${tag}`)}</title><circle cx="${cx}" cy="${cy}" r="7" /><text class="timelineLabel" x="${cx}" y="58" text-anchor="middle">${diagramLabel(ev.label, 12)}</text><text class="timelineSeq" x="${cx}" y="16" text-anchor="middle">${escapeHtml(seqLabel)}</text></g>`;
      })
      .join("");
    const title = msg("executionTimeline");
    timelineSvg = wrapDiagramFrame(
      title,
      `timeline:${prefix}`,
      `<svg class="protocolSvg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${nodes}</svg>`,
      `${items.length} events`,
    );
  }

  let metricsHtml = "";
  if (hasMetrics && gateMetrics) {
    const verdictBadge: Record<string, string> = { PASS: "badgeSuccess", FAIL: "badgeDanger" };
    const cards = gateMetrics
      .map((g) => {
        const cls = (g.verdict && verdictBadge[g.verdict]) || "";
        const pills = Object.entries(g.metrics)
          .map(
            ([k, v]) => `<span class="routePill">${escapeHtml(k)}=${escapeHtml(String(v))}</span>`,
          )
          .join("");
        return `<div class="telemetryRow"><span class="badge ${cls}">${escapeHtml(g.gate)}${g.verdict ? ` ${escapeHtml(g.verdict)}` : ""}</span><div class="telemetryPills">${pills}</div></div>`;
      })
      .join("");
    metricsHtml = `<div class="telemetryList">${cards}</div>`;
  }

  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-telemetry-title"><div class="sectionHeader"><h3 id="${prefix}-telemetry-title" class="sectionTitle">${escapeHtml(msg("executionTelemetry"))}</h3></div>${timelineSvg}${metricsHtml}</section>`;
}

export function renderWaveInsightsSection(
  data: {
    readonly contextSummary?: UiContextSummary;
    readonly research?: UiResearchSummary;
    readonly surfaces?: readonly UiSurfaceDigest[];
    readonly review?: UiReviewDigest;
  },
  msg: MsgFn,
  prefix: string,
): string {
  const blocks: string[] = [];

  if (data.contextSummary && data.contextSummary.domainObjects.length > 0) {
    const objs = data.contextSummary.domainObjects;
    const extracted = extractContextDiagrams(objs);
    const scopeByName = new Map(extracted.scopes.map((s) => [s.name, s]));
    const fxCountByNode = new Map<string, number>();
    for (const fx of extracted.effects) {
      fxCountByNode.set(fx.fromNode, (fxCountByNode.get(fx.fromNode) ?? 0) + 1);
    }
    const domainList = `<div class="insightBlock"><strong class="insightSubTitle">Domains (${objs.length})</strong><ul class="contextTraces">${objs
      .slice(0, 64)
      .map((d) => {
        const key = `${d.domain}.${d.object}`;
        const scope = scopeByName.get(key);
        const stateCount = scope?.states.length ?? 0;
        const txCount = scope?.transitions.length ?? 0;
        const fxCount = fxCountByNode.get(key) ?? 0;
        return `<li><strong>${escapeHtml(key)}</strong> — ${stateCount} states · ${txCount} transitions · ${fxCount} fx</li>`;
      })
      .join("")}</ul></div>`;
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-context:${prefix}"><span>${escapeHtml(msg("contextScope"))}</span><span class="sectionMeta"><span class="stagePill">${objs.length} objects</span></span></summary><div class="protocolBody insightGrid">${domainList}</div></details>`,
    );
  }

  if (data.research) {
    const r = data.research;
    const badges = [
      r.knownCount ? `<span class="badge badgeSuccess">KNOWN ${r.knownCount}</span>` : "",
      r.unknownCount ? `<span class="badge badgeWarning">UNKNOWN ${r.unknownCount}</span>` : "",
      r.contestedCount
        ? `<span class="badge badgeDanger">CONTESTED ${r.contestedCount}</span>`
        : "",
      r.verifiedClaims
        ? `<span class="badge badgeSuccess">Verified ${r.verifiedClaims}</span>`
        : "",
      r.disputedClaims ? `<span class="badge badgeDanger">Disputed ${r.disputedClaims}</span>` : "",
      r.coverageGaps ? `<span class="badge badgeWarning">Gaps ${r.coverageGaps}</span>` : "",
      r.refCounts
        ? `<span class="routePill">Refs: ${r.refCounts.repo} repo · ${r.refCounts.ref} ref · ${r.refCounts.doc} doc</span>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    const threads = r.threads.length
      ? `<ul class="contextTraces">${r.threads.map((t) => `<li><strong>${escapeHtml(t.slug)}</strong>${t.synopsis ? ` — ${escapeHtml(t.synopsis)}` : ""} (${t.gapCount} gaps, ${t.questionCount} Qs)</li>`).join("")}</ul>`
      : "";
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-research:${prefix}"><span>${escapeHtml(msg("researchMatrix"))}</span><span class="sectionMeta">${r.threads.length} threads</span></summary><div class="protocolBody"><div class="insightPillRow">${badges}</div>${threads}</div></details>`,
    );
  }

  if (data.surfaces && data.surfaces.length > 0) {
    const rows = data.surfaces
      .map((s) => {
        const vBadge = (name: string, ok: boolean) =>
          `<span class="badge ${ok ? "badgeSuccess" : "badgeWarning"}">${ok ? "✓" : "○"} ${name}</span>`;
        return `<div class="surfaceRow"><div class="bandRow"><strong>${escapeHtml(s.file)}</strong><span class="stagePill">${escapeHtml(s.type)}</span></div>${s.job ? `<p class="alertDetail">${escapeHtml(s.job)}</p>` : ""}<div class="insightPillRow">${vBadge("loading", s.voidStates.loading)}${vBadge("empty", s.voidStates.empty)}${vBadge("error", s.voidStates.error)}${vBadge("denied", s.voidStates.denied)}</div></div>`;
      })
      .join("");
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-surfaces:${prefix}"><span>${escapeHtml(msg("surfaceMatrix"))}</span><span class="sectionMeta">${data.surfaces.length}</span></summary><div class="protocolBody">${rows}</div></details>`,
    );
  }

  if (data.review) {
    const rv = data.review;
    const reviewVerdictBadge: Record<string, string> = {
      PASS: "badgeSuccess",
      FAIL: "badgeDanger",
    };
    const vCls = reviewVerdictBadge[rv.verdict] ?? "";
    const pills = [
      `<span class="badge ${vCls}">${escapeHtml(rv.verdict)}</span>`,
      `<span class="badge ${rv.blockers.length ? "badgeDanger" : ""}">Blockers: ${rv.blockers.length}</span>`,
      `<span class="badge ${rv.gaps.length ? "badgeWarning" : ""}">Gaps: ${rv.gaps.length}</span>`,
      rv.weakCount ? `<span class="badge">Weak: ${rv.weakCount}</span>` : "",
      rv.backArcTarget
        ? `<span class="routePill">Back-Arc: ${escapeHtml(rv.backArcTarget)}</span>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    const passes = rv.passFindings.length
      ? `<ul class="contextTraces">${rv.passFindings.map((p) => `<li><strong>${escapeHtml(p.area)}</strong>: ${escapeHtml(p.verdict)} (${p.blockers} blockers, ${p.gaps} gaps)</li>`).join("")}</ul>`
      : "";
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-review:${prefix}"><span>${escapeHtml(msg("reviewScorecard"))}</span><span class="sectionMeta">${escapeHtml(rv.verdict)}</span></summary><div class="protocolBody"><div class="insightPillRow">${pills}</div>${passes}</div></details>`,
    );
  }

  if (!blocks.length) {
    return "";
  }
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-insights-title"><div class="sectionHeader"><h3 id="${prefix}-insights-title" class="sectionTitle">${escapeHtml(msg("waveInsights"))}</h3><span class="sectionMeta">${blocks.length}</span></div><div class="protocolList">${blocks.join("")}</div></section>`;
}

export interface RevisionDeltaRow {
  readonly nodeId: string;
  readonly role: string;
  readonly priorVerdict: string;
  readonly currentVerdict: string;
  readonly changed: boolean;
}

export interface RevisionDeltaSummary {
  readonly priorAttemptCount: number;
  readonly updatedFileCount: number;
  readonly rows: readonly RevisionDeltaRow[];
}

/** Pure projection: compare prior invalidated attempts against current active attempts after a rewind. */
export function computeRevisionDelta(snap: WorkflowUiSnapshot): RevisionDeltaSummary | null {
  const prior = snap.attempts.filter((a) => a.invalidated);
  if (prior.length === 0 && !snap.lastRewind) {
    return null;
  }
  const latestPriorByNode = new Map<string, UiAttemptView>();
  for (const a of prior) {
    latestPriorByNode.set(a.nodeId, a);
  }
  const latestCurrentByNode = new Map<string, UiAttemptView>();
  for (const a of snap.attempts) {
    if (!a.invalidated) {
      latestCurrentByNode.set(a.nodeId, a);
    }
  }
  const rows: RevisionDeltaRow[] = [];
  for (const [nodeId, prev] of latestPriorByNode) {
    const cur = latestCurrentByNode.get(nodeId);
    const priorVerdict = prev.verdict ?? prev.result ?? prev.status;
    const currentVerdict = cur ? (cur.verdict ?? cur.result ?? cur.status) : "pending";
    rows.push({
      nodeId,
      role: prev.role,
      priorVerdict,
      currentVerdict,
      changed: priorVerdict !== currentVerdict,
    });
  }
  const rewindAt = snap.lastSignOffRewindAtMs;
  const updatedFileCount =
    rewindAt === undefined
      ? 0
      : snap.artifacts.filter((a) => a.mtimeMs !== undefined && a.mtimeMs > rewindAt).length;
  return { priorAttemptCount: prior.length, updatedFileCount, rows };
}

export function renderRevisionDeltaCard(snap: WorkflowUiSnapshot, msg: MsgFn): string {
  const delta = computeRevisionDelta(snap);
  if (!delta) {
    return "";
  }
  const pills = [
    `<span class="badge">${delta.priorAttemptCount} prior attempts</span>`,
    delta.updatedFileCount > 0
      ? `<span class="badge badgeActive">${delta.updatedFileCount} updated files</span>`
      : "",
    snap.review
      ? `<span class="badge ${snap.review.verdict === "PASS" ? "badgeSuccess" : "badgeWarning"}">Review: ${escapeHtml(snap.review.verdict)} (${snap.review.blockers.length}B · ${snap.review.gaps.length}G)</span>`
      : "",
  ]
    .filter(Boolean)
    .join("");
  const rowsHtml =
    delta.rows.length > 0
      ? `<ul class="contextTraces">${delta.rows
          .slice(0, 16)
          .map(
            (r) =>
              `<li><strong>${escapeHtml(r.nodeId)}</strong> (${escapeHtml(r.role)}): ${escapeHtml(r.priorVerdict)} → <strong>${escapeHtml(r.currentVerdict)}</strong>${r.changed ? ' <span class="badge badgeSuccess">updated</span>' : ""}</li>`,
          )
          .join("")}</ul>`
      : "";
  return `<details class="panelCard graphSpanFull" open><summary class="protocolSummary" data-focus-key="revision-delta"><span>${escapeHtml(msg("revisionDeltaTitle"))}</span><span class="sectionMeta">${pills}</span></summary><div class="protocolBody">${rowsHtml}</div></details>`;
}
