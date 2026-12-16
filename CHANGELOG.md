# Changelog

All notable changes to integration-test-data, one entry per tag. SDKs pin a
tag in CI (see [RELEASING.md](RELEASING.md)); read the entries between your
current pin and the new tag before bumping.

Areas used below:

- **Eval corpus**: YAML cases under `tests/` and JSON fixtures under `data/`.
  These change what every backend SDK must do.
- **Contracts**: the chaos harness (`chaos/`), the supervisor and telemetry
  contract docs, and the boot/injection checks.
- **Generators**: `generators/`, the code that turns the corpus into each SDK's
  tests. A generator-only change alters the emitted test code, not the
  expected behavior.
- **Upgrade notes**: what an SDK or harness has to change when it bumps to the
  tag.

## Unreleased

## v2026.12.16.3 - 2026-12-16

`--with=qf2` for every backend target except php, and the qf1 negative vector
`version-qf2` renamed to `version-qf3`. Without `--with=qf2` every target's
generated output is byte-identical to v2026.12.16.2.

- **Eval corpus**: `tests/secrets/qf1-vectors.json` re-copied from project
  b4cbcd9 (approved by Jeff, qf2 spec section 16 item 7). `negative`
  `version-qf2` (`qf2` + the rest of the `short-ascii` value, expecting
  `unsupported_version`) is now `version-qf3`: `qf3` prefix, same body, same
  expected `unsupported_version`. A qf2-capable reader sends a `qf2:` value
  down the qf2 path, where this 64-byte payload is `malformed`, so the old
  case could not hold for both kinds of reader. No qf1 rule changed. The qf1
  fixtures under `data/integration-tests/secrets/`, the qf2 vectors and the
  qf2 cases are unchanged; no generated test file changes.
- **Generators**: the go target implements `--with=qf2` (bead qfg-71so0.3).
  It emits `secrets_qf2_generated_test.go` and `qf2_test_keys_generated_test.go`
  (the `qf2TestKeyset` helper); a `requires: xwing` case renders as an
  if/else on `xwingAvailable()`, which sdk-go provides in its hand-written
  `internal/fixtures/qf2_runtime_test.go`. Without `--with=qf2` the go output
  is byte-identical to v2026.12.16.1.
- **Generators**: the python target implements `--with=qf2` (bead
  qfg-71so0.5). It emits `tests/integration/test_secrets_qf2.py`; the
  `requires: xwing` case renders as `if xwing_available(): ... else: ...`,
  importing `xwing_available()` from the SDK-owned
  `sdk-python/tests/integration/qf2_runtime.py`, and qf2 test-key labels go
  through an emitted `_qf2_test_keyset` helper. `python` is added to
  `WITH_TARGETS.qf2`. Without `--with=qf2` the python output is
  byte-identical.
- **Generators**: the ruby target implements `--with=qf2` (bead qfg-71so0.6).
  It emits `test_secrets_qf2.rb` with nested `qf1_test_keyset` and
  `qf2_test_keyset` helpers; a `requires: xwing` case renders as an if/else
  on `IntegrationTestHelpers.xwing_available?`, which sdk-ruby provides in
  its hand-written `test/integration/test_helpers.rb` (it calls the SDK's own
  probe, `Quonfig::Qf2.xwing_supported?`). Without `--with=qf2` the ruby
  output is byte-identical to v2026.12.16.1.
- **Generators**: the java target implements `--with=qf2` (bead
  qfg-71so0.7). It emits `SecretsQf2Test.java`, builds a keyset holding a qf2
  test key with an emitted `qf2TestKeyset` helper, and renders
  `requires: xwing` as an if/else on
  `com.quonfig.sdk.eval.Qf2Runtime.xwingAvailable()`, a public test helper
  sdk-java owns that asks the SDK's own X-Wing capability probe. Without
  `--with=qf2` the java output is byte-identical.
- **Generators**: the dotnet target implements `--with=qf2` (bead qfg-71so0.8).
  It emits `SecretsQf2Tests.cs` with a `Qf2TestKeyset` helper (a `qf2:` label
  derives `qf2-priv-` + base64url(SHA-256("quonfig qf2 test vector: key " +
  label + " #0")), other labels as `Qf1TestKeyset`); a `requires: xwing` case
  renders as an if/else on `Qf2Runtime.XWingAvailable()`, which sdk-net
  provides in its hand-written `tests/Quonfig.Sdk.Tests/Integration/Qf2Runtime.cs`.
  Without `--with=qf2` the dotnet output is byte-identical to v2026.12.16.1.
- **Upgrade notes**: the rename changes no generated file. SDK unit tests that
  read `tests/secrets/qf1-vectors.json` iterate every `negative` case, so they
  pick up `version-qf3` with no change; a test that special-cases
  `version-qf2` by name (the qf2 reader PRs do: expecting `malformed` from a
  qf2-capable reader) must drop that special case, because `version-qf3` is
  `unsupported_version` on every reader. To get the qf2 suite, an SDK adds
  `--with=qf2` to its CI generate command, e.g.
  `npm run generate -- --target=java --with=qf2` for sdk-java.

## v2026.12.16.2 - 2026-12-16

- **Generators**: the `php` target follows sdk-php's parity renames
  (project/plans/2026-12-16-new-sdk-parity-review.md P7, P8, P12; bead
  qfg-mbxe1.14): `function: enabled` calls `isEnabled()` (was
  `featureIsOn()`), a `datadir` client override passes the `datadir` option
  (was `dataDir`), and `PHP_ERRORS` and the init-failure assertions use
  sdk-ruby's names with an `Error` suffix (`MissingDefaultError`,
  `TypeMismatchError`, `EnvVarParseError`, `MissingEnvVarError`,
  `DecryptionError`, `InitializationError`, `InitializationTimeoutError`,
  `MissingEnvironmentError`, `InvalidEnvironmentError`). No other target's
  output changes.
- **Upgrade notes**: sdk-php must ship the renamed methods, option and
  exception classes in the same PR that bumps to this tag.

## v2026.12.16.1 - 2026-12-16

qf2 (post-quantum, X-Wing) secrets test data, opt-in, and the approved qf1
vector stand-in change (bead qfg-71so0.2). Without `--with=qf2` every
target's generated output is byte-identical to v2026.12.16.

- **Eval corpus**: `tests/secrets/qf1-vectors.json` re-copied from project
  af2367c. The five vectors that used a made-up `qf2-priv-` entry as the
  "later key format" stand-in (`decryptOnly` `env-future-entry-after-qf1-key`
  and `-before-qf1-key`, `negative` `keyset-only-future-entries`,
  `keyEntryCases` `env-future-entry-skipped` and `env-only-future-entries`)
  now use `qf3-priv-`, with the same body and the same expected results
  (`expectedSkipped` versions read `qf3`). No qf1 rule changed (qf2 spec
  section 16 item 7). The qf1 fixtures are unchanged.
- **Eval corpus**: new `tests/secrets/qf2-vectors.json` (byte-identical copy
  of project fe8715d `plans/secrets-qf2/vectors.json`). Seven new documents
  `data/integration-tests/secrets/qf2.secret.*.json`, and
  `QUONFIG_KEYSET_TEST_MIXED` (a qf2 and a qf1 public key) in `quonfig.json`,
  written by the new `npm run qf2:sync` / checked by `npm run qf2:check`.
  They decrypt only when read, so an SDK that never reads them is unaffected.
- **Eval corpus**: new opt-in cases `tests/eval-qf2/secrets_qf2.yaml` (7
  cases: a qf2 value on a mixed keyset; a qf1 value on that keyset; a qf2
  value naming the qf1 key and a qf1 value naming the qf2 key (`key_not_held`
  across formats); a qf2 value on a keyset that holds only a qf1 key; a `qf3:`
  value; a malformed X-Wing ciphertext). New case keys: `requires: xwing` with
  `expected_without_xwing`, and `qf2:`-prefixed test-key labels in
  `keysets:`.
- **Generators**: `npm run generate -- --with=qf2` emits the qf2 suite.
  Implemented for the node target only (`secrets_qf2.generated.test.ts`,
  importing `xwingAvailable` from the SDK-owned `test/integration/qf2-runtime.ts`).
  Other targets refuse the flag with a pointer until they implement it.
- **Upgrade notes**: no change is needed for a target's generated tests.
  An SDK whose UNIT tests assert the old future-entry warning text must
  update it from `(qf2)` to `(qf3)`. Found on each SDK's origin/main:
  sdk-node `test/qf1-secrets.test.ts` (`entry 2 (qf2)`), sdk-python
  `tests/unit/test_qf1_vectors.py`, sdk-ruby `test/test_qf1.rb`, sdk-java
  `Qf1VectorsTest.java` (two asserts), sdk-net `Qf1SecretsClientTests.cs`.
  sdk-go's `secrets_qf1_test.go` hardcodes its own `qf2-priv-` entry, so it
  keeps passing until sdk-go reads qf2. It must then switch to `qf3-priv-`.
  To opt into the qf2 cases, see README "qf2 secrets (opt-in)".

## v2026.12.16 - 2026-12-16

New `php` generator target for sdk-php. Generator-only: no eval-corpus or
contract change, so existing SDKs can bump with no code change.

- **Generators**: new `php` target (`generators/src/targets/php.ts`, plan
  `project/plans/2026-12-15-sdk-php.md` section 8, D11). It writes PHPUnit
  classes to `sdk-php/tests/Integration/<Suite>Test.php`, one per YAML suite,
  extending the hand-written `IntegrationTestCase` (its contract is in the
  target's header comment). Typed `get_or_raise` cases run the typed getter
  on a client with `onNoDefault: 'error'`; there are no `...OrThrow` methods
  (D8). `PHP_ERRORS` maps every error key to a `Quonfig\Exception\` class.
  JSON values compare with the harness's strict `assertJsonSame`, and the
  redacted telemetry pattern is a `/.../D` PCRE. `verify.ts` gains a PHPUnit
  test-name parser and PHP skip patterns, but sdk-php joins the `npm run
  verify` list only once it has committed generated tests and green CI. No
  eval-corpus change.

## v2026.12.14 - 2026-12-14

Case 7 becomes a declared, enforced not-applicable for SDKs whose init call
returns no client object while a `wait` init is pending.

- **Contracts**: new optional expectation key `not_applicable`
  (`chaos/schema/scenario.schema.json`): an object with `when` (enum, only
  `no_client_object_while_init_pending` today) and a non-empty `reason`, both
  required, no other keys. The validator enforces it, with bad fixtures for a
  missing, empty or blank `reason`, an unknown `when` and an extra key.
  Semantics are README "Timeline rules" 5: a tick with no client object while
  `initState()` is `'pending'` is not applicable (no hold start, no reset, not
  a failure); any tick with a client object while pending makes the
  expectation evaluate normally for the whole window; otherwise the result at
  `within_ms` is NOT_APPLICABLE, its own status (never PASS, never SKIPPED),
  printed with the `reason` and counted separately in the run summary.
- **Contracts**: `chaos/scenarios/00-boot-both-down-then-restore.yaml`, `wait`
  test, expectation 1 (case 7) carries `not_applicable` with the reason: go
  `NewClient`, the java constructor and ruby `Client.new` return no client
  object until init decides; the pre-ready property is covered with a real
  client by the `continue` and caught-`fail` tests. The header comment no
  longer implies every runner holds a client during the pending window.

### Upgrade notes

- Harness loaders must accept `not_applicable` on an expectation (Timeline
  rule 4 rejects unknown keys, so a loader that predates it fails the
  scenario) and implement the rule 5 semantics, including a distinct
  NOT_APPLICABLE status that prints the reason.
- A `client.<getter>` leaf with no client object must fail the leaf (or, under
  the key, make the tick not applicable). Remove any probe fallback that
  returns the caller's default when there is no client (go, ruby).
- node, python and net hold a client before init, so the key is inert for
  them: case 7 stays a real test. They only need the loader to accept the key
  when they bump.

## v2026.12.10 - 2026-12-10

The SDK 3.0 wave tag (epic qfg-8seuf.29): the six backend SDK majors
regenerate their tests from it once.

- **Eval corpus** (qfg-8seuf.29.5): removed the `decryptWith` old-data cases
  and fixtures. Gone: the `qf1.legacy.decrypt.with` cases in `get.yaml` and
  `get_or_raise.yaml`, the `qf1.secret.shadowed` case in `get.yaml`, and the
  fixtures `configs/qf1.legacy.decrypt.with.json`,
  `configs/qf1.secret.shadowed.json`, `configs/qf1.legacy.key.json` and
  `secrets/qf1.secret.shadowed.json`. The other `secrets/` fixtures keep
  their content; their positional `id`s renumber (`qf1:sync`).
- **Eval corpus** (qfg-8seuf.29.17): pre-ready getter cases in
  `get_or_raise.yaml` (sync/async analysis 2026-11-03, section 3.2 and
  section 4 cases 1, 2, 4). On an `on_init_failure: continue` client whose
  delivery legs both refuse: every typed `*_details` getter reports reason
  `ERROR`, error code `PROVIDER_NOT_READY` and no value (new function
  `get_details`, 6 cases); `enabled` returns false; every typed getter
  without a default raises `missing_default` (6 new types next to the
  existing STRING case).
- **Contracts** (qfg-8seuf.29.17): `chaos/scenarios/00-boot-both-down-then-restore.yaml`,
  `wait` test: while init is pending, `getString('config.with.only.default.env.row',
  'CODE-DEFAULT')` returns `'CODE-DEFAULT'` for the whole 4500 ms window
  (case 7).
- **qf1 vectors** (qfg-0wbpl.1): `tests/secrets/qf1-vectors.json` is the copy
  of project `plans/secrets-qf1/vectors.json` at project c4db790 (spec 6.2
  step 4, decision 50): a well-formed future-version private entry
  (`^qf([2-9]|[1-9][0-9]+)-priv-[A-Za-z0-9_-]+$`) in a keyset env var is
  skipped with one warning; any other bad entry still makes the keyset
  `keyset_invalid`; a keyset of only future entries gives `key_not_held`.
  New entries only: `decryptOnly` `env-future-entry-*`, `negative`
  `keyset-not-future-*` (all `mustReject`) and `keyset-only-future-entries`,
  `keyEntryCases` `env-future-entry-skipped`, `env-only-future-entries`,
  `env-not-future-*`, and the optional `expectedSkipped` member on
  `envValue` cases. No eval case or fixture uses them.
- **Generators**: `function: get_details` (`generators/src/shared/details.ts`,
  all six targets, through each SDK's public details getter: go
  `Client.EvaluateDetails`; node `get*Details`; python/ruby
  `get_*_details`; java `get*Details(key, null)`; net `Get*Details(key)`,
  error code compared by name so it compiles before `ErrorCode.ProviderNotReady`
  exists). python and java now fail the generator on an unknown function
  instead of rendering a plain getter. Node's `unable_to_decrypt` pattern
  no longer accepts `decryptWith`.

### Upgrade notes

- All SDKs: the qf1 vector file changed; SDK unit tests that read it must
  pass the new `decryptOnly` / `negative` / `keyEntryCases` entries, which
  require skipping future-version keyset entries (qfg-0wbpl.2-.8). An SDK
  that does not yet skip them fails `env-future-entry-*` and
  `keyset-only-future-entries` (it reports `keyset_invalid`).
- sdk-net: the six `pre-ready * details report PROVIDER_NOT_READY` cases fail
  until pre-ready `Get*Details` report `ProviderNotReady` instead of
  `FlagNotFound` (qfg-8seuf.29.19).
- sdk-node: the chaos `wait` test fails until a getter during pending init
  returns the default instead of throwing `Not initialized` (qfg-8seuf.29.18).
- go, python, ruby, java: the new eval cases pass on their current main
  (checked 2026-12-10 against origin/main).

## v2026.12.09 - 2026-12-09

- **Bench** (qfg-hcu43.1): new `bench/` directory, the canonical benchmark
  workload every backend SDK runs. `bench/workspace/` is a datadir workspace
  (passes `qfg verify --strict`) holding `bench.flag.static`,
  `bench.flag.targeted`, segment `bench.segment.beta`, `log-level.app` (the
  four-rule document from sdk-go's `logLevelEnvelope`) and an unread
  `bench.config.string`. `bench/scenarios.yaml` defines four scenarios
  (`flag-static`, `flag-targeted`, `log-level`, `miss`) with their contexts
  and expected values; `bench/README.md` holds the runner rules and the
  JSON-lines output format. Self-check: `generators/src/shared/bench-scenarios.test.ts`.
  Adds files only: nothing under `tests/` or `data/` changed, so the eval
  corpus is unchanged and no SDK needs to do anything on bump.
- **Eval corpus**: new `corpus/golden-v1/` (qfg-hcu43.2), the golden
  evaluation corpus: a generated datadir workspace (320 configs, 24
  segments), 20,000 cases in `cases.jsonl.gz` (every typed getter and
  `enabled` per case, context tiers not pre-merged, expected outputs from
  sdk-go v2.2.1 as the reference), the Go generator and a reference replay.
  Valid data only: the workspace passes `qfg verify --strict`. The README
  defines the canonical output, the hash-input string form, the per-SDK
  getter and error-class surface, and how SDKs use the corpus: each SDK pins
  a hash of its own outputs on unmodified code so a performance change that
  alters any output fails, and cases where it differs from the expected
  output are reported on bead qfg-gqdob. Additive: no existing file under
  `tests/` or `data/` changes.

### Upgrade notes

- Two new directories were added, `bench/` and `corpus/golden-v1/`. Nothing
  existing changed: no file under `tests/`, `data/`, `chaos/` or the
  generator targets was modified (the only other additions are a README
  layout line and the self-check test
  `generators/src/shared/bench-scenarios.test.ts`), so an SDK can bump to
  this tag with no other change.

## v2026.11.30 - 2026-11-30

- README split: change history moved here; README now documents the current
  layout and formats only.
- `.gitleaks.toml` (qfg-8seuf.3): keeps the gitleaks default rules, adds a
  rule for qf1 private keyset entries (`qf1-priv-` + 43 base64url
  characters), allowlists one path, `tests/secrets/qf1-vectors.json`, for
  the qf1 known-answer vectors (test keys only), and allowlists, for
  generic-api-key only, config-key lines naming a qf1 fixture key
  (`"key": "qf1.secret.x"`: `qf1.secret.` or `qf1.legacy.` plus 1 to 3
  segments of 2 to 10 lowercase letters). Landed on its own so the vectors PR is scanned
  with it: the `ssdlc / secrets` job reads this file from the base branch.

### Eval corpus

- qf1 secrets (qfg-8seuf.3, spec `project/plans/secrets-qf1-spec.md`):
  `tests/secrets/qf1-vectors.json` (byte-identical copy of the spec's
  vectors); 16 `data/integration-tests/secrets/qf1.secret.*.json` documents
  (`type: "secret"`, 9 that decrypt, 7 that must fail) and 3 old-format
  `configs/qf1.*.json` documents, all written from the vectors by
  `npm run qf1:sync`; `quonfig.json` gains `secrets.keysets` (3 test
  keysets, public keys only). New cases: 19 in `get.yaml` (decrypts a
  secret incl. empty, multi-byte, leading U+FEFF, special characters, the
  bare `QUONFIG_KEYSET`, the second key of a two-key keyset, an
  environment-scoped value on a second keyset, a secret shadowing a
  `configs/` twin in datadir mode; keyset not held, fingerprint not held,
  cross-keyset lookup, tampered header, bad keyset name `QUONFIG_KEYSETX`
  (the corpus env sets that name to the matching key, so a reader without
  the name rule decrypts it and fails the case), trailing colon,
  all-zero shared secret, and a leftover `decryptWith` value, each
  returning the default), 9 in `get_or_raise.yaml`
  (`error: unable_to_decrypt`, message never contains `qf1-priv-`), 1 in
  `telemetry.yaml` (type `SECRET`, redacted over the stored ciphertext).
- Removed the old `decryptWith` fixtures and cases: `a.secret.config`,
  `a.secret.config.reforge`, `a.broken.secret.config`, `brand.new.secret`,
  `robocop-secret`, `env.scoped.secret`, `env.scoped.encryption.key`,
  `prefab.secrets.encryption.key`, `reforge.secrets.encryption.key`,
  `jeffreys.test.key`, `jeffreys.test.key.reforge`. The typed-getter
  "decryption failure" cells (`get.yaml`, `get_or_raise.yaml`,
  `enabled.yaml`) now read `qf1.secret.key.not.held`; "can return a value
  provided by an environment variable" now reads `greeting.from.env`.
- Weighted variants of every value type (qfg-5ccy): new fixtures
  `weighted.variant.{json,duration,provided.int,provided.missing}`, each a
  single 100% weighted variant. `get_weighted_values.yaml` pins that a json
  variant returns the object, a duration variant the duration, an ENV_VAR
  variant the env var coerced to the config type, and a missing env var the
  same default/nil as a top-level provided value; `get_or_raise.yaml` pins
  the `missing_env_var` raise; `telemetry.yaml` pins reason SPLIT with the
  resolved int for the ENV_VAR variant.

### Generators

- `keysets:` on eval and telemetry cases (all six targets): each named
  QUONFIG_KEYSET* env var is set to test keys derived at run time from
  their labels by an emitted helper (`qf1TestKeyset`, `_qf1_test_keyset`,
  `qf1_test_keyset`, `Qf1TestKeyset`; go: new file
  `qf1_test_keys_generated_test.go`). Rejected on datadir, delivery and
  init cases. Telemetry cases set the env for the client's whole life.
- `unable_to_decrypt`: node matches `qf1 <class>` or `decryptWith` in the
  message (the OpenSSL old-format messages no longer match); the shared
  `GO_ERRORS` map is now the one the go target uses and includes it.
- String literals escape U+FEFF (Go rejects a raw BOM after the start of a
  file). python: the fixture no longer sets
  `PREFAB_INTEGRATION_TEST_ENCRYPTION_KEY`.
- `npm run qf1:sync` / `npm run qf1:check`; `src/shared/qf1.test.ts` fails
  on drift between the vectors, the fixtures and the cases.

### Upgrade notes

- Bumping to the tag that carries this needs the SDK's qf1 bead
  (qfg-8seuf.8 to .13): read `secrets/` last in datadir mode, decrypt qf1
  with keysets read through the harness env lookup (Java/.NET
  `TestSetup` env, not the process env directly), fail any `decryptWith`
  value, report secret summaries as type `SECRET` in the telemetry
  projection. Against a current SDK exactly 21 cases fail (all qf1).
- Hand-written tests that read the removed fixtures: sdk-node
  `test/typed-getter-contract.test.ts` and sdk-java `GetOrThrowTest.java`
  (`a.broken.secret.config`), and sdk-go `integration_test.go`
  (`brand.new.secret`); harness setups that export
  `PREFAB_INTEGRATION_TEST_ENCRYPTION_KEY` can drop it.
- sdk-node error text (the node target matches messages, sdk-node has no
  error classes): every qf1 reader failure must say `qf1 <class>` (the
  spec 9.2 wording, e.g. `qf1 key_not_held: ...`; a prefix such as the
  config key is fine), and a value that still carries `decryptWith` must
  fail with a message containing `decryptWith`. The class name alone is not
  accepted, because `malformed` also appears in sdk-node's coercion error
  (`has a malformed int value`), which would let the wrong failure pass.
- The corpus env sets `QUONFIG_KEYSETX` (not a valid keyset name) on every
  qf1 case: a reader must never read it.
- Not every consumer pins a tag: openfeature-go and openfeature-node check
  out `ref: main`, openfeature-python and openfeature-ruby check out the
  default branch. They read `data/integration-tests` and take this change
  as soon as it merges.

## v2026.10.27.1 - 2026-10-27

### Contracts

- Supervisor contract: new rule and Test 11. A payload the SDK does not
  install (strictly older, generation <= 0, or a node install-throw) never
  pins its ETag (qfg-j7ui, #23). Contract doc only, no corpus change.

## v2026.10.27 - 2026-10-27

### Contracts

- Chaos `08-auth-failure`: the auth-failed holds start at entry via
  `after_ms: 145000` (`within_ms` 240000/255000, holds 90000/105000), with a
  validator test that pins the timing (qfg-goi1.10.38, #22). The scenario is
  not runnable until the WS4 HTTP fault proxy lands.

## v2026.10.26 - 2026-10-26

Generator-only. No YAML changes.

### Generators

- node: INT reads go through `getInt`; malformed stored int/double message
  (qfg-zvyy.4, #19).
- java: `unable_to_coerce_env_var` maps to `QuonfigCoercionException`
  (qfg-koj9, #20).
- ruby: typed `get_or_raise` goes through the typed getter (qfg-zvyy.6, #21).

## v2026.10.23 - 2026-10-23

### Eval corpus

- Typed-getter contract matrix: every getter type read against every stored
  type, look-alike strings, safe int <-> double conversion, malformed
  ints/doubles, a missing ENV_VAR and a decryption failure, each with a
  default, without a default, via `get_or_raise` and via `enabled`. Cases in
  `get.yaml`, `get_or_raise.yaml` and `enabled.yaml`; fixtures
  `getter.contract.*` (qfg-zvyy.1, #18).
- New error key `type_mismatch` for a wrong-type `get_or_raise`.

### Generators

- node: defaulted reads call the typed getter.
- go: generated tests import `sdk-go/v2`.

### Upgrade notes

- sdk-go must be on the `/v2` module path before bumping to this tag.

## v2026.10.22.2 - 2026-10-22

### Contracts

- Supervisor contract: size-caps rule and Test 10 (qfg-6vno.20.1); restart
  counter semantics in Test 5 (qfg-6vno.25) (#17).

## v2026.10.22.1 - 2026-10-22

### Eval corpus

- Regex v1 now rejects `\_`, `\v` and `\x80`-`\xFF` in `tests/regex/dialect.yaml`
  (qfg-ktkr.7, #16).

## v2026.10.22 - 2026-10-22

### Eval corpus

- New `tests/regex/dialect.yaml`: the Quonfig regex v1 writer fixture. 32
  accept rows, 87 reject rows, 15 reason codes with fix-it hints
  (qfg-ktkr.1, #15).
- 17 `PROP_MATCHES` / `PROP_DOES_NOT_MATCH` eval cases in `tests/eval/enabled.yaml`,
  with 5 new flags and segment `code-not-three-digits`.
- `get_or_raise.yaml`: java timing comments updated after sdk-java#47, comment
  only (#14).

## v2026.10.21.1 - 2026-10-21

### Eval corpus

- Init-failure case timing that holds on every platform, Windows included
  (Decision 12, qfg-9p4i.17, #13):
  - refused-leg `fail` cases run one attempt (`init_timeout_ms: 0`);
  - the 401 + 503 case runs one attempt;
  - new 401 + hang case raises `unavailable` at a 9000ms deadline;
  - the upstream-body case runs one attempt.

### Generators

- `api_status` list entries may be verbatim URLs.
- Ruby emits `10_000`-style integer literals.
- Progress lines no longer match CI problem matchers.

## v2026.10.21 - 2026-10-21

### Eval corpus

- Init-failure conformance cases (Decisions 6-9, qfg-9p4i.17, #12): 404/410
  are `unauthorized`; mixed 401/503 legs are `unavailable`;
  `init_timeout_ms: 0` means one attempt; a hang past the per-leg abort is
  `timeout`; the init error redacts URL userinfo and upstream bodies.
- Hung legs moved off port 1 (on the fetch bad-ports list) to `192.0.2.1:8001`
  and `:8002`.

### Generators

- Per-leg `api_status` list, `api_body`, `reason` asserted in every target, and
  `message_excludes` on init cases.

## v2026.10.20 - 2026-10-20

### Eval corpus

- Init-failure corpus in `get_or_raise.yaml`, cases D1-D5: `fail` default,
  refused / hang / 401, `continue`, and the `raise`/`return` aliases. New
  `client_overrides`: `on_init_failure`, `init_timeout_ms`, `api_urls`,
  `api_status` (qfg-9p4i.6, #11).

### Contracts

- Chaos `00-boot-both-down-then-restore` (wait / continue / caught fail) plus
  its setup keys.
- f01/f04 init log contract.

### Upgrade notes

- The Prefab-era overrides `initialization_timeout_sec` and `prefab_api_url`
  are removed. Generators and SDK harnesses that read them must switch to
  `init_timeout_ms` and `api_urls`.

## v2026.10.16.4 - 2026-10-16

### Contracts

- Supervisor first-frame rule: connected means the first valid frame;
  python/ruby get a bounded transparent reconnect. New Test 9, amendments to
  Tests 2 and 6 (qfg-goi1.10.9, #10).
- Scenario 02 drops the forbidden `reconnecting` state.

Includes the v2026.10.16.3 change.

## v2026.10.16.3 - 2026-10-16

### Eval corpus

- `get_or_raise` init-timeout cases point at `http://192.0.2.1:1` (TEST-NET-1)
  instead of `app.staging-prefab.cloud`, so CI never contacts a third-party
  host (qfg-goi1.6, #9).

## v2026.10.16.2 - 2026-10-16

### Contracts

- Chaos expectations take an optional `after_ms` (absolute ms from t=0). The
  validator rejects `after_ms >= within_ms` and
  `after_ms + must_hold_for_ms > within_ms` (qfg-goi1.7, #8).
- chaos README: timeline rules 1-4, Table A/B edits.
- Scenario 05: outage 300s; 05[2] holds 90s starting after 125s.

### Upgrade notes

- Chaos harness loaders must reject unknown expectation keys when bumping to
  this tag.

## v2026.10.16.1 - 2026-10-16

### Eval corpus

- Operator edge cases R1-R6 plus abbreviated semver (Q5): 33 new
  `enabled.yaml` cases in the OPERATOR EDGES block and 10 new flags
  (qfg-goi1.5.1, #7). Includes `IN_INT_RANGE` as `[start, end)` with open
  bounds (R3), SemVer 2.0 prerelease precedence with build metadata ignored
  (R4), a strict timestamp grammar on both sides (R5), and numeric operators
  rejecting numeric-string context values (R6).
- Behavior change: abbreviated versions `"2.0"` and `"2"` now equal `2.0.0`
  (the existing `"2.0"` case flips from false to true). `"v2.0.0"` is still
  invalid.

## v2026.10.16 - 2026-10-16

### Contracts

- Cross-SDK auth-failure rule, supervisor Test 8: auth class is
  401/403/404/410; poll-driven auth-failed entry; one probe per T in
  [150s, 300s]; no latch; one ERROR; state `disconnected` (qfg-goi1.4, #6).
- Chaos `08-auth-failure` fixed (no `reconnecting`). Still gated on the WS4
  HTTP fault proxy.
- Scenario schema: `http_status` alias.

## v2026.10.12 - 2026-10-12

### Eval corpus

Secret-hygiene cases for SDK quality Wave 2 (qfg-goi1.10.11, #5):

- `get_or_raise`: the ENV_VAR int/double coercion error contains the pinned
  template `environment variable "<NAME>" cannot be converted to <type> for
  config "<key>"` and never the env value. New `expected.message_contains` /
  `message_excludes`.
- telemetry: a confidential weighted variant is redacted; a confidential
  ENV_VAR-provided value is redacted (new `selected_value: {redacted: true}`
  matcher); a non-confidential ENV_VAR-provided value reports its resolved
  value.
- `get`: a secret decrypts with a key config whose key comes from a Production
  environment rule.
- New fixtures: `confidential.weighted.variant`,
  `confidential.provided.a.number`, `provided.secret.not.an.int`,
  `provided.secret.not.a.double`, `env.scoped.encryption.key`,
  `env.scoped.secret`.

### Generators

- All six targets handle the new shapes. `NODE_ERRORS.unable_to_coerce_env_var`
  pins the new template.

### CI

- SSDLC PR gate added (#4).

## v2026.10.07 - 2026-10-07

### Eval corpus

- `enabled()` on a missing flag returns `false` (qfg-goi1.3, Decision 7).

## v2026.10.03 - 2026-10-03

### Eval corpus

- Weighted-value cases with a non-ASCII `tracking_id`: SDKs must hash the
  UTF-8 bytes (qfg-1mvb).

## v2026.10.02 - 2026-10-01

### Eval corpus

- New `tests/duration/grammar.yaml`: the shared ISO-8601 duration grammar,
  with cross-language regex traps and magnitude edge cases (qfg-2agi.29).
- Duration grammar-coverage cases in eval; `PT0.5H` became `PT30M` and
  `PT1.5M` was dropped (qfg-2agi.5).
- Malformed and ENV_VAR-provided duration contract cases (qfg-2agi.6, .7).
- Context merge: a named context replaces the whole context; new
  disjoint-attribute tier cases (qfg-2agi.39).
- `enabled_with_contexts`: the partial-override-of-domain case sets `domain`,
  not `key`; new discriminating local-domain-override case (qfg-2agi.28).

### Generators

- Every case category drives the public client, not internals
  (qfg-2agi.30-.34). DURATION cases go through the public getters
  (qfg-2agi.4).
- Raise cases and malformed-duration `Reason=ERROR` assertions now
  discriminate.
- python: DURATION defaults in seconds, exact ms assertion.

## v2026.09.28 - 2026-09-28

### Eval corpus

- Weight-scale contract: `feature-flag.weighted.even-split-ones` (canonical
  1/1 split) and `feature-flag.weighted.non-standard` (sum 180000, normalize by
  total) (qfg-wis6.13).
- Weighted rollout with a missing or empty hash property hashes
  `configKey + ""`; new `zero-first`, `missing-hash` and `no-hash` fixtures
  (qfg-9dxb.8, qfg-t9wo).
- Telemetry: `SPLIT` reason for a weighted value landing in bucket 0
  (qfg-stbb).

### Generators

- `repeat` + `expected.values_seen` for random-per-evaluation cases; `BOOL`
  type alias.
- dotnet: telemetry opt-out in delivery-wire tests.

### Contracts

- Chaos 05 exp[2] tightened to a continuous-freshness hold on
  `lastSuccessfulRefresh` (qfg-e3ja).
- Supervisor contract: Test 7 fork transparency and the Test 6
  diagnostics-must-not-lie rule (qfg-lv4n.4).
- New telemetry transport contract T1-T8 for per-SDK native tests, server-SDK
  byte cap 2MB (qfg-y8je.3, qfg-mol-m3c.1). Ticked for node, ruby, python,
  java, net, go, javascript, react and swift.

## v2026.06.19.1 - 2026-06-19

### Eval corpus

- New `tests/eval/delivery_environment.yaml` (`mode: http_wire`): a
  delivery-wire-shape gate. SDK-key mode against a literal envelope with a
  singular `environment` + `meta.environment` (qfg-xpln). Case 2 encodes the
  decided pin-vs-meta contract (qfg-pinh).

### Contracts

- Chaos failover rig (`scenarios-failover/`, f01-f05) and ordering rig
  (`scenarios-ordering/`, o01-o05) on main (qfg-7h5d.1.2).
- o01 reframed to the parallel-failover hedge happy path (holds the primary's
  41, one install); new o05, slow older primary vs fast newer secondary heals
  forward (qfg-7h5d.1.14.2).
- New `verify-dev-injection/`: token-file -> injection gate for dev overrides
  (qfg-bw7g.1). sdk-java and sdk-net cover it in-repo (qfg-bw7g.6/.7).

### Generators

- Delivery-wire test emitted for all six targets; gofmt- and rubocop-clean.
- go: delivery gate uses `WithSdkKey`, not `WithAPIKey`.

## v2026.06.19 - 2026-06-19

Lightweight tag on a side-branch commit (`fcd4cd2`), not on main's history.
The same change landed on main as `53d949a` and ships in v2026.06.19.1. Pin
v2026.06.19.1 instead.

### Contracts

- Chaos failover rig (f01-f05) and ordering rig (o01-o04), with additive
  scenario-schema vocabulary (`setup.topology`, `setup.upstreams`,
  `http_endpoint: failover`, `proxy: primary|secondary`,
  `primary_*_ms` injects) (qfg-7h5d.1.2).

## v2026.05.28 - 2026-05-28

### Generators

- New dotnet target, mirroring java (qfg-zp7i.3); `Assert.Null` for null
  `expected_data` in post/telemetry (qfg-zp7i.13).
- python: `prefab_api_url` overrides emit `api_urls=[url]` (qfg-l3xp).

## v2026.05.20 - 2026-05-20

### Eval corpus

- New `datadir_value_type` suite: asserts the datadir-loaded raw value type
  before unwrap, catching int/double loader regressions that getter tests
  mask. Emitted for all five backend targets.

### Generators

- java: target outDir corrected to the `core/` submodule.

### Docs

- RELEASING.md: tag-based versioning (#2).

## v2026.05.13 - 2026-05-12

First versioned tag. Before it, SDK CI checked out `main`, so any YAML edit
here landed in every SDK's next run unstaged. This tag captures the corpus as
it stood:

- Eval suites: get, enabled, get_feature_flag, get_or_raise,
  get_weighted_values, context_precedence, enabled_with_contexts, datadir
  environment selection, dev overrides (qfg-pj0.7), IS_PRESENT /
  IS_NOT_PRESENT (qfg-7jnb.1), telemetry post + confidential redaction, and the
  OpenFeature suite.
- Unified TypeScript generator with go, node, python, ruby and java targets.
- Chaos harness with scenarios 1-11 and the Tier 1 supervisor unit-test
  contract (qfg-47c2).
- `verify-sdk-boot/`: per-SDK qfg-login boot check (qfg-is5o).
