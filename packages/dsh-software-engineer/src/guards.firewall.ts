import {
  type GuardDecision,
  HANDOFF_FILE_PATTERN,
  type WorkerRole,
  type WriteScope,
} from "./core.types.js";
import { canonicalizeWorkspacePath, matchesScope, underPath } from "./guards.routes.js";

function extractRciIndex(writeScope?: WriteScope): string | null {
  if (!writeScope || writeScope.tag !== "Prefixes") {
    return null;
  }
  for (const prefix of writeScope.prefixes) {
    const match = /(?:^|\/)scratchs\/rc(\d+)_/.exec(prefix);
    if (match) {
      return match[1]!;
    }
  }
  return null;
}

export function evaluatePipelineReadFirewall(
  slotDir: string,
  role: WorkerRole,
  target: string,
  revisedModel = false,
  writeScope?: WriteScope,
): GuardDecision {
  const slot = canonicalizeWorkspacePath(slotDir);
  const coversSlot =
    Boolean(slot)
    && (target === "" || target === "." || slot === target || slot!.startsWith(`${target}/`));
  if (coversSlot) {
    return {
      kind: "deny",
      reason: `Context firewall (${role}): broad reads/searches must not include the workflow slot; select assigned files or a permitted subtree.`,
    };
  }
  const deny = (detail: string): GuardDecision => ({
    kind: "deny",
    reason: `Context firewall (${role}): reading '${target}' is forbidden (${detail}).`,
  });

  if (!slot || (target !== slot && !target.startsWith(`${slot}/`))) {
    switch (role) {
      case "W1.DESIGN_CORE":
        return deny(
          "W1.DESIGN_CORE is forbidden from reading the raw codebase outside the workflow slot",
        );
      case "W2.Si":
        return deny(
          "W2.Si reads designs/02-app-architecture.md only, never provness/ or raw codebase",
        );
      case "W2.FVi":
      case "W2.APP_DESIGN":
      case "W3.AFVi":
      case "W3.Pi":
      case "W3.REVIEW":
        return underPath(target, "provness")
          ? { kind: "allow" }
          : deny(`${role} may only read provness/ outside the workflow slot`);
      case "W4.ADR_WRITER":
        return underPath(target, "adr") || underPath(target, "provness")
          ? { kind: "allow" }
          : deny("W4.ADR_WRITER reads designs/*, adr/, and provness/ only");
      case "W4.IMPL_PROMPT":
        return underPath(target, "adr")
          || underPath(target, "provness")
          || underPath(target, "benchmarks")
          || underPath(target, "fitness")
          ? { kind: "allow" }
          : deny(
              "W4.IMPL_PROMPT may only read adr/, provness/, benchmarks/, and fitness/ outside the workflow slot",
            );
      case "W2.HARNESS":
        return underPath(target, "ref")
          ? deny("global ref/ is restricted to W0 nodes")
          : { kind: "allow" };
      default:
        return { kind: "allow" };
    }
  }

  const rel = target === slot ? "" : target.slice(slot.length + 1);
  const isResearch = rel === "researchs" || rel.startsWith("researchs/");
  const isSystemOverview = rel === "designs/01-system-overview.md";
  const isAppArch = rel === "designs/02-app-architecture.md";
  const isSurface = /^designs\/[^/]+-surface\.md$/.test(rel);
  const isDesign = isSystemOverview || isAppArch || isSurface;
  const isReviewMd = rel === "REVIEW.md";

  const isPiReview = /^scratchs\/p\d+_review_/.test(rel);
  const isRcReview = /^scratchs\/rc\d+_review_/.test(rel);
  const isExploreScratch = /^scratchs\/c\d+_/.test(rel);
  const isRef = rel === "ref" || rel.startsWith("ref/");

  switch (role) {
    case "W0.RCi": {
      const idx = extractRciIndex(writeScope);
      if (idx !== null) {
        const assigned =
          rel.startsWith(`scratchs/c${idx}_`) || rel.startsWith(`scratchs/rc${idx}_`);
        return assigned
          ? { kind: "allow" }
          : deny(`W0.RCi reads only assigned scratchs/c${idx}_* and scratchs/rc${idx}_*`);
      }
      return isExploreScratch || isRcReview
        ? { kind: "allow" }
        : deny("W0.RCi reads assigned scratchs/c<i>_* and scratchs/rc<i>_* only");
    }
    case "W0.REFS":
      return isRcReview
        ? { kind: "allow" }
        : deny(
            "W0.REFS reads scratchs/rc*_review_*.md inside the slot and global ref/INDEX.md only",
          );
    case "W0.RSi":
      return isExploreScratch || isRcReview || isResearch
        ? { kind: "allow" }
        : deny("W0.RSi reads assigned c<i>, rc<i>, researchs/, and global ref/INDEX.md only");
    case "W1.DESIGN_CORE":
      return isResearch || rel === ".context" || isSystemOverview
        ? { kind: "allow" }
        : deny("W1 reads researchs/*.md, .context and its existing output only");
    case "W2.FVi":
      return isSystemOverview || (revisedModel && isAppArch)
        ? { kind: "allow" }
        : deny(
            "FVi reads the assigned system overview; revised architecture is allowed only after a W2 rewind",
          );
    case "W2.APP_DESIGN":
      return isSystemOverview || rel === ".context" || isAppArch
        ? { kind: "allow" }
        : deny("W2.APP_DESIGN reads designs/01-system-overview.md, .context, and its output only");
    case "W2.HARNESS":
      return isDesign
        ? { kind: "allow" }
        : deny("W2.HARNESS reads designs/* only, never scratchs/, researchs/, ref/, or REVIEW.md");
    case "W2.Si":
      return isAppArch || (writeScope !== undefined && matchesScope(target, writeScope))
        ? { kind: "allow" }
        : deny("W2.Si reads designs/02-app-architecture.md and its own surface output only");
    case "W3.AFVi":
      return isAppArch || isSurface
        ? { kind: "allow" }
        : deny("W3.AFVi reads designs/02-app-architecture.md and designs/*-surface.md only");
    case "W3.Pi":
      return isDesign || isPiReview
        ? { kind: "allow" }
        : deny("W3.Pi reads designs/* and provness/ only, never W0 scratchs/ or researchs/");
    case "W3.REVIEW":
      return isPiReview || isReviewMd
        ? { kind: "allow" }
        : deny("W3.REVIEW reads scratchs/p*_review_*.md and provness/*/result.md only");
    case "W4.ADR_WRITER":
      return isDesign
        ? { kind: "allow" }
        : deny(
            "W4.ADR_WRITER reads designs/* and adr/ only, never scratchs/, researchs/, ref/, or REVIEW.md",
          );
    case "W4.IMPL_PROMPT":
      return isDesign || HANDOFF_FILE_PATTERN.test(rel)
        ? { kind: "allow" }
        : deny(
            "W4.IMPL_PROMPT reads designs/*, adr/, and provness/ only, never scratchs/, researchs/, ref/, or REVIEW.md",
          );
    default:
      return isRef
        ? deny("ref/ is global at repo root, not inside .wave/<slot>/")
        : { kind: "allow" };
  }
}
