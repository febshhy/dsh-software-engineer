# Software Engineer

**Design before code. Verify before commit.** Turn complex engineering requests into human-approved architectures, clean-room tests, and evidence-backed commits inside DeepSeek Harness.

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

## What Makes It Different

- **Two-stage code generation with feedback loops**: First builds a throwaway **Clean-Room PoC (Codegen #1)** (`PBT`, boundary fuzz, **Quint**/**Bend2**) to falsify the design before you sign off (`GO` / `REVISE`). Only then builds the **Real Implementation (Codegen #2)** from scratch, blind to the PoC.
- **Clean-room verification**: Production code and tests are authored in parallel isolation from the approved spec, backed by property/fuzz tests and AST fitness rules.
- **Five independent quality gates with repair loops**: Every unit loops through read-only behavior, performance, live OS/UI runtime, security, and docs gates until all 5 are machine-verified **PASS**, with clickable evidence in your sidebar.
- **Zero context rot**: Saves versioned `.context`, specs, ADRs, and handoffs so you can pause, resume, or switch sessions cleanly.

Read **[Engineering Principles](ENGINEERING.md)** for the full architecture and CS foundations.

## Quick Start

1. Add `.wave/` to `.gitignore` and start from a clean Git working tree.
2. Start a design run in chat:

```text
EXECUTE scheduled-jobs
Build a REST API for scheduled jobs with retries and webhook notifications.
```

3. Inspect the live diagrams and review summary in the **Workflow** sidebar, then approve or redirect:

```text
GO
```

```text
REVISE Use SQLite instead of PostgreSQL for local job persistence.
```

> By default (`worktreeStage: trigger`), runs stop cleanly after producing the reviewed design, ADRs, and handoff. Set `worktreeStage: impl` for managed implementation or `all` for end-to-end orchestration. Add `--auto` (`EXECUTE --auto ...`) to skip the approval pause in planning modes.

## Commands

| Command | What It Does |
| :--- | :--- |
| `CONTEXT <slug> <problem>` | Inspects the repo read-only and saves a world-model `.context`. |
| `EXECUTE [<slug>] <problem>` | Researches, designs, verifies invariants, and waits for `GO` or `REVISE`. |
| `EXECUTE --auto [<slug>] <problem>` | Skips the approval pause; stops at handoff unless `worktreeStage: all`. |
| `GO` | Approves the reviewed design and produces ADRs and the handoff. |
| `REVISE <feedback>` | Rewinds from sign-off to incorporate feedback before implementation. |
| `IMPL <slug> [.01.impl]` | Implements from a prepared handoff (managed gates/commits need `impl` or `all`). |
| `ITERATE <change>` | Runs a managed follow-up change (`impl` or `all`). |
| `MIGRATION_MAP:` | Executes guarded file moves, renames, or deletions (`impl` or `all`). |

## Using the Workflow Sidebar

Select **Workflow** at the top of your conversation. The sidebar is read-only and stays live throughout the run:

- **Workflow**: Inspect live FSM state diagrams, sequence/protocol flows, implementation unit dependencies, and active write scopes.
- **Files**: Filter and open `.context`, designs, proofs, reviews, ADRs, and handoffs directly. Files changed after `REVISE` show an **Updated** badge.
- **Evidence**: Click any **PASS** / **FAIL** gate badge to read the full machine-measured report.
- **Prompt guide (`?`)**: Available anytime (even when idle). Copy a template, tweak it in chat, and send. Copying never auto-submits.

## Copy-Paste Recipes

**Explore first, plan in a fresh session**
```text
CONTEXT oauth-pkce
Inspect the auth and session modules for adding OAuth2 PKCE login.
```
```text
EXECUTE oauth-pkce
Add OAuth2 PKCE login and refresh token rotation while preserving existing API keys.
```

**Scoped follow-up change**
```text
ITERATE
Add role-based access control to the admin routes while preserving existing session cookies.
```

**Select a model family**
```text
Use Gemini-only.
EXECUTE log-dashboard
Build an interactive terminal dashboard for log filtering.
```

**Reorganize files safely**
```text
MIGRATION_MAP:
- src/legacy/parser.ts -> src/parser.ts
- src/legacy/formatter.ts -> src/formatter.ts
- delete src/legacy/deprecated.ts
```

## Install & Required Tools

- **Node.js** `>= 24.9.0` · **DeepSeek Harness (DSH)** `>= 0.2.2-rc.5 < 0.3.0-0` · **Git**

```sh
dsh plugin --profile web add dsh-software-engineer
```

Install the verification and profiling CLIs on your `PATH`:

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

- **Implementing a prepared handoff**: In a new session, reference `.wave/<slug>/` and start with `ReadHandoff` (supply `slotDir`, `fileName`, and optionally `unitId`, without a run ID). Consult designs, ADRs, or research only for gaps or changed requirements. Active slots stay private until released.
- **Localized revisions & cache retention**: `RewindPipeline` accepts `affectedNodeIds` in the target wave for localized revisions with unchanged dependencies. Set `preserveDesignCache: true` in managed implementation to remove only `scratchs/` at terminal cleanup instead of the entire slot.
