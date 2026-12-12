# DSH Software Engineer

Turn a software request into a reviewed design, working code, and verified commits in [DeepSeek Harness](https://github.com/deepseek-ai).

## Install

```sh
dsh plugin --profile web add dsh-software-engineer
```

From GitHub:

```sh
dsh plugin --profile web add github:febshhy/dsh-software-engineer
```

Standalone orchestrator (without sidebar UI):

```sh
dsh plugin --profile web add "github:febshhy/dsh-software-engineer#trunk&path:/packages/dsh-software-engineer"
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

Run end-to-end without pausing for design approval:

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
| `ast-grep` (`sg`) | Structural code search, outlines, and refactors | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fast-grep%2Fast-grep%2Freleases) |
| `gitleaks` | Secret scanning | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fgitleaks%2Fgitleaks%2Freleases) |
| `osv-scanner` | Dependency vulnerability auditing | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fgoogle%2Fosv-scanner%2Freleases) |
| `hyperfine` | CLI benchmarking | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fsharkdp%2Fhyperfine%2Freleases) |
| `oha` | HTTP load and latency benchmarking | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fhatoo%2Foha%2Freleases) |
| `bend` (`bend2`) | Pure and algebraic formal proofs | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fbendlang%2Fbend%2Freleases) |
| `quint` | Stateful and protocol formal verification | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Finformalsystems%2Fquint%2Freleases) |
| `opengrep` | Static security analysis | [Releases](https://github.com/opengrep/opengrep/releases) |
| `samply` | CPU and off-CPU flamegraph profiling | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fmstange%2Fsamply%2Freleases) |
| `bombadil` | Autonomous property-based web UI testing | [Releases](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fantithesishq%2Fbombadil%2Freleases) |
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
| `EXECUTE --auto [<slug>] <problem>` | Runs planning, implementation, verification, and commits without pausing. |
| `GO` | Approves the reviewed design and proceeds to implementation. |
| `REVISE <feedback>` | Rewinds from sign-off to incorporate review feedback before implementation. |
| `IMPL <slug> [.01.impl]` | Implements a prepared handoff, runs verification, and commits changes. |
| `ITERATE <change>` | Applies a scoped follow-up change to an existing project. |
| `MIGRATION_MAP:` | Applies explicit file moves, renames, or deletions with behavior and security verification. |

## Workflow UI

Open **Software Engineer** in the right-sidebar tab picker (`Mod+Shift+W`) to monitor the active session across five views (**Context**, **Execute**, **Impl**, **Overview**, **Files**) plus the **`?`** command guide modal.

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

See [docs/DETAIL.md](https://www.google.com/search?q=docs%2FDETAIL.md) for the in-app reference.
