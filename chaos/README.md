# Chaos test harness

Cross-SDK network-chaos test harness. Every backend SDK (`sdk-go`, `sdk-node`, `sdk-python`, `sdk-ruby`, `sdk-java`) runs the same scenarios from the same YAML against the same launcher — so a regression in any one SDK shows up the same way it would in production.

Lives next to `tests/eval/` because chaos blocks are an additive YAML shape on top of the existing integration-test-data contract.

Plan: `project/plans/sdk-hardening-and-verification.md` (sections "Test strategy / Tier 0+2+3" and "Phase 0 — Test harness first"). Bead: `qfg-47c2.1`.

## Layout

```
chaos/
  README.md                  this file
  supervisor-test-contract.md      native per-SDK supervisor test contract (Tier 1)
  telemetry-transport-contract.md  native per-SDK telemetry transport test contract (T1-T8)
  docker-compose.yml         shared launcher (toxiproxy + optional api-delivery)
  start-chaos.sh             boot wrapper; seeds named proxies via the toxiproxy API
  stop-chaos.sh              teardown
  toxiproxy/proxies.json     empty seed (start-chaos.sh creates the proxies at boot)
  schema/scenario.schema.json  JSON-schema for chaos YAML
  scenarios/                 default suite — every SDK runner globs *.yaml here
  scenarios-http-proxy/      requires HTTP-aware injection (not toxiproxy)
  scenarios-failover/        failover rig — 1 upstream, primary+secondary proxies
  scenarios-ordering/        ordering rig — 2 upstreams at divergent generations
  scenarios-manual/          deferred / out-of-band; not wired to any SDK runner
  validator/                 node validator + tests; CI gate for the schema
```

## Scenario directories — what each is for

Every SDK runner does `glob("scenarios/*.yaml")` at the top level. Moving a YAML into a sibling subdir auto-excludes it from the default chaos run; runners that want the alternate harness pick them up explicitly.

- **`scenarios/`** — the default suite. Every YAML here is expected to be feasible against toxiproxy (TCP-level chaos: stalls, latency, bandwidth, disables, byte limits, process flapping). A failure here is either a real SDK bug or a runner bug — never a known infrastructure limitation. **The default chaos run is intended as a green/red signal you can trust.**
- **`scenarios-http-proxy/`** — scenarios that require HTTP-aware injection (auth failures, bad response bodies, malformed headers). Toxiproxy is TCP-only and structurally cannot model these. A future HTTP-aware harness (mitmproxy, mock server, or per-SDK fixture mode) will pick these up — for now they sit here as a record of intent. SDK runners do NOT include this directory by default.
- **`scenarios-failover/`** — the **failover rig** (`topology: failover`). One fixture upstream sits behind TWO HTTP proxies — `http` (primary) and `secondary`. The SDK is configured with both URLs as `[primary, secondary]`; toxics target the primary leg, and the SDK must keep serving config by failing the HTTP config-fetch over to the secondary, fast. Boot with `./start-chaos.sh --failover`. Picked up explicitly by a per-SDK failover runner, not the default glob.
- **`scenarios-ordering/`** — the **ordering rig** (`topology: ordering`). TWO fixture upstreams at divergent `Meta.generation`s (via `FIXTURE_GENERATION`), each behind its own proxy. Proves canonical ordering: the SDK ends up holding the **higher** generation and an established client never regresses to an older payload. Boot with `./start-chaos.sh --ordering --primary-gen N --secondary-gen M`. Picked up explicitly by a per-SDK ordering runner.
- **`scenarios-manual/`** — scenarios that don't fit either automated harness today (process-level chaos requiring container privileges, multi-host scenarios, etc.). Placeholder; populate as the need arises.

## Boot the harness

```bash
cd integration-test-data/chaos

# Toxiproxy only — SDK CI brings its own api-delivery upstream.
./start-chaos.sh

# Toxiproxy + api-delivery in fixture mode (standalone).
./start-chaos.sh --with-upstream

# Failover rig: one upstream behind primary (http) + secondary proxies.
./start-chaos.sh --failover

# Ordering rig: two upstreams at divergent generations.
./start-chaos.sh --ordering --primary-gen 41 --secondary-gen 42

# Point at a custom upstream that already exists on the host.
./start-chaos.sh --upstream-host my-host --upstream-port 6550

./stop-chaos.sh
```

Boot is ~3 seconds (acceptance target was <5 min).

After boot:

| Endpoint                         | URL                            | Notes                          |
| -------------------------------- | ------------------------------ | ------------------------------ |
| Toxiproxy admin API              | `http://127.0.0.1:8474`        | inject/clear toxics here       |
| Chaos SSE port                   | `http://127.0.0.1:18550`       | SDK clients target this        |
| Chaos HTTP port (primary)        | `http://127.0.0.1:18551`       | SDK clients target this        |
| Chaos HTTP port (secondary)      | `http://127.0.0.1:18552`       | failover/ordering secondary leg |
| api-delivery (with `--with-upstream`/`--failover`) | `http://127.0.0.1:6550` | only when profile is on |
| api-delivery-secondary (`--ordering`) | `http://127.0.0.1:6551`   | second upstream, divergent gen |

All port and host knobs can be overridden via env (`SSE_PROXY_PORT`, `HTTP_PROXY_PORT`, `SECONDARY_PROXY_PORT`, `TOXIPROXY_ADMIN_PORT`, `CHAOS_UPSTREAM_HOST`, `CHAOS_UPSTREAM_SSE`, `CHAOS_UPSTREAM_HTTP`, `CHAOS_SECONDARY_UPSTREAM_HOST`, `CHAOS_SECONDARY_UPSTREAM_HTTP`, `PRIMARY_GENERATION`, `SECONDARY_GENERATION`).

### Concurrent runs

The harness is a host-wide singleton: only one chaos run can own the
docker-compose stack at a time. `start-chaos.sh` acquires a file lock at
`${TMPDIR}/quonfig-chaos.lock` and refuses to start if another live session
already owns it. `stop-chaos.sh` refuses to tear down a stack owned by a
different session unless you pass `--force` (qfg-47c2.32).

Each per-SDK `run-chaos.sh` exports `QUONFIG_CHAOS_SESSION` and
`QUONFIG_CHAOS_OWNER_PID` (the wrapper's PID) at the top so the lock is tied
to the wrapper's lifetime; the lock is released automatically when
`stop-chaos.sh` runs in the cleanup trap. Stale locks (recorded PID is no
longer alive on this host) are reclaimed automatically on the next acquire.

Tests for the lock helper: `test/test-chaos-lock.sh` and
`test/test-start-stop-locking.sh` — both pure bash, no docker required.

## Scenarios

The plan's Tier 2 table, one YAML per scenario. Most live in `scenarios/` (the default suite); scenarios that need HTTP-aware injection live in `scenarios-http-proxy/`.

### Default suite (`scenarios/`)

| File                            | What it stresses                                   |
| ------------------------------- | -------------------------------------------------- |
| `00-boot-both-down-then-restore.yaml` | Delivery down at boot past initTimeout: `wait` blocks, `continue` starts on defaults, a caught `fail` keeps a client; all heal after the restore. |
| `01-baseline.yaml`              | Healthy server + network. Null baseline.           |
| `02-silent-stall.yaml`          | Silent SSE socket stall — Layer 1 must trip.       |
| `03-latency.yaml`               | 5s SSE latency — no fallback, no false trip.       |
| `04-bandwidth.yaml`             | 1 KB/s SSE — survive or trip cleanly.              |
| `05-sse-down.yaml`              | SSE down 300s — Layer 2 fallback engages.          |
| `06-total-partition.yaml`       | SSE + HTTP down — both layers fail clean, recover. |
| `07-half-open.yaml`             | 200 then close after 1 byte — no deadlock.         |
| `09-flapping.yaml`              | Toxiproxy killed 5x in 30s — eventual stability.   |
| `10-callback-throw.yaml`        | User callback throws — supervisor catches.         |
| `11-null-hypothesis.yaml`       | 30 min of nothing — no spurious reconnects.        |

### Requires HTTP-aware harness (`scenarios-http-proxy/`)

| File                            | Why it's not in the default suite                  |
| ------------------------------- | -------------------------------------------------- |
| `08-auth-failure.yaml`          | Mid-life key revocation: 401 on SSE + config fetch -> auth-failed (slow probe, no latch, one ERROR). Toxiproxy is TCP-only and cannot rewrite HTTP responses; needs an HTTP-aware fault proxy (WS4). **Not runnable yet: the current gate is Tier-1 supervisor Test 8** (`supervisor-test-contract.md`). |

### Failover suite (`scenarios-failover/`, 1 upstream + primary+secondary proxies)

Boot with `./start-chaos.sh --failover`. The SDK targets `[http (primary), secondary]`; toxics hit the primary leg and the HTTP config-fetch must fail over to the secondary, fast.

| File                            | Primary-leg fault                          | Expectation |
| ------------------------------- | ------------------------------------------ | ----------- |
| `f01-primary-refused.yaml`      | disable proxy (port refused)               | resolves off secondary, < ~4s |
| `f02-primary-hang.yaml`         | `timeout` toxic (accepts, never responds)  | resolves off secondary, < ~4s — **RED until per-URL timeout (§5g)** |
| `f03-primary-slow.yaml`         | ~30s latency toxic                         | resolves off secondary without waiting the full latency |
| `f04-recover.yaml`              | refused 6s, then re-enable                 | keeps serving across the flap |
| `f05-sse-no-failover.yaml`      | primary SSE down, both HTTP up             | SSE does **not** repoint to secondary (explicit design choice) |

### Ordering suite (`scenarios-ordering/`, 2 upstreams at divergent generations)

Boot with `./start-chaos.sh --ordering --primary-gen N --secondary-gen M`. The two upstreams serve different `Meta.generation`s; the SDK must converge on the correct generation and never regress (under the parallel-failover hedge a fast healthy primary wins even if a slower secondary is higher, because the secondary is never contacted).

| File                            | Setup                                          | Expectation |
| ------------------------------- | ---------------------------------------------- | ----------- |
| `o01-secondary-newer.yaml`      | primary gen=41 fast, secondary gen=42 fast     | fast primary wins; secondary never contacted (hedge cold standby) — SDK holds 41, resolvedFrom='primary', installCount==1 |
| `o02-secondary-older.yaml`      | client holds 42 (primary), secondary serves 41 | SDK does **not** regress; stays 42 — **RED until reject-older guard (§5f)** |
| `o03-late-primary-heals.yaml`   | primary gen=42 slow (3s latency, newer), secondary gen=41 fast (older) | hedge fires; SDK seeds off 41 then heals forward to 42 |
| `o04-same-gen-noop.yaml`        | both serve gen=42                              | install is a no-op; no flap |
| `o05-secondary-newer-heals.yaml` | primary gen=41 slow (3s latency, older), secondary gen=42 fast (newer) | hedge fires; secondary 42 wins; late older primary 41 does **not** regress; SDK holds 42 |

Reference: `project/plans/sdk-failover-integration-tests.md` §§ D + Scenarios.

Each scenario is wall-clock-bounded (`setup.wall_clock_seconds`, ~30s default; longer for fallback engagement and the null-hypothesis run).

## YAML schema

Schema at `schema/scenario.schema.json`. Validated in CI via the node validator at `validator/`. Run locally:

```bash
cd integration-test-data/chaos/validator
mise exec -- npm install
mise exec -- npm test                  # schema + scenarios + bad-fixture tests
mise exec -- npm run validate          # CLI: every scenario must parse + validate
```

### Time-bounded assertions

The schema rejects any expectation that does not declare `within_ms`. This is non-negotiable per the plan: a final-state-only assertion lets the SDK cheat by sleeping until quiescent. Assertions must check **during** chaos, not just at the end.

```yaml
expectations:
  - within_ms: 90000
    assert: "client.connectionState() == 'disconnected' OR client.connectionState() == 'falling_back'"
  - within_ms: 180000
    after_ms: 125000          # optional: no evaluation before this (absolute ms from t=0)
    must_hold_for_ms: 30000   # optional: must keep holding for N ms after first true
    assert: "client.connectionState() == 'connected' AND server_metric('quonfig_subscriber_lag_seconds') == 0"
```

#### Timeline rules (every harness, qfg-goi1.7)

Each tick, per non-terminal expectation: the first true sample starts the hold, a false sample
resets it, the expectation PASSES once the hold completes and FAILS past `within_ms`. PASS and
SKIPPED (a whole-expression `server_metric(...)`) are terminal once reached. On top of that:

1. **`after_ms`** (optional integer, ms from t=0, default 0; absolute, like `at_ms`). Before it
   the harness does not evaluate the expectation at all: no PASS, no hold start, not terminal.
   Holds start at or after it. `within_ms` is unchanged (PASS, including any hold, by then).
   SKIPPED depends on the expression's shape, not time, so `after_ms` does not affect it. Use it
   on recovery and detection checks that are already true on the healthy pre-chaos client
   (e.g. "connected" after an outage clears): without it they pass at tick 0 and test nothing.
2. **t=0** is the baseline that puts the initial fetch inside the window: taken before a
   blocking constructor, and at or right after a background-fetching constructor or a
   non-blocking `init()`. Pre-init injects (`at_ms <= 0`) are applied before the first fetch.
   All `at_ms`, `after_ms` and `within_ms` count from it.
3. **Always/never assertions hold to the end of their window.** A row that asserts a state stays
   true (`restart == 0`, `attempts < 100`, `processStillAlive()`, "stays connected", "never
   regresses") carries a `must_hold_for_ms` so that the hold, started at the earliest point the
   state can hold (`after_ms`, or the expected convergence), ends no more than 5s short of
   `within_ms`. A monotone counter true at the end of its hold was true throughout, so it needs no
   `after_ms`. Enforced by review, not by the validator (it cannot tell an always-row from an
   eventually-row in a free-form `assert`).
4. **Harness loaders reject unknown expectation keys**, naming the key, exactly as the schema
   does (`additionalProperties: false`). A harness pinned to a newer ITD than it implements must
   fail loudly, not silently drop a timing field such as `after_ms`.
5. **`not_applicable`** (optional object on an expectation): declares a runner state in which the
   expectation cannot be evaluated, with the reason. Both keys are required and nothing else is
   allowed:

   ```yaml
   not_applicable:
     when: no_client_object_while_init_pending   # the only value today
     reason: "<why, written for a human>"         # non-empty
   ```

   Semantics for `when: no_client_object_while_init_pending`:
   - Each tick, if the runner holds **no client object** and the runner-tracked `initState()` is
     `'pending'`, the tick is not applicable: it neither starts nor resets the hold and is not a
     failure.
   - If at **any** tick in the window the runner holds a client object while `initState()` is
     `'pending'`, the expectation is evaluated normally for the whole window (PASS/FAIL as usual).
     SDKs that construct the client before init (node, python, net) always hold it before init, so
     for them the key is inert and the expectation is a real test.
   - At `within_ms`, if the hold never completed and no tick ever had a client object while
     pending, the result is **NOT_APPLICABLE**. Otherwise the usual FAIL.
   - NOT_APPLICABLE is its own terminal status: never counted as PASS, never labelled SKIPPED. The
     runner prints the `reason` from the YAML with it and reports it in the run summary as its own
     count (e.g. `not applicable: 1`).
   - Without the key, a `client.<getter>` leaf evaluated with no client object fails the leaf (e.g.
     "no client object yet (init call has not returned)"). A probe must never answer with the
     expected default when there is no client to ask.

   Used by case 7 of `00-boot-both-down-then-restore.yaml`, where go `NewClient`, the java
   constructor and ruby `Client.new` return no object until init decides.

The validator also rejects `after_ms >= within_ms` and `after_ms + must_hold_for_ms > within_ms`
(with `after_ms` defaulting to 0, so a hold longer than its window is rejected too).

### Chaos blocks

Use the convenience aliases first; drop down to a raw toxiproxy `toxic` block only when nothing fits.

```yaml
chaos:
  - at_ms: 5000                              # relative to test start; default 0
    inject:
      name: stall                            # optional, for later `clear`
      sse_silent_stall_after_ms: 0
  - at_ms: 125000
    clear: stall

  # ...or low-level:
  - inject:
      proxy: sse
      toxic:
        type: bandwidth
        attributes: { rate: 1 }              # KB/s

  # ...or out-of-band:
  - process:
      action: kill_sse_proxy
      count: 5
      interval_ms: 6000

  # failover rig — primary-leg convenience aliases (imply proxy=primary):
  - inject:
      name: primary_dead
      primary_refused_ms: 15000      # f01/f04: disable primary HTTP, refuse for N ms
  - inject: { primary_hang_ms: 30000 }    # f02: timeout toxic — accept, never respond
  - inject: { primary_latency_ms: 30000 } # f03/o03: latency on the primary leg
```

The assertion expressions (`client.connectionState()`, `server_metric(...)`, etc.) are interpreted by each per-SDK test runner — the schema only enforces presence and shape. The expression vocabulary is part of the per-SDK supervisor unit-test contract: see [`supervisor-test-contract.md`](./supervisor-test-contract.md) (plan reference: `project/plans/sdk-hardening-and-verification.md`, Tier 1).

SDK telemetry transport (timeouts, retention, caps, logging) is NOT covered by this rig: toxiproxy cannot script HTTP statuses and the runners disable telemetry. It has its own native per-SDK test contract: see [`telemetry-transport-contract.md`](./telemetry-transport-contract.md) (plan reference: `project/plans/2026-09-24-sdk-telemetry-transport-policy.md`).

### Failover + ordering assertion vocabulary

The failover and ordering suites add these expressions (still free-form strings the per-SDK runner interprets):

- `client.ready()` — the SDK has installed a config and can serve evaluations.
- `client.resolvedFrom()` — which leg the last successful config-fetch came from: `'primary'` or `'secondary'`. Used by the failover suite to assert config resolved off the secondary.
- `client.heldGeneration()` — the `Meta.generation` of the currently-installed config. Used by the ordering suite to assert the SDK holds the higher generation and never regresses.
- `client.sdkMetricRise(name)` — how much the SDK metric `name` has risen since the start of the expectation's `must_hold_for_ms` window. `== 0` held over the window asserts the counter stopped. Used by `08-auth-failure.yaml` (SSE attempts and fallback polls stop while auth-failed). A runner whose SDK lacks the metric reports that expectation as an explicit SKIPPED with a reason.
- `client.configInstallCount()` — how many times the SDK has installed a config payload. Used by `o04` to assert a same-generation second leg is a no-op (no flap).
- `client.sseFailedOverToSecondary()` — whether the SSE stream silently repointed to the secondary host. Must stay `false` (`f05`): SSE does not fail over.

### Init-failure vocabulary (`00-boot-both-down-then-restore.yaml`)

Spec: `project/plans/2026-10-05-init-failure-design.md` (Decisions, B.3, D cases 6-8). These tests set
`setup.on_init_failure` (`fail` | `wait` | `continue`, canonical spellings only) and `setup.init_timeout_ms`;
`setup.catch_init_failure: true` (only with `fail`) means the runner catches the init error and keeps the
client object. When `on_init_failure` is set, t=0 is taken before the init call, the runner makes the
init call on a separate thread/task so the tick loop keeps running while init blocks, and the `at_ms: 0`
outage is applied before the first fetch (Timeline rule 2).

- `client.initState()` — `'pending'` (the init call has not returned), `'returned'` (it returned without
  raising) or `'raised'` (it raised and the runner caught it).
- `client.getString(key, default)` — the SDK's public string getter with a caller default: the live value,
  or `default` when the SDK has no value for the key.
- `client.readyEventCount()` — how many ready/update events (or `OnConfigUpdate`-style callbacks) the SDK
  fired after the init call returned. `>= 1` after the restore asserts the heal is announced.
- `client.sdkLog(level, /re/)` — how many SDK log lines at exactly `level` match `re`. `f01`/`f04` assert
  `client.sdkLog('warn', /\[quonfig\] init/) == 0` (and the same for `'error'`): a boot the secondary rescues
  logs no init WARN or ERROR (design section C, D case 9).

An SDK whose `fail` mode returns no client object (go, ruby; Decisions 4) reports the `catch_init_failure`
test SKIPPED with that reason. A runner that does not implement `setup.on_init_failure` must fail the
scenario rather than run it with its usual client setup.

## SDK CI wiring (one-time per SDK)

1. CI checks out `integration-test-data` as a sibling dir (existing pattern — see `project/plans/sdk-testing.md`).
2. CI starts the harness: `./integration-test-data/chaos/start-chaos.sh` (or `--with-upstream` if no api-delivery is otherwise available).
3. CI runs the SDK's chaos-test entrypoint, pointing the SDK at `127.0.0.1:18550` (SSE) and `127.0.0.1:18551` (HTTP).
4. Each scenario file is loaded via YAML, the `chaos` block is replayed against `http://127.0.0.1:8474`, the `expectations` are evaluated with the time bounds.
5. CI tears down: `./integration-test-data/chaos/stop-chaos.sh`.

The first SDK to be wired in is `sdk-go` (Phase 1 of the plan). Expect scenarios 2, 7, 9 to be red on `sdk-go` until the Layer 1 fix lands; that red is the point of the harness.

## Known gaps (intentionally not in scope)

- **HTTP/2 stream stall + TLS half-open.** Toxiproxy is TCP-only. Documented in the plan; deferred to Phase 5 synthetic monitor.
- **Per-SDK runner implementations.** The runners live in each SDK repo (per-language idiom). This directory only owns the schema, scenarios, and shared launcher.
