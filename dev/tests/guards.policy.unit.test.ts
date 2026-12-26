import assert from "node:assert/strict";
import test from "node:test";
import type {
  PluginState,
  PositiveEpoch,
  SlotDir,
  ToolCallCheck,
  WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  evaluatePreToolPure,
  normalizeToolExecution,
  type PathOraclePort,
} from "../../packages/dsh-software-engineer/src/guards.js";
import { assertDeny, baseImplState } from "./dsl.workflow.js";

test("Unit G1: Pipeline read-isolation, clean-room blindness (read + shell), Ui.repair.code conformance lock, and Migration scope", () => {
  const slotDir = ".wave/c3" as SlotDir;
  const check = (
    state: PluginState,
    partial: Partial<ToolCallCheck> & Pick<ToolCallCheck, "sessionId" | "operation" | "targetPath">,
  ) => evaluatePreToolPure(state, { isExistingFile: false, ...partial });

  // 1. Pipeline per-role Context Firewall read isolation
  function pipeState(
    wave: 0 | 1 | 2 | 3 | 4,
    scopes: PluginState extends never
      ? never
      : Record<
          string,
          {
            role: WorkerRole;
            writeScope: { tag: "ReadOnly" } | { tag: "Prefixes"; prefixes: readonly string[] };
          }
        >,
    rewoundToW2 = false,
  ): PluginState {
    return {
      tag: "Pipeline",
      slotDir,
      wave,
      verificationTier: "pbt_fuzz",
      workerScopes: scopes,
      failureCounts: {},
      lastErrorSig: null,
      ...(rewoundToW2 ? { lastRewind: { wave: 2, reason: "Model revision" } } : {}),
    };
  }

  const w0 = pipeState(0, {
    "w-c1": {
      role: "W0.Ci",
      writeScope: { tag: "Prefixes", prefixes: [".wave/c3/scratchs/c1_a.md"] },
    },
    "w-rc1": {
      role: "W0.RCi",
      writeScope: { tag: "Prefixes", prefixes: [".wave/c3/scratchs/rc1_review_a.md"] },
    },
  });
  assert.equal(
    check(w0, { sessionId: "w-rc1", operation: "read", targetPath: ".wave/c3/scratchs/c1_a.md" })
      .kind,
    "allow",
  );
  assertDeny(
    check(w0, { sessionId: "w-rc1", operation: "read", targetPath: ".wave/c3/scratchs/c2_b.md" }),
    /Context firewall \(W0\.RCi\)/,
  );
  assert.equal(
    check(w0, {
      sessionId: "w-c1",
      operation: "exec",
      targetPath: "",
      command: "command -v ast-grep",
    }).kind,
    "allow",
  );
  assert.equal(
    check(w0, {
      sessionId: "w-c1",
      operation: "exec",
      targetPath: "",
      command: "timeout 30 ast-grep --pattern foo src",
    }).kind,
    "allow",
  );
  assertDeny(
    check(w0, {
      sessionId: "w-c1",
      operation: "exec",
      targetPath: "",
      command: "/usr/bin/time -o leak.txt ast-grep --pattern foo src",
    }),
    /Context firewall: pipeline workers/i,
  );

  const w1 = pipeState(1, {
    "w-dc": {
      role: "W1.DESIGN_CORE",
      writeScope: { tag: "Prefixes", prefixes: [".wave/c3/designs/01-system-overview.md"] },
    },
  });
  assert.equal(
    check(w1, { sessionId: "w-dc", operation: "read", targetPath: ".wave/c3/researchs/r1.md" })
      .kind,
    "allow",
  );
  assertDeny(
    check(w1, { sessionId: "w-dc", operation: "read", targetPath: "src/app.ts" }),
    /W1\.DESIGN_CORE/,
  );

  const w2 = pipeState(
    2,
    {
      "w-si": { role: "W2.Si", writeScope: { tag: "ReadOnly" } },
      "w-fv": { role: "W2.FVi", writeScope: { tag: "ReadOnly" } },
      "w-h": { role: "W2.HARNESS", writeScope: { tag: "ReadOnly" } },
    },
    false,
  );
  assertDeny(
    check(w2, { sessionId: "w-si", operation: "read", targetPath: "provness/c3/inv/v1/p.lean" }),
    /W2\.Si/,
  );
  assertDeny(
    check(w2, {
      sessionId: "w-fv",
      operation: "read",
      targetPath: ".wave/c3/designs/02-app-architecture.md",
    }),
    /W2\.FVi/,
  );
  assertDeny(
    check(w2, { sessionId: "w-h", operation: "read", targetPath: "ref/INDEX.md" }),
    /global ref\//,
  );
  const w0Ref = pipeState(0, {
    "w-refs": { role: "W0.REFS", writeScope: { tag: "ReadOnly" } },
    "w-rsi": { role: "W0.RSi", writeScope: { tag: "ReadOnly" } },
  });
  assert.equal(
    check(w0Ref, { sessionId: "w-refs", operation: "read", targetPath: "ref/INDEX.md" }).kind,
    "allow",
  );
  assert.equal(
    check(w0Ref, { sessionId: "w-rsi", operation: "read", targetPath: "ref/INDEX.md" }).kind,
    "allow",
  );
  assertDeny(
    check(w0Ref, { sessionId: "w-refs", operation: "read", targetPath: ".wave/c3/ref/INDEX.md" }),
    /Context firewall \(W0\.REFS\)/,
  );
  assertDeny(
    check(w0Ref, { sessionId: "w-rsi", operation: "read", targetPath: ".wave/c3/ref/INDEX.md" }),
    /Context firewall \(W0\.RSi\)/,
  );
  assertDeny(
    check(w1, { sessionId: "w-dc", operation: "read", targetPath: "ref/INDEX.md" }),
    /W1\.DESIGN_CORE/,
  );
  const w2Rewound = pipeState(
    2,
    { "w-fv": { role: "W2.FVi", writeScope: { tag: "ReadOnly" } } },
    true,
  );
  assert.equal(
    check(w2Rewound, {
      sessionId: "w-fv",
      operation: "read",
      targetPath: ".wave/c3/designs/02-app-architecture.md",
    }).kind,
    "allow",
  );

  const w4 = pipeState(4, { "w-imp": { role: "W4.IMPL_PROMPT", writeScope: { tag: "ReadOnly" } } });
  assert.equal(
    check(w4, { sessionId: "w-imp", operation: "read", targetPath: "adr/ADR-001.md" }).kind,
    "allow",
  );
  assertDeny(
    check(w4, { sessionId: "w-imp", operation: "read", targetPath: "src/app.ts" }),
    /W4\.IMPL_PROMPT/,
  );

  // 2. W5 Impl clean-room blindness on BOTH file reads AND bash commands + Ui.repair.code lock on *.conformance.*
  const impl = baseImplState();
  assertDeny(
    check(impl, { sessionId: "w-code", operation: "write", targetPath: "src/other.ts" }),
    /WRITE_SCOPE/,
  );
  assertDeny(
    check(impl, {
      sessionId: "w-code",
      operation: "read",
      targetPath: "tests/core.conformance.test.ts",
    }),
    /Clean-room firewall \(Ui\.code\)/,
  );
  assertDeny(
    check(impl, {
      sessionId: "w-code",
      operation: "exec",
      targetPath: "",
      command: "cat tests/core.conformance.test.ts",
    }),
    /Clean-room firewall \(Ui\.code\)/,
  );
  assertDeny(
    check(impl, { sessionId: "w-tests", operation: "read", targetPath: "src/core.ts" }),
    /Clean-room firewall \(Ui\.tests\)/,
  );
  assertDeny(
    check(impl, {
      sessionId: "w-tests",
      operation: "exec",
      targetPath: "",
      command: "cat src/core.ts",
    }),
    /Clean-room firewall \(Ui\.tests\)/,
  );
  assertDeny(
    check(impl, { sessionId: "w-gate", operation: "write", targetPath: "src/core.ts" }),
    /WRITE_SCOPE/,
  );
  assert.equal(
    check(impl, { sessionId: "w-gate", operation: "exec", targetPath: "", command: "npm test" })
      .kind,
    "allow",
  );
  assertDeny(
    check(impl, {
      sessionId: "w-repair",
      operation: "write",
      targetPath: "tests/core.conformance.test.ts",
    }),
    /Repair guard/,
  );
  assert.equal(
    check(impl, {
      sessionId: "w-repair",
      operation: "write",
      targetPath: "tests/core.regression.test.ts",
    }).kind,
    "allow",
  );
  // Conformance purity guard: ban PBT/fuzz engines in *.conformance.*, tests/conformance/, and *.contract.*
  const testsExpanded = baseImplState({
    workerScopes: {
      "w-tests": { role: "Ui.tests", writeScope: { tag: "Prefixes", prefixes: ["tests/"] } },
    },
  });
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.conformance.test.ts",
      content: "import fc from 'fast-check'; fc.assert(fc.property());",
    }),
    /Conformance purity guard/,
  );
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/conformance/core.test.ts",
      content: "test('ok', () => {});",
    }),
    /Flat tests\/ layout/,
  );
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.contract.test.ts",
      content: "test('ok', () => {});",
    }),
    /Contract-test anti-pattern/,
  );
  assert.equal(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.conformance.test.ts",
      content: "import test from 'node:test';",
    }).kind,
    "allow",
  );

  // 3. Migration mode scope: coordinator cp/rm allowed only on mapped targets before gateAttempts; gate worker restricted to probes
  const mig: PluginState = {
    tag: "Migration",
    slotDir,
    allowedTargets: ["src/new.ts"],
    targetsToDelete: ["src/old.ts"],
    workerScopes: { "w-mg": { role: "GATE_BEH", writeScope: { tag: "ReadOnly" } } },
    passedGates: [],
    gateEpoch: 1 as PositiveEpoch,
    gateAttempts: {},
    commitStatus: "Pending",
  };
  assert.equal(
    check(mig, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "cp -- src/old.ts src/new.ts",
    }).kind,
    "allow",
  );
  assertDeny(
    check(mig, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "rm -f -- src/unrelated.ts",
    }),
    /Shell guard/i,
  );
  assert.equal(
    check(mig, { sessionId: "w-mg", operation: "exec", targetPath: "", command: "npm test" }).kind,
    "allow",
  );
  assertDeny(
    check(mig, {
      sessionId: "w-mg",
      operation: "exec",
      targetPath: "",
      command: "node -e 'process.exit(0)'",
    }),
    /Migration gate workers/i,
  );
});

test("Unit G2: Security & immutability firewall (traversal, symlinks, ADR/Proof immutability, shell bypass vectors)", () => {
  const impl = baseImplState({
    workerScopes: {
      "w-code": {
        role: "Ui.code",
        writeScope: { tag: "Prefixes", prefixes: ["src/core.ts", "adr/", "provness/"] },
      },
    },
  });
  const symlinkOracle: PathOraclePort = {
    workspaceRoot: "/ws",
    resolvePhysical: (rel) => (rel === "src/core.ts" ? null : rel),
    hasSymlinkSegment: (rel) => rel === "src/core.ts",
    statTarget: () => "missing",
  };

  // Path traversal, absolute path, and symlink escape via PathOraclePort
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "../outside.ts",
      isExistingFile: false,
    }),
    /Path guard:.*escapes workspace/i,
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "/etc/passwd",
      isExistingFile: false,
    }),
    /Path guard:.*escapes workspace/i,
  );
  assertDeny(
    evaluatePreToolPure(
      impl,
      { sessionId: "w-code", operation: "write", targetPath: "src/core.ts", isExistingFile: false },
      symlinkOracle,
    ),
    /Context firewall/i,
  );

  // ADR immutability: existing ADRs are strictly append-only (delete, arbitrary edit, AND status supersede all denied)
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "delete",
      targetPath: "adr/ADR-001.md",
      isExistingFile: true,
    }),
    /ADR immutability/,
  );
  const badAdrEdit = normalizeToolExecution(
    {
      name: "edit",
      signal: new AbortController().signal,
      agent: { id: "w-code" },
      arguments: {
        file_path: "adr/ADR-001.md",
        old_string: "Decision: A",
        new_string: "Decision: B",
      },
    },
    () => true,
  )!;
  assertDeny(evaluatePreToolPure(impl, badAdrEdit), /ADR immutability/);
  const supersedeEdit = normalizeToolExecution(
    {
      name: "edit",
      signal: new AbortController().signal,
      agent: { id: "w-code" },
      arguments: {
        file_path: "adr/ADR-001.md",
        old_string: "Status: Accepted",
        new_string: "Status: Superseded by ADR-002",
      },
    },
    () => true,
  )!;
  assertDeny(evaluatePreToolPure(impl, supersedeEdit), /ADR immutability/);
  // New ADR policy: Accepted-only, no Superseded/Proposed/Requested or Evolves/Supersedes headers
  assert.equal(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Clean\n\n- Date: 2026-12-12\n- Status: Accepted\n",
    }).kind,
    "allow",
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Bad\n\n- Status: Requested\n",
    }),
    /ADR policy/,
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Bad\n\n- Status: Accepted\n- Evolves: ADR-001\n",
    }),
    /ADR policy/,
  );

  // Proof immutability: existing versioned proof under provness/<slot>/<inv>/v<N>/ cannot be overwritten or deleted
  assert.equal(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: false,
    }).kind,
    "allow",
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: true,
    }),
    /Proof immutability/,
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "delete",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: true,
    }),
    /Proof immutability/,
  );

  // Shell injection / bypass vectors on ready-to-commit coordinator
  const readyToCommit = baseImplState({ passedGates: ["GATE_BEH"], workerScopes: {} });
  for (const dangerousCmd of [
    "git commit --no-verify -m 'bypass'",
    "git add -A",
    "git push --force origin main",
    "echo $(rm -rf src)",
    "echo `rm -rf src`",
    "rm -rf -- src/",
  ]) {
    assert.equal(
      evaluatePreToolPure(readyToCommit, {
        sessionId: "root",
        isCoordinator: true,
        operation: "exec",
        targetPath: "",
        command: dangerousCmd,
        isExistingFile: false,
      }).kind,
      "deny",
      `dangerous shell command must be denied: ${dangerousCmd}`,
    );
  }
});
