# Engineering Principles

**Ship reliable, maintainable software by preventing architectural mistakes before coding and proving correctness before merging.**

Most AI coding tools optimize for writing code as fast as possible. That creates a familiar trap: a feature looks done after a few happy-path tests, only to fail in production with impossible states (an order that is both "paid" and "cancelled"), duplicate charges on retry, silent data corruption, or security holes.

**Software Engineer** flips that default. Every non-trivial task is guided by proven software engineering and computer science principles, so you get reviewed designs, clean module boundaries, automated architectural guardrails, and evidence-backed verification.

## At a Glance

| Outcome | How It Is Enforced |
| :--- | :--- |
| **Fewer architectural rewrites** | Design-first workflow with human sign-off, explicit state machines, type-driven modeling, and ADRs. |
| **Clean, testable business logic** | Pure functional core, narrow ports/adapters, strict error buckets, MVU for UIs, and automated fitness functions. |
| **Proof-grade confidence** | Clean-room tests, property/model-based testing, targeted formal verification, live runtime checks, and independent quality gates. |
| **Security by default** | Strict boundary parsing, modern crypto/auth standards, SAST, secret scanning, dependency audits, and fuzzing. |
| **Predictable scale without bloat** | Executable performance budgets, statistical benchmarking, crash-safe storage, and resilient distributed patterns only when measured. |

---

## Prevent Expensive Mistakes Before Writing Code

Catch flawed assumptions, missing edge cases, and broken state transitions while they still take minutes to fix on paper, not days to untangle across thousands of lines of code. Because the cost of fixing a defect grows exponentially from design to production, surfacing hidden states and validating assumptions up front eliminates entire categories of logic bugs before a single file is edited.

- **Design-First with Human Sign-Off:** Every change is researched, cross-examined for gaps, designed, and adversarially reviewed before implementation starts. You explicitly approve or revise the plan before production code is touched.
- **Explicit Finite State Machines (FSMs):** Instead of scattering boolean flags (`isPaid`, `isCancelled`, `isLoading`) that allow impossible combinations, every lifecycle is modeled as a closed set of explicit states and legal transitions.
- **Type-Driven Development (TyDD):** Discriminated unions and boundary smart constructors narrow what the type system accepts until it matches what the domain allows. If a state is invalid in business logic, the compiler refuses to build it.
- **Architecture Decision Records (ADRs) & Context Isolation:** Accepted decisions are recorded as append-only ADRs so rationale never disappears into chat history. Each stage works from curated, versioned specs rather than drifting conversation logs.

---

## Keep Business Logic Clean, Testable, and Isolated

Make core domain logic easy to reason about, fast to test without flaky infrastructure, and safe to evolve without accidental regressions. When business rules have zero I/O dependencies and boundaries are mechanically enforced, tests run deterministically in milliseconds and architectural drift is caught automatically instead of relying on code-review memory.

```mermaid
flowchart LR
  Raw["Untrusted Input\nHTTP · CLI · DB · Queue"] --> Parse["Boundary Parse"]
  Parse -- "Err" --> PE["ParseError\nStopped at edge"]
  Parse -- "Ok(In)" --> Core["Pure Functional Core\nStep(S, In) — zero I/O"]
  Core -- "Err" --> DE["DomainError\nS unchanged, Fx = []"]
  Core -- "Ok(S', Fx[])" --> Shell["Thin Shell & Narrow Ports\nSave S' · Dispatch Fx"]
  Shell -- "Feedback Fact" --> Parse
  Shell -- "I/O failure" --> IE["InfraError\nRetry · Bulkhead · Fact"]
```

- **Functional Core, Imperative Shell:** Business rules live in a pure, deterministic core that takes state and input and returns new state plus declarative side-effect intents. All I/O (databases, HTTP, clocks, filesystems) stays in a thin outer shell.
- **Hexagonal Architecture (Ports & Adapters):** External dependencies sit behind narrow, capability-scoped interfaces (ports) rather than generic `Repository` CRUD wrappers that blur read/write boundaries. Cross-cutting concerns like retries, timeouts, caching, and logging wrap ports orthogonally.
- **Command–Query Separation (CQS) & Explicit Message Protocols:** Reads never mutate state. Subsystems communicate through explicit, typed inputs and declarative effects rather than reaching into each other's internals, with idempotent handling so duplicate events never corrupt state.
- **Strict Error Separation:** Failures are isolated into four distinct buckets (parse errors for bad external input, domain rejections for business rule violations, infrastructure failures for I/O or network issues, and unexpected defects), so each layer handles only what it owns.
- **Model–View–Update (MVU) for User Interfaces:** Frontends follow the same pure-core discipline. State is separated by lifetime (remote data, navigation, persistent UI drafts, and ephemeral widget state), with explicit presence lifecycles, locked affordances (the UI only exposes legal actions for the current state), first-class void states (loading, empty, error, denied), and safe optimistic rollbacks.
- **Automated Fitness Functions & Ratcheting:** Executable architectural checks (using structural analysis like `ast-grep` and import-graph checks) enforce acyclic dependencies, core purity, and layer boundaries. On existing codebases, a **ratchet rule** scopes checks to new and touched subsystems so code quality improves steadily without requiring a full rewrite.

---

## Prove Correctness Through Adversarial Verification

Replace "it passed a few happy-path tests" with high-confidence, measurable evidence that the system holds up under edge cases, concurrency, and real runtime conditions. Separating *writing* code from *proving* it works forces tests to challenge specifications, invariants, and live runtime behavior so subtle edge cases surface before users ever encounter them.

```mermaid
flowchart LR
  Spec["Approved Spec & Invariants"] --> Code["Code Author"]
  Spec --> Tests["Clean-Room Tests\nConformance · PBT · Fuzz"]
  Spec --> Proofs["Targeted Formal Proofs\nQuint · Bend2"]
  Code --> Gates["5 Read-Only Quality Gates"]
  Tests --> Gates
  Proofs --> Gates
  Gates --> BEH["BEH\nTests & AST Fitness"]
  Gates --> PERF["PERF\nBudgets & Flamegraphs"]
  Gates --> RUN["RUN\nLive OS & UI Smoke"]
  Gates --> SEC["SEC\nFuzz · SAST · Secrets"]
  Gates --> DOCS["DOCS\nSpecs & ADRs in Sync"]
```

- **Clean-Room Testing:** Tests are derived from the specification rather than implementation internals, preventing tests from merely mirroring the author's assumptions.
- **Property-Based & Model-Based Testing (PBT / MBT):** Instead of checking a few hardcoded examples, randomized inputs and action sequences verify invariants against a reference model, using differential testing, metamorphic testing, and shrinking to isolate minimal reproducers.
- **Targeted Formal Verification:** For high-stakes invariants (irreversible data corruption, concurrency deadlocks, auth/crypto bypasses), formal tools mathematically rule out entire bug classes: **Quint** for stateful, concurrent, and protocol models; **Bend (`bend2`)** for pure algebraic logic.
- **Fuzzing & Fault Injection:** Untrusted parsers and decoders are stress-tested with boundary crash fuzzing. Persistence and distributed flows are validated against crashes, torn writes, and deterministic simulation with virtual clocks and seeded failures.
- **Live Runtime & UI Verification:** Systems are tested under real OS conditions, checking startup latency, memory footprint, clean `SIGTERM` shutdown (no stale locks or sockets), and clear errors on invalid input. Web UIs are verified end-to-end with **Playwright**, **WCAG / `axe-core`** accessibility audits, and **Bombadil** autonomous property-based UI exploration.
- **Independent, Evidence-Driven Quality Gates:** Changes must pass parallel, read-only gates covering behavior, performance, runtime health, security, and documentation. Every gate requires machine-measured observations: no "pass with notes," no leftover `TODO` stubs, and no silenced lint warnings.

---

## Secure by Default at Every Trust Boundary

Stop vulnerabilities, leaked secrets, and injection bugs before they ever reach a commit. Security fails when it is treated as a manual post-launch checklist; enforcing validation at system boundaries and running automated scanners on every change turns security into a continuous, non-negotiable baseline.

- **Boundary Validation & Modern Cryptography:** Every untrusted input is parsed through strict smart constructors before entering the core. Authentication favors proven standards (OAuth2/OIDC, Passkeys/WebAuthn), alongside authenticated encryption (AEAD), constant-time comparisons, strict path/URL canonicalization (preventing SSRF and traversal), TOCTOU elimination, and secure web headers (CSP, `SameSite`).
- **Automated Security Auditing:** Every change is scanned with Static Application Security Testing (**`opengrep`**), secret detection (**`gitleaks`**), dependency vulnerability auditing (**`osv-scanner`** and toolchain audits), and boundary fuzzing.

---

## Engineer for Scale Only When Measured

Deliver predictable latency, crash-safe durability, and smooth UI responsiveness without adding premature complexity. Unmeasured optimization wastes time and complicates code, while unmeasured neglect causes production outages; binding budgets to automated benchmarks ensures performance is a verifiable property, not guesswork.

- **Executable Performance Budgets & Rigorous Benchmarking:** Performance optimizations are applied only when the workload demands them and are backed by executable budgets. Benchmarks use warmup runs and real load generators (**`hyperfine`** for CLIs, **`oha`** for HTTP) plus tail-latency distributions (p50/p95/p99) and CPU/off-CPU flamegraphs (**`samply`**) rather than misleading averages.
- **Mechanical Sympathy & Right-Sized Data Structures:** When profiling reveals hot paths, the system applies cache-friendly layouts, zero-copy parsing, arena allocation, and specialized structures (such as Roaring bitmaps, Bloom/Cuckoo filters, and scan-resistant caches with stampede protection).
- **Crash-Safe Storage & Distributed Resilience:** Durable writes follow atomic write–`fsync`–rename–`fsync` discipline with checksums and concurrency control. Distributed flows use backpressure, adaptive concurrency limits, load shedding, fencing tokens, idempotency keys, and transactional outboxes to prevent cascading failures.
- **Browser Rendering Performance:** UIs respect the critical rendering path, avoid layout thrashing, keep animations on the compositor, virtualize large lists, target a `<16ms` frame budget, and optimize Core Web Vitals (LCP, CLS, INP).
