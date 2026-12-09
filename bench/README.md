# bench: the canonical SDK benchmark workload

One benchmark definition that every backend Quonfig SDK runs, so the numbers
are comparable across SDKs and the "SDK performance" docs page has a single
source. Plan: `project/plans/sdk-eval-performance.md`, section 2 (bead
qfg-hcu43.1).

```
bench/
├── workspace/        # a normal datadir workspace holding the benchmark configs
│   ├── quonfig.json
│   ├── configs/      # bench.config.string (read by no scenario; keeps the dir non-empty)
│   ├── feature-flags/
│   ├── log-levels/
│   └── segments/
├── scenarios.yaml    # scenarios, contexts and expected values
└── README.md         # this file: the rules for every runner
```

The workspace is separate from `data/integration-tests` on purpose: changing a
benchmark config never changes the eval corpus, and the reverse.

Self-check: `cd generators && npm test` (`src/shared/bench-scenarios.test.ts`)
checks that `scenarios.yaml` parses into the shape below and that every key it
names exists in `workspace/`. `qfg verify bench/workspace --strict` passes.
CI in this repo does not run the generators test suite yet, so run the
self-check locally whenever you change `bench/`.

## Scenarios

| Id | What | Headline case |
|---|---|---|
| `flag-static` | bool flag, one ALWAYS_TRUE rule, no per-call context | `static` |
| `flag-targeted` | bool flag: `user.key` one of 50 keys, then segment `bench.segment.beta`, then a 25% rollout for `user.country` US/CA hashed on `user.key`, then false | `default` (walks all four rules) |
| `log-level` | the four-rule document from sdk-go's `logLevelEnvelope` (`eval_hot_path_test.go`), global context `app = {key: "api", role: "primary"}`, cases a to d | `d` (walks all four rules) |
| `miss` | a key that does not exist | `miss` |

`scenarios.yaml` holds each case's context and expected value. Expected values
are the same for every SDK; there is no per-SDK exception list. An SDK that
returns something else has a bug.

Log-level case `c` is a 50/50 weighted value with no hash property, so it is
random on every evaluation (the contract in `tests/eval/get_weighted_values.yaml`).
Its expected value is `one_of: [INFO, WARN]`.

Before numbers are published, confirm whether production
`log-level.api-delivery` has four or five rules and match it here (plan,
section 2, "Open point"). The document here is the four-rule sdk-go shape.

## Rules for every runner

Each SDK keeps its own runner in its own repo (`go test -bench`, a plain Java
main class, a .NET console app, `timeit`, `benchmark-ips`, a Node script). Every
runner follows these rules.

### Loading

- Load `bench/workspace` through the SDK's **public datadir loader**, with the
  environment from `scenarios.yaml` (`Production`). Never install configs
  through an internal API.
- Set the scenario's `global_context` (when not null) through the SDK's public
  global-context option at client construction.
- Use a pinned integration-test-data tag, as the eval corpus does.

### What is timed

- **Public typed getter only.** `getter: bool` means the SDK's typed boolean
  getter; `getter: string` means its typed string getter (a `log_level` config
  is read as a string). Not the details getter, not a log-framework
  integration, not an internal evaluator.
- For `miss`, call the boolean getter the way an application reads an
  optional key: if the getter takes a default, pass `false`. The case passes
  when the SDK reports "not found" in its normal way (Go returns `ok=false`, a
  getter with a default returns the default, others return null/None). If the
  only way the SDK reports it is an exception, catch it inside the timed loop
  and say so in the runner.
- **Correctness first.** Before warmup, read every case once (case `c` of
  `log-level`: 200 times) and check the result against `expected`. A mismatch
  fails the run. A benchmark that returns the wrong answer measures nothing.

### Dimensions (each reported as its own line)

- **Telemetry** (`telemetry` field):
  - `off`: all telemetry disabled through the SDK's public option (for
    example Go's `WithAllTelemetryDisabled()`).
  - `default`: the client is given the SDK key `123-production-bench-SDK`
    and a telemetry URL (the SDK's public telemetry-URL option) pointing at a
    local HTTP server that answers 200 to every request and discards the
    body. Every other telemetry setting stays at its default: context shapes,
    example contexts, evaluation summaries, and the flush/sync interval.
    Every SDK uses this same mechanism. Do not inject a custom or no-op
    sender, even where the SDK has a sender hook (.NET, Java): the SDK's own
    HTTP sender has to run, so that every SDK pays the same costs in its
    background work (aggregation, JSON serialization, the HTTP POST). That
    background work runs alongside the timed thread, and the time it takes
    from it (for example under CPython's GIL) is part of the measurement, as
    it is in production.
    The SDK key is required because some datadir clients build no telemetry
    reporter without one (sdk-python's `_build_telemetry`, sdk-net's and
    sdk-java's `ResolveTelemetrySender`, sdk-go and sdk-node by design); with
    no key, "default" would be the same as "off" in some SDKs and not in
    others. With the key set, every SDK's datadir client is expected to send
    telemetry; one that does not has a bug, which the sink check below
    catches. The key value is a
    dummy in the `<id>-<environment>-<secret>-SDK` shape, because some SDKs
    check the key's shape. It never leaves the machine.
    Before measuring, the runner confirms that the sink received at least
    one telemetry POST (wait for one flush if needed). If it received none,
    the run fails: the SDK sent no telemetry, and the line would be
    mislabeled.
- **Context** (`context_mode` field):
  - `per_call` (headline): inside the timed loop, on every operation, build
    a fresh native nested map (Go `map[string]interface{}`, Java/.NET
    `Map`/`Dictionary`, Python dict, Ruby hash, JS object) from literal values
    equal to the case's `context`, then turn it into the SDK's context type
    if the getter takes one (for example Go's `NewContextSet()` with
    `WithNamedContextValues`), and call the getter. Building the map literal
    is part of the timed work in every SDK, even where the getter takes a
    plain dict or hash; this is what request middleware does, and what
    sdk-go's `BenchmarkLogLevelLookup` does. Do not build the map once before
    the loop and only convert it per call.
  - `reused`: build the map and the SDK context object once before the loop
    and pass the same object on every call.
  - In both modes, keep each value's type as YAML gives it: `request.status`
    is an integer (`500`), not the string `"500"`; strings stay strings.
  - `none`: the case's `context` is null (`flag-static`, `miss`); call the
    getter with no per-call context. These cases report only `none`.
- **Single thread.** One thread calls the getter. A parallel run is optional
  and is reported separately, never mixed into these lines.

### Measurement

- Warm up before measuring: at least 1 second or 10,000 operations per case,
  whichever is longer, and longer where the runtime needs it to finish JIT
  compilation.
- Report the **median ns/op** over at least 5 measured runs. Each measured
  run lasts at least 1 second of wall-clock time (Go: `-benchtime=1s` or
  more, `-count=5` or more); set the op count or duration of the language's
  harness (timeit, benchmark-ips, JMH-style loops, a Node loop) so that no
  run is shorter.
- Report allocations per operation where the language counts them exactly:
  Go allocations and bytes, Java and .NET bytes, Ruby objects. Where it can
  only be estimated (Node heap deltas) report the estimate and say so; where
  it cannot be counted (CPython) report null. See `alloc_method` below.

### Output

One JSON object per line (JSON Lines), one line per
scenario × case × telemetry × context_mode, written to stdout or to a file the
runner names. Every line has exactly these fields:

| Field | Type | Meaning |
|---|---|---|
| `scenario` | string | scenario id from `scenarios.yaml` |
| `case` | string | case id from `scenarios.yaml` |
| `telemetry` | string | `off` or `default` |
| `context_mode` | string | `per_call`, `reused` or `none` |
| `ns_per_op` | number | median nanoseconds per operation |
| `allocs_per_op` | number or null | allocations (objects) per operation; null when not counted |
| `bytes_per_op` | number or null | bytes allocated per operation; null when not counted |
| `alloc_method` | string | `exact`, `estimate` or `n/a` |
| `sdk` | string | repo name, for example `sdk-go` |
| `sdk_version` | string | released version, or `<version>+<short sha>` for an unreleased build |
| `runtime` | string | language runtime and version, for example `go1.26.2`, `node 25.6.1`, `OpenJDK 22.0.1` |
| `cpu` | string | CPU model and architecture, for example `Apple M1 Max arm64` |
| `date` | string | UTC date and time of the run, ISO 8601 |
| `scenarios_version` | number | `version` from `scenarios.yaml` |

Example:

```json
{"scenario":"log-level","case":"d","telemetry":"default","context_mode":"per_call","ns_per_op":902,"allocs_per_op":13,"bytes_per_op":976,"alloc_method":"exact","sdk":"sdk-go","sdk_version":"2.2.1","runtime":"go1.26.2","cpu":"Apple M1 Max arm64","date":"2026-12-09T15:00:00Z","scenarios_version":1}
```

The docs table reports `flag-targeted` case `default` and `log-level` case `d`,
with `telemetry: default` and `context_mode: per_call`.

## Wall-clock time is never a CI gate

Shared CI runners are too noisy for time to gate anything. The weekly
benchmark workflow in each SDK repo (`bench.yaml`) records times for trend
only and never gates a PR. What gates PRs are the per-SDK allocation ceilings,
which live in each SDK's own tests, not here.
