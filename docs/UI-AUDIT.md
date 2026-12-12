# Workflow monitor UI audit

## Scope

Improve the Software Engineer session monitor, not the Harness app shell. The monitor remains strictly read-only: copying a command does not execute it or grant sign-off. Evidence opens with the current session's resource address.

## Decisions

- Keep five focused operator views (**Context**, **Execute**, **Impl**, **Overview**, and **Files**) plus a native **`?` Command Guide** modal and `Mod+Shift+W` toggle shortcut. Pruned the duplicate `Guide` tab, unused multi-run switcher, and duplicate wave accordion.
- Represent workflow topology and achievement visually without external runtime dependencies:
  - **Pipeline graph (`W0–W4`)**: Wave columns, directed wave bridges, status-coded band nodes (glyph + border style + semantic tint), sign-off gate markers, and a progressive-disclosure Band Inspector showing declared nodes, skip reasons, band-scoped worker attempts (`contentVerdict` badges), and **wave-attributed artifact cross-links**.
  - **Unit dependency DAG (`W5`)**: Topologically layered unit nodes with directed SVG Bézier dependency edges, real completion/skip status (`done`/`skipped`/`running`/`pending` from `handoffUnitIndex` and `unitOutcome`), active-chain edge highlighting, and a Unit Inspector showing upstream dependencies, downstream unlocked units, write paths, and active-unit-only **clickable Gate Pills** (opening the gate worker's `outputFile` or `tests/EXECUTION.md`).
  - **Wave-attributed Files & Rewind Diff Markers**: `Files` groups indexed artifacts by wave (`W0–W5`). Single-stat `mtimeMs` capture compared against `lastSignOffRewindAtMs` (tracked live on `WaitingSignOff → Pipeline` rewinds and recovered from `RunJournal` `RewindToWave` frames on cold start) flags modified files as **Updated**.
  - **Lifecycle flow (Empty/Idle)**: Clickable 3-phase flow (`Context → Execute → Impl`) so new sessions orient immediately.
- Improve information hierarchy and visual craft within DSH semantic token constraints:
  - Distinct visual tiers for Sticky Cockpit Header, Critical Alerts (left accent bar), Graph Hero + Progressive Disclosure Inspector, and Operational Details (Workers, Gate Matrix, Active Write Locks with real `writeScope` prefixes, wave-grouped Artifacts).
  - Tinted neutrals via `color-mix(in oklch, ...)` using only inspected `--dsw-alias-*` tokens (zero literal colors), concentric border radii (`R_outer = R_inner + padding`), luminance-based top inner highlights, layered exponential shadows on elevated overlays/toasts, invisible hit-target expansion (`::after` negative inset), hover-intent transitions, geometry-locked loading skeleton, and progressive-enhancement CSS scroll-driven shadow affordances.
  - Wire `ResizeObserver` in the browser shell and activate `.bodySplit` at `>= 540px`; convert clipboard feedback to a floating toast (`CopyNotice` union) so zero vertical header space is wasted when idle.
- Show stale evidence warnings and Refresh in every view, not only Overview.
- Use a native modal dialog for the command guide. The browser owns top-layer placement, focus containment, and background inertness. Dispose listeners, close on tab hiding, and restore focus to the trigger.
- Keep one roving tab stop; support arrows, Home/End, and initial-letter navigation. Preserve focused controls (via React ref, zero DOM mutation flags), tabpanel focus, history expansion, vertical scroll, and horizontal graph scroll on data updates.
- Announce actual clipboard completion, expire feedback, and support repeated copy announcements. Commands remain selectable in the guide if copying fails.
- Concurrency & transport hygiene:
  - Iterative FIFO dispatch queue in `client.ts` prevents re-entrant state corruption and coalesces synchronous cascading updates into a single settled `notify()`.
  - Cancel superseded and disposed requests via `AbortController`; fence callbacks from removed subscriptions; poll with jittered exponential backoff (`2s → 30s`, stopping on `401`/`403`) and refresh immediately on `Foreground` resume.
  - Read-only SHA-256-verified cold-start hydration from `RunJournal` frames plus 2s TTL artifact index caching and last-good handoff fallback in `index.ts`.

## Browser techniques intentionally not added

- No speculation rules: these are session-scoped views, not independent next-page routes; speculative authenticated work could be wasteful.
- No workers, OffscreenCanvas, or scheduler yielding without evidence of a long computation. Worker startup, serialization, and extra lifecycle code would be overhead for this bounded DAG monitor.
- No FLIP/spring animation or decorative motion without a task that benefits from them.
- No downloaded fonts or LCP hero images; font overrides and priority hints have no relevant asset here.
- Keep click activation for cancellation, touch scrolling, and keyboard semantics. Do not introduce pointerdown activation that can execute an action before the user releases or cancels a gesture.
- No local-first mutation queue or Undo: this is a read-only monitor. A fake optimistic state must not imply that a workflow or approval was executed.
- APCA can supplement legibility evaluation, not replace applicable WCAG conformance checks. Neither contrast compliance nor INP/120fps targets can be asserted without browser measurements.

## Cordis boundary

Use lazy Client module registration (`window.__ModuleLoader__.load`, zero top-level ESM imports), the session-scoped `sidebar.right.pane.tab` seat, `useTabInfo`, effect-owned registrations, Client locale dictionaries, CSS cascade layer + `@scope ([data-se-workflow])` isolation, and public resource actions. No private Harness Client imports, root replacement, cross-plugin DOM access, new app server, or profile-file edits.

## Verification limits

Source/controller tests (36 tests) and real Cordis lifecycle integration tests cover state, FIFO dispatch, graph rendering, cold-start hydration, wave indexing, disposal, and registration contracts. Live Inspect confirms the existing slot and theme tokens. Browser automation is unavailable: visual light/dark checks, screen-reader behavior, zoom/reflow, selection during changing-data updates, native dialog interactions, and performance metrics still require validation in the connected GUI. An unchanged live slot ID is not proof that rebuilt code is loaded.
