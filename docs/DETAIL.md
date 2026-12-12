# Software Engineer

Turn your software ideas into reviewed plans, working code, and verified commits in DeepSeek Harness.

Build a new project, extend an existing application, or make a focused improvement. Approve the design before implementation, or choose an automatic run from planning through verification.

## What You Can Do

- **Start with a clear plan.** Explore your project and review the proposed approach before coding begins.
- **Build with confidence.** Check behavior, performance, security, runtime operation, and documentation as changes are implemented.
- **Improve existing software.** Plan changes around your current interfaces and regression tests.
- **Navigate code quickly.** Uses DSH's built-in `glob` and `grep` tools with zero native dependencies, plus optional user-installed CLIs (`ast-grep`, `gitleaks`, `osv-scanner`, `hyperfine`, `oha`) when available on `PATH`.
- **Keep useful results.** Retain working code, behavioral tests, architecture checks, benchmarks, and decision records.

## Requirements & Setup

- **Node.js `>= 24.9.0`**, **DSH `>= 0.2.2-rc.5 < 0.3.0-0`**, and **Git**.
- Add `.wave/` to your project's `.gitignore` and start with a clean Git working tree.

Install the complete suite from npm (or `github:febshhy/dsh-software-engineer`):

```sh
dsh plugin --profile web add dsh-software-engineer
```

Replace `web` with your profile name. In **Plugins**, enable the bundle and confirm that Software Engineer and its workflow UI are active. Complete any restart steps shown by DSH and refresh the page after upgrading.

### Optional Opinionated Tools

The plugin works with zero extra binaries. Installing the Tier 1 CLI stack unlocks structural AST search/codemods, secret/dependency audits, and calibrated benchmarks automatically:

```sh
# Tier 1 core CLIs (macOS / Linux via Homebrew)
brew install ast-grep gitleaks osv-scanner hyperfine oha

# Tier 2 on-demand verification & profiling (install as needed)
npm install -g @informalsystems/quint
brew install opengrep
cargo install --locked samply
```

### Workflow Monitor UI

Open **Software Engineer** in the right-sidebar tab picker (or press `Mod+Shift+W`) to monitor the current chat's workflow across **Context**, **Execute**, **Impl**, **Overview**, and **Files**, plus the **`?` Command Guide** modal.

- Hydrates persisted run state from SHA-256-verified `RunJournal` frames on cold start.
- Clicking a band in the Pipeline Graph cross-links that wave's artifacts inside the Band Inspector.
- Clicking a `PASS`/`FAIL` pill in the Gate Matrix opens that gate's evidence (`outputFile` or `tests/EXECUTION.md`).
- Files modified after a `REVISE` rewind are marked **Updated** so you can see what changed before replying `GO`.

## Your First Request

Describe what you want to build and any requirements that matter:

```text
EXECUTE scheduled-jobs
Build a REST API for scheduled jobs with retries and webhook notifications.
```

The assistant researches your request, prepares a design, and reviews it. When the design is ready, approve it with:

```text
GO
```

Or request design revisions before implementation:

```text
REVISE Use SQLite instead of PostgreSQL for local job persistence.
```

The assistant then implements the approved plan, runs verification, and commits verified changes.

### Run Automatically

Choose an automatic run when you want to continue from planning through implementation without the design approval pause:

```text
EXECUTE --auto report-export
Add CSV export to the reports endpoint with streaming for large datasets.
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

Use a descriptive slug, such as `scheduled-jobs` or `report-export`, to identify your request.

## Example Requests

### Inspect Your Project First

```text
CONTEXT oauth-pkce
Inspect the auth and session modules for adding OAuth2 PKCE login.
```

Continue with the same slug:

```text
EXECUTE oauth-pkce
Add OAuth2 PKCE login and refresh token rotation while preserving existing API keys.
```

### Make a Focused Improvement

```text
ITERATE
Add role-based access control to the admin routes while preserving existing session cookies.
```

### Choose a Model Family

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

## What You Receive

- Working implementation code and behavioral tests.
- Architecture checks and performance benchmarks.
- Recorded architecture decisions.
- Formal verification evidence when required by the plan.
- Verified commits for completed implementation changes.
