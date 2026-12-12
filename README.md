# DSH Software Engineer

Turn a software request into a reviewed plan, working code, and verified commits in [DeepSeek Harness](https://github.com/deepseek-ai).

Use DSH Software Engineer to build a new project, extend an existing application, or make a focused follow-up change. Review the architecture before implementation, or choose an automatic run from planning through verification.

## What You Can Do

- **Plan before you build.** Explore your codebase, define the approach, and review the design before implementation begins.
- **Build with verification.** Check behavior, performance, security, runtime operation, and documentation as changes are implemented.
- **Work with existing projects.** Plan changes around your current interfaces and regression tests.
- **Find relevant code quickly.** Uses DSH's built-in `glob` and `grep` tools with zero native plugin dependencies, plus optional user-installed CLIs (`ast-grep`, `gitleaks`, `osv-scanner`, `hyperfine`, `oha`, and more) when available on `PATH`.
- **Keep useful project artifacts.** Retain implementation code, tests, architecture checks, performance benchmarks, and decision records.

## Requirements

- **Node.js**: `>= 24.9.0`
- **DeepSeek Harness (DSH)**: `>= 0.2.2-rc.5 < 0.3.0-0` (`@deepseek-ai/cordis ~4.1.0`)
- **Git**: Required for worktree hygiene, diff scoping, and verified commits. Add `.wave/` to your project's `.gitignore` and start with a clean working tree.

## Install

Install the complete suite into your DSH profile from npm (recommended):

```sh
dsh plugin --profile web add dsh-software-engineer
```

Or install directly from GitHub:

```sh
dsh plugin --profile web add github:febshhy/dsh-software-engineer
```

Replace `web` with your profile name. In **Plugins**, enable the bundle and confirm that Software Engineer and its workflow UI are active. Complete any restart steps shown by DSH, and refresh the page after upgrading the UI bundle.

### Choose Your Components

The complete suite includes the Software Engineer workflow orchestrator and the read-only workflow UI. Choose the standalone orchestrator package if you don't need the sidebar UI.

| Option | Includes |
| :--- | :--- |
| Complete suite | Software Engineer workflow orchestrator and read-only workflow UI |
| Software Engineer (standalone) | Planning, design review, implementation, and verification |

**Software Engineer (standalone):**

```sh
dsh plugin --profile web add "github:febshhy/dsh-software-engineer#trunk&path:/packages/dsh-software-engineer"
```

## Opinionated Tools (Optional)

The plugin ships with **zero runtime or native dependencies** and works out of the box using DSH's built-in `read`, `write`, `edit`, `glob`, and `grep` tools. When the optional CLIs below are installed on your `PATH`, workers automatically use them (and fall back cleanly with `TOOL_MISSING:<bin>` when absent).

### Tier 1 — Core Engineering & Gate CLIs (Recommended)

| Tool | Used In | What It Adds |
| :--- | :--- | :--- |
| [`ast-grep`](https://ast-grep.github.io/) (`sg`) | W0–W5 | Fast AST outlines (`> 400`-line files), structural layer rules (`scan`), and safe `-r`/`-U` mechanical refactors |
| [`gitleaks`](https://github.com/gitleaks/gitleaks) | `GATE_SEC` | Secret scanning (`gitleaks detect --no-banner --redact`) |
| [`osv-scanner`](https://google.github.io/osv-scanner/) | `GATE_SEC` | Open-source dependency vulnerability auditing |
| [`hyperfine`](https://github.com/sharkdp/hyperfine) | W2, `GATE_PERF` | Warmup-calibrated CLI benchmarking (`--warmup 3 --export-json`) |
| [`oha`](https://github.com/hatoo/oha) | W2, `GATE_PERF` | HTTP load & latency-percentile benchmarking (`--output-format json`) |

**macOS / Linux (Homebrew):**

```sh
brew install ast-grep gitleaks osv-scanner hyperfine oha
```

**Cargo / npm / Go alternatives:**

```sh
# Rust / Cargo
cargo install ast-grep hyperfine oha

# Node / npm (ast-grep only)
npm install -g @ast-grep/cli

# Go (gitleaks & osv-scanner)
go install github.com/gitleaks/gitleaks/v8@latest
go install github.com/google/osv-scanner/v2/cmd/osv-scanner@latest
```

### Tier 2 — Specialized Verification & Profiling (On-Demand)

Install only the tools relevant to your target project:

| Tool | When Useful | Install |
| :--- | :--- | :--- |
| [`quint`](https://github.com/informalsystems/quint) | Formal state-machine simulation & invariant proofs (`W2` `provness/`) | `npm install -g @informalsystems/quint` |
| [`opengrep`](https://github.com/opengrep/opengrep) | Scoped SAST static analysis in `GATE_SEC` | `brew install opengrep` (or [release binaries](https://github.com/opengrep/opengrep/releases)) |
| [`samply`](https://github.com/mstange/samply) | On-demand CPU / off-CPU flamegraph profiling | `cargo install --locked samply` |
| [`playwright`](https://playwright.dev/) + `@axe-core/playwright` | Web UI E2E & accessibility verification (`<= 45s` budget) | `npm install -D playwright @axe-core/playwright && npx playwright install chromium` |

### Verify Installed Tools

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint opengrep samply; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'not installed')"
done
```

## Workflow UI

The complete suite registers **Software Engineer** in the right-sidebar tab picker (toggle with `Mod+Shift+W`). Open it in any chat to inspect that session's workflow across five views: **Context**, **Execute**, **Impl**, **Overview**, and **Files**, plus a native **`?` Command Guide** modal.

- **Read-only & restart-safe**: Polls the authenticated Host with jittered exponential backoff and hydrates persisted run state directly from SHA-256-verified `RunJournal` frames on cold start.
- **Pipeline & Unit DAGs**: Interactive `W0–W4` Pipeline Graph with Band Inspector (showing band status, worker attempts, `contentVerdict` badges, and **wave-attributed artifact cross-links**) and `W5` Unit Dependency DAG with real completion/skip states.
- **Wave-attributed Files & Gate Deep-Links**: `Files` groups indexed artifacts by wave (`W0–W5`), flags files modified after a `REVISE` rewind as **Updated**, and turns `PASS`/`FAIL` pills in the Gate Matrix into direct links to gate evidence (`outputFile` or `tests/EXECUTION.md`).

## Start Your First Project

Open a chat in your project directory. Add `.wave/` to your project's `.gitignore` and start with a clean Git working tree.

Describe the outcome you want:

```text
EXECUTE bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

The assistant researches the request, prepares a design, and reviews it. When the design is ready, reply:

```text
GO
```

Or request targeted changes before implementation:

```text
REVISE Keep the SQLite schema single-table and drop FTS5 for now.
```

The assistant then implements the approved plan, runs verification, and commits verified changes.

For an automatic run without the design approval pause:

```text
EXECUTE --auto bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

## Commands

| Command | What It Does |
| :--- | :--- |
| `CONTEXT <slug> <problem>` | Inspects your project without changing its code and saves context for planning. |
| `EXECUTE [<slug>] <problem>` | Researches, designs, and reviews your request, then waits for approval. |
| `EXECUTE --auto [<slug>] <problem>` | Runs planning, implementation, verification, and commits without an approval pause. |
| `GO` | Approves the reviewed design and continues toward implementation. |
| `REVISE <feedback>` | Rewinds from W3/W4 human sign-off to address review feedback before continuing. |
| `IMPL <slug> [.01.impl]` | Implements a prepared implementation handoff, verifies changes, and commits them. |
| `ITERATE <change>` | Makes a scoped follow-up change to your project. |
| `MIGRATION_MAP:` | Applies specified file moves, renames, or deletions with behavior and security checks. |

Use a descriptive slug, such as `bookmark-manager` or `invoice-currencies`, to identify your request.

## Example Requests

### Extend an Existing Application

```text
EXECUTE invoice-currencies
Add multi-currency invoice support to billing and webhooks. Preserve existing USD defaults and API compatibility.
```

### Make a Focused Improvement

```text
ITERATE
Add tag filtering to the bookmark list command and preserve the existing JSON output format.
```

### Inspect Before Planning

```text
CONTEXT rate-limits
Inspect the API middleware and Redis integration for adding per-user rate limits.
```

Continue with the same slug:

```text
EXECUTE rate-limits
Add per-user rate limiting with Redis persistence and clear retry responses.
```

### Choose a Model Family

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

## What You Receive

- Working implementation code and behavioral tests.
- Architecture checks and performance benchmarks.
- Recorded architecture decisions.
- Formal verification evidence when required by the plan.
- Verified commits for completed implementation changes.

## In-App Guide

See the [Software Engineer guide](docs/DETAIL.md) for the in-app overview and [UI Audit](docs/UI-AUDIT.md) for the sidebar monitor architecture.
