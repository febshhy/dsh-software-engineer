# DSH Software Engineer

Design-first engineering plugin for [DeepSeek Harness](https://github.com/deepseek-ai): models problem-space world models, explicit FSMs, clean boundaries, and ADRs for human sign-off, then verifies code with clean-room boundary/property tests, formal proofs (`quint`/`bend2`), fitness checks, and security/perf gates.

See [Engineering Principles](docs/ENGINEERING.md) and [In-App Guide](docs/DETAIL.md).

## Lifecycle (Message Protocol)

```text
[Workflow.Session] State: Idle
  → In: Context(slug, problem)
    → Idle -> Idle
    → Fx: WriteWorldModel -> .wave/<slug>/.context
  → In: Execute(slug, problem)
    → Idle -> Pipeline(W0..W3)
    → Fx: ResearchDesignReview -> [Workflow.SignOff] In: ReadyForReview
      → Pending -> WaitingSignOff
      → In: Go
        → WaitingSignOff -> Pipeline(W4)
        → Fx: WriteAdrsAndHandoff -> [Workflow.Impl] In: StartUnit(U1)
          → Idle -> Implementing(U1)
          → Fx: RunCodeTestsAndGates -> [Workflow.Session] In: UnitCommitted
      → In: Revise(feedback)
        → WaitingSignOff -> Pipeline(W0|W2)
```

## Install

```sh
dsh plugin --profile web add dsh-software-engineer
```

Enable in **Plugins** and reload DSH.

## Quick Start

Add `.wave/` to `.gitignore`, start from a clean Git working tree, and run:

```text
EXECUTE bookmark-manager
Build a TypeScript CLI bookmark manager with SQLite storage, tag filtering, and JSON export.
```

Approve or revise at W3 sign-off:

```text
GO
```

```text
REVISE Keep the SQLite schema single-table and drop FTS5 for now.
```

Default `worktreeStage: trigger` stops after writing reviewed designs, ADRs, and `.01.impl`. Set `worktreeStage: impl` for managed W5 or `all` for end-to-end orchestration. Skip sign-off with `EXECUTE --auto <slug> <problem>`.

## Commands

| Command | Effect |
| :--- | :--- |
| `CONTEXT [<slug>] <problem>` | Clarifies problem-space world model and writes `.wave/<slug>/.context` only. |
| `EXECUTE [--auto] [<slug>] <problem>` | Runs W0–W3, pauses for `GO`/`REVISE` (unless `--auto`), then writes W4 ADRs + handoff. |
| `GO` | Approves pending W3 sign-off and advances to W4. |
| `REVISE <feedback>` | Rewinds from W3 sign-off to W2 or W0 with zero written ADRs. |
| `IMPL <slug> [.01.impl]` | Implements a prepared handoff (`impl` or `all` for managed W5 gates & commits). |
| `RESUME [<slug>]` | Adopts an in-progress `.wave/<slug>` slot in a fresh session. |
| `ITERATE <change>` | Scoped follow-up against permanent artifacts (`impl` or `all`). |
| `MIGRATION_MAP:` | Guarded file moves, renames, or deletions (`impl` or `all`). |

## `.context` World Model & Live Diagrams

`.wave/<slug>/.context` is a 2-section problem-space world model (`## Problem, Goals & Constraints` + `## Domains`) using `message-protocol` (`[Domain.Object]` unifying concrete `State`, `In` transitions/rejections, and nested `Fx`):

```markdown
# Context: orders

## Problem, Goals & Constraints
- Problem: duplicate payment webhooks resend receipts.
- Goal: ignore duplicate PaymentSucceeded facts cleanly.
- Constraint: Orders and Inventory stay decoupled via messages.

## Domains

### Domain: Orders
#### Object: Order
```text
[Orders.Order] State: AwaitingPayment
  → In: PaymentSucceeded (Fact)
    → AwaitingPayment -> Paid
    → Fx: ReserveStock -> [Inventory.Stock] In: Reserve
    → Fx: SendReceipt
  → In: PaymentSucceeded (Fact, duplicate)
    → Paid -> Paid (Fx = [])
```
```

The read-only **Workflow** sidebar renders ELK FSM state diagrams, causal `Fx` graphs, unit dependency DAGs, clickable **PASS** / **FAIL** evidence, and **Files** (`?` opens the copy-only Prompt Guide).

## Requirements & Tools

- **Node.js** `>= 24.9.0`, **DSH** `>= 0.2.2-rc.5 <0.3.0-0`, **Git**

```sh
# Homebrew (macOS / Linux)
brew install ast-grep gitleaks osv-scanner hyperfine oha samply
brew install bendlang/bend/bend

# Official installers (Linux / macOS)
curl -fsSL https://bend-lang.com/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/mstange/samply/releases/latest/download/samply-installer.sh | sh

# Node / browser tools
npm install -g @informalsystems/quint @antithesishq/bombadil playwright @axe-core/playwright
npx playwright install chromium
```

| Tool | Role |
| :--- | :--- |
| `ast-grep` (`sg`) | Structural search, outlines, fitness checks |
| `gitleaks` / `osv-scanner` / `opengrep` | Secret, dependency, and static security scanning |
| `hyperfine` / `oha` / `samply` | CLI/HTTP benchmarking and CPU/off-CPU profiling |
| `quint` / `bend` (`bend2`) | Stateful protocol FV (`quint`) and pure algebraic proofs (`bend2`) |
| `playwright` + `@axe-core/playwright` / `bombadil` | Web UI E2E, WCAG accessibility, and autonomous UI property testing |

Verify PATH:

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint bend opengrep samply playwright bombadil; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'MISSING')"
done
```

## Multi-Session & Model Selection

- **Context -> Execute across sessions**: Run `CONTEXT orders ...`, then `EXECUTE orders` in a fresh session (copy `.wave/orders/.context` if changing worktrees).
- **Handoff implementation**: In a fresh session, run `IMPL <slug>` (managed W5) or call `ReadHandoff(slotDir, fileName, unitId?)` for ordinary implementation.
- **Model filter**: Prefix a prompt with `Use Gemini-only.` or `Use OpenAI-only.`.
- **Localized rewind & cache**: `RewindPipeline` accepts `affectedNodeIds` for localized fixes; `preserveDesignCache: true` keeps designs/research on cleanup and removes only `scratchs/`.
