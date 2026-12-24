---
name: gui-design-graph
description: >
  Language-agnostic GUI/FE specification methodology (Step(S, In) -> (S', Fx[]) + View(S) ->
  Screen + Sub(S) -> Listener[], 4 state lifetimes, keyed Map<EntityId, ItemState>, 4 presence
  modes + exit lifecycle, affordances, cancellable Fx(key), acked one-offs, focus
  Enter/Trap/Restore, optimistic/offline replay). Load alongside design-thinking for GUI/FE subsystems.
---

# GUI Design Graph

```text
Parse(Raw)   -> Ok(In) | Err(ParseError)                  (§5)
Step(S, In)  -> (S', Fx[])     (total; failures live in S)(§2, §5–§6, §8)
View(S)      -> Screen         (presence + affordances)   (§3–§4)
Sub(S)       -> Listener[]     (active subscriptions)     (§6)

  §1  Lifetimes   remote, route, persistent UI, ephemeral widget state
  §2  S           closed modes, implicit machine audit, keyed Map<Id, S>, deep-link rebuild
  §3  Presence    Foreground | Inert | Hidden(Preserved) | Unmounted (+ Overlay & exit lifecycle)
  §4  Affordances lock View(S) controls to legal In (zero affordance drift)
  §5  In          parsed User, Host/OS, and Async inputs (total + idempotent)
  §6  Fx & Sub    cancellable Fx(key), state-driven Sub(S), imperative host commands
  §7  One-Offs    acked rendered one-offs; overlay focus Enter / Trap / Restore
  §8  Optimistic  { confirmed, pendingOps[] } fold/drop rollback; offline queue + replay
  §9  Scoping     Widget / Feature / App 1-to-1 lifetime ownership (Fx -> In across features)
  §10 Code        Core (pure) / View (thin render) / Shell (host runtime)
```

If the UI can trigger an unhandled input, drop preserved state, or disagree with the message-protocol, the implementation is wrong.

## 1. Four State Lifetimes

- **Remote / Domain**: server truth (loading, stale, offline, optimistic).
- **Navigation / Location**: URL/history (web), back-stack/deep links (mobile), active window/split (desktop).
- **Persistent UI**: survives hiding/switching (draft text, active tab, filters, scroll offset, collapsed panels, undo stack).
- **Ephemeral / Widget**: active interaction only (hover, press, drag offset, caret/IME, animation frame).

On reload/process death, only Location, cached Remote, and persisted UI drafts survive; Ephemeral state rebuilds from scratch.

## 2. Think `S` First

```text
S = Loading | Empty | Ready(items, filter) | Failed(reason, canRetry)
```

- **Closed variants**: never combine `isLoading`, `isError`, and nullable `data`; model failures in `S` rather than returning `Err(E)`.
- **Implicit state machine audit**: promote boolean flags (`isOpen`, `isAnimating`, `isDirty`, `isSubmitting`), nullable selection markers, timers, and reactive hook chains into explicit `S` variants.
- **Keyed multi-entity state**: model independent rows/tabs/uploads as `Map<EntityId, ItemState>` with keyed `Fx(entityId)` so one item never locks siblings.
- **Deep-link reconstruction**: every externally reachable screen constructs valid initial `S` and back-stack from route params alone.
- **Pure derived state**: compute `canSubmit`, `filteredItems`, `selectedCount`, `total` purely from `S`, never as stored mutable flags.

## 3. Map Content Presence (`View(S) -> Screen`)

- **Foreground**: rendered & interactive (pointer, touch, keyboard, screen reader); **Overlay** = foreground modal/drawer/popover layered over an **Inert** background.
- **Inert**: rendered behind an overlay; dimmed; blocks pointer and keyboard focus.
- **Hidden(Preserved)**: inactive tab, offscreen virtualized item, backgrounded screen; timers/effects paused while local state survives.
- **Unmounted**: destroyed; state discarded or serialized before process death.
- **Exit lifecycle**: `Unmounted -> Entering -> Active -> Exiting -> Unmounted`. Handle mid-exit re-open (`Exiting -> Entering`) and reduced-motion (`Active -> Unmounted` directly so it never stalls on animation-end).

## 4. Lock Affordances & Message Protocol

Every mode pairs what is rendered with legal actions (enabled/disabled controls, shortcuts, `Escape`/`Back`/dirty-close guards). If `Submit` is illegal in `Submitting`, disable it in `View(S)` AND ignore it in `Step(S, In)`.

```text
[Web.Checkout] State: Ready(tab = Payment)
  → View: Foreground(PaymentForm: enabled) | Hidden(ShippingForm)
  → Sub: BeforeUnload (while dirty)
  → In: Click(Submit)
    → Ready -> Submitting
    → View: Foreground(PaymentForm: disabled)
    → Fx(charge): POST /orders/:id/submit
      → apiPort.live -> [Web.Checkout] In: ChargeOk(id) (Fact)
        → Submitting -> Done
        → Fx: Navigate(/receipt/:id) -> routerPort.live

[Web.Checkout] In: Click(Submit) (duplicate) -> Submitting -> Submitting (Fx = [])
```

## 5. Classify & Parse All Inputs (`In`)

- **Sources**: User (clicks, edits, shortcuts), Host/OS (route, Back, resize, close, online/offline, reduced-motion), Async (`FetchOk`/`FetchErr`, timer, animation-end, socket).
- Parse untrusted payloads at Shell boundary (`Parse(Raw) -> Ok(In) | Err(ParseError)`); `Step(S, In) -> (S', Fx[])` is total and idempotent (stale/duplicate inputs -> `(S, [])`).

## 6. Cancel, Supersede & Subscribe (`Fx(key)` & `Sub(S)`)

- **Cancellable `Fx(key)`**: key async work (`Search(reqId)`, `SaveItem(id)`); superseding or leaving a screen cancels prior `Fx` and drops stale responses.
- **Subscriptions `Sub(S) -> Listener[]`**: derive long-lived listeners (shortcuts, resize, route, sockets, timers) purely from `S`; Shell reconciles subscribe/unsubscribe automatically.
- **Host commands (`Fx`)**: imperative platform actions (`Focus(target)`, `ScrollTo(pos)`, `Navigate(route)`, `SetWindowTitle`); route changes feed `RouteChanged` back into `Step`.

## 7. Rendered One-Offs & Focus Ownership

- **Rendered one-offs** (toasts/banners): model as queued state (`ToastQueued(id, msg)`) cleared only on explicit `ToastDismissed(id)` — never unacknowledged flags or unbuffered streams.
- **Overlay focus**: declare **Enter** (focus overlay), **Trap** (`Tab`/`Shift+Tab` inside while background is **Inert**), and **Restore** (on `Escape`/`Back`/close, return focus to opener or defined fallback if opener was removed).

## 8. Optimistic Updates & Offline Queue

- **Optimistic mutations**: store `{ confirmed, pendingOps[] }` in `S` and derive optimistic `View(S)` by folding `pendingOps` over `confirmed`. On `MutationOk`, advance `confirmed` and drop the acked op; on `MutationErr`, drop only the failed op (or mark retryable) so unrelated concurrent edits survive intact.
- **Offline queue**: on `Offline`, reflect in `S` and queue writes as pending `Fx`; replay in order on `Online`, feeding conflicts back as `MutationErr`.

## 9. Scope by Subsystem Tree

- **Widget scope**: Ephemeral state. **Feature/Screen scope**: Persistent UI, keyed items, local modals, screen `Fx`. **App/Root scope**: Navigation, shared Remote cache, auth, global overlays/toasts.
- Features never touch sibling `S`; communicate via `Fx -> In` routed through App Shell (`[Checkout.Screen] -> Fx: ClearCart -> [Cart.Store] In: Clear`).

## 10. Separate Core, View & Shell

- **Core**: `S`, `In`, `Fx`, pure `Step(S, In) -> (S', Fx[])`, pure `Sub(S) -> Listener[]`, pure `View(S) -> Screen` (zero DOM/OS/timer/network).
- **View (Renderer)**: thin declarative layer mapping `Screen` to platform UI primitives and forwarding user interactions as `In`.
- **Shell**: host runtime, ports, boundary parsing, `Fx(key)` cancellation, `Sub(S)` reconciliation, host commands.

### One Method, Two Materials

| § | Design Thinking | GUI Design Graph |
| :--- | :--- | :--- |
| Core | `Step(S, In[, Ctx]) -> Ok(S', Fx[]) \| Err(E)` | `Step(S, In) -> (S', Fx[])`, `View(S) -> Screen`, `Sub(S) -> Listener[]` |
| 1–2 | IDs, closed `S` (`None`), implicit audit | 4 lifetimes, closed `S`, keyed `Map<Id, S>`, deep-link |
| 3–4 | total `Step`, Requests vs Facts, `Fx`, 1 tx/`In` | 4 presence modes + exit, affordances locked to `View(S)` |
| 5–6 | boundary parse, Read (`Query`) vs Write Shell | parsed User/Host/Async `In`, `Fx(key)`, `Sub(S)`, host cmds |
| 7–8 | 4 error buckets, tx/pending `Fx`/conflict retry | acked one-offs, focus Enter/Trap/Restore, optimistic/offline |
| 9–10 | narrow ports, Core/Ports/Shell/Subsystems | Widget/Feature/App scopes, Core/View/Shell |

## The Pipeline

```text
PROBLEM
  1. How long does data live?     -> split Remote, Route, Persistent UI, Ephemeral state      (§1)
  2. What modes can a screen be?  -> closed S (no flags); keyed Map<Id, S>; deep-link rebuild (§2)
  3. What is visible or paused?   -> Foreground | Inert | Hidden(Preserved) | Unmounted + exit (§3)
  4. What can the user do now?    -> lock View(S) controls to legal In; trace message-protocol (§4)
  5. What inputs can arrive?      -> parse User, Host/OS, Async In (total + idempotent)       (§5)
  6. What runs or listens async?  -> cancellable Fx(key), pure Sub(S), host commands          (§6)
  7. What shows once / owns focus?-> acked one-offs; overlay Enter / Trap / Restore           (§7)
  8. What if slow or offline?     -> { confirmed, pendingOps[] } fold; offline queue + replay (§8)
  9. Who owns each state slice?   -> Widget / Feature / App scopes (Fx -> In across features) (§9)
 10. Does code match the split?   -> Core (pure) / View (thin) / Shell (host runtime)         (§10)
  => CODE                         -> Screen IS View(S); Subs ARE Sub(S); Behavior IS Step(S,In)
```

**If the code doesn't match the message-protocol, the implementation is wrong.**
