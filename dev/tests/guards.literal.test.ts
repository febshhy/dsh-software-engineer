import assert from "node:assert/strict";
import test from "node:test";
import type { PluginState, SlotDir } from "../../packages/dsh-software-engineer/src/core.types.js";
import { parseLiteralCommand } from "../../packages/dsh-software-engineer/src/guards.literal.js";
import { NOOP_PATH_ORACLE } from "../../packages/dsh-software-engineer/src/guards.routes.js";
import { evaluateExecCommand } from "../../packages/dsh-software-engineer/src/guards.shell.js";

test("literal words retain quoted whitespace, empty arguments and single-quoted metacharacters", () => {
  assert.deepEqual(parseLiteralCommand(` \tgit\tcommit -m 'fix: $x; !' "a b" ''  `), {
    ok: true,
    value: { words: ["git", "commit", "-m", "fix: $x; !", "a b", ""], stderr: "inherit" },
  });
  assert.deepEqual(parseLiteralCommand("grep '2>&1' src/a.ts"), {
    ok: true,
    value: { words: ["grep", "2>&1", "src/a.ts"], stderr: "inherit" },
  });
});

test("literal parsing fails as a whole on unsupported syntax", () => {
  for (const source of ["", " \t", "'' arg"]) {
    assert.deepEqual(parseLiteralCommand(source), { ok: false, error: "empty" });
  }
  for (const source of ["git 'status", 'git "status']) {
    assert.deepEqual(parseLiteralCommand(source), { ok: false, error: "unterminated-quote" });
  }
  for (const source of [
    "git status\n",
    "\rgit status",
    "git 'a\0b'",
    "git 'a\nb'",
    "git st'atus'",
    "git 'st'atus",
    "git status; true",
    "git status && true",
    "git status | cat",
    "git status # comment",
    "git $verb",
    "git $(pwd)",
    "git `pwd`",
    'git "$verb"',
    'git "!"',
    'git "a\\b"',
    "git status *",
    "git status \\x",
    "git status > out",
    "git status2>&1",
    "git status 2>&1 x",
    "git status 2>/dev/null 2>&1",
    "git status 2>out",
    "git status 2>&1; true",
  ]) {
    assert.deepEqual(parseLiteralCommand(source), { ok: false, error: "unsupported" }, source);
  }
});

test("only worker probes can use an exact trailing stderr redirect", () => {
  const state: PluginState = {
    tag: "Pipeline",
    wave: 0,
    slotDir: ".wave/example" as SlotDir,
    verificationTier: "pbt_fuzz",
    workerScopes: { worker: { role: "W0.Ci", writeScope: { tag: "ReadOnly" } } },
    failureCounts: {},
    lastErrorSig: null,
  };
  const check = (command: string, isCoordinator = false) =>
    evaluateExecCommand(
      state,
      {
        command,
        operation: "exec",
        sessionId: isCoordinator ? "root" : "worker",
        isCoordinator,
        targetPath: "",
        isExistingFile: false,
      },
      NOOP_PATH_ORACLE
    ).kind;
  assert.equal(check("pwd", true), "allow");
  assert.equal(check("pwd\n", true), "deny");
  for (const [suffix, stderr] of [
    ["2>&1", "stdout"],
    ["2>/dev/null", "discard"],
  ] as const) {
    const command = `command -v ast-grep\t${suffix} `;
    assert.deepEqual(parseLiteralCommand(command), {
      ok: true,
      value: { words: ["command", "-v", "ast-grep"], stderr },
    });
    assert.equal(check(command), "allow");
    assert.equal(check(`pwd ${suffix}`, true), "deny");
    assert.equal(check(`${command}&& true`), "deny");
  }
});
