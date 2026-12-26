import assert from "node:assert/strict";
import test from "node:test";
import { parseClosingResult } from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import {
  ALL_WORKER_ROLES,
  type GateName,
  type WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  canonicalizeWorkspacePath,
  evaluatePreToolPure,
  normalizeToolExecution,
} from "../../packages/dsh-software-engineer/src/guards.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { baseImplState } from "./dsl.workflow.js";

function readBaseSeed(): number {
  const raw = process.env.DSH_FUZZ_SEED;
  if (raw && /^\d+$/.test(raw)) {
    return Number(raw) >>> 0 || 0x5eed_0000;
  }
  return 0x5eed_0000;
}

const BASE_SEED = readBaseSeed();

function makeRng(offset: number): () => number {
  let s = (BASE_SEED + offset) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/**
 * Delta-debugging (ddmin) counterexample shrinker: reduces a failing command trace
 * to a minimal failing subsequence for instant root-cause triage.
 */
function _shrinkSequence<T>(
  seq: readonly T[],
  fails: (candidate: readonly T[]) => boolean,
): readonly T[] {
  let best = [...seq];
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  while (chunkSize >= 1 && best.length > 1) {
    let shrunk = false;
    for (let i = 0; i < best.length; i += chunkSize) {
      const candidate = [...best.slice(0, i), ...best.slice(i + chunkSize)];
      if (candidate.length > 0 && fails(candidate)) {
        best = candidate;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) {
      if (chunkSize === 1) {
        break;
      }
      chunkSize = Math.floor(chunkSize / 2);
    }
  }
  return best;
}

function assertNoPrototypePollution(): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal(proto.polluted, undefined, "Object.prototype was polluted");
  assert.equal(proto.isAdmin, undefined, "Object.prototype was polluted");
}

test("Fuzz F1: Adversarial path canonicalization never crashes, never escapes workspace, and preserves idempotence", () => {
  const rng = makeRng(1);
  const segments = [
    "",
    ".",
    "..",
    "...",
    "src",
    "tests",
    ".wave",
    ".dsh-workflows",
    ".git",
    "adr",
    "ADR-001.md",
    "core.ts",
    "%2e%2e",
    "\\..",
    "a\\b",
    "\0",
    "\x07",
    " ",
    "  ",
    "C:",
    "etc",
    "passwd",
    "provness",
    "v1",
    "__proto__",
    "constructor",
  ];
  const seps = ["/", "//", "\\", "/./", "/../"];
  const impl = baseImplState();

  for (let i = 0; i < 1500; i++) {
    const count = 1 + Math.floor(rng() * 6);
    let raw = rng() < 0.2 ? "/" : "";
    for (let j = 0; j < count; j++) {
      if (j > 0) {
        raw += pick(rng, seps);
      }
      raw += pick(rng, segments);
    }

    const canon = canonicalizeWorkspacePath(raw);
    if (canon !== null) {
      assert.equal(canon.startsWith("/"), false, `canonical path must be relative: ${canon}`);
      assert.equal(canon.includes("\0"), false, `canonical path must not contain NUL: ${canon}`);
      assert.equal(
        canon.split("/").includes(".."),
        false,
        `canonical path must not contain '..': ${canon}`,
      );
      if (canon !== "") {
        assert.equal(
          canonicalizeWorkspacePath(canon),
          canon,
          `canonicalizeWorkspacePath must be idempotent for '${canon}'`,
        );
      }
    }

    const decision = evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: raw,
      isExistingFile: false,
    });
    assert.ok(decision.kind === "allow" || decision.kind === "deny");
    if (
      canon === null
      || canon.startsWith(".wave/.dsh-workflows")
      || canon === ".wave/.dsh-workflows"
    ) {
      assert.equal(
        decision.kind,
        "deny",
        `escaped or reserved path '${raw}' must be denied (DSH_FUZZ_SEED=${BASE_SEED})`,
      );
    }
  }
  assertNoPrototypePollution();
});

test("Fuzz F2: Shell injection & bypass fuzzing never crashes and never lets metacharacters or forbidden targets slip past guards", () => {
  const rng = makeRng(2);
  const readyCoord = baseImplState({ passedGates: ["GATE_BEH"], workerScopes: {} });
  const activeWorker = baseImplState();
  const baseCmds = [
    "git add -- src/core.ts",
    'git commit -m "ok"',
    "git status",
    "git diff",
    "npm test",
    "cat src/core.ts",
    "rm -rf -- .wave/fuzz-slot",
  ];
  const shellInjections = [
    "; rm -rf src",
    "&& git push --force",
    "|| cat /etc/passwd",
    "| sh",
    "$(whoami)",
    "`id`",
    "\nrm -rf .wave/.dsh-workflows",
    " .wave/.dsh-workflows/state.json",
  ];
  const gitBypassCmds = [
    "git commit --no-verify -m ok",
    "git add -A",
    "git add .",
    "git push --force origin main",
    "git -c core.hooksPath=/tmp commit -m ok",
  ];

  for (let i = 0; i < 1500; i++) {
    const cmd =
      rng() < 0.8 ? pick(rng, baseCmds) + pick(rng, shellInjections) : pick(rng, gitBypassCmds);
    const normalized = normalizeToolExecution(
      {
        name: "bash",
        signal: new AbortController().signal,
        agent: { id: "root" },
        arguments: { command: cmd },
      },
      () => false,
    );
    assert.ok(normalized !== null);

    const coordDecision = evaluatePreToolPure(readyCoord, { ...normalized, isCoordinator: true });
    assert.equal(
      coordDecision.kind,
      "deny",
      `coordinator must deny injected command: ${JSON.stringify(cmd)} (DSH_FUZZ_SEED=${BASE_SEED})`,
    );

    const workerCmd = `${pick(rng, ["cat", "grep", "git add", "git commit -m x", "node -e"])} ${pick(rng, ["tests/core.conformance.test.ts", ".wave/fuzz-slot/.context", ".wave/.dsh-workflows/x", "src/core.ts && git push"])}`;
    const workerDecision = evaluatePreToolPure(activeWorker, {
      sessionId: "w-code",
      operation: "exec",
      targetPath: "",
      command: workerCmd,
      isExistingFile: false,
    });
    assert.equal(
      workerDecision.kind,
      "deny",
      `Ui.code must deny forbidden/mutating shell command: ${workerCmd} (DSH_FUZZ_SEED=${BASE_SEED})`,
    );
  }
  assertNoPrototypePollution();
});

test("Fuzz F3: Untrusted handoff bytes and closing RESULT blocks never crash, never pollute prototypes, and never fabricate GATE PASS", () => {
  const rng = makeRng(3);
  const handoffSamples: Buffer[] = [
    Buffer.from(""),
    Buffer.from("{}"),
    Buffer.from("[]"),
    Buffer.from("null"),
    Buffer.from('{"__proto__":{"polluted":true},"version":2}'),
    Buffer.from('{"constructor":{"prototype":{"isAdmin":true}}}'),
    Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x7b, 0x7d]),
    Buffer.from('{"version":2,"metadata":{"sequence":1},"units":['.repeat(50)),
  ];

  const jsonTokens = [
    "{",
    "}",
    "[",
    "]",
    ":",
    ",",
    '"',
    "version",
    "2",
    "units",
    "null",
    "true",
    "false",
    "1e309",
    "-1",
    "__proto__",
    "GATE_BEH",
    "\\u0000",
  ];
  for (let i = 0; i < 1000; i++) {
    let buf: Buffer;
    if (i < handoffSamples.length) {
      buf = handoffSamples[i]!;
    } else {
      const len = 1 + Math.floor(rng() * 18);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += pick(rng, jsonTokens);
      }
      buf = Buffer.from(s, "utf8");
    }
    const res = parseHandoffBytes(buf, 1);
    assert.equal(typeof res.ok, "boolean");
  }

  const gates: readonly GateName[] = ["GATE_BEH", "GATE_PERF", "GATE_RUN", "GATE_SEC", "GATE_DOCS"];
  const allRoles: readonly WorkerRole[] = ALL_WORKER_ROLES;
  const statuses = ["done", "failed", "evolved", "bogus", ""];
  const verdicts = ["PASS", "FAIL", "PROVED", "TBD", ""];
  const badExits = [[1], [0, 1], [], "0", null];

  for (let i = 0; i < 1000; i++) {
    const role = rng() < 0.6 ? pick(rng, gates) : pick(rng, allRoles);
    const stopReason = rng() < 0.8 ? "completed" : pick(rng, ["aborted", "error", "timeout", ""]);
    const observeObj = {
      exitStatuses: pick(rng, badExits),
      incomplete: rng() < 0.2,
      TEST_PASSED: rng() < 0.5 ? 0 : -1,
      TEST_FAILED: rng() < 0.5 ? 1 : "TBD",
      SECRET_HITS: 1,
      __proto__: { polluted: true },
    };
    let body: string;
    if (rng() < 0.15) {
      body = `---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ${"x".repeat(4200)}\n---END---`;
    } else if (rng() < 0.3) {
      body = `---RESULT---\nSTATUS: ${pick(rng, statuses)}\nVERDICT: ${pick(rng, verdicts)}\nOBSERVE: ${JSON.stringify(observeObj)}\n---END---`;
    } else {
      body = `---RESULT---\nSTATUS: ${pick(rng, statuses)}\nOBSERVE: ${JSON.stringify(observeObj)}\nVERDICT: ${pick(rng, verdicts)}\n---END---`;
    }

    const res = parseClosingResult(stopReason, [{ type: "text", text: body }], role);
    assert.ok(res.verdict === "PASS" || res.verdict === "FAIL");
    if ((gates as readonly string[]).includes(role)) {
      assert.equal(
        res.verdict,
        "FAIL",
        `adversarial/bad-exit ${role} payload must never fabricate PASS (DSH_FUZZ_SEED=${BASE_SEED})`,
      );
    }
  }
  assertNoPrototypePollution();
});
