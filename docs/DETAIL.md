# Software Engineer — Reference

Design-first engineering plugin for DeepSeek Harness: problem-space `.context` world models, reviewed FSM/boundary designs, human sign-off (`GO` / `REVISE`), append-only ADRs, and evidence-gated implementation.

See [Engineering Principles](ENGINEERING.md) for the technical foundations.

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

## Install & Quick Start

```sh
dsh plugin --profile web add dsh-software-engineer
```

Enable in **Plugins**, reload DSH, add `.wave/` to `.gitignore`, and start from a clean Git working tree:

```text
EXECUTE scheduled-jobs
Build a REST API for scheduled jobs with retries and webhook notifications.
```

At W3 sign-off: `GO` to approve, or `REVISE <feedback>` to rewind. Default `worktreeStage: trigger` stops at W4 handoff; set `impl` for managed W5 or `all` for end-to-end runs. Use `EXECUTE --auto <slug> <problem>` to skip the pause.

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

## Workflow UI

Open **Workflow** at the top of the conversation (read-only inspector):
- **Context / Execute / Impl** tabs render `.context` world-model FSMs, causal `Fx` graphs, pipeline/unit DAGs, and **PASS** / **FAIL** gate evidence.
- **Files** filters artifacts by name/path and opens them in the right sidebar; **Updated** marks files changed after `REVISE`.
- **Prompt guide** (`?`) copies example prompts without sending.

## Requirements & Tools

- **Node.js** `>= 24.9.0`, **DSH** `>= 0.2.2-rc.5 <0.3.0-0`, **Git**

```sh
brew install ast-grep gitleaks osv-scanner hyperfine oha samply
brew install bendlang/bend/bend
curl -fsSL https://bend-lang.com/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/mstange/samply/releases/latest/download/samply-installer.sh | sh
npm install -g @informalsystems/quint @antithesishq/bombadil playwright @axe-core/playwright
npx playwright install chromium
```

Verify PATH:

```sh
for cmd in git node ast-grep gitleaks osv-scanner hyperfine oha quint bend opengrep samply playwright bombadil; do
  printf "%-14s %s\n" "$cmd" "$(command -v "$cmd" || echo 'MISSING')"
done
```

## Examples

```text
CONTEXT oauth-pkce
Inspect the auth and session modules for adding OAuth2 PKCE login.
```

```text
EXECUTE oauth-pkce
Add OAuth2 PKCE login and refresh token rotation while preserving existing API keys.
```

```text
ITERATE
Add role-based access control to the admin routes while preserving existing session cookies.
```

```text
MIGRATION_MAP:
- src/legacy/parser.ts -> src/parser.ts
- delete src/legacy/deprecated.ts
```

## Multi-Session Notes

- **Fresh sessions**: `EXECUTE <slug>` reads saved `.wave/<slug>/.context`; `RESUME <slug>` adopts an active slot; `ReadHandoff(slotDir, fileName, unitId?)` loads a prepared handoff directly.
- **Localized rewind & cache**: `RewindPipeline` accepts `affectedNodeIds` for localized fixes; `preserveDesignCache: true` keeps designs/research on cleanup and removes only `scratchs/`.
