# Engineering Principles

**Prevent architectural mistakes before coding. Prove correctness before merging.**

Most AI coding tools optimize for speed-to-first-diff. That creates a predictable production tax: impossible states (an order that is both *paid* and *cancelled*), duplicate charges on retry, silent data corruption, and brittle tests that merely mirror the code's own assumptions.

**DSH Software Engineer** bakes proven software engineering and computer science discipline directly into the workflow, so every non-trivial change ships with human-approved designs, clean boundaries, automated architectural guardrails, and machine-measured proof.

## At a Glance

| Production Risk | How Software Engineer Prevents It |
| :--- | :--- |
| **Expensive mid-sprint rewrites** | Design-first workflow with human **`GO` / `REVISE`** sign-off, explicit FSMs, TyDD, and append-only ADRs. |
| **Tangled, untestable business logic** | Functional Core / Imperative Shell, narrow ports, flat main paths, 4-bucket useful errors, MVU for UIs, and AST fitness checks. |
| **Duplicate charges & race conditions** | State-based + `IdempotencyKey` deduplication, deterministic outbound effect keys, atomic `S' + Fx`, and DB-enforced uniqueness. |
| **Happy-path-only blind spots** | Clean-room parallel test authoring, PBT/MBT with shrinking, boundary fuzzing, targeted **Quint / Bend2** proofs, and 5 read-only gates. |
| **Security holes & leaked secrets** | Parse-don't-validate at every edge, modern auth/crypto, `opengrep` SAST, `gitleaks`, `osv-scanner`, and container/systemd hardening. |
| **Unmeasured bloat or surprise outages** | Condition-gated CS patterns backed by executable budgets (`hyperfine`, `oha`, `samply`), applied only when the workload demands them. |

---

## 1. Make Invalid States Unrepresentable Before Writing Code

**The failure it prevents:** Scattered boolean flags (`isPaid`, `isCancelled`, `isLoading`) and nullable fields inevitably drift into illegal combinations that only surface in production.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"lineColor": "#64748B", "primaryColor": "#EEF2FF", "primaryBorderColor": "#4F46E5", "primaryTextColor": "#1E1B4B"}}}%%
stateDiagram-v2
  [*] --> None
  None --> Draft : Create(idempotencyKey)
  Draft --> AwaitingPayment : Submit / Fx ChargeCard(key)
  AwaitingPayment --> Paid : PaymentSucceeded (Fact)
  AwaitingPayment --> Cancelled : Cancel
  Paid --> Paid : PaymentSucceeded (duplicate, Fx = [])
  Cancelled --> Cancelled : PaymentSucceeded (Fact) / Fx RefundCard

  classDef neutral fill:#F8FAFC,stroke:#64748B,color:#0F172A,stroke-width:1.5px
  classDef step fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B,stroke-width:1.5px
  classDef human fill:#FEF3C7,stroke:#D97706,color:#451A03,stroke-width:1.5px
  classDef verified fill:#ECFDF5,stroke:#059669,color:#064E3B,stroke-width:1.5px
  classDef error fill:#FFF1F2,stroke:#E11D48,color:#4C0519,stroke-width:1.5px

  class None neutral
  class Draft step
  class AwaitingPayment human
  class Paid verified
  class Cancelled error
```

- **Design-First with Human Sign-Off:** Every change is researched, modeled as a closed world model (`.context`), designed, and adversarially reviewed before implementation starts. You approve (`GO`) or redirect (`REVISE`) while changes still take seconds.
- **Explicit Finite State Machines (FSMs):** Every lifecycle is modeled as a closed set of states (including explicit `None` and async wait states like `AwaitingPayment`) with total, exhaustive transitions.
- **Type-Driven Development (TyDD):** Branded IDs, bounded primitives, and discriminated unions shrink what the type system accepts until it matches what the domain allows.
- **Versioned ADRs & Zero Context Rot:** Accepted decisions live in append-only ADRs and versioned specs rather than drifting chat logs.

---

## 2. Separate Decisions from Actions (Functional Core, Imperative Shell)

**The failure it prevents:** Business rules tangled with SQL, HTTP, clocks, and retries become slow to test, impossible to reason about, and fragile to refactor.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"lineColor": "#64748B", "primaryColor": "#EEF2FF", "primaryBorderColor": "#4F46E5", "primaryTextColor": "#1E1B4B"}}}%%
flowchart LR
  Raw["Untrusted Input<br/>HTTP · CLI · Queue · DB · API"]:::neutral --> Parse["Boundary Smart Constructor<br/>Parse(Raw)"]:::human
  Parse -->|"Err"| PE["ParseError<br/>Field + constraint"]:::error

  subgraph CoreBox["Pure Functional Core (Zero I/O · Zero Async · Zero Clock/RNG)"]
    Core["Step(S, In[, Ctx])<br/>Flat guard clauses · Total · Idempotent"]:::step
  end

  Parse -->|"Ok(In)"| Core
  Core -->|"Err"| DE["DomainError<br/>Tagged reason + context<br/>S unchanged · Fx = []"]:::error

  subgraph ShellBox["Thin Imperative Shell & Narrow Ports"]
    Shell["Save S' + Pending Fx<br/>Dispatch via Capability Ports"]:::verified
  end

  Core -->|"Ok(S', Fx[])"| Shell
  Shell -->|"Feedback Fact"| Parse
  Shell -->|"I/O Failure"| IE["InfraError<br/>Port · retryable · cause"]:::error

  classDef step fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B,stroke-width:1.5px
  classDef human fill:#FEF3C7,stroke:#D97706,color:#451A03,stroke-width:1.5px
  classDef verified fill:#ECFDF5,stroke:#059669,color:#064E3B,stroke-width:1.5px
  classDef error fill:#FFF1F2,stroke:#E11D48,color:#4C0519,stroke-width:1.5px
  classDef neutral fill:#F8FAFC,stroke:#64748B,color:#0F172A,stroke-width:1.5px
  style CoreBox fill:#F5F7FF,stroke:#4F46E5,color:#1E1B4B,stroke-dasharray:4 4
  style ShellBox fill:#F0FDF4,stroke:#059669,color:#064E3B,stroke-dasharray:4 4
```

- **Pure Core, Flat Main Path:** `Step(S, In[, Ctx])` is synchronous, deterministic, and pure. Guard clauses, early `Err` returns, and variant-narrowed helpers keep the happy path linear and readable.
- **Parse, Don't Validate:** Every untrusted edge (HTTP, CLI, webhooks, DB rows, external API responses) parses raw bytes into valid-by-construction types once; `Step` never re-validates.
- **Errors as Useful Values:** Four isolated buckets (`ParseError`, `DomainError`, `InfraError`, and crash-fast `Defect`) carry actionable diagnostic context with secrets redacted.
- **Complete Idempotency:** Monotonic transitions dedupe by state (`Ok(S, [])`), repeatable commands carry caller-supplied `IdempotencyKey`s, and at-least-once outbound `Fx` carry deterministic keys so retries never double-charge.
- **Narrow Ports & MVU for UIs:** Dependencies sit behind capability-scoped ports (never generic `IRepository<T>` facades) with orthogonal retry/timeout/cache wrappers. GUIs mirror the same pure-core discipline (`Step`, `View(S)`, `Sub(S)`), locking UI controls to legal transitions and preserving state across tabs and virtualization.
- **Automated AST Fitness & Ratcheting:** `ast-grep` and import-graph checks mechanically enforce acyclic modules, Core purity, no deep nesting or multi-`if` chains, no N+1 loop queries, and no boolean soup. On existing repos, a **ratchet rule** scopes checks to new and touched subsystems.

---

## 3. Prove Correctness Through Clean-Room Verification

**The failure it prevents:** When the same author writes both code and tests, tests quietly encode the same blind spots and pass right up until production fails.

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#EEF2FF", "primaryTextColor": "#1E1B4B", "primaryBorderColor": "#4F46E5", "lineColor": "#64748B", "secondaryColor": "#ECFDF5", "tertiaryColor": "#FEF3C7", "actorBkg": "#EEF2FF", "actorBorder": "#4F46E5", "actorTextColor": "#1E1B4B", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#D97706", "noteTextColor": "#451A03"}}}%%
sequenceDiagram
  autonumber
  participant Spec as Spec & Invariants
  participant PoC as Clean-Room PoC (Codegen #1)
  participant Code as Real Code (Codegen #2)
  participant Tests as Clean-Room Tests
  participant Gates as 5 Read-Only Gates

  loop Design Falsification Loop (Pre-Sign-Off)
    Spec->>PoC: Invariants & untrusted boundaries
    PoC-->>Spec: Counterexample (rewind) or PROVED
  end
  par Isolated Production Build (Post-Sign-Off)
    Spec->>Code: Approved spec & write scope (blind to PoC)
  and Isolated Tests
    Spec->>Tests: Spec & invariants only (blind to code)
  end
  Code->>Gates: Production changes
  Tests->>Gates: Conformance · PBT/MBT · Fuzz · Integration · Smoke
  loop Gate Repair Loop
    Gates-->>Code: FAIL + reproducer -> Targeted Repair
  end
  Note over Gates: BEH ∥ PERF ∥ RUN ∥ SEC ∥ DOCS<br/>Zero mocks · No pass-with-notes
```

- **Two-Stage Clean-Room Code Generation:** **Codegen #1 (Clean-Room PoC)** falsifies invariants early with throwaway PBT, boundary fuzzing, and **Quint / Bend2** proofs, looping counterexamples back to design before sign-off. **Codegen #2 (Real Implementation)** writes production code fresh from the approved spec (completely blind to PoC scratch code) in parallel with isolated clean-room tests.
- **Property-Based, Model-Based & Fuzz Testing:** Randomized `(S, In)` sequences with shrinking verify invariants against reference oracles; every `Parse(Raw)` boundary gets coverage-guided crash fuzzing.
- **Targeted Formal Verification:** High-stakes invariants (irreversible corruption, deadlocks, auth/crypto bypasses, financial loss) are mathematically checked with **Quint** (stateful/concurrent protocols) or **Bend (`bend2`)** (pure algebraic logic).
- **Live Runtime & UI Verification:** Real OS smoke tests verify cold boot, startup latency, memory footprint, and clean `SIGTERM` shutdown. Web UIs run **Playwright** E2E, **`axe-core`** WCAG audits, and **Bombadil** autonomous property-based exploration.
- **Five Independent Read-Only Gates:** Parallel `GATE_BEH`, `GATE_PERF`, `GATE_RUN`, `GATE_SEC`, and `GATE_DOCS` require machine-measured evidence: no `TODO` stubs, no silenced lint warnings, and no "pass with notes."

---

## 4. Secure, Durable & Scalable (Only When the Workload Needs It)

Condition-gated CS and systems laws activate **only** when your project actually uses them, preventing both premature complexity and preventable production outages:

- **Security by Default:** Modern auth (**Passkeys/WebAuthn**, **OAuth2/OIDC**, **SRP-6a**), AEAD, constant-time comparisons, path/URL canonicalization, plus automated `opengrep` SAST, `gitleaks` secret scans, and `osv-scanner` dependency audits.
- **Production Packaging & Operations:** When shipping containers or daemons, enforces multi-stage digest-pinned `distroless`/`scratch` images, non-root read-only rootfs, mounted secrets, and `SIGTERM` draining, or hardened `systemd` units (`Type=notify`, `LoadCredential=`, `ProtectSystem=strict`, `systemd-analyze security`).
- **Relational Data Modeling:** Internal `BIGINT` identity PKs paired with native `UUIDv7` or `ULID` `public_id`s; closed `S` mirrored via `CHECK` constraints; **ISO 4217 / ISO 8583 / ISO 20022 / ISO/IEC 9075 / IEEE 754** exact money representation (never binary float); 3-way time modeling (UTC instants, local wall time + IANA TZ for bookings, calendar `DATE`); double-entry ledgers; and zero-lock expand-and-contract migrations.
- **Distributed Resilience & Measured Performance:** Hash-sharding (consistent/Rendezvous hashing) without `UUIDv7` hot-spotting, retry budgets (`<= 10%`) + bulkheads + circuit breakers, WAL-based CDC outboxes, DLQ poison-pill isolation, and statistical benchmarking (`hyperfine`, `oha`, `samply` p99 budgets) rather than guesswork.
