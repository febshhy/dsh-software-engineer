# Engineering Principles

Every software team knows the trap: a new feature starts with enthusiasm, code gets written fast, a few happy-path tests pass, and everything looks fine—until production hits. Suddenly, an order is both "paid" and "cancelled," a retry charges a customer twice, a slow query stalls the whole service, or a subtle edge case corrupts data on disk.

Most AI coding tools amplify this trap because they optimize for **writing code immediately**.

**Software Engineer** takes the opposite stance. Instead of jumping straight into files, it walks every task through battle-tested software engineering and computer science principles—the same ones used to build reliable, high-scale systems.

Here is the story of how a feature goes from an idea to production-grade software.

---

## Chapter 1: Think Before You Type

Before a single line of production code is written, the hardest bugs are already being prevented—on paper.

- **Design-First Architecture & Human Sign-Off**: Changing a bad architecture after 3,000 lines of code is expensive; changing it in a design review takes minutes. Every non-trivial change is researched, designed, and reviewed for flaws before implementation begins, with explicit human approval before moving forward.
- **Explicit Finite State Machines (FSMs)**: Most business logic bugs hide in *implicit* state machines—scattered boolean flags (`isPaid`, `isCancelled`, `isLoading`) or nullable fields that accidentally allow impossible combinations. We surface every hidden state and model it explicitly.
- **Type-Driven Development (TyDD) & Making Illegal States Unrepresentable**: Using algebraic data types (discriminated unions) and smart constructors at system boundaries, we shrink what the type system allows until it matches what the domain allows. If a state is illegal in business logic, the compiler refuses to build it.
- **Architecture Decision Records (ADRs)**: Good decisions lose their value if the next engineer doesn't know *why* they were made. Accepted architectural choices are captured as append-only ADRs so context is never lost in chat history.

---

## Chapter 2: Build Clean Boundaries

Once the design is approved, code is structured so that business logic is easy to reason about, easy to test, and impossible to tangle with infrastructure.

- **Functional Core, Imperative Shell**: Business rules live in a pure, deterministic core—data in, new state and declarative side-effect intents out. All messy I/O (databases, HTTP calls, clocks, file systems) lives in a thin outer shell.
- **Hexagonal Architecture (Ports & Adapters)**: External dependencies sit behind narrow, capability-scoped interfaces (ports) rather than generic `Repository` / CRUD facades that blur read/write boundaries and hide transaction semantics. Cross-cutting concerns like retries, timeouts, logging, and caching wrap those ports orthogonally rather than leaking into business logic.
- **Command–Query Separation (CQS) & Domain Boundaries**: Reads don't mutate state, subsystems don't reach into each other's internals, and errors are strictly separated into distinct buckets (parse errors, domain rejections, infrastructure failures, and unexpected defects).
- **Model–View–Update (MVU) for User Interfaces**: Frontends follow the same discipline as backends—pure state transitions paired with a thin declarative view. State is separated by lifetime (remote data, navigation, persistent UI drafts, and ephemeral widget state), with explicit support for optimistic updates, rollback snapshots, and offline conflict resolution.

---

## Chapter 3: Prove It Works—Don't Just Hope

A handful of example-based unit tests written by the same author who wrote the code only proves that the code does what the author *assumed* it did. Real confidence comes from adversarial verification.

- **Clean-Room Testing**: Test authors are isolated from implementation internals so tests verify the *specification*, not the quirks of the code.
- **Property-Based & Model-Based Testing (PBT / MBT)**: Instead of checking three hardcoded examples, we generate hundreds of randomized inputs and action sequences to verify invariants against a reference model—using **differential testing**, **metamorphic testing**, and **delta-debugging (shrinking)** to reduce any failure to its smallest possible reproducer.
- **Formal Verification & Model Checking**: For high-stakes protocols and critical invariants, we go beyond sampling—using formal model checking (**Quint**) for stateful/concurrent protocols and algebraic proofs (**Bend**) for pure logic to mathematically rule out entire classes of bugs.
- **Coverage-Guided Fuzzing & Fault Injection**: Untrusted parsers and decoders are hammered with structure-aware fuzzing. Persistence and distributed flows are tested against injected crashes, torn writes, `IOERR`/`OOM`, and **Deterministic Simulation Testing (DST)** with virtual clocks and seeded failures.
- **Concurrency, Mutation & Live UI Verification**: Concurrent code is checked for linearizability and data races; **mutation testing** verifies that tests actually catch broken logic; and web UIs are verified end-to-end with **Playwright** and **WCAG / axe-core** accessibility audits.

---

## Chapter 4: Engineer for Real-World Scale (Without Over-Engineering)

Performance and scalability techniques are applied **only when the workload actually calls for them**—never as premature complexity, and always backed by measurements.

- **Mechanical Sympathy & Data Structures**: When hot loops or high throughput matter, we reach for CPU cache locality (AoS → SoA, avoiding false sharing), zero-copy parsing, SIMD, arena allocators, and purpose-built structures like Roaring bitmaps, Bloom/Cuckoo filters, and scan-resistant caches (S3-FIFO / W-TinyLFU) with `singleflight` stampede protection.
- **Crash-Safe Storage & Distributed Resilience**: Durable writes follow POSIX atomic write–`fsync`–rename–`fsync` discipline with CRC32C/XXH3 checksums and MVCC write-skew protection. Distributed workloads apply Little's Law, Universal Scalability Law, backpressure, adaptive concurrency limits (AIMD/Gradient), CoDel/LIFO load shedding, hedged requests, fencing tokens, idempotency keys, and transactional outboxes.
- **Browser Rendering Performance**: UIs respect the Critical Rendering Path, avoid layout thrashing, stick to compositor-only animations, virtualize large lists, and target Core Web Vitals (LCP, CLS, INP).
- **Statistically Rigorous Benchmarking**: Averages lie. Performance is measured with HDR histograms (p50/p95/p99), coordinated-omission-free load generators, warmup runs, Mann-Whitney U / bootstrap confidence intervals, and CPU/off-CPU/heap flamegraphs.

---

## Chapter 5: Secure by Default

Security isn't a checklist run after launch—it's woven into every boundary where untrusted input enters the system.

- **Modern Auth & Cryptographic Hygiene**: Prefers SRP-6a, OAuth2/OIDC, and Passkeys (WebAuthn); enforces constant-time comparisons, authenticated encryption (AEAD), strict path/URL canonicalization against SSRF and traversal, TOCTOU elimination, and CSP/SameSite headers.
- **Automated Security Auditing**: Every change is scanned with Static Application Security Testing (SAST), secret scanning, and dependency vulnerability auditing (SCA) before it can be considered done.

---

## The Result

When you use **Software Engineer**, you aren't just getting faster code generation—you're getting a disciplined engineering workflow that designs before it builds, proves before it ships, and leaves behind clean, maintainable software you can trust.
