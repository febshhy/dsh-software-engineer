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
X -> Types -> Step(S, In) -> Ok(S', Fx[]) | Err(E)
|      |           |  |             |           |
|      |           |  |             |           -> business rejections as values    (§3, §7)
|      |           |  |             -> outside work returned as data                (§4)
|      |           |  -> trusted inputs parsed at edges                             (§5)
|      |           -> legal modes + valid fields per mode                           (§2)
|      |
|      -> Type -> Define -> Refine (compiler enforces invariants)                   (§1)
|
-> the problem: what you're trying to build

§1  Shapes      the nouns: IDs, State, Input, Error, Fx
§2  S           closed modes; expose implicit state machines; waits = states
§3  B           behavior as total pure Step(S, In); requests vs facts; idempotency
§4  Fx          side-effects as data: fire-and-forget or feedback (-> next In)
§5  Boundary    smart constructors: unknown -> trusted Input at edges
§6  Shell       reads skip Step; writes run fixed Parse -> Load -> Step -> Save -> Dispatch
§7  Errors      four isolated buckets: Parse, Domain, Infra, Defect
§8  Scope       transactions, bounded conflict retries, and atomic state + pending Fx in shell
§9  Ports       retries, timeouts, logging, caching wrap I/O interfaces
§10 Code        Core = pure types + Step; Shell = flat I/O; Subsystems isolate entities
```

Read the problem. Write the types and transitions first. Shrink what the types allow until they match what the domain allows. Write code that IS those types and transitions. If the code doesn't match them, something is wrong.

## 1. Name the shapes

Ontology relations: `Subsystem --owns--> Entity, Core, Port`; `Adapter --implements--> Port`; `Shell --parses--> In (Request | Fact) --invokes--> Core.Step(S, In) -> Ok(S', Fx[]) | Err(DomainError)`; failure layers = `ParseError | DomainError | InfraError | Defect`.

What are the things? Before writing any logic, define the five closed type groups of the domain.

- **IDs & Constrained Values** -- identity and bounded primitives. An OrderId, a PositiveMoney, a NonEmptyList. Valid by construction, never a bare string or number.
- **State (`S`)** -- modes an entity can occupy, including `None` when it does not exist yet. None, Draft, AwaitingPayment, Paid, Cancelled. Each mode carries only the fields that exist in that mode.
- **Inputs (`In`)** -- trusted signals entering the system, separated into **Requests** (rejectable intents: Create, Submit, Cancel) and **Facts** (external reality that already happened: PaymentSucceeded, PaymentFailed, TimerExpired).
- **Errors (`E`)** -- named business rejections for Requests. Not strings. Tagged, structured, carrying context. NotFound, EmptyOrder, InvalidTransition.
- **Side-Effects (`Fx`)** -- declarative descriptions of outside work. ChargeCard, SendReceipt, ReserveStock, RefundCard. Plain data, never functions.

Follow **Type -> Define -> Refine**: wire the signatures first so outputs plug into inputs before writing any body. When a new rule surfaces during implementation, tighten the type instead of scattering runtime checks.

## 2. Think S first

Every type has a state count. Records multiply possibilities; unions add them.

```text
S = None | Draft(items) | AwaitingPayment(items, total) | Paid(receiptId, paidAt) | Cancelled(reason)
```

Two boolean flags (`isPaid`, `isCancelled`) allow 4 combinations, including the impossible "both paid and cancelled." Replace boolean flags and optional fields with closed variants so illegal states cannot be constructed. A `Paid` order always has a `receiptId`; a `Draft` never can.

- **Audit for implicit state machines** -- check for hidden states disguised as boolean combinations, nullable markers (`paidAt != null`), step counters (`step == 2`), retry counters, or sequential async chains (`step1; step2`) where a crash between steps leaves an unnamed halfway state. Promote every implicit mode into an explicit variant of `S`.
- **Explicit absence (`None`)** -- including `None` removes special-case creation and missing-entity logic from the shell: `Create` transitions `None -> Draft`, while any other input on `None` returns `Err(NotFound)` inside `Step`.
- **The Async Rule** -- when a workflow needs an external I/O result to continue, never make `Step` asynchronous. Turn the wait into an explicit state (`AwaitingPayment`), return the I/O as `Fx` (`ChargeCard`), and accept the outcome as follow-up Facts (`PaymentSucceeded`, `PaymentFailed`).

## 3. Think B second

Map every legal `(State, Input)` pair as a total, pure transition function.

```text
Step(S, In) -> Ok(S', Fx[]) | Err(E)
```

- **Total & exhaustive** -- handle every `(State, Input)` pair explicitly. No catch-all default branch that silently swallows new variants. Adding a new state or input turns the compiler into a checklist of every place that must be updated.
- **Requests vs. Facts** -- a **Request** (`Submit`, `Cancel`) can be refused with `Err(E)`. An external **Fact** (`PaymentSucceeded` from a payment webhook) already happened in reality and cannot be refused: if it arrives after `Cancelled`, handle it explicitly (emit `Fx: RefundCard`) instead of returning `Err(InvalidTransition)` and dropping it.
- **Idempotency** -- messages may arrive more than once. When a duplicate `In` arrives and `S` is already in the target state (`Paid` receives `PaymentSucceeded` again), return `Ok(S, [])` -- no state change and zero duplicate `Fx`.
- **Variant-narrowed helpers** -- pass the exact state variant into helper functions (`submitDraft(DraftOrder)`), never the whole `S` union. Calling a helper on the wrong state fails at compile time.
- **Chained results** -- compose business checks as `Ok` / `Err` values. The happy path stays linear; the first `Err` short-circuits the rest without throwing.
- **Atomic & pure** -- either `Ok(S', Fx[])` or `Err(E)` with zero state change and zero `Fx`. No I/O, no system clock, no random ID generation. Pass timestamps and generated IDs in through `In`.

## 4. Think Fx third

The core decides *what* must happen outside; it never executes *how*. Every `Fx` is one of two kinds:

- **Fire-and-forget** -- leaves the system and needs no answer. SendReceipt, WriteAuditLog.
- **Feedback** -- runs in the shell and produces a new `In` that enters a machine:
  - *Same entity:* `ChargeCard` calls the payment gateway and feeds `PaymentSucceeded` or `PaymentFailed` back into `Step`.
  - *Another entity or subsystem:* `ReserveStock` routes through the shell or queue into `[Inventory.Stock]` as its next `In`.

**One input = one transaction.** `Step` handles one input, commits `S'`, and releases database locks before any `Fx` executes. An async caller receives `S'` immediately (`AwaitingPayment`); a sync caller can await the feedback `Fx` and follow-up tick *outside* the first transaction -- never hold a transaction open while waiting on external I/O.

## 5. Trust at boundary

Where does untrusted data enter? HTTP requests, CLI arguments, queue messages, webhooks, environment variables, third-party responses, database rows, and messages from other subsystems.

Smart constructors convert `unknown -> Ok(In) | Err(ParseError)` at the edges. Keep raw constructors private so the boundary parser is the *only* door into constrained types.

Trust nothing at the boundary. Trust everything inside. Once a value has type `PositiveMoney` or `OrderInput`, nothing inside `Step` ever re-checks its shape.

## 6. Split Reads from Writes in the shell

Do not force read-only queries through `Step`. The shell has only two fixed shapes:

```text
Write:  Parse -> Load -> Step -> Save -> Dispatch
Read:   Parse -> Query -> Return
```

- **Writes** run the same 5-step pipeline for every Request: parse raw input, load current `S` (or `None` if absent), run pure `Step(S, In)`, persist `S'`, and dispatch `Fx[]` via exhaustive matching so no `Fx` can be forgotten.
- **Reads** parse the query, read the view directly from storage, and return it. No state transition, no `Save`, no `Fx` — and no hydrating full aggregates through a generic Repository.

If a Shell write path grows nested business branches, logic has leaked out of `Step`.

## 7. Scope errors by layer

Every failure belongs to one of four buckets and never leaks across layers:

```text
Inbound Edge   ->  Core Step      ->  Outbound Ports         ->  Anywhere
ParseError         DomainError        InfraError                 Defect
(bad input)        (rule refused)     (retry / abort / In)       (crash fast)
```

- **ParseError** -- malformed external input. Stopped at the edge before `Step` runs; each inbound adapter maps it to its own protocol.
- **DomainError** -- expected business rejection of a Request from `Step` (including `NotFound` on `None`). State is unchanged and no `Fx` runs.
- **InfraError** -- network timeout, database lock, service unavailable. On `Load`/`Save`, retry at the port or abort the shell call. On `Dispatch`, retry/fallback at the port, abort, or translate into a feedback Fact (`PaymentFailed`) fed back into `Step`.
- **Defect** -- broken invariant or programmer bug. Never caught into a result. Crash fast and fix the code.

## 8. Scope resources

What acquires resources? Database connections, transactions, locks, file handles, sockets.

Resource lifecycle lives strictly in the shell around `Load -> Step -> Save`. The core never sees a connection or transaction.

- **Atomic state + effects** -- when `S'` and `Fx[]` must never drift out of sync on crash, commit `S'` and the pending `Fx[]` records inside the same transaction, then let a worker dispatch those pending records.
- **Concurrency conflicts** -- when two writes collide on the same entity version during `Save`, because `Step` is pure, the shell reloads the latest `S` and re-runs `Step(S, In)` up to a bounded retry limit before aborting with `InfraError`.

## 9. Wrap I/O behind ports

What cross-cutting concerns wrap outside work? Retry policies, timeouts, circuit breakers, caching, logging, tracing.

Put every external dependency behind a small typed interface (a port) and wrap those interfaces orthogonally. Prefer narrow, capability-scoped ports (e.g., atomic `Load` + versioned `Commit` for writes, direct projections for reads) over generic `IRepository<T>` / CRUD facades, which blur read/write boundaries and hide transaction or concurrency semantics; only keep a Repository layer when an existing codebase or framework genuinely requires it. Neither `Step` nor the 5-step shell changes when operational policies change. The core says WHAT transitions occur. The port wrappers say HOW I/O behaves under pressure.

## 10. Separate Core, Ports, Shell, and Subsystems

The separation of types, behavior, and side-effects maps directly to module boundaries:

- **Core** -- closed types (`S`, `In`, `E`, `Fx`), smart constructors, variant-narrowed helpers, and pure `Step`. Zero async, zero exceptions, zero I/O imports.
- **Ports** -- typed I/O interfaces, concrete adapters, and operational wrappers (retry, timeout, logging).
- **Shell** -- flat handlers wiring `Parse -> Load -> Step -> Save -> Dispatch` (and direct read queries). Zero business branching.
- **Subsystems** -- group cohesive entities behind a trust boundary (`[Orders.Order]`, `[Inventory.Stock]`). Subsystems never share internal `S` or storage tables; cross-subsystem communication goes strictly through serialized `Fx -> In` parsed at the receiving boundary.

Verification follows the split: the compiler proves shapes, brand safety, and exhaustiveness. If you have to mock a database to verify a business rule, logic leaked out of Core.
- **Single-Module Boundary (`tests/<domain>.conformance.test.*`)**: A unit is a deep module, not a class or function. Exercise each module strictly through its public interface, treating internal helpers, data structures, and private algorithms as a black box so internal rewrites never break tests while the boundary contract holds. Everything inside the module runs for real (zero internal mocks); substitute only dependencies that cross out of the module into slow, non-deterministic, or external systems (in-memory Port fakes, clocks, third-party APIs). Core checks are pure data-in / data-out assertions on `Step(S, In)` with zero mocks.
- **Cross-Boundary Integration (`tests/<domain>.integration.test.*`)**: Verify the seams between modules or between a module and a real external boundary (database, filesystem, message queue, OS kernel, network/HTTP, host runtime). Catch contract mismatches fakes cannot see (queries, serialization, transaction isolation, timeouts, config) without re-testing every internal edge case or chaining internal mocks.

Deterministic 3-piece verification stack (zero discretion; log `TOOL_MISSING:<bin>` if absent):
- **1. FV-covered invariants (`targeted_fv` / `fv_fuzz`) — NO PBT in either phase, NO separate ordinary fuzzing**:
  - Phase 1 (`W2–W3`, before code exists): strict `quint` XOR `bend2` per invariant — stateful/protocol (`Fx -> In`, multi-step FSM, distributed) -> `quint` ONLY (`quint run` already simulates/fuzzes random traces; `quint verify` only when `VERIFICATION_TIER=fv_fuzz` and Apalache is installed); pure/algebraic (`pure -> pure`) -> `bend2` ONLY (proves all inputs).
  - Phase 2 (`W5`, clean-room `Ui.tests`): deterministic black-box `tests/<domain>.conformance.test.*` derived from proved laws/spec — no redundant PBT.
- **2. Non-FV Core invariants (`VERIFICATION_TIER=pbt_fuzz` / fast Core iteration) — NO Phase-1 PBT**:
  - Zero throwaway Phase-1 PBT prototypes. In Phase 2 (`W5`, clean-room `Ui.tests` blind to `code.writePaths`), run deterministic `tests/<domain>.conformance.test.*` + clean-room PBT directly against real Core (`tests/<domain>.pbt.test.*` or `tests/<domain>.mbt.test.*`) from `VERIFIED_CONTRACT` invariants: (1) existing repo PBT (`hypothesis`/`fast-check`/`proptest`/`rapid`) -> (2) `hegel` (`tc.draw`) -> (3) `fast-check` iff JS/TS forbids native C-ABI deps. Post-hoc code-vs-self PBT and hand-rolled `Math.random()`/`rand()` loops are forbidden.
- **3. Untrusted external parsers ONLY**: coverage-guided, structure-aware boundary crash fuzzing (`tests/<domain>.fuzz.test.*` in `GATE_SEC`, with a minimized seed corpus) strictly for untrusted external byte/string parsers/decoders (JSON, UTF-8, paths, wire protocols, shell parsers) — zero ordinary fuzzing elsewhere.
- **4. High-signal oracles & fault-injection discipline (condition-gated, zero ceremony)**:
  - **Differential testing (executable reference oracle)** & **delta-debugging shrinking (`ddmin`)**: in `tests/*.mbt.test.*` / `tests/*.pbt.test.*`, drive the real implementation alongside a trivial reference model and shrink failing traces to minimal reproducers; use **metamorphic testing** (order/filter/round-trip relations) when no exact oracle exists (search/ANN, optimizers, schedulers).
  - **Systematic $N$-th fault injection & concurrency oracles**: in `tests/*.integration.test.*`, inject torn writes, truncated frames, `IOERR`/`OOM` failures, and orphaned-worker crashes; for concurrent/native code, verify **linearizability** (Porcupine/Jepsen), exhaustive interleavings (`loom`/Shuttle), and runtime sanitizers (`TSan`/`ASan`/`UBSan`/`Miri`).
  - **Hermetic consumer-artifact smoke & diff-scoped AST Mutant Schemata**: in `tests/*.smoke.test.*`, pack and install the actual shippable artifact (`npm pack`/`wheel`/`cargo package`) into an isolated consumer dir; run coverage-guided **AST Mutant Schemata** (`--since=<base>`, ignoring equivalent mutants) in post-W5/CI to catch assertion-free coverage theater.

### Read-before-decide

When a business rule needs external read-only data that is not part of the caller's input (feature flags, current stock, user permissions), fetch it during Shell Step 2 (`Load`) and pass it as a plain immutable context record:

```text
Step(S, In, Ctx) -> Ok(S', Fx[]) | Err(E)
```

`In` carries what happened (request/fact + timestamp/ID); `Ctx` carries external read-only snapshots. Never pass a repository or fetcher function into `Step`.

### Parallel sub-lifecycles

When one entity tracks two independent lifecycles at the same time (such as payment status and shipping status inside an order), compose them as separate typed fields on the parent state rather than multiplying every combination into one flat union.

Each sub-state keeps its own pure `Step`; the parent `Step` delegates to both and combines their returned `Fx[]`.

## The Pipeline

```text
PROBLEM
  -> "What are the shapes?"                 -> define IDs, S (with None), In, E, Fx      (§1)
  -> "Any implicit state machines?"         -> expose flags/waits/steps into closed S    (§2)
  -> "How does state transition?"           -> total Step; requests vs facts; idempotent (§3)
  -> "What outside work does it trigger?"   -> closed Fx data; 1 input = 1 transaction   (§4)
  -> "Where does untrusted data enter?"     -> smart constructors at every boundary      (§5)
  -> "Is it a read or a write?"             -> Read = query; Write = 5-step shell        (§6)
  -> "Where do failures stop?"              -> scope Parse / Domain / Infra / Defect     (§7)
  -> "What needs cleanup or atomicity?"     -> tx + pending Fx + bounded conflict retry  (§8)
  -> "What wraps I/O under pressure?"       -> wrap typed ports orthogonally             (§9)
  -> "Does code match the split?"           -> Core / Ports / Shell + Subsystem bounds   (§10)
  -> CODE                                   -> Core IS Step; Shell IS the fixed wiring
```

**If the code doesn't comply with the types, transitions, and message protocol, the implementation is wrong.**