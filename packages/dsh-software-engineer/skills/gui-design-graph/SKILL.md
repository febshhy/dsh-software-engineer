---
name: gui-design-graph
description: >
  Language-agnostic GUI/FE specification methodology (Step(S, In) -> (S', Fx[]) + View(S) ->
  Screen, 4 state lifetimes, keyed Map<EntityId, ItemState>, 4 presence modes + exit lifecycle,
  affordances, cancellable Fx(key), Sub(S), acked one-offs, focus Enter/Trap/Restore,
  optimistic/offline replay). Load alongside design-thinking for GUI/FE subsystems.
---

# GUI Design Graph

The same method from Design Thinking, turned on the interface. Design Thinking answers how state transitions and side-effects flow through the system. GUI Design Graph answers what the person in front of it sees, keeps, and can do.

```text
X -> Types -> Step(S, In) -> (S', Fx[])  +  View(S) -> Screen
|      |           |  |           |             |
|      |           |  |           |             -> visible, inert, hidden, overlays, actions (§3, §4)
|      |           |  |           -> cancellable work, subscriptions, host commands          (§6, §7)
|      |           |  -> parsed user, host/OS, and async inputs                              (§5)
|      |           -> scoped state by lifetime + keyed entities                              (§1, §2)
|      |
|      -> Type -> Define -> Refine (illegal UI states unrepresentable)                       (§1)
|
-> the problem: what the user sees, keeps, and can do

§1  Lifetimes   separate remote, route, persistent UI, and widget-local ephemeral state
§2  S           closed modes, expose implicit state machines, keyed entities, deep-link rebuild
§3  Presence    four modes: Foreground, Inert, Hidden-Preserved, Unmounted (+ exit phase)
§4  Affordances lock every screen to what is rendered and what user actions are legal
§5  In          parsed User, Host/OS, and Async inputs (total + idempotent)
§6  Fx & Sub    cancellable keyed Fx, state-driven subscriptions, imperative host commands
§7  One-Offs    acknowledged state for rendered one-offs; Enter/Trap/Restore for focus
§8  Optimistic  pending op + rollback snapshot; offline queue with conflict handling
§9  Scoping     1-to-1 lifetime ownership across Widget / Feature / App
§10 Code        Core (pure Step + projection) / View (thin render) / Shell (host runtime)
```

Read the problem. Draw the screens, what is visible, what is hidden-but-preserved, and what the user can do in each mode. Write code that IS that graph. If the UI can trigger an unhandled input or silently lose preserved state, something is wrong.

## 1. Separate the four state lifetimes

Classify every piece of data by lifetime before modeling `S`:

- **Remote / Domain State** -- server truth (orders, profile, feed). Can be loading, stale, offline, or optimistically updated.
- **Navigation / Location State** -- where the user is. URL and history (web), back-stack and deep links (mobile), active window or split pane (desktop).
- **Persistent UI State** -- survives hiding or switching. Draft form text, active tab, filter/sort selection, scroll offset, collapsed panels, undo/redo stack.
- **Ephemeral / Widget State** -- lives only during active interaction. Hover, press, drag offset, text cursor / IME composition, active animation frame.

Across browser refresh or mobile OS process death, only **Location**, cached **Remote**, and explicitly persisted **UI drafts** survive; **Ephemeral** state is always rebuilt from scratch.

## 2. Think S first

A GUI must render failures to the user rather than stopping on `Err(E)`. Model every loading, empty, error, and retry mode as an explicit variant of `S`:

```text
S = Loading | Empty | Ready(items, filter) | Failed(reason, canRetry)
```

- **Closed variants** -- never combine `isLoading`, `isError`, and optional `data`. Closed variants guarantee `Ready` always has data and `Failed` always has a reason.
- **Audit for implicit state machines** -- check for hidden UI state machines disguised as boolean combinations (`isOpen`, `isAnimating`, `isDirty`, `isSubmitting`), nullable selection markers (`selectedId != null`), active timers, or reactive hooks chaining state mutations. Promote every implicit mode into an explicit variant of `S`.
- **Keyed multi-entity state** -- when a screen displays independent entities (order rows, open tabs, file uploads), model them as a keyed map (`Map<EntityId, ItemState>`) with keyed effects (`Fx(entityId)`). One entity loading, saving, or failing never locks or overwrites sibling entities.
- **Deep-link reconstruction** -- a URL paste, push notification, or browser refresh lands on a leaf screen with no prior history. Every externally reachable screen constructs a valid initial `S` and back-stack from route parameters alone.
- **Pure derived state** -- values like `canSubmit`, `filteredItems`, `selectedCount`, or `total` are computed purely from `S`, never stored as separate mutable flags.

## 3. Map content presence (`View(S) -> Screen`)

Every screen region occupies one of four presence modes:

- **Foreground (Rendered & Interactive)** -- visible and accepts pointer, touch, keyboard, and screen-reader focus.
- **Inert (Rendered & Backgrounded)** -- visible behind a modal, sheet, or drawer; dimmed and blocks both pointer clicks and keyboard focus.
- **Hidden & Preserved (Suspended)** -- inactive tab, collapsed panel, offscreen virtualized item, backgrounded mobile screen. Not visible and timers/effects are paused, while local state (draft text, scroll offset) stays alive.
- **Unmounted (Destroyed)** -- removed from the tree and state is discarded (or serialized before mobile OS process death).

**Exit Lifecycle:** Elements with exit animations move through `Unmounted -> Entering -> Active -> Exiting -> Unmounted`. Handle mid-exit re-open (cancel exit, return to `Entering`) and reduced-motion (skip animation and transition straight to `Unmounted` so the element never stalls waiting for an animation-end Fact).

## 4. Lock rendered content to user actions

Every screen mode pairs two synchronized halves:

- **What is rendered** -- data, loading/empty/error views, active overlays, inline validation hints.
- **What the user can do right now** -- enabled controls, disabled controls (and why), keyboard shortcuts, gestures, and `Escape` / hardware `Back` / window-close guards (such as confirming unsaved changes).

Prevent **affordance drift**: if `Submit` is illegal during `Submitting`, disable it in `View(S)` *and* ignore it in `Step(S, In)`.

## 5. Classify and parse all inputs (`In`)

Everything that changes `S` enters `Step(S, In)` as a closed union from three sources:

- **User Inputs** -- clicks, taps, form edits, keyboard shortcuts, gestures, dismiss/back.
- **Host / OS Inputs** -- URL or route change, hardware Back, window resize or close request, app background/foreground, online/offline, reduced-motion change.
- **Async Inputs** -- network response (`FetchOk`, `FetchErr`), timer tick, animation end, real-time socket message.

Parse untrusted inputs (API payloads, route parameters, persisted drafts) at the Shell boundary before they enter `Step`. Because users interrupt constantly and duplicate callbacks occur, `Step(S, In)` must be **total and idempotent** -- accepting any `In` in any `S`, dropping stale or duplicate inputs with `(S, [])` without crashing or firing duplicate `Fx`.

## 6. Cancel, supersede, and subscribe (`Fx` & `Sub`)

In a GUI, in-flight work races against user input. Model three effect mechanisms:

- **Cancellable `Fx(key)`** -- tag async work with a key (`Search(requestId)` or `SaveItem(entityId)`). Starting a new request under the same key cancels the previous one or causes `Step` to drop responses whose key no longer matches `S`. Leaving a screen cancels all screen-owned `Fx`.
- **Subscriptions (`Sub(S)`)** -- declare long-lived listeners (keyboard shortcuts, resize, route changes, websockets, timers) as a pure function of `S`. When `S` enters a mode, the shell subscribes; when `S` leaves or suspends, the shell unsubscribes automatically.
- **HostCommand (`Fx`)** -- imperative platform actions returned as `Fx` data (`Focus(target)`, `ScrollTo(pos)`, `Navigate(route)`, `Haptic`, `SetWindowTitle`). Navigation changes feed `RouteChanged` back into `Step`.

## 7. Model rendered one-offs and focus ownership

- **Rendered one-offs** (toasts, snackbars, alert banners) -- never store them as unacknowledged flags (they re-fire on screen rotation, resize, or re-render) and never fire them as unbuffered streams (they drop when backgrounded). Model them as **queued state with explicit acknowledgement** (`ToastQueued(id, msg)` cleared only when `View` emits `ToastDismissed(id)`).
- **Focus ownership** -- every overlay (modal, drawer, popover, command palette) declares three edges:
  - *Enter:* move focus into the overlay.
  - *Trap:* cycle `Tab` / `Shift+Tab` inside the overlay while background content is marked **Inert**.
  - *Restore:* on `Escape`, `Back`, or close, return focus to the exact trigger that opened it -- or to a defined fallback container if that trigger was removed while the overlay was open.

## 8. Handle optimistic updates and offline state

- **Optimistic mutations** -- store `{ pendingOp, baseSnapshot }` in `S` so `View(S)` shows the updated state immediately. On `MutationOk`, promote to confirmed state; on `MutationErr`, roll back only the failed operation or surface a retry affordance without wiping unrelated edits made in the meantime.
- **Offline queue** -- when `Host` emits `Offline`, reflect offline status in `S` and queue write mutations as pending `Fx`; replay queued `Fx` in order when `Online` arrives, feeding any stale-state or server conflict back through `MutationErr`.

## 9. Scope by subsystem tree

Map the four lifetimes from §1 directly to three ownership scopes so low-level widget inputs never flood a global `Step`:

- **Widget scope** -- owns **Ephemeral** state (hover, tooltip delay, cursor, drag offset).
- **Feature / Screen scope** -- owns **Persistent UI** state (drafts, filters, tabs, scroll), keyed entity states, loading/error modes, local modals, and screen `Fx`.
- **App / Root scope** -- owns **Navigation / Location** state, shared **Remote** cache, auth session, and global overlays/toasts.

Feature subsystems never reach into each other's internal `S`; they communicate via explicit typed outputs routed through the App shell (`[Checkout.Screen] -> [Cart.Store]`).

## 10. Separate Core, View, and Shell

Map the GUI graph directly to three module boundaries:

- **Core** -- `S`, `In`, `Fx`, `Step(S, In) -> (S', Fx[])`, `Sub(S)`, and pure view-model derivations (`View(S)`). Zero DOM, OS, timer, or network imports.
- **View** -- thin declarative renderer projecting `View(S)` to platform UI primitives and forwarding user interactions as `In`. Zero business logic.
- **Shell** -- host runtime owning ports (HTTP, storage, router, OS lifecycle), boundary parsing, cancelling stale `Fx`, reconciling `Sub(S)`, and running imperative host commands (`Focus`, `ScrollTo`, `Navigate`).

Verify Core with pure data-in / data-out assertions (stale out-of-order responses, double-submit guards, keyed item failures, deep-link reconstruction) with zero browser or device mocks.

Deterministic live web UI gate binding (`GATE_RUN` when `GUI_PRESENT=true`, zero discretion):
- MUST run `Playwright` deterministic E2E + `axe-core` accessibility audit (`0` critical/serious violations).
- IF `command -v bombadil` -> MUST run time-boxed (`<= 45s`) `Bombadil` autonomous state-graph exploration against the live URL; ELSE log `TOOL_MISSING:bombadil`.

### One method, two materials

Design Thinking and GUI Design Graph share the same `Step(S, In)` core and unified Message Protocol. Anywhere the two columns disagree, one of the models has a gap.

| § | Design Thinking | GUI Design Graph |
| :--- | :--- | :--- |
| X | the problem to build | what the user sees, keeps, and can do |
| Core | `Step(S, In) -> Ok(S', Fx[]) \| Err(E)` | `Step(S, In) -> (S', Fx[]) + View(S) -> Screen` |
| 1 | IDs, State, Input, Error, Fx | four lifetimes: remote, route, persistent UI, ephemeral |
| 2 | closed `S`, `None`, implicit machine audit | closed `S`, keyed `Map<Id, S>`, deep-link rebuild, implicit audit |
| 3 | total pure `Step(S, In)`, requests vs facts | four presence modes (`Foreground`, `Inert`, `Hidden-Preserved`, `Unmounted`) + exit lifecycle |
| 4 | fire-and-forget vs feedback `Fx`, 1 tx per `In` | affordances locked to `View(S)` and legal `In` |
| 5 | parse `unknown -> In` at boundary | parse User, Host/OS, and Async `In` (total + idempotent) |
| 6 | Read (`Query`) vs Write (5-step Shell) | cancellable `Fx(key)`, `Sub(S)`, host commands |
| 7 | four error buckets: Parse, Domain, Infra, Defect | acked rendered one-offs + focus Enter/Trap/Restore |
| 8 | tx scope, pending `Fx`, bounded conflict retry | optimistic pending op + rollback, offline replay |
| 9 | wrap I/O behind typed ports | Widget / Feature / App lifetime ownership map |
| 10 | Core / Ports / Shell + Subsystem boundaries | Core (pure) / View (thin) / Shell (host runtime) |

## The Pipeline

```text
PROBLEM
  -> "What are the state lifetimes?"        -> split remote, route, persistent UI, ephemeral (§1)
  -> "Any implicit state machines?"         -> expose flags/hooks/timers; keyed Map<Id, S>   (§2)
  -> "What is visible, inert, or preserved?"-> map 4 presence modes + exit lifecycle         (§3)
  -> "What can the user do right now?"      -> lock View(S) affordances to legal In          (§4)
  -> "What inputs enter & get parsed?"      -> parse User, Host/OS, Async In (idempotent)    (§5)
  -> "What runs outside or gets cancelled?" -> keyed cancellable Fx, Sub(S), host commands   (§6)
  -> "What renders once or owns focus?"     -> acked rendered one-offs + Enter/Trap/Restore  (§7)
  -> "What happens optimistically/offline?" -> pending op + rollback; offline replay/conflict(§8)
  -> "Which subsystem owns each lifetime?"  -> Widget / Feature / App ownership map          (§9)
  -> "Does code match the split?"           -> Core (pure) / View (thin) / Shell (host)      (§10)
  -> CODE                                   -> Screen IS View(S); Behavior IS Step(S, In)
```

**If the code doesn't comply with the types, transitions, and message protocol, the implementation is wrong.**