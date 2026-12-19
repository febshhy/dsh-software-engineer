import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseDocumentJson, parseResultBlock } from "../../packages/dsh-software-engineer/src/core.documents.js";
import { parseClosingResult } from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import { loadCanonicalPrompt } from "../../packages/dsh-software-engineer/src/store.assets.js";

test("Worker result fields preserve colons, order, exact framing and the UTF-8 byte limit", () => {
  const frame = (body: string) => `---RESULT---\nSTATUS: done\n${body}\n---END---`;
  const summary = "SUMMARY: abc: def";
  assert.equal(parseResultBlock(frame(summary))?.fields.SUMMARY, "abc: def");
  for (const extra of ["STATUS: failed", "SUMMARY: ---END---", "NOTE: ---RESULT---", "A1: 1", "bad: key", "unkeyed"]) {
    assert.equal(parseResultBlock(frame(extra)), null, extra);
  }
  const exact = frame(summary + "x".repeat(4096 - Buffer.byteLength(frame(summary))));
  assert.ok(parseResultBlock(exact));
  assert.equal(parseResultBlock(exact.replace("abc", "ébc")), null);
});

test("Strict document JSON distinguishes scopes, escaped keys and quoted punctuation", () => {
  const text = JSON.stringify([{ a: '"key": [{},]' }, { a: { a: 1 } }]);
  assert.deepEqual(parseDocumentJson(text), { ok: true, value: JSON.parse(text) });
  assert.equal(parseDocumentJson('{"obj":{"a":1,"\\u0061" :2}}').ok, false);
  for (const depth of [12, 13]) {
    assert.equal(parseDocumentJson("[".repeat(depth) + "]".repeat(depth)).ok, depth === 12);
  }
});

test("Gate observations reject ambiguous metrics and require evidence before the verdict", () => {
  const gate = (fields: string) =>
    parseClosingResult(
      "completed",
      [
        { type: "text", text: "---RESULT---\nSTATUS: done" },
        { type: "text", text: `${fields}\n---END---` },
      ],
      "GATE_DOCS"
    ).verdict;
  const evidence =
    'OBSERVE: {"exitStatuses":[0],"diagnostics":[],"DOCS_DIFF_STAT":"1 file","FILE_SIZES":{"README.md":10},"LEAKAGE_HITS":0}';
  assert.equal(gate(`${evidence}\nVERDICT: PASS`), "PASS");
  assert.equal(gate(`VERDICT: PASS\n${evidence}`), "FAIL");
  const duplicate = evidence.replace('{"exitStatuses"', '{"exitStatuses":[1],"exitStatuses"');
  assert.equal(gate(`${duplicate}\nVERDICT: PASS`), "FAIL");
});

test("Stage rendering ignores headings in fenced examples and preserves numbered worker inputs", () => {
  const raw = readFileSync("packages/dsh-software-engineer/prompts/meta.md", "utf8");
  const sample = "````text\n```\n## W5 Example only\n````";
  const prompt = loadCanonicalPrompt(raw.replace("## Identity", `## Identity\n${sample}`), "routes");
  assert.ok(prompt.coordinatorForStage("trigger").includes(sample));
  assert.match(prompt.coordinator, /Dispatch: W0\.Ci[^]*?SKILLS_TURN1\s*:/);
  assert.doesNotMatch(prompt.coordinator, /Result fields: .*TASK_INPUTS/);
});
