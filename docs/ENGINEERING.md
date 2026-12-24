# Engineering Principles

Prevent architectural defects before coding; prove correctness before committing.

## Core Architecture (Message Protocol)

Every subsystem follows `Parse -> Load -> Step(S, In[, Ctx]) -> Save -> Dispatch` with explicit states, non-rejectable external Facts, and declarative side effects:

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
```

## Summary

| Goal | Mechanism |
| :--- | :--- |
| **Zero architectural drift** | Problem-space `.context` world model, design-first W0–W3, explicit `GO`/`REVISE` sign-off, append-only ADRs. |
| **Pure, refactorable logic** | Functional Core (`Step(S, In)`), thin Imperative Shell, narrow capability-scoped Ports, CQS, 4 isolated error buckets. |
| **Deep-module verification** | Public-boundary tests (zero internal mocks), real-seam integration tests, PBT/MBT, targeted FV (`quint`/`bend2`), fitness checks. |
| **Default trust-boundary security** | Smart constructors at edges, modern auth/AEAD, `opengrep`, `gitleaks`, `osv-scanner`, boundary fuzzing. |
| **Measured scale only** | Executable budgets, `hyperfine`/`oha` p99 benchmarks, `samply` flamegraphs, crash-safe atomic storage, `<16ms` UI frames. |

## 1. Design Before Code

- **World Model (`.context`)**: Capture Problem, Goals, Constraints, and problem-space `Domain -> Object {State, Behaviour, Side Effects}` before solution design.
- **Closed FSMs & TyDD**: Replace boolean soup (`isPaid`, `isCancelled`) with closed discriminated unions and smart constructors so illegal states fail to compile.
- **Explicit Sign-Off & ADRs**: Research, cross-examine, design, and adversarially review before W4 writes append-only ADRs and handoffs.

## 2. Module Boundaries & Core Purity

- **Functional Core / Imperative Shell**: Pure `Step(S, In[, Ctx]) -> Ok(S', Fx[]) | Err(DomainError)` with zero I/O or async; Shell owns `Parse -> Load -> Step -> Save -> Dispatch`.
- **Narrow Ports & CQS**: Capability-scoped ports (no generic `IRepository<T>` CRUD facades); reads skip `Step` (`Parse -> Query -> Return`).
- **4 Error Buckets**: `ParseError` (inbound edge), `DomainError` (business rejection), `InfraError` (outbound port), `Defect` (bug). Never collapse buckets.
- **MVU for UIs**: Separate Remote, Navigation, Persistent UI, and Ephemeral state; lock affordances to legal actions; model loading/empty/error/denied states explicitly.
- **Fitness & Ratcheting**: Automated import-graph and structural checks enforce acyclic modules, flat `src/`, and pure cores; legacy repos ratchet on touched code.

## 3. Verification Discipline

- **Single-Module Boundary Tests (`*.conformance.test.*`)**: A unit is a **deep module**, not a class or function. Exercise it strictly through its public interface, treating internals as a black box. Everything inside runs for real (zero internal mocks); substitute only slow, non-deterministic, or external I/O ports so internal rewrites never break tests while the boundary contract holds.
- **Cross-Boundary Integration Tests (`*.integration.test.*`)**: Verify seams between modules or against real external boundaries (DB, filesystem, queue, OS kernel, network/HTTP, host runtime). Catch contract mismatches fakes miss (queries, serialization, transaction isolation, timeouts, config, torn-write crash recovery) without re-testing every internal edge case or chaining internal mocks.
- **PBT / MBT & Targeted FV**: Clean-room property/model-based tests with differential oracles and shrinking; `quint` (stateful/protocol) XOR `bend2` (pure/algebraic) for high-stakes invariants.
- **Fuzz, Smoke & Live Gates**: Boundary crash fuzzing for untrusted parsers; hermetic consumer-artifact smoke tests (`npm pack`/cold boot); parallel read-only gates (`GATE_BEH`, `GATE_PERF`, `GATE_RUN`, `GATE_SEC`, `GATE_DOCS`) with machine-measured evidence and zero `PASS_WITH_NOTES`.

## 4. Security & Measured Performance

- **Trust Boundaries**: Parse all untrusted input at edges; favor OAuth2/OIDC, Passkeys, SRP-6a, AEAD, constant-time compare, canonical paths/URLs, and CSP/`SameSite`.
- **Measured Optimization**: Optimize only against measured budgets (`hyperfine`, `oha`, `samply`, p50/p95/p99); apply cache locality, zero-copy parsing, S3-FIFO/W-TinyLFU, `singleflight`, atomic `write -> fsync -> rename -> fsync`, backpressure, and `<16ms` compositor-only UI frames when profiling justifies it.
