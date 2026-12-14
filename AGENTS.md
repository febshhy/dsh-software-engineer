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

# Project map

- `packages/dsh-software-engineer/`: `src/core.*` workflow, `host.*` runtime, `guards.*` policy, `store.*` persistence; `prompts/` agent instructions.
- `packages/dsh-software-engineer-ui/`: `src/client.ts` entry, `viewmodel.ts` state mapping, `view.ts` rendering; `tests/` controller tests.
- `dev/tests/` integration and conformance; `dev/fitness/` architecture checks; `adr/` design decisions.
- Root checks (Node ≥24.9): `pnpm run lint && pnpm run typecheck && pnpm test`.
