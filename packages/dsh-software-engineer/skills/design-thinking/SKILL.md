---
name: design-thinking
description: >
  Language-agnostic, Type-Driven Development (TyDD) methodology for backend and client core
  domains (Step(S, In) -> Ok(S', Fx[]) | Err(DomainError), closed State with None, implicit
  state machine audit, Requests vs Facts, idempotency, Ports/Adapters/Shell). Load for ALL
  backend and GUI subsystems.
---

# Design Thinking

```text
Parse(Raw)         -> Ok(In) | Err(ParseError)                (§5)
Step(S, In[, Ctx]) -> Ok(S', Fx[]) | Err(E)   (E=DomainError) (§1–§4, §6–§7)
Query(Q)           -> ReadView                (skips Step)    (§6)

  §1  Shapes    IDs, State(None), Input(Request|Fact), E(DomainError), Fx
  §2  S         closed modes; implicit state machine audit; waits = explicit states
  §3  B         total pure Step(S, In[, Ctx]); Requests rejectable, Facts never refused; idempotent
  §4  Fx        declarative side-effects: fire-and-forget or feedback (-> next In); 1 In = 1 tx
  §5  Boundary  smart constructors: unknown -> Ok(In) | Err(ParseError) at every edge
  §6  Shell     Read = Parse -> Query -> Return; Write = Parse -> Load -> Step -> Save -> Dispatch
  §7  Errors    4 isolated buckets: ParseError | DomainError | InfraError | Defect
  §8  Scope     tx, atomic S' + pending Fx, bounded conflict retry in Shell only
  §9  Ports     narrow capability-scoped ports + orthogonal wrappers (retry/timeout/cache/log)
  §10 Code      Core (pure) / Ports / Shell (flat) / Subsystems (Fx -> In only)
```

Shrink what types allow until they match what the domain allows. If code disagrees with types, transitions, or message-protocol, the implementation is wrong.

## 1. Name the Shapes (`Type -> Define -> Refine`)

Ontology: `Subsystem --owns--> Entity, Core, Port`; `Adapter --implements--> Port`; `Shell --parses--> In (Request | Fact) --invokes--> Core.Step(S, In) -> Ok(S', Fx[]) | Err(DomainError)`; failures = `ParseError | DomainError | InfraError | Defect`.

- **IDs & Constrained Values**: branded/bounded primitives (`OrderId`, `PositiveMoney`, `NonEmptyList`) — valid by construction, never bare strings/numbers.
- **State (`S`)**: closed modes including `None` (absent); each variant holds only fields valid in that mode.
- **Inputs (`In`)**: **Requests** (rejectable intents: `Create`, `Submit`, `Cancel`) vs **Facts** (external reality that already happened: `PaymentSucceeded`, `TimerExpired`).
- **Errors (`E`)**: tagged, structured business rejections for Requests (`NotFound`, `EmptyOrder`, `InvalidTransition`) — never raw strings.
- **Side-Effects (`Fx`)**: plain declarative data (`ChargeCard`, `SendReceipt`, `ReserveStock`) — never callbacks or I/O functions.

Wire signatures first so outputs plug into inputs; when a rule surfaces, tighten the type instead of adding runtime checks.

## 2. Think `S` First

```text
S = None | Draft(items) | AwaitingPayment(items, total) | Paid(receiptId, paidAt) | Cancelled(reason)
```

- **No boolean soup**: replace flag combinations (`isPaid`, `isCancelled`) and nullable markers with closed variants so illegal states cannot be constructed.
- **Implicit state machine audit**: promote hidden states (booleans, nullable timestamps, step/retry counters, sequential async chains where a crash leaves a halfway state) into explicit `S` variants.
- **Explicit `None`**: `Create` transitions `None -> Draft`; other inputs on `None` return `Err(NotFound)` inside `Step`.
- **Async Rule**: never make `Step` async; model every wait as an explicit state (`AwaitingPayment`) + `Fx` (`ChargeCard`) + follow-up Fact (`PaymentSucceeded` | `PaymentFailed`).

## 3. Think `B` Second (`Step(S, In[, Ctx]) -> Ok(S', Fx[]) | Err(E)`)

- **Total & exhaustive**: handle every `(S, In)` pair explicitly (no catch-all default branch).
- **Requests vs Facts**: Requests can return `Err(E)`. Facts already happened and cannot be refused (e.g., `PaymentSucceeded` on `Cancelled` emits `Fx: RefundCard` instead of `Err`).
- **Idempotency**: duplicate `In` when already in target state returns `Ok(S, [])` (zero state change, zero duplicate `Fx`).
- **Variant-narrowed helpers**: pass exact state variants (`submitDraft(DraftOrder)`), never the full `S` union.
- **Atomic & pure**: either `Ok(S', Fx[])` or `Err(E)` with zero state change and zero `Fx`. No I/O, clock, or RNG — pass timestamps/IDs in via `In`.

## 4. Think `Fx` Third & Message Protocol

- **Fire-and-forget** (`SendReceipt`) or **Feedback** (`ChargeCard` -> same entity `In`, `ReserveStock` -> another subsystem `In`).
- **1 `In` = 1 tx**: commit `S'` and release locks before dispatching `Fx`; never hold a transaction open across external I/O.

```text
[Orders.Order] State: Draft
  → In: Submit
    → Draft -> AwaitingPayment
    → Fx: ChargeCard
      → paymentPort.live (retry, timeout)
        → [Orders.Order] In: PaymentSucceeded (Fact)
          → AwaitingPayment -> Paid
          → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved
          → Fx: SendReceipt -> emailPort.live
  → In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])

[Orders.Order] In: PaymentSucceeded (Fact, duplicate) -> Paid -> Paid (Fx = [])
[Orders.Order] Query: GetById -> readPort.live -> OrderView
```

## 5. Trust at Boundary

Smart constructors (`unknown -> Ok(In) | Err(ParseError)`) guard every untrusted edge (HTTP, CLI, queues, webhooks, env, DB rows, cross-subsystem messages). Keep raw constructors private; never re-validate constrained types inside `Step`.

## 6. Split Reads from Writes (Shell)

```text
Write:  Parse -> Load -> Step -> Save -> Dispatch
Read:   Parse -> Query -> Return
```

- **Writes**: parse raw input, load `S` (or `None`), run pure `Step`, persist `S'`, exhaustively dispatch `Fx[]`. Zero business branching in Shell.
- **Reads**: parse query, read projection directly, return — skip `Step`, `Save`, `Fx`, and full-aggregate hydration.
- **Read-before-decide**: fetch external read-only context during `Load` and pass an immutable `Ctx` record: `Step(S, In, Ctx) -> Ok(S', Fx[]) | Err(E)`. Never pass a fetcher/repo into `Step`.

## 7. Scope Errors by Layer

```text
Inbound Edge -> ParseError  (malformed input; stopped before Step)
Core Step    -> DomainError (Request refused; S unchanged, Fx = [])
Outbound Port-> InfraError  (timeout/lock/5xx; retry, abort, or translate to Fact)
Anywhere     -> Defect      (broken invariant/bug; crash fast, never catch into Result)
```

## 8. Scope Resources & Atomicity

- Resource lifecycles (connections, tx, locks, handles) live strictly in Shell around `Load -> Step -> Save`.
- **Atomic `S'` + `Fx[]`**: persist `S'` and pending `Fx[]` in one tx when crash drift is unacceptable; dispatch via worker.
- **Optimistic conflicts**: on version collision during `Save`, reload latest `S` and re-run pure `Step(S, In)` up to a bounded retry limit before returning `InfraError`.

## 9. Narrow Capability-Scoped Ports

Wrap every external dependency behind narrow, capability-scoped ports (e.g., atomic `Load` + versioned `Commit`, direct read projections) rather than generic `IRepository<T>` CRUD facades. Attach retries, timeouts, circuit breakers, caching, logging, and tracing as orthogonal port wrappers.

## 10. Separate Core, Ports, Shell & Subsystems

- **Core**: closed types (`S`, `In`, `E`, `Fx`), smart constructors, variant helpers, pure `Step` (zero async/I/O/exceptions).
- **Ports**: typed I/O interfaces, adapters, orthogonal operational wrappers.
- **Shell**: flat `Write`/`Read` wiring.
- **Subsystems**: isolated trust boundaries (`[Orders.Order]`, `[Inventory.Stock]`); no shared `S` or tables; communicate only via `Fx -> In` parsed at the receiving edge.
- **Parallel sub-lifecycles**: compose independent lifecycles (e.g., payment + shipping) as separate typed fields on parent `S`, never a cartesian union; parent `Step` delegates and merges `Fx[]`.

### Verification Discipline

Compiler proves shapes, brand safety, and exhaustiveness. If verifying a business rule requires mocking a DB, logic leaked out of Core.
- **Single-Module Boundary (`tests/<domain>.conformance.test.*`)**: A unit is a **deep module**, not a class or function. Exercise it strictly through its public interface, treating internals as a black box so internal rewrites never break tests while the boundary contract holds. Everything inside runs for real (zero internal mocks); substitute only slow, non-deterministic, or external I/O ports (in-memory fakes, clocks). Core checks are pure data-in/data-out assertions on `Step(S, In)`.
- **Cross-Boundary Integration (`tests/<domain>.integration.test.*`)**: Verify seams between modules or against real external boundaries (DB, filesystem, queue, OS kernel, network/HTTP, host runtime) to catch contract mismatches fakes miss (queries, serialization, transaction isolation, timeouts, config, torn-write crash recovery) without re-testing every internal edge case or chaining internal mocks.

Deterministic 3-piece verification stack (zero discretion; log `TOOL_MISSING:<bin>` if absent):
1. **FV-covered invariants (`targeted_fv` / `fv_fuzz`) — NO PBT, NO separate ordinary fuzzing**:
   - Phase 1 (`W2–W3`): `quint` ONLY for stateful/protocol (`quint run`; `quint verify` only when `fv_fuzz` + Apalache installed) XOR `bend2` ONLY for pure/algebraic.
   - Phase 2 (`W5`, `Ui.tests`): deterministic `tests/<domain>.conformance.test.*` from proved laws.
2. **Non-FV Core invariants (`pbt_fuzz`) — NO Phase-1 PBT**:
   - Phase 2 (`W5`, clean-room `Ui.tests`): `tests/<domain>.conformance.test.*` + `tests/<domain>.pbt.test.*` / `*.mbt.test.*` (repo PBT -> `hegel` -> `fast-check` iff C-ABI forbidden; zero hand-rolled random loops or post-hoc code-vs-self PBT).
3. **Untrusted external parsers ONLY**: structure-aware boundary crash fuzzing (`tests/<domain>.fuzz.test.*` in `GATE_SEC`, minimized seed corpus).
4. **High-signal oracles**: differential reference oracles + `ddmin` shrinking (`*.mbt.test.*`/`*.pbt.test.*`), metamorphic relations when no exact oracle exists, $N$-th fault injection / torn-write crash recovery & linearizability/`loom`/sanitizers (`*.integration.test.*`), hermetic consumer-artifact smoke (`*.smoke.test.*`), and diff-scoped AST Mutant Schemata in post-W5/CI.
