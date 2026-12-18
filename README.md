# DSH Software Engineer

**Stop fixing AI-generated architectural mistakes.** Turn complex engineering requests into reviewed, human-approved designs and thoroughly verified code in [DeepSeek Harness](https://github.com/deepseek-ai).

## Why Software Engineer?

Most AI coding tools jump straight into editing files—leaving you to untangle flawed architecture, missed edge cases, and drifting chat context. Software Engineer enforces real engineering discipline:

- **Design before code, with your sign-off**: Researches your codebase, drafts and reviews the architecture, and pauses for your `GO` or `REVISE` before implementation begins.
- **Proof-grade verification, not just happy-path tests**: Backs critical logic with edge-case stress testing, static security scanning, performance benchmarking, and targeted formal proofs—catching bugs before they ship.
- **Zero context rot**: Saves crisp, reusable design docs, ADRs, and implementation plans so you can build cleanly across sessions without replaying long chat histories.
- **Live visibility in your sidebar**: Follow progress, inspect quality checks, open generated docs, and use the built-in prompt guide without interrupting the run.

Read [Engineering Principles](docs/ENGINEERING.md) to see the software engineering and computer science foundations behind the workflow.

## Install

```sh
dsh plugin --profile web add dsh-software-engineer
```
Enable the plugin in **Plugins** and reload DSH.

## Quick Start

Add `.wave/` to `.gitignore`, start from a clean Git working tree, and run:

```text
EXECUTE bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

Approve the reviewed design:

```text
GO
```

Or request changes before implementation:

```text
REVISE Keep the SQLite schema single-table and drop FTS5 for now.
```

The default `worktreeStage: trigger` stops after writing the design and handoff. `GO` authorizes the final design documents, not implementation. `CONTEXT` can run separately before `EXECUTE` with the same slug.

To separate requirements from design, start with `CONTEXT orders Prevent duplicate payment receipts. Refund policy is undecided.` In a fresh `trigger` session in the same worktree, run `EXECUTE orders`. The saved problem and verification tier carry over unless explicitly updated. Copy `.wave/orders/.context` first if changing worktrees.

The context prompt keeps `KEY: value` metadata and adds single-line JSON arrays for `IN_SCOPE`, `OUT_OF_SCOPE`, `CONSTRAINTS`, `FACTS` (with sources), `ASSUMPTIONS`, `OPEN_QUESTIONS` and `REQUIREMENTS`. For example:

```text
REQUIREMENTS: [{"id":"FR-001","domain":"Payments","object":"Payment","statement":"Do not resend receipts on duplicate confirmation","source":"user request","acceptance":["[Payments.Payment] In: PaymentSucceeded (duplicate) -> Paid -> Paid (Fx = [])"]}]
OPEN_QUESTIONS: ["When should a refund be issued?"]
```

Use `null` for unknown domain or object and `[]` for missing examples. Keep uncertain outcomes as questions for discovery, not requirements. This is a prompt contract, not host-side validation. The Context view renders unverified examples as SVG state diagrams per object and a separate sequence diagram per distinct trace. EXECUTE design traces use fenced `text` blocks for the same visualizer; agents write plain text, not SVG.

In a new session, ask to implement the plan using `.wave/<slug>/`. Start with `ReadHandoff` (supply `slotDir`, `fileName` and optionally `unitId`, without a run ID). Consult the design, ADRs or research only for gaps or changed requirements. Ordinary assistance uses the Harness model settings and needs no reset, copying within the same worktree, mandatory gates, commit or cleanup. Multiple sessions can access and run workflows on the same `.wave/<slug>/` slot.

For localized revisions with unchanged dependencies, `RewindPipeline` accepts `affectedNodeIds` in the target wave. Omit it for a full rewind when the scope or topology changes. `GetRun` performs recovery and runs separately from parallel reads. In managed implementation, set `preserveDesignCache: true` to remove only `scratchs/` at terminal cleanup instead of the entire slot.

Set `worktreeStage: impl` for managed implementation or `all` for end-to-end orchestration. To skip the design approval pause in either planning mode:

```text
EXECUTE --auto bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

## Requirements

- **Node.js** `>= 24.9.0`
- **DeepSeek Harness (DSH)** `>= 0.2.2-rc.5 < 0.3.0-0`
- **Git**

## Required Tools

Install all required binaries on your `PATH`:

**Homebrew (prebuilt binaries — macOS / Linux):**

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
| `ast-grep` (`sg`) | Structural code search, outlines, and refactors | [Releases](https://github.com/ast-grep/ast-grep/releases) |
| `gitleaks` | Secret scanning | [Releases](https://github.com/gitleaks/gitleaks/releases) |
| `osv-scanner` | Dependency vulnerability auditing | [Releases](https://github.com/google/osv-scanner/releases) |
| `hyperfine` | CLI benchmarking | [Releases](https://github.com/sharkdp/hyperfine/releases) |
| `oha` | HTTP load and latency benchmarking | [Releases](https://github.com/hatoo/oha/releases) |
| `bend` (`bend2`) | Pure and algebraic formal proofs | [Releases](https://github.com/bendlang/bend/releases) |
| `quint` | Stateful and protocol formal verification | [Releases](https://github.com/informalsystems/quint/releases) |
| `opengrep` | Static security analysis | [Releases](https://github.com/opengrep/opengrep/releases) |
| `samply` | CPU and off-CPU flamegraph profiling | [Releases](https://github.com/mstange/samply/releases) |
| `bombadil` | Autonomous property-based web UI testing | [Releases](https://github.com/antithesishq/bombadil/releases) |
| `playwright` + `@axe-core/playwright` | Web UI end-to-end and accessibility verification | Installed via `npm` above |

**Verify:**

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint bend opengrep samply playwright bombadil; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'MISSING')"
done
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
| `MIGRATION_MAP:` | Managed file moves, renames or deletions (`impl` or `all`). |

## Workflow UI

Select **Workflow** at the top of the conversation. The inspector is read-only: **Workflow** shows the run and **Files** filters artifacts by name or path.

**Prompt guide** is available in both views, even without an active run. Select it or press `?` while the inspector has focus. Copy an example, edit it in chat, and send it there. Copying never submits a prompt.

- Inspect pipeline progress, implementation unit dependencies, and active write scopes.
- Open design docs, proofs, reviews, ADRs, and handoff files directly from the pipeline inspector or **Files**.
- Click **PASS** / **FAIL** verification badges to open the evidence report.
- Track files modified after `REVISE` via **Updated** badges.

## Examples

### Extend an Existing Application

```text
EXECUTE invoice-currencies
Add multi-currency invoice support to billing and webhooks. Preserve existing USD defaults and API compatibility.
```

### Focused Follow-Up Change

```text
ITERATE
Add tag filtering to the bookmark list command and preserve the existing JSON output format.
```

### Prepare Context Before Planning

```text
CONTEXT rate-limits
Inspect the API middleware and Redis integration for adding per-user rate limits.
```

```text
EXECUTE rate-limits
Add per-user rate limiting with Redis persistence and clear retry responses.
```

### Select a Model Family

```text
Use Gemini-only.
EXECUTE markdown-preview
Build a real-time Markdown previewer with split-pane scrolling.
```

```text
Use OpenAI-only.
EXECUTE --auto dark-mode
Add dark mode to the settings screen.
```

### Reorganize Files

```text
MIGRATION_MAP:
- src/old-auth.ts -> src/auth.ts
- src/old-session.ts -> src/session.ts
- delete src/legacy-token.ts
```

## Guide

See [docs/DETAIL.md](docs/DETAIL.md) for the in-app reference.
