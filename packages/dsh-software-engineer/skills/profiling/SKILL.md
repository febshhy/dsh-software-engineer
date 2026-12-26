---
name: profiling
description: >
  Deterministic CLI/profiler bindings, statistical benchmarking hygiene, and workload-to-sensor mapping.
  Load ONLY for W2 PERF_HARNESS and W5 GATE_PERF (never for W0 Ci, Ui.code, or Ui.tests).
---

# Profiling & Benchmarking Sensors (`profiling`)

Any absent optional binary (`hyperfine`, `oha`, `samply`, `strace`, `tcpdump`, `systemd-analyze`, native heap profilers) logs `TOOL_MISSING:<bin>` without failing the gate.

## Deterministic CLI & Profiler Binding (Zero Discretion)

- **CLI / command benchmark** -> IF `command -v hyperfine` MUST run `hyperfine --warmup 3 --export-json <tmp> <cmd>`; ELSE `/usr/bin/time -v`.
- **HTTP endpoint load / latency** -> IF `command -v oha` MUST run `oha -z 5s --no-tui --output-format json <url>`.
- **CPU hotspot profiling** -> ONLY IF `BENCH_PASS_FAIL=FAIL` OR latency/CPU regression `> 5%`: IF `command -v samply` MUST run `samply record --save-only -o <tmp> -- <cmd>`.
- **Heap / allocation profiling** -> ONLY IF `PEAK_RSS` OR allocs/op regresses `> 5%`: use native profiler (`heaptrack` / `dhat` / `node --heap-prof` / `go test -memprofile` / `py-spy` / `memray`).

## Benchmarking & Statistical Hygiene

- **Percentiles, never averages**: report HDR histograms (`p50`/`p95`/`p99`) with coordinated-omission-free load generation; track **RED** (Rate, Errors, Duration) and **USE** (Utilization, Saturation, Errors) with trace correlation IDs.
- **Microbench validity**: mandatory warmup, `black_box` / sink anti-DCE, and statistically significant differential comparison (**Mann-Whitney U / bootstrap CI** — never single-run diffs).
- **Resource budgets**: record `STARTUP_MS`, `PEAK_RSS`, `SIZE_BEFORE`/`SIZE_AFTER`/`SIZE_DELTA`, `COMPILE_TIME`, and `BENCH_PASS_FAIL` in `OBSERVE`.

## Workload -> Measurable Sensor / Gate

| Workload Domain | Measurable Sensor / Gate |
| :--- | :--- |
| **CPU, hot loops, parsers, math & physics** | `samply` flamegraphs, cycles/op & IPC, allocs/op (`0` for zero-copy), cache-miss rate, parse/scan MB/s, GFLOP/s, scaling curve (`N` vs. `10N`, `N log N` vs. `N^2`), step-time ms (`benchmarks/` + `GATE_PERF`); ULP / energy-drift / determinism bounds (`tests/*.pbt.test.*`) |
| **Caching, memory & sketches** | Hit-ratio curve under Zipfian + sequential-scan workloads, origin fan-out `<= 1` per expired hot key, `PEAK_RSS` / page-fault rate, `O(log log N)`/`O(1/ε)` memory bound (`benchmarks/` + `GATE_PERF`) |
| **OS, I/O & concurrency** | Off-CPU & lock-wait profiling, syscall count (`strace`), throughput vs. core scaling (`benchmarks/` + `GATE_PERF`) |
| **Database, KV & durability** | `EXPLAIN ANALYZE` index usage, queries/req, IOPS, lock-wait ms (`benchmarks/` + `GATE_PERF`); torn-write crash recovery & DDL/migration round-trip (`tests/*.integration.test.*`) |
| **Distributed, queues & overload** | Goodput vs. offered load under 2x–5x overload, shard skew, queue-depth saturation, tail-latency knee (`GATE_PERF`); seeded DST fault-injection & DLQ replay (`provness/` or `tests/*.pbt.test.*`/`*.mbt.test.*`) |
| **Networking, browser & vector/LLM** | `ss`/`tcpdump`, TTFB, bytes/req, reconnect-storm bench; `<16.6ms` (60fps) / `<8.3ms` (120fps) frame budget, LCP/CLS/INP `<200ms`; Recall@k vs. QPS Pareto curve, index bytes/vector, TTFT & tokens/sec (`p50`/`p99`), KV-cache hit rate (`benchmarks/` + `GATE_PERF` + `GATE_RUN`) |
| **Containers & systemd** | Image `SIZE_AFTER`, clean `SIGTERM` exit `0` (`tests/*.smoke.test.*` in `GATE_RUN`); `systemd-analyze verify` + `systemd-analyze security` score (`GATE_SEC`) |
