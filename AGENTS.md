# Git Trunk Workflow

- `trunk` is the main integration branch; `origin/trunk` tracks the last fetch.
- Start with `git status -sb`. Preserve unrelated edits; never discard or overwrite changes you did not make.
- Fetch `origin` (`git fetch origin`) and create a short-lived topic branch from `origin/trunk` (e.g. `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `chore/<topic>`).
- Keep branches focused on a single change. Sync with `origin/trunk` before opening or updating a PR if `trunk` has moved.
- Never commit directly to `trunk` and never force-push shared history.

# Git Commits

- Commit each logical update separately as soon as it is complete and verified.
- Bundle related tests and documentation in the same commit; keep unrelated refactors and version bumps in separate commits.
- Stage only task-specific changes (`git add <paths>` or `git add -p`) so unrelated edits remain untouched.
- Use imperative Conventional Commits: `<type>(<scope>): <summary>` (e.g. `fix(ui): restore workflow selection`, `chore: bump workspace versions to 0.0.102`).
- Run relevant checks before committing code or config changes (`pnpm run lint && pnpm run typecheck && pnpm test`).

# Pull Requests (PRs)

- Stay local unless explicitly asked to publish. Push only the topic branch (`git push -u origin <branch>`).
- Target `trunk` and keep PRs small and single-purpose.
- Explain **why** (context/problem), **what** changed, and **how** it was verified (checks/tests run). Include screenshots for UI changes.
- Merge only after review and green CI; clean up the topic branch after merge.

# Design & Engineering Principles

- **Never cheat the 800-LOC cap:** when a file approaches 800 lines, split along cohesive domain or responsibility boundaries — never minify, cram unrelated code onto one line, or move helpers into an unrelated module just to fit under the limit.
- **Respect domain boundaries:** organize modules around real problem/subsystem domains with clear ownership and domain vocabulary; never leak one domain's internals into another, mix unrelated concerns, or introduce generic OOP/infra wrappers (`*Service`, `*Manager`, `*Repository`, `*DTO`).
- **Functional Core, Imperative Shell:** put all decisions, rules, state transitions, projections, and calculations into a **Functional Core** of pure, deterministic functions (values in → values/decisions/declarative effects out; zero I/O, DOM, timers, or async), and keep the **Imperative Shell** thin with minimal branching — reading inputs, calling the core, and executing side effects or rendering UI. Separate logic from actions and logic from UI at the **function/procedure level**, not via gratuitous extra files; create new files only along real module/domain boundaries.
- **Parse, don't validate:** at system boundaries (HTTP, files, CLI, DOM, external ports), transform raw/untrusted input into a stronger, structured type (`unknown → Ok(TypedValue) | Err(ParseError)`) so the type system preserves the guarantee — instead of checking a value, discarding the proof, and re-validating or regex-scraping raw strings inside core logic.
- **Make illegal states unrepresentable:** design types so invalid combinations cannot be constructed — use closed discriminated unions where each variant holds only the fields valid in that mode, and keyed per-entity state (`Map<Id, State>`) instead of boolean flag soup, nullable markers, loose strings, or parallel maps that can drift out of sync.

# Project map

- `packages/dsh-software-engineer/`: `src/core.*` workflow, `host.*` runtime, `guards.*` policy, `store.*` persistence; `prompts/` agent instructions.
- `packages/dsh-software-engineer-ui/`: `src/client.ts` entry, `viewmodel.ts` state mapping, `view.ts` rendering.
- `dev/tests/` integration and conformance; `dev/fitness/` architecture checks; `adr/` design decisions.
- Root checks (Node ≥24.9): `pnpm run lint && pnpm run typecheck && pnpm test`.
