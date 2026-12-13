# Git & Pull Requests (PRs)

- Start with `git status -sb`. Preserve unrelated edits; stage only task-specific hunks.
- `trunk` is local; `origin/trunk` tracks the last fetch. Fetch `origin`, then branch from `origin/trunk` for one short-lived change.
- Always commit each logical update separately as soon as it is complete. Include its tests and related documentation in the same commit. Keep unrelated changes and version bumps separate.
- Use imperative Conventional Commits: `fix(ui): restore workflow selection`.
- Stay local unless asked to publish. Push only the topic branch; never force-push shared history.
- Target `trunk`. Explain why, what changed, and how you verified it. Include screenshots for UI changes. Merge only after review and green CI.

# Project map

- `packages/dsh-software-engineer/`: `src/core.*` workflow, `host.*` runtime, `guards.*` policy, `store.*` persistence; `prompts/` agent instructions.
- `packages/dsh-software-engineer-ui/`: `src/client.ts` entry, `viewmodel.ts` state mapping, `view.ts` rendering; `tests/` controller tests.
- `dev/tests/` integration and conformance; `dev/fitness/` architecture checks; `adr/` design decisions.
- Root checks (Node ≥24.9): `pnpm run lint && pnpm run typecheck && pnpm test`.
