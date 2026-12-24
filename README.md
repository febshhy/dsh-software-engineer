# DSH Software Engineer

**Stop fixing AI architectural mistakes.** Turn complex engineering tasks into human-approved designs and proof-grade code inside [DeepSeek Harness](https://github.com/deepseek-ai).

Most AI coding tools rush straight into editing files, leaving you to untangle broken state machines, happy-path tests that mirror the author's bugs, and drifting chat history. **DSH Software Engineer** enforces real engineering discipline on both greenfield and existing codebases.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"lineColor": "#64748B", "primaryColor": "#EEF2FF", "primaryBorderColor": "#4F46E5", "primaryTextColor": "#1E1B4B"}}}%%
flowchart LR
  Req["1. Context & Research<br/>World-model .context"]:::neutral --> Design["2. Design & FSMs<br/>Specs & Invariants"]:::step
  Design --> PoC["3. Clean-Room PoC (Codegen #1)<br/>PBT · Fuzz · Quint/Bend2"]:::step
  PoC -->|"COUNTEREXAMPLE"| Design
  PoC -->|"PROVED"| SignOff{"4. Your Sign-Off"}:::human
  SignOff -->|"REVISE"| Design
  SignOff -->|"GO"| Handoff["5. ADRs & Handoff<br/>Versioned, session-safe"]:::step
  Handoff --> Impl["6. Real Impl (Codegen #2)<br/>Code ∥ Isolated Tests"]:::step
  Impl --> Gates{"7. Five Read-Only Gates<br/>BEH · PERF · RUN · SEC · DOCS"}:::step
  Gates -->|"FAIL"| Repair["Targeted Repair"]:::error
  Repair --> Gates
  Gates -->|"PASS"| Commit["Verified Commit"]:::verified

  classDef step fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B,stroke-width:1.5px
  classDef human fill:#FEF3C7,stroke:#D97706,color:#451A03,stroke-width:1.5px
  classDef verified fill:#ECFDF5,stroke:#059669,color:#064E3B,stroke-width:1.5px
  classDef error fill:#FFF1F2,stroke:#E11D48,color:#4C0519,stroke-width:1.5px
  classDef neutral fill:#F8FAFC,stroke:#64748B,color:#0F172A,stroke-width:1.5px
```

## Why Developers Switch

| Typical AI Coding Agent | DSH Software Engineer |
| :--- | :--- |
| Jumps straight into editing production files | Runs a **graph workflow with feedback loops**: falsifies designs with a **Clean-Room PoC (Codegen #1)** before your **`GO` / `REVISE`** |
| Writes tests that copy the implementation's assumptions | Builds **Real Implementation (Codegen #2)** and **clean-room tests in parallel isolation** from the approved spec |
| Declares "done" after a few happy-path checks | Loops through **5 independent read-only gates** and targeted repair until every gate is machine-verified `PASS` |
| Loses architectural decisions in long chat threads | Saves versioned **`.context`, specs, ADRs, and handoffs** across sessions |
| Lets AI drift on legacy repos | Enforces **AST fitness checks with a ratchet rule** scoped to new/touched code |

## Start in 60 Seconds

### 1. Install

```sh
dsh plugin --profile web add dsh-software-engineer
```

Enable **Software Engineer** in **Plugins** and reload DSH.

### 2. Run Your First Workflow

Add `.wave/` to `.gitignore`, start from a clean Git working tree, and send:

```text
EXECUTE bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

### 3. Approve or Redirect Before Code Is Written

Review the live diagrams, ADRs, and proof results in the **Workflow** sidebar, then reply:

```text
GO
```

Or redirect the design while it still takes seconds to change:

```text
REVISE Keep the SQLite schema single-table and drop FTS5 for now.
```

> By default (`worktreeStage: trigger`), the run stops cleanly after generating the reviewed design, ADRs, and implementation handoff. Set `worktreeStage: impl` for managed implementation or `all` for end-to-end orchestration. Add `--auto` (`EXECUTE --auto ...`) to skip the sign-off pause in planning modes.

---

## How Verification Actually Works (No Cheating)

Code authors never write their own tests, and gates are strictly read-only, so every merge is backed by independent, machine-measured evidence:

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#EEF2FF", "primaryTextColor": "#1E1B4B", "primaryBorderColor": "#4F46E5", "lineColor": "#64748B", "secondaryColor": "#ECFDF5", "tertiaryColor": "#FEF3C7", "actorBkg": "#EEF2FF", "actorBorder": "#4F46E5", "actorTextColor": "#1E1B4B", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#D97706", "noteTextColor": "#451A03"}}}%%
sequenceDiagram
  autonumber
  actor You as You
  participant Plan as Planner & Spec
  participant Code as Code Author
  participant Tests as Clean-Room Tests
  participant Gates as 5 Read-Only Gates

  You->>Plan: EXECUTE slug + problem
  Plan-->>You: Clean-Room PoC proofs + Live FSMs + Review
  You->>Plan: GO (or REVISE feedback)
  par Codegen #2 (Isolated Code)
    Plan->>Code: Approved spec & write scope (blind to PoC)
  and Isolated Tests
    Plan->>Tests: Spec & invariants only (blind to code)
  end
  Code->>Gates: Production diff
  Tests->>Gates: Conformance · PBT · Fuzz · Integration · Smoke
  loop Until all 5 gates PASS
    Gates-->>Code: FAIL + minimal reproducer -> Targeted Repair
  end
  Gates-->>You: Machine-measured PASS evidence -> Commit
```

## Live Visibility in the Workflow Sidebar

Open **Workflow** at the top of your DSH conversation to inspect runs without interrupting them:

- **Live Architecture Diagrams**: Interactive FSM state graphs, sequence/protocol flows, unit dependencies, and active write scopes.
- **One-Click Evidence**: Click any **PASS** or **FAIL** gate badge to inspect exact command outputs, benchmarks, and security scan results.
- **Artifact Explorer & Revision Tracking**: Open `.context`, designs, proofs, ADRs, and handoffs from **Workflow** or **Files**, with **Updated** badges after `REVISE`.
- **Built-In Prompt Guide**: Press `?` (or select **Prompt guide**) anytime to copy ready-to-edit prompts. Copying never auto-submits.

Want the deeper CS & architecture rationale (TyDD, Functional Core/Imperative Shell, MVU, Quint/Bend2, relational & distributed laws)? Read **[Engineering Principles](docs/ENGINEERING.md)**.

---

## Commands

| Command | Purpose |
| :--- | :--- |
| `CONTEXT <slug> <problem>` | Inspect the repo read-only and save a structured world-model `.context`. |
| `EXECUTE [<slug>] <problem>` | Research, design, verify invariants, and pause for `GO` or `REVISE`. |
| `EXECUTE --auto [<slug>] <problem>` | Skip the approval pause (still stops at handoff unless `worktreeStage: all`). |
| `GO` | Approve the reviewed design and generate ADRs + implementation handoff. |
| `REVISE <feedback>` | Rewind from sign-off to incorporate your feedback before coding. |
| `IMPL <slug> [.01.impl]` | Implement from a prepared handoff (managed gates & commits require `impl` or `all`). |
| `ITERATE <change>` | Run a scoped follow-up change (`impl` or `all`). |
| `MIGRATION_MAP:` | Execute guarded file moves, renames, or deletions (`impl` or `all`). |

## Real-World Recipes

**Extend an existing codebase safely**
```text
EXECUTE invoice-currencies
Add multi-currency invoice support to billing and webhooks. Preserve existing USD defaults and API compatibility.
```

**Explore first, design in a fresh session**
```text
CONTEXT rate-limits
Inspect the API middleware and Redis integration for adding per-user rate limits.
```
```text
EXECUTE rate-limits
Add per-user rate limiting with Redis persistence and clear retry responses.
```

**Focused follow-up & safe file refactoring**
```text
ITERATE
Add tag filtering to the bookmark list command and preserve the existing JSON output format.
```
```text
MIGRATION_MAP:
- src/old-auth.ts -> src/auth.ts
- delete src/legacy-token.ts
```

**Pin a model family**
```text
Use Gemini-only.
EXECUTE markdown-preview
Build a real-time Markdown previewer with split-pane scrolling.
```

---

## Requirements & Tooling

- **Node.js** `>= 24.9.0` · **DeepSeek Harness (DSH)** `>= 0.2.2-rc.5 < 0.3.0-0` · **Git**

Install the verification and profiling CLIs on your `PATH` (missing optional binaries degrade cleanly with `TOOL_MISSING:<bin>` diagnostics):

```sh
# Homebrew (macOS / Linux)
brew install ast-grep gitleaks osv-scanner hyperfine oha samply
brew install bendlang/bend/bend

# Official installers (Linux / macOS)
curl -fsSL https://bend-lang.com/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/mstange/samply/releases/latest/download/samply-installer.sh | sh

# Formal verification & web UI gates
npm install -g @informalsystems/quint @antithesishq/bombadil playwright @axe-core/playwright
npx playwright install chromium
```

Verify your setup:

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint bend opengrep samply playwright bombadil; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'MISSING')"
done
```

<details>
<summary>Direct binary release links & tool purposes</summary>

| Tool | Purpose | Releases |
| :--- | :--- | :--- |
| `ast-grep` (`sg`) | Structural code search, outlines, and AST fitness checks | [Releases](https://github.com/ast-grep/ast-grep/releases) |
| `gitleaks` | Secret scanning | [Releases](https://github.com/gitleaks/gitleaks/releases) |
| `osv-scanner` | Dependency vulnerability auditing | [Releases](https://github.com/google/osv-scanner/releases) |
| `hyperfine` | CLI latency benchmarking | [Releases](https://github.com/sharkdp/hyperfine/releases) |
| `oha` | HTTP load and tail-latency benchmarking | [Releases](https://github.com/hatoo/oha/releases) |
| `bend` (`bend2`) | Pure and algebraic formal proofs | [Releases](https://github.com/bendlang/bend/releases) |
| `quint` | Stateful and protocol formal verification | [Releases](https://github.com/informalsystems/quint/releases) |
| `opengrep` | Scoped static security analysis (SAST) | [Releases](https://github.com/opengrep/opengrep/releases) |
| `samply` | CPU and off-CPU flamegraph profiling | [Releases](https://github.com/mstange/samply/releases) |
| `bombadil` | Autonomous property-based web UI exploration | [Releases](https://github.com/antithesishq/bombadil/releases) |
| `playwright` + `@axe-core/playwright` | Web UI E2E and WCAG accessibility audits | Installed via `npm` above |

</details>

## Multi-Session & Advanced Usage

- **World-model `.context`**: `.wave/<slug>/.context` captures `## Problem, Goals & Constraints` and `## Domains`, defining each Domain Object in one cohesive `message-protocol` block so the Workflow sidebar renders live FSM and causal `Fx` diagrams automatically.
- **Session-safe handoffs**: Run `CONTEXT <slug>` in one session, `EXECUTE <slug>` in another, and implement from `.wave/<slug>/` in a third via `ReadHandoff` (supply `slotDir`, `fileName`, and optionally `unitId`). Multiple sessions can safely share the same slot.
- **Localized revisions & cache retention**: `RewindPipeline` accepts `affectedNodeIds` for targeted rewinds without recomputing unchanged dependencies. Set `preserveDesignCache: true` in managed implementation to clean only `scratchs/` at completion instead of the entire slot.

## Documentation

- **[In-App Reference](docs/DETAIL.md)**: Quick-reference guide bundled inside DeepSeek Harness.
- **[Engineering Principles](docs/ENGINEERING.md)**: Architecture, formal verification, data modeling, and performance foundations.
