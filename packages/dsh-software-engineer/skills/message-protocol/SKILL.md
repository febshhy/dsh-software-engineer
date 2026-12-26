---
name: message-protocol
description: >
  Unified plain-text [Subsystem.Node] message protocol and trace output format shared across
  backend services, GUI screens, and full-stack flows. Load for ALL backend and GUI subsystems.
---

# Message Protocol Output

Canonical addressing: `[Subsystem.Node]` where `Node = Core | View | Screen | Port | Adapter | Shell | Entity`, `In = Request | Fact`, `Err(E)` = `DomainError`.

```text
[Subsystem.Node] State: S
  → View: Foreground | Inert | Hidden(Preserved) | Overlay   (optional: UI)
  → Sub: Listener                                            (optional)
  → In: Request | Fact
    → S -> S' | Err: Reason (Request only)
    → Fx(key?): Intent
      → port.adapter -> [Subsystem.Node] In: Feedback | done
```

Production:

```text
[Web.Checkout] State: Ready(tab = Payment)
  → View: Foreground(PaymentForm: enabled) | Hidden(ShippingForm)
  → Sub: BeforeUnload (while dirty)
  → In: Click(Submit)
    → Ready -> Submitting
    → View: Foreground(PaymentForm: disabled)
    → Fx(charge): POST /orders/:id/submit
      → [Orders.Order] In: Submit
        → Draft -> AwaitingPayment
        → Fx: ChargeCard
          → paymentPort.live (retry, timeout)
            → [Orders.Order] In: PaymentSucceeded (Fact)
              → AwaitingPayment -> Paid
              → Fx: SendReceipt -> emailPort.live
              → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved
              → Fx: NotifyPaid -> [Web.Checkout] In: ChargeOk(id)
                → Submitting -> Done
                → Fx: Navigate(/receipt/:id) -> routerPort.live
```

Tests:

```text
[Web.Checkout] In: Click(Submit)
  → Ready -> Submitting
  → Fx(charge): POST /orders/:id/submit
    → [Orders.Order] In: Submit
      → Draft -> AwaitingPayment
      → Fx: ChargeCard
        → paymentPort.fake
          → [Orders.Order] In: PaymentSucceeded (Fact)
            → AwaitingPayment -> Paid
            → Fx: SendReceipt -> emailPort.fake
            → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved
            → Fx: NotifyPaid -> [Web.Checkout] In: ChargeOk(id)
              → Submitting -> Done
              → Fx: Navigate(/receipt/:id) -> routerPort.fake
```

DomainError, Idempotency & Read:

```text
[Orders.Order] In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])
[Orders.Order] In: PaymentSucceeded (duplicate) -> Paid -> Paid (Fx = [])
[Orders.Order] Query: GetById -> readPort.db -> OrderView
```

- Plain text only, no rendered diagrams
- Indentation-sensitive hierarchy in EVERY deliverable (`.context`, `.md` designs, `.NN.impl`, `.dsh-traces/*.trace`): indent causal children with consistent spaces or `\t` (never mix tabs and spaces in the same block), prefix every indented child line with `→ `, and use `->` for inline transitions (`S -> S'`) and returns
- `[Subsystem.Node]` marks subsystem and entity/screen boundaries; cores never call each other directly
- In `.context` (problem-space world model), `[Domain.Object]` is the problem-space form of `[Subsystem.Node]`: unify State (`State: S`), Behaviour (`In: Request | Fact` → `S -> S'` | `Err: Reason`), and nested Side Effects (`Fx: Intent` → `[OtherDomain.OtherObject] In: Feedback`) without solution-space `port.live`/`port.fake`
- Omit `View:` and `Sub:` when a node has no UI projection or active listeners
- Use `Fx(key)` when async work is cancellable, superseded, or scoped per `EntityId`
- Separate Production and Tests when leaf ports differ
- One `In` = one transaction; commit `S'` before dispatching `Fx`; duplicate `In` is a no-op (`Fx = []`)
- **Closed reception (no unspecified receptions):** every `Fx: <Intent> -> [Target.Node] In: <Msg>` (or `-> port.adapter -> [Target.Node] In: <Msg>`) MUST have a matching `In: <Msg>` (or `Query: <Msg>`) handler defined on `[Target.Node]` with the exact same input name (never use synonyms or omit the receiver's handler)
- **Complete, reachable, deterministic FSMs:** every `Fx` must target a port (`port.adapter`) or `[Target.Node]` (no dangling `Fx`); every declared state must be reachable from the initial `State:`; and every `(State, In)` pair must transition deterministically to a single target state (use distinct input names when outcomes differ)