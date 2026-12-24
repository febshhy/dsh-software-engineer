# Software Engineer

**Stop fixing AI architectural mistakes.** Turn complex engineering requests into reviewed, human-approved designs and verified code in DeepSeek Harness.

Most AI coding tools jump straight into editing files, leaving you to untangle flawed architecture, missed edge cases, and drifting chat context. **Software Engineer** enforces real engineering discipline on greenfield and legacy repos:

- **Design before code, with your sign-off**: Models explicit Finite State Machines (FSMs), clean module boundaries, and ADRs, then pauses for your `GO` or `REVISE` before implementation begins.
- **Proof-grade verification, not just happy-path tests**: Backs every change with clean-room property tests, automated architectural fitness checks, targeted formal proofs (**Quint** and **Bend2**), and security/performance gates.
- **Live diagrams and gate evidence in your sidebar**: Inspect rendered FSM and sequence diagrams, clickable **PASS** / **FAIL** evidence reports, and design/ADR artifacts without interrupting the run.
- **Zero context rot**: Saves versioned design docs, ADRs, and implementation handoffs so you can build cleanly across sessions without replaying long chat histories.

```mermaid
flowchart LR
  Req["1. Context & Execute\nWorld-model .context"] --> Design["2. Design & Verify\nFSMs · PBT/Fuzz · Quint/Bend2"]
  Design --> SignOff{"3. Human Sign-Off"}
  SignOff -- "REVISE" --> Design
  SignOff -- "GO" --> Handoff["4. ADRs & Handoff\nVersioned, session-safe"]
  Handoff --> Impl["5. Clean-Room Impl\nCode ∥ Isolated Tests"]
  Impl --> Gates["6. Five Independent Gates\nBEH · PERF · RUN · SEC · DOCS"]
  Gates -- "PASS" --> Commit["Verified Commit"]
```

Read [Engineering Principles](ENGINEERING.md) for the software engineering and computer science foundations behind the workflow.

## Install

```sh
dsh plugin --profile web add dsh-software-engineer
```

Enable the plugin in **Plugins** and reload DSH.

## Quick Start

Add `.wave/` to `.gitignore`, start from a clean Git working tree, and run:

```text
EXECUTE scheduled-jobs
Build a REST API for scheduled jobs with retries and webhook notifications.
```

Approve the reviewed design:

```text
GO
```

Or request changes before implementation:

```text
REVISE Use SQLite instead of PostgreSQL for local job persistence.
```

By default (`worktreeStage: trigger`), the run stops after writing the reviewed design, ADRs, and implementation handoff. Set `worktreeStage: impl` for managed implementation or `all` for end-to-end orchestration. To skip the approval pause in planning modes:

```text
EXECUTE --auto report-export
Add CSV export to the reports endpoint with streaming for large datasets.
```

## Commands

| Command | What It Does |
| :--- | :--- |
| `CONTEXT <slug> <problem>` | Inspects the project without modifying code and saves planning context. |
| `EXECUTE [<slug>] <problem>` | Researches, designs, and reviews the plan, then waits for `GO` or `REVISE`. |
| `EXECUTE --auto [<slug>] <problem>` | Skips the approval pause; still stops at handoff unless configured as `all`. |
| `GO` | Approves the reviewed design and produces ADRs and the handoff. |
| `REVISE <feedback>` | Rewinds from sign-off to incorporate review feedback before implementation. |
| `IMPL <slug> [.01.impl]` | Uses the prepared plan. Managed verification and commits require `impl` or `all`. |
| `ITERATE <change>` | Managed follow-up (`impl` or `all`). |
| `MIGRATION_MAP:` | Managed file moves, renames, or deletions (`impl` or `all`). |

## Workflow UI

Select **Workflow** at the top of the conversation. The inspector is read-only: **Workflow** shows the active run and **Files** filters artifacts by name or path.

**Prompt guide** is available in both views, even without an active run. Select it or press `?` while the inspector has focus. Copy an example, edit it in chat, and send it there. Copying never submits a prompt.

- Inspect live FSM state diagrams, sequence diagrams, implementation unit dependencies, and active write scopes.
- Open design docs, formal proofs, reviews, ADRs, and handoff files directly from the pipeline inspector or **Files**.
- Click **PASS** / **FAIL** verification badges to open the full evidence report.
- Track files modified after `REVISE` via **Updated** badges.

## Requirements

- **Node.js** `>= 24.9.0`
- **DeepSeek Harness (DSH)** `>= 0.2.2-rc.5 < 0.3.0-0`
- **Git**

## Required Tools

Install all required binaries on your `PATH`:

**Homebrew (prebuilt binaries, macOS / Linux):**

```sh
brew install ast-grep gitleaks osv-scanner hyperfine oha samply
brew install bendlang/bend/bend
```

**Official binary installers (Linux / macOS):**

```sh
curl -fsSL https://bend-lang.com/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/mstange/samply/releases/latest/download/samply-installer.sh | sh
```

**Node / npm CLIs and browser runtime:**

```sh
npm install -g @informalsystems/quint @antithesishq/bombadil playwright @axe-core/playwright
npx playwright install chromium
```

**Direct prebuilt binary releases:**

| Tool | Purpose | Binaries |
| :--- | :--- | :--- |
| `ast-grep` (`sg`) | Structural code search, outlines, and fitness checks | [Releases](https://github.com/ast-grep/ast-grep/releases) |
| `gitleaks` | Secret scanning | [Releases](https://github.com/gitleaks/gitleaks/releases) |
| `osv-scanner` | Dependency vulnerability auditing | [Releases](https://github.com/google/osv-scanner/releases) |
| `hyperfine` | CLI benchmarking | [Releases](https://github.com/sharkdp/hyperfine/releases) |
| `oha` | HTTP load and latency benchmarking | [Releases](https://github.com/hatoo/oha/releases) |
| `bend` (`bend2`) | Pure and algebraic formal proofs | [Releases](https://github.com/bendlang/bend/releases) |
| `quint` | Stateful and protocol formal verification | [Releases](https://github.com/informalsystems/quint/releases) |
| `opengrep` | Static security analysis | [Releases](https://github.com/opengrep/opengrep/releases) |
| `samply` | CPU and off-CPU flamegraph profiling | [Releases](https://github.com/mstange/samply/releases) |
| `bombadil` | Autonomous property-based web UI exploration | [Releases](https://github.com/antithesishq/bombadil/releases) |
| `playwright` + `@axe-core/playwright` | Web UI end-to-end and accessibility verification | Installed via `npm` above |

**Verify:**

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint bend opengrep samply playwright bombadil; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'MISSING')"
done
```

## Examples

### Prepare Context Before Planning

```text
CONTEXT oauth-pkce
Inspect the auth and session modules for adding OAuth2 PKCE login.
```

```text
EXECUTE oauth-pkce
Add OAuth2 PKCE login and refresh token rotation while preserving existing API keys.
```

### Focused Follow-Up Change

```text
ITERATE
Add role-based access control to the admin routes while preserving existing session cookies.
```

### Select a Model Family

```text
Use Gemini-only.
EXECUTE log-dashboard
Build an interactive terminal dashboard for log filtering.
```

```text
Use OpenAI-only.
EXECUTE --auto dark-mode
Add dark mode to the settings screen.
```

### Reorganize Files

```text
MIGRATION_MAP:
- src/legacy/parser.ts -> src/parser.ts
- src/legacy/formatter.ts -> src/formatter.ts
- delete src/legacy/deprecated.ts
```

## Multi-Session & Advanced Usage

- **Implementing a prepared handoff**: In a new session, ask to implement the plan using `.wave/<slug>/`. Start with `ReadHandoff` (supply `slotDir`, `fileName`, and optionally `unitId`, without a run ID). Consult the design, ADRs, or research only for gaps or changed requirements. Ordinary assistance uses the Harness model settings and needs no reset, copying within the same worktree, mandatory gates, commit, or cleanup. Active slots remain private until released.
- **Localized revisions & cache retention**: `RewindPipeline` accepts `affectedNodeIds` in the target wave for localized revisions with unchanged dependencies (omit it for a full rewind). `GetRun` performs recovery and runs separately from parallel reads. In managed implementation, set `preserveDesignCache: true` to remove only `scratchs/` at terminal cleanup instead of the entire slot.
