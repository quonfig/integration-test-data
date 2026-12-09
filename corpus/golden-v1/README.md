# Golden evaluation corpus, v1

20,000 generated evaluation cases with expected outputs, shared by every
backend SDK. Each SDK replays the cases through its public client and must
produce the expected output for every read of every case.

There is **no per-SDK exception list**, and none may be added. If an SDK
disagrees with the corpus, that is a bug: fix the SDK. If sdk-go is the one
that is wrong, fix sdk-go and regenerate the expected outputs. A case whose
right answer is genuinely undecided is a cross-SDK decision for Jeff, settled
once and encoded here, never carried as a difference between SDKs.

The corpus is the safety net for SDK evaluation-path performance work
(`qfg-hcu43`, plan `project/plans/sdk-eval-performance.md`): a change that
alters any output fails the replay.

## Files

| Path | What it is |
|---|---|
| `workspace/` | A normal datadir workspace (same layout and JSON shape as `data/integration-tests`): `quonfig.json`, `configs/`, `feature-flags/`, `log-levels/`, `segments/`. 320 configs and 24 segments. Like `data/integration-tests`, it does not pass `qfg verify`, on purpose: it holds documents the verifier rejects (unknown operators and value types, wrong-shaped operands, missing segments, out-of-grammar values) so that how SDKs evaluate them is pinned too. |
| `cases.jsonl.gz` | Gzipped JSON lines. Line 1 is the header, then one case per line. |
| `generator/` | The Go program that writes both, and a reference replay through sdk-go. SDK CI never runs it: SDKs only read the data files. |

## Header (line 1)

```json
{"corpus":"golden-v1","format":1,"generator_version":"golden-v1.0.0","seed":20261204,"cases":20000,
 "oracle":"github.com/quonfig/sdk-go/v2 v2.2.1","workspace":"workspace","environment":"Production",
 "env_vars":{"GOLD_BAD_INT":"forty-two", ...},"unset_env_vars":["GOLD_MISSING"],
 "reads":[{"function":"get","type":"STRING"}, ...]}
```

- `workspace`: the datadir, relative to this directory.
- `environment`: the environment the client is built for.
- `env_vars`: set in the process environment, exactly these values, for the
  whole replay. `unset_env_vars`: must not be set.
- `reads`: the reads every case performs, in this order.

## Case lines

```json
{"id":"golden-v1-00007","key":"cfg.12",
 "contexts":{"global":{"org":{"id":7,"key":"acme","tier":"pro"}},"block":{"user":{"age":12.25}},"local":{}},
 "env_vars":["GOLD_INT"],
 "reads":[{"function":"get","type":"STRING","expected":{"found":false,"error":"type_mismatch"}},
          {"function":"get","type":"INT","expected":{"found":true,"value":42}},
          ...
          {"function":"enabled","expected":{"value":false}}]}
```

- `key`: the key every read of the case uses. It may be a key that does not
  exist (`cfg.does-not-exist`) or the empty string.
- `env_vars`: the corpus environment variables this key's values can read
  (its own rules and every segment they reference). Informational: the replay
  sets every header `env_vars` entry for the whole run.
- `reads`: one entry per header read, same order. Each has either `expected`
  (one canonical output) or `expected_one_of` (a list; the read must produce
  one of them).

## Running a case

Build the client once per distinct `global` context (three in this corpus),
then run every read of the case.

1. **Client.** The SDK's public constructor in datadir mode: datadir
   `workspace/`, environment `Production`, no `default` on any read.
   Telemetry at its **default settings**, the same way `bench/README.md`
   ("Telemetry", `default`) sets it up, so the read path does the telemetry
   work it does for a customer: the SDK key `123-production-golden-SDK` (a
   dummy in the shape some SDKs check), and the SDK's public telemetry-URL
   option pointing at a local HTTP server that answers 200 to everything and
   discards the body. Every other telemetry setting stays at its default. Do
   not inject a custom or no-op sender: the SDK's own sender runs. After the
   last case, close the clients (which flushes) and check that the sink
   received at least one POST; if it received none, the replay fails, because
   it did not run with telemetry on. Turn dev-context injection off
   (`QUONFIG_DEV_CONTEXT` and `~/.quonfig/tokens.json` must not add a
   context) and clear every other `QUONFIG_*` variable from the process.
2. **Context tiers, not pre-merged.** These are the tiers
   `tests/eval/context_precedence.yaml` uses, so the SDK's own merge rule is
   what runs:
   - `global`: the client's global-context option.
   - `block`: `client.withContext(block)`; every read of the case goes through
     that bound client.
   - `local`: the per-call context argument (on the bound client when there
     is a `block`; sdk-go binds it with a second `WithContext`).
   - A tier that is absent is not passed at all. A tier that is `{}` is
     passed as an empty context. A named context that is `{}` is a named
     context with no properties.
3. **Reads.** Through the public client only:
   - `get` with `type` `STRING`, `INT`, `BOOLEAN`, `DOUBLE`, `STRING_LIST`,
     `DURATION`, `JSON`: the SDK's typed getter for that type.
   - `enabled`: the SDK's feature-enabled check.

### Context values

Context property values in the case lines are JSON, read as:

| JSON | Value passed to the SDK |
|---|---|
| string | string |
| number with no `.`, `e` or `E` | 64-bit integer (all are within ±2^53) |
| number with `.`, `e` or `E` | double (every one has a fractional part) |
| `true` / `false` | boolean |
| `null` | the language's null, as the property's value (the property is present) |
| array | a list of the values above (only under the field `tags`) |

There are no object-valued properties.

## Canonical output

### Typed reads (`get`)

```json
{"found":true,"value":<value>}
{"found":false,"error":"<class>"}
```

`found` is true when the getter returned a value of its type. When it did
not, `error` is the class of the failure, from the vocabulary
`tests/eval/get_or_raise.yaml` already uses:

| Class | Meaning | sdk-go |
|---|---|---|
| `missing_default` | the key does not exist, or no rule matched | `ErrNotFound`, or `ok == false` with a nil error |
| `type_mismatch` | the value is not of the getter's type (the typed-getter contract in `tests/eval/get.yaml`: no string coercion, int to double always, double to int only when whole and within ±(2^53-1)) | `ErrTypeMismatch` |
| `unable_to_coerce_env_var` | a malformed stored or ENV_VAR int, double or duration | `ErrUnableToCoerce` |
| `missing_env_var` | an ENV_VAR provided value whose variable is not set | `ErrMissingEnvVar` |
| `unable_to_decrypt` | a value that cannot be decrypted, including one that carries `decryptWith` | `ErrUnableToDecrypt` |

An SDK whose typed getter returns null without saying why gets the class from
its public raising or details form of the same read (`get_or_raise`,
`*OrThrow`, the details API's error); the class must come from the public
API, not from internals.

`value` by type:

| Type | `value` |
|---|---|
| `STRING` | JSON string |
| `INT` | JSON integer, exact. Values beyond ±2^53 occur (9007199254740993) and must compare exactly: parse the expected token as a 64-bit integer, not a double. |
| `BOOLEAN` | `true` / `false` |
| `DOUBLE` | JSON number in the canonical double form below; compare as binary64 equality |
| `STRING_LIST` | JSON array of strings, in order |
| `DURATION` | JSON integer: the duration in whole milliseconds (every duration in the corpus is a whole number of milliseconds) |
| `JSON` | the value as canonical JSON, below |

**Doubles.** The shortest decimal digits that round-trip to the same binary64,
laid out as ECMAScript `Number.prototype.toString` lays them out, with `.0`
appended when that form has neither `.` nor `e`. So `3.0`, `0.5`,
`125.875`, `9007199254740992.0`, `100000000000000000000.0`, `1e+21`,
`1e+300`, `1e-7`, `0.000001`, `-2.5`, `0.0`. Non-finite values do not occur.
Comparing by value (parse both as binary64, compare exactly) is equivalent;
the text form matters only if you dump outputs to diff them.

**JSON values.** Objects with keys in sorted order (by UTF-16 code units; all
keys are ASCII), no whitespace, strings as JSON strings with no HTML escaping,
and every number written as an integer when it is whole and within ±2^53,
otherwise as a canonical double. Compare structurally: objects by key set and
values, arrays in order, numbers by numeric value, regardless of whether your
JSON parser hands back an integer or a double.

### `enabled`

```json
{"value":true}
```

The boolean the SDK's feature-enabled check returned. It never raises: a
missing key, no matching rule, a non-bool value or any failure is `false`.

### Weighted values with no hash property

A weighted value with no `hashByPropertyName` picks a variant at random on
every evaluation. A read that can land on one is written
as `expected_one_of`: the set of canonical outputs it may produce, one per
variant with a weight above zero. The replay passes if it produces any member.
Segments only ever have hashed weighted values, so one evaluation reaches at
most one random choice and the set is exact. The generator computes it by
evaluating each read against copies of the workspace in which every such
weighted value is pinned to one variant, and checks that the real workspace's
answer is in the set.

### What is not in the canonical form

- **Logged warnings.** sdk-go's private golden test pins them; the shared
  form leaves them out because their text is per SDK.
- **Reason, variant and flag metadata** from the details API. Their shape is
  not uniform across SDKs (sdk-go's details are untyped, others are typed per
  getter), so they are left out of v1.

## Clock-dependent operators

The `*.current-time` properties (`quonfig.current-time`,
`prefab.current-time`, `reforge.current-time`) resolve to the wall clock.
They are only paired with operators whose answer cannot depend on the exact
millisecond, against far-past and far-future operands (2020-01-01 and
2999-01-01, small integers), so every case gives the same answer on any day
between now and 2999.

## Determinism and regenerating

- Seed `20261204`, generator version `golden-v1.0.0` (`generator/gen.go`).
- Inputs are a pure function of the seed (Go `math/rand`, whose sequence the
  Go 1 compatibility promise keeps). Expected outputs come from sdk-go's
  public client at the version pinned in `generator/go.mod` (v2.2.1): sdk-go
  is the oracle.
- Regenerate (rewrites `workspace/`, `cases.jsonl.gz` and the coverage
  section of this README):

  ```sh
  cd corpus/golden-v1/generator
  GOWORK=off go run . generate -out ..
  ```

  Two runs produce identical bytes. A different Go release could compress
  `cases.jsonl.gz` to different bytes; the decompressed content, whose
  SHA-256 is in the coverage section, does not change.
- Replay the checked-in data through sdk-go (the reference replay, from a
  fresh process):

  ```sh
  cd corpus/golden-v1/generator
  GOWORK=off go run . replay -corpus ..
  ```

- Changing the oracle: bump the sdk-go version in `generator/go.mod`,
  regenerate, and review every changed expected output before merging.
  A changed output is a behavior change in sdk-go. The pin is deliberate and
  is not in Dependabot's list: a bump without a regeneration would leave the
  expected outputs describing the old version.
- Generating takes about 10 seconds; the replay about 2.

## How this differs from sdk-go's private golden test

The generator started as sdk-go's `eval_golden_test.go` (`qfg-d20qz`). That
test injects a wire envelope through an internal hook and hashes Go-typed
outputs, so some of its inputs have no form every SDK can read. Each was
reworked, never silently dropped; the places are marked `REWORK` in
`generator/gen.go`:

| sdk-go input | Here | Why |
|---|---|---|
| Wire envelope installed through an internal hook | A datadir workspace loaded by the public client | SDKs replay through the public client only. |
| Int and double values as raw JSON numbers or strings | Always JSON strings, as datadir files store them (`tests/eval/datadir_value_type.yaml`) | Same JSON shape as `data/integration-tests`. |
| Config types `schema` and `""` | Drawn as `config` | A document's type must match its directory, and `schemas/` is not loaded by SDKs. |
| Weights 0 to 999, empty weighted lists, all-zero weights | 1 to 3 variants; weights all equal and positive, or summing to exactly 100000 (zeros allowed, at least one positive) | The rollout data model. Empty and all-zero lists hit the evaluator's "should not normally be reached" fallback, which is not a contract. |
| Weighted values with no hash property inside segments | Segments' weighted values always have a hash property | Keeps each evaluation to one random choice, so `expected_one_of` is exact. Top-level configs keep both kinds. |
| `hashByPropertyName` drawn from every property, including `""` and `user.tags` | Never `""` (a weighted value with no hash property omits the field) and never `user.tags` | sdk-go reads `""` as "no hash property"; whether an empty name means that is a representation question, not an evaluation one. A list has no shared hash input form. |
| `GOLD_EMPTY=""` | Removed | An empty environment variable cannot be set from inside a .NET process (`tests/eval/get.yaml` documents the same limit). |
| Context values of Go types int, int64, uint8, float32, json.Number and whole-number float64 | One JSON integer | JSON cannot tell them apart. Doubles in contexts always have a fractional part, so no SDK has to guess whether `5` is an int. |
| Map-valued context properties | Removed (that draw is a string) | No cross-SDK string or hash form: sdk-go formats a map with `%v` (`map[k:u1]`). |
| List values under every context field | Lists only under `tags` (`user.tags` in rules); never paired with the starts-with, ends-with, contains or hierarchical operators, and never a hash property | Those operators and the weighted hash stringify the value, and sdk-go renders a list as `[a b]`, a Go-only form. `PROP_IS_ONE_OF` / `PROP_IS_NOT_ONE_OF` (element-wise), presence and the numeric, date, regex and semver operators keep list values. |
| `NamedContext` with nil data, zero-value `ContextSet` | `{}` | The same empty context in JSON. |
| `ContextBoundClient` reads of `GetStringValue` and `FeatureIsOn` on every 7th case, after unbound reads | Every 7th case reads all eight getters through `withContext(block)`, with the second context as `local` | One case, one set of tiers; the bound path gets every getter. |
| Every output of `EvaluateDetails` and `EvaluateKey`, and logged warnings | Typed reads and `enabled` | See "What is not in the canonical form". |

The draw also differs from sdk-go's in ways that only raise coverage: half
of every context field's values are typical for the field (semvers under
`version`, emails under `email`, timestamps and dates under `created`,
numbers on the rules' boundaries under `age` and `status`); half of the
criteria test a property suited to their operator; numeric and range
operands are often the boundary values contexts use; rules have mostly one
or two criteria; and about a third of the cases are "aligned", with the
properties the key's rules (and their segments) test set on or next to the
rules' operands. Without this, a random context rarely reaches an
operator's real comparison: on a first draft of this corpus, flipping
sdk-go's semver less-than comparison went unnoticed.

Kept as they were, because each is expressible in JSON and its answer is
evaluation behavior every SDK should agree on: unknown operator
(`NOT_A_REAL_OPERATOR`), unknown value type (`mystery_type`), a typed value
whose `value` is `null`, `provided` with a source other than `ENV_VAR`,
`decryptWith` on a value, `confidential`, missing ids, missing segments,
segment cycles, invalid regexes, criteria with no property or no
`valueToMatch`, deliberately wrong `valueToMatch` shapes, the empty key, the
empty-named context and property names such as `.id`, `user.` and `""`.

## How well it catches a change

Measured on this corpus by replaying it against a scratch copy of sdk-go
v2.2.1 with one deliberate bug (not checked in):

| Bug | Cases that fail |
|---|---|
| none (unmodified v2.2.1) | 0 |
| semver less-than compares the wrong way | 60 |
| `PROP_GREATER_THAN` becomes `>=` | 25 |
| `IN_INT_RANGE` end becomes inclusive | 31 |
| `PROP_MATCHES` requires a full match | 28 |
| `PROP_BEFORE` compares the wrong way | 56 |
| context merge: the earlier tier wins | 450 |
| hashed weighted values always pick the last variant | 659 |
| negate any one operator's result | 99 (`PROP_DOES_NOT_CONTAIN_ONE_OF`) to 9,745 (`ALWAYS_TRUE`); every operator fails cases |

## Coverage

<!-- coverage:begin (written by `go run . generate`) -->

Generated by `golden-v1.0.0`, seed 20261204, sdk-go v2.2.1. SHA-256 of the decompressed `cases.jsonl`: `c93b622e5998aeb258a5ba183ac5a481c0f3d7c13d8a50f77372e2696b951324`.

Cases whose key's rules (or the segments they reference) use each operator:

| Operator | Cases |
|---|---|
| ALWAYS_TRUE | 15195 |
| HIERARCHICAL_MATCH | 1783 |
| IN_INT_RANGE | 1688 |
| IN_SEG | 4312 |
| IS_NOT_PRESENT | 909 |
| IS_PRESENT | 1388 |
| NOT_A_REAL_OPERATOR | 1866 |
| NOT_IN_SEG | 1571 |
| NOT_SET | 1207 |
| PROP_AFTER | 2047 |
| PROP_BEFORE | 1737 |
| PROP_CONTAINS_ONE_OF | 1772 |
| PROP_DOES_NOT_CONTAIN_ONE_OF | 1851 |
| PROP_DOES_NOT_END_WITH_ONE_OF | 2184 |
| PROP_DOES_NOT_MATCH | 1935 |
| PROP_DOES_NOT_START_WITH_ONE_OF | 2308 |
| PROP_ENDS_WITH_ONE_OF | 1660 |
| PROP_GREATER_THAN | 1064 |
| PROP_GREATER_THAN_OR_EQUAL | 5672 |
| PROP_IS_NOT_ONE_OF | 2007 |
| PROP_IS_ONE_OF | 6395 |
| PROP_LESS_THAN | 2408 |
| PROP_LESS_THAN_OR_EQUAL | 2279 |
| PROP_MATCHES | 2423 |
| PROP_SEMVER_EQUAL | 1261 |
| PROP_SEMVER_GREATER_THAN | 2240 |
| PROP_SEMVER_LESS_THAN | 2449 |
| PROP_STARTS_WITH_ONE_OF | 1576 |

Cases per document value type:

| valueType | Cases |
|---|---|
| (no such key) | 111 |
| bool | 6020 |
| double | 1527 |
| duration | 1066 |
| int | 1337 |
| json | 1507 |
| log_level | 5130 |
| string | 1559 |
| string_list | 1743 |

Cases per document type:

| type | Cases |
|---|---|
| (no such key) | 111 |
| config | 12794 |
| feature_flag | 2730 |
| log_level | 2914 |
| segment | 1451 |

Cases per context-tier combination (block = read through `withContext(block)`):

| Tiers | Cases |
|---|---|
| (none) | 138 |
| block | 21 |
| block + local | 917 |
| global | 246 |
| global + block | 66 |
| global + block + local | 1759 |
| global + local | 11282 |
| local | 5571 |

Cases by how their context was drawn:

| Context | Cases |
|---|---|
| aligned to the key's operands | 6951 |
| random only | 13049 |

Cases whose key can read each environment variable:

| Variable | Cases |
|---|---|
| GOLD_BAD_INT | 1628 |
| GOLD_BOOL | 1471 |
| GOLD_DOUBLE | 1161 |
| GOLD_DUR | 1392 |
| GOLD_INT | 2346 |
| GOLD_JSON | 782 |
| GOLD_LIST | 1549 |
| GOLD_STR | 613 |

Reads per getter and outcome class (every case runs every getter, so each row sums to the case count; `one_of` is a weighted value with no hash property):

| Getter | found | missing_default | missing_env_var | one_of | type_mismatch | unable_to_coerce_env_var | unable_to_decrypt | value false | value true |
|---|---|---|---|---|---|---|---|---|---|
| get STRING | 4628 | 4481 | 194 | 297 | 9114 | 919 | 367 | 0 | 0 |
| get INT | 931 | 4481 | 194 | 180 | 12445 | 1402 | 367 | 0 | 0 |
| get BOOLEAN | 3096 | 4481 | 194 | 315 | 10628 | 919 | 367 | 0 | 0 |
| get DOUBLE | 1214 | 4481 | 194 | 180 | 12162 | 1402 | 367 | 0 | 0 |
| get STRING_LIST | 1427 | 4481 | 194 | 162 | 12450 | 919 | 367 | 0 | 0 |
| get DURATION | 683 | 4481 | 194 | 158 | 12916 | 1201 | 367 | 0 | 0 |
| get JSON | 1017 | 4481 | 194 | 230 | 12792 | 919 | 367 | 0 | 0 |
| enabled | 0 | 0 | 0 | 157 | 0 | 0 | 0 | 18420 | 1423 |

<!-- coverage:end -->
