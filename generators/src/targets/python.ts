// Python target — generates pytest files under sdk-python/tests/integration/.
//
// Hard rules (set by project owner):
//
//   1. NO auto-skips, NO omissions, NO defensive shortcuts. Every YAML case
//      becomes a real, runnable `def test_*` function. Cases the SDK can't
//      yet satisfy emit code that calls a sensibly-named helper or sentinel —
//      runtime failure is the *desired* surfacing behavior, not a hidden gap.
//
//   2. Unmapped raise errors and missing input keys FAIL the generator
//      (rather than silently skipping the case at runtime).
//
//   3. The previous standalone Python generator
//      (scripts/generate_integration_tests_python.py) emitted three skip
//      patterns:
//        - `pytest.skip("requires API-injected prefab-api-key context …")`
//        - `pytest.skip("initialization_timeout tests require async or
//           subprocess")`
//        - banner-listed omissions for post.yaml / telemetry.yaml
//      ALL of these are removed. The replacement: emit a real test that
//      constructs a client / aggregator and asserts the YAML's expected
//      outcome. If the SDK can't replicate the condition, the assertion
//      fails — exactly the right signal.
//
// Opt-in qf2 suite (`--with=qf2`, tests/eval-qf2/secrets_qf2.yaml) emits
// tests/integration/test_secrets_qf2.py. Its one `requires: xwing` case
// renders as `if xwing_available(): ... else: ...`, importing
// `xwing_available() -> bool` from the SDK-owned
// sdk-python/tests/integration/qf2_runtime.py. That helper must call the
// SDK's own once-per-process capability probe (qf2 spec 9.4), never compare
// version numbers. qf2 test-key labels go through a `_qf2_test_keyset`
// helper (shared/qf2.ts).

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadYamlFile } from '../yaml-loader.js';
import { pythonTestFunctionName, uniqueSuffix } from '../shared/case-id.js';
import { mergeContexts } from '../shared/contexts.js';
import { lookupErrorClass } from '../shared/error-mapping.js';
import { caseKeysets, hasKeysets, rejectKeysets } from '../shared/qf1.js';
import { caseRequires, hasQf2Label } from '../shared/qf2.js';
import { QF2_CASES_DIR, QF2_CASES_FILE } from '../shared/qf2-fixtures.js';
import { detailsExpectation, isDetailsCase, type DetailsType } from '../shared/details.js';
import { repeatSpec, repeatValueType } from '../shared/repeat.js';
import {
  assertGetterAfterContinue,
  initFailureClient,
  initRaiseExpectation,
  isInitFailureCase,
  type InitFailureClient,
} from '../shared/init-failure.js';
import {
  isRedactedMatcher,
  messageExpectations,
  redactedRowKeys,
  REDACTED_SELECTED_VALUE_PATTERN,
} from '../shared/message-and-redaction.js';
import type { ContextTypes, NormalizedCase, YamlCase } from '../types.js';

interface SuiteEntry {
  yaml: string;
  out: string; // basename of generated file (e.g. "test_get.py")
  /** Repo-relative directory of the YAML when it is not tests/eval (opt-in suites). */
  dir?: string;
}

const SUITES: SuiteEntry[] = [
  { yaml: 'get.yaml', out: 'test_get.py' },
  { yaml: 'enabled.yaml', out: 'test_enabled.py' },
  { yaml: 'get_or_raise.yaml', out: 'test_get_or_raise.py' },
  { yaml: 'get_feature_flag.yaml', out: 'test_get_feature_flag.py' },
  { yaml: 'get_weighted_values.yaml', out: 'test_get_weighted_values.py' },
  { yaml: 'context_precedence.yaml', out: 'test_context_precedence.py' },
  { yaml: 'enabled_with_contexts.yaml', out: 'test_enabled_with_contexts.py' },
  { yaml: 'datadir_environment.yaml', out: 'test_datadir_environment.py' },
  { yaml: 'datadir_value_type.yaml', out: 'test_datadir_value_type.py' },
  { yaml: 'delivery_environment.yaml', out: 'test_delivery_environment.py' },
  { yaml: 'post.yaml', out: 'test_post.py' },
  { yaml: 'telemetry.yaml', out: 'test_telemetry.py' },
  { yaml: 'dev_overrides.yaml', out: 'test_dev_overrides.py' },
];

const GENERATOR_PATH = 'integration-test-data/generators/src/targets/python.ts';

class GeneratorError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'GeneratorError';
  }
}

// ---------------------------------------------------------------------------
// Python literal rendering
// ---------------------------------------------------------------------------

/** A pre-rendered Python expression, emitted verbatim by pyLiteral. */
class PyCode {
  constructor(readonly code: string) {}
}

/**
 * Python name of the YAML `selected_value: {redacted: true}` matcher. Its
 * class is emitted into the generated file (pyRedactedMatcherClass) when a
 * case references it. The generated comparison is `actual == expected`, so
 * dict.__eq__ returns NotImplemented for the matcher and Python falls back
 * to the matcher's reflected __eq__ against the wire selectedValue dict.
 */
const PY_REDACTED_MATCHER = 'RedactedSelectedValue';

/** Render a value as a Python literal expression (matches `repr()` shape). */
export function pyLiteral(value: unknown): string {
  if (value instanceof PyCode) return value.code;
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return formatPyNumber(value);
  if (typeof value === 'string') return pyStringLiteral(value);
  if (Array.isArray(value)) {
    return '[' + value.map(pyLiteral).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${pyStringLiteral(k)}: ${pyLiteral(v)}`,
    );
    return '{' + entries.join(', ') + '}';
  }
  return pyStringLiteral(String(value));
}

function formatPyNumber(n: number): string {
  if (Number.isNaN(n)) return "float('nan')";
  if (!Number.isFinite(n)) return n > 0 ? "float('inf')" : "float('-inf')";
  return n.toString();
}

/** Quote a string with single quotes, escaping the usual suspects (mirrors `repr`). */
export function pyStringLiteral(s: string): string {
  // Prefer single quotes unless the string contains one without a double
  // quote — match Python's repr heuristic so generated output reads naturally.
  const hasSingle = s.includes("'");
  const hasDouble = s.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";

  let out = quote;
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === quote) {
      out += '\\' + ch;
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < 0x20 || code === 0x7f) {
      out += '\\x' + code.toString(16).padStart(2, '0');
    } else if (code === 0xfeff) {
      // U+FEFF escaped: invisible in source, and Go rejects a raw BOM
      // after the start of a file (qf1 vector leading-bom-kept).
      out += '\\u' + code.toString(16);
    } else {
      out += ch;
    }
  }
  out += quote;
  return out;
}

// ---------------------------------------------------------------------------
// Per-suite rendering
// ---------------------------------------------------------------------------

interface RenderedCase {
  /** Full `def test_<suffix>(...):` block, top-level (no leading indent). */
  source: string;
  /** True iff this case takes `config_client` as a fixture argument. */
  usesFixture: boolean;
}

interface RenderResult {
  rendered: RenderedCase[];
  /** Whether at least one case in the suite uses the `config_client` fixture. */
  needsFixture: boolean;
  /** Whether at least one case raises — drives `import pytest` (always true today). */
  needsPytest: boolean;
  /** Set of exception class names referenced — drives `from quonfig.exceptions import …`. */
  exceptions: Set<string>;
}

function renderCases(yamlBasename: string, cases: NormalizedCase[]): RenderResult {
  const rendered: RenderedCase[] = [];
  const seen = new Map<string, number>();
  const exceptions = new Set<string>();
  let needsFixture = false;

  for (const nc of cases) {
    const kase = nc.raw;
    const rawName = (kase.name ?? '').toString();
    const baseSuffix = pythonTestFunctionName(rawName);
    const fnSuffix = uniqueSuffix(seen, baseSuffix);

    let result: { source: string; usesFixture: boolean };
    try {
      result = renderCase(yamlBasename, kase, fnSuffix, exceptions);
    } catch (e) {
      throw new GeneratorError(
        `[${yamlBasename}] case "${rawName}": ${(e as Error).message}`,
      );
    }
    if (result.usesFixture) needsFixture = true;
    rendered.push(result);
  }

  return { rendered, needsFixture, needsPytest: true, exceptions };
}

interface RenderedCaseInternal {
  source: string;
  usesFixture: boolean;
}

/**
 * Render a single `def test_<suffix>(...):` block. Returns the full block
 * including the `def` line and a trailing blank line (so cases are
 * separated by exactly one blank line when concatenated).
 */
function renderCase(
  yamlBasename: string,
  kase: YamlCase,
  fnSuffix: string,
  exceptions: Set<string>,
): RenderedCaseInternal {
  const fnName = `test_${fnSuffix}`;
  const rawName = (kase.name ?? '').toString();
  const header =
    `# ${rawName.replace(/\r?\n/g, ' ')}\n` /* keep one-line comment */;

  // message_contains / message_excludes: rejected on non-raise cases here, and
  // honoured only by renderFreshClientBody (every raise eval case routes there).
  // Any other body would silently drop them.
  const msg = messageExpectations(kase.expected);
  const hasMsg = msg.contains.length > 0 || msg.excludes.length > 0;
  const nonEvalSuites = [
    'datadir_environment.yaml',
    'datadir_value_type.yaml',
    'delivery_environment.yaml',
    'post.yaml',
    'telemetry.yaml',
  ];
  if (hasMsg && nonEvalSuites.includes(yamlBasename)) {
    throw new Error('message_contains/message_excludes are only supported on eval (get/get_or_raise) cases');
  }

  if (yamlBasename === 'datadir_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    const body = renderDatadirBody(kase, exceptions);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  if (yamlBasename === 'datadir_value_type.yaml') {
    rejectKeysets(kase, yamlBasename);
    const body = renderDatadirValueTypeBody(kase);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  if (yamlBasename === 'delivery_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    const body = renderDeliveryBody(kase);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  if (yamlBasename === 'post.yaml' || yamlBasename === 'telemetry.yaml') {
    const body = renderPostBody(kase);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  // raw_value_type is a datadir-only field — see datadir_value_type.yaml. A
  // server-mode case carrying it would silently lose the raw-Value assertion,
  // so fail the generator loudly instead.
  if (
    kase.expected &&
    Object.prototype.hasOwnProperty.call(kase.expected, 'raw_value_type')
  ) {
    throw new Error(
      `expected.raw_value_type is only valid in datadir_value_type.yaml, not ${yamlBasename}`,
    );
  }

  // Init-failure cases (qfg-9p4i.6): a network-mode client built by the
  // file-level _init_failure_client helper; see shared/init-failure.ts.
  if (isInitFailureCase(kase)) {
    rejectKeysets(kase, 'init-failure');
    const body = renderInitFailureBody(kase, exceptions);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  // Eval-style cases: pick fixture vs fresh-client based on whether the
  // YAML overrides client construction (env_vars, custom datadir, custom
  // environment, on_no_default override, or get_or_raise function).
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars ?? {};
  const func = (kase.function ?? 'get').toString();
  const isRaise = expected.status === 'raise';

  const needsFreshClient =
    Object.keys(envVars).length > 0 ||
    hasKeysets(kase) ||
    'datadir' in overrides ||
    'environment' in overrides ||
    'on_no_default' in overrides ||
    func === 'get_or_raise' ||
    isRaise;

  // repeat + values_seen (qfg-t9wo): evaluate N times on the shared
  // fixture client, assert the SET of values seen equals values_seen
  // exactly (order-free).
  const rspec = repeatSpec(kase);
  if (rspec) {
    if (needsFreshClient) {
      throw new Error('`repeat` / `values_seen` is only supported on fixture-client cases');
    }
    repeatValueType(kase, rspec);
    const key = (input.key ?? input.flag) as string | undefined;
    if (!key || key.toString().length === 0) {
      throw new Error('repeat case has no input.key/flag');
    }
    const getterCall = makeGetterCall(kase, key, mergeContexts(kase.contexts));
    let body = '';
    body += `    c = config_client\n`;
    body += `    seen = {${getterCall} for _ in range(${rspec.repeat})}\n`;
    body += `    assert seen == {${rspec.valuesSeen.map((v) => pyLiteral(v)).join(', ')}}, f"values seen over ${rspec.repeat} evaluations: {seen}"\n`;
    return {
      source: header + `def ${fnName}(config_client) -> None:\n${body}`,
      usesFixture: true,
    };
  }

  // requires: xwing (opt-in qf2 suite only, shared/qf2.ts): the body is
  // rendered twice and the SDK's own capability probe picks one at run time
  // (xwing_available() from the SDK-owned tests/integration/qf2_runtime.py).
  if (caseRequires(kase) !== undefined) {
    if (yamlBasename !== QF2_CASES_FILE) throw new Error(`requires: is only supported in ${QF2_CASES_FILE}`);
    if (!needsFreshClient) throw new Error('requires: xwing needs a fresh-client case (it declares keysets)');
    const { requires: _r, expected_without_xwing: alt, ...rest } = kase as YamlCase & {
      requires?: unknown;
      expected_without_xwing: YamlCase['expected'];
    };
    const indentBody = (b: string): string =>
      b
        .split('\n')
        .map((line) => (line.length > 0 ? '    ' + line : line))
        .join('\n');
    let body = `    if xwing_available():\n`;
    body += indentBody(renderFreshClientBody(rest as YamlCase, exceptions));
    body += `    else:\n`;
    body += indentBody(renderFreshClientBody({ ...rest, expected: alt } as YamlCase, exceptions));
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  if (needsFreshClient) {
    const body = renderFreshClientBody(kase, exceptions);
    return {
      source: header + `def ${fnName}() -> None:\n${body}`,
      usesFixture: false,
    };
  }

  const body = renderFixtureBody(kase, exceptions);
  return {
    source: header + `def ${fnName}(config_client) -> None:\n${body}`,
    usesFixture: true,
  };
}

// ---------------------------------------------------------------------------
// Eval-style body renderers
// ---------------------------------------------------------------------------

/**
 * Body for cases that can use the module-scoped `config_client` fixture —
 * the happy-path / non-raise cases with no env vars, no datadir/environment
 * overrides, no on_no_default override, and not get_or_raise. 4-space
 * indentation; trailing newline.
 */
function renderFixtureBody(kase: YamlCase, _exceptions: Set<string>): string {
  const expected = kase.expected ?? {};
  // Rejects message_contains/message_excludes on a non-raise case.
  messageExpectations(expected);
  const input = kase.input ?? {};
  const merged = mergeContexts(kase.contexts);

  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('case has no input.key/flag and no raise expectation');
  }

  const indent = '    ';
  const getterCall = makeGetterCall(kase, key, merged);

  let body = '';
  body += `${indent}c = config_client\n`;
  body += `${indent}result = ${getterCall}\n`;
  body += renderAssertion(indent, expected);
  return body;
}

/**
 * Body for cases that need a fresh `Quonfig(...)` client — env_vars,
 * custom datadir/environment, custom on_no_default, get_or_raise, or a
 * raise expectation. 4-space indentation; trailing newline.
 */
function renderFreshClientBody(kase: YamlCase, exceptions: Set<string>): string {
  const expected = kase.expected ?? {};
  // Rejects message_contains/message_excludes on a non-raise case.
  const msg = messageExpectations(expected);
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars ?? {};
  const merged = mergeContexts(kase.contexts);
  const func = (kase.function ?? 'get').toString();
  const isRaise = expected.status === 'raise';

  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('case has no input.key/flag and no raise expectation');
  }

  const clientArgs = buildClientArgs(kase);
  const getterCall = makeGetterCall(kase, key, merged);
  const env = envAssignments(kase);
  const hasEnv = env.length > 0;

  const indent = '    ';
  const inner = hasEnv ? '        ' : indent;
  let body = '';

  if (hasEnv) {
    body += envSetLines(indent, env);
    body += `${indent}try:\n`;
  }

  body += `${inner}c = Quonfig(${clientArgs})\n`;
  body += `${inner}c.init()\n`;

  if (isRaise) {
    const errKey = (expected.error ?? '').toString();
    if (errKey.length === 0) {
      throw new Error('raise case missing expected.error');
    }
    const errClass = lookupErrorClass('python', errKey);
    if (!errClass) {
      throw new Error(
        `no Python error mapping for expected.error="${errKey}". ` +
          `Add it to src/shared/error-mapping.ts (PYTHON_ERRORS).`,
      );
    }
    if (errClass.startsWith('Quonfig')) {
      exceptions.add(errClass);
    }
    if (msg.contains.length === 0 && msg.excludes.length === 0) {
      body += `${inner}with pytest.raises(${errClass}):\n`;
      body += `${inner}    ${getterCall}\n`;
    } else {
      // message_contains / message_excludes: inspect the raised message.
      body += `${inner}with pytest.raises(${errClass}) as excinfo:\n`;
      body += `${inner}    ${getterCall}\n`;
      body += `${inner}message = str(excinfo.value)\n`;
      for (const sub of msg.contains) body += `${inner}assert ${pyStringLiteral(sub)} in message\n`;
      for (const sub of msg.excludes) body += `${inner}assert ${pyStringLiteral(sub)} not in message\n`;
    }
  } else {
    body += `${inner}result = ${getterCall}\n`;
    body += renderAssertion(inner, expected);
  }

  if (hasEnv) body += envRestoreLines(indent);
  return body;
}

/**
 * The case's env as (name, Python expression) pairs: `env_vars` as string
 * literals, then each `keysets:` entry as a _qf1_test_keyset(...) call that
 * derives the test keys at run time (shared/qf1.ts). A keyset holding a qf2
 * test key (opt-in qf2 suite) uses _qf2_test_keyset, which derives labels of
 * both formats; qf1-only keysets are unchanged.
 */
function envAssignments(kase: YamlCase): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(kase.env_vars ?? {})) {
    out.push([k, pyStringLiteral(v === null || v === undefined ? '' : String(v))]);
  }
  for (const ks of caseKeysets(kase)) {
    const helper = hasQf2Label(ks.labels) ? '_qf2_test_keyset' : '_qf1_test_keyset';
    out.push([ks.name, `${helper}(${ks.labels.map(pyStringLiteral).join(', ')})`]);
  }
  return out;
}

function envSetLines(indent: string, env: Array<[string, string]>): string {
  let out = `${indent}env_backup: dict[str, str | None] = {}\n`;
  for (const [k, expr] of env) {
    out += `${indent}env_backup[${pyStringLiteral(k)}] = os.environ.get(${pyStringLiteral(k)})\n`;
    out += `${indent}os.environ[${pyStringLiteral(k)}] = ${expr}\n`;
  }
  return out;
}

function envRestoreLines(indent: string): string {
  let out = `${indent}finally:\n`;
  out += `${indent}    for k, v in env_backup.items():\n`;
  out += `${indent}        if v is None:\n`;
  out += `${indent}            os.environ.pop(k, None)\n`;
  out += `${indent}        else:\n`;
  out += `${indent}            os.environ[k] = v\n`;
  return out;
}

/** Build the `Quonfig(datadir=…, environment=…, …)` argument list. */
function buildClientArgs(kase: YamlCase): string {
  const overrides = kase.client_overrides ?? {};
  const func = (kase.function ?? 'get').toString();
  const expected = kase.expected ?? {};
  const isRaise = expected.status === 'raise';

  const parts: string[] = [];

  // datadir — either the default integration-tests dir or a YAML override
  // (currently only "integration-tests" is referenced, but support arbitrary
  // names so future YAML can flex). Init-failure cases never reach here.
  if (
    'datadir' in overrides &&
    typeof overrides.datadir === 'string' &&
    overrides.datadir !== 'integration-tests'
  ) {
    parts.push(
      `datadir=os.path.join(os.path.dirname(__file__), "../../../integration-test-data/data/${overrides.datadir}")`,
    );
  } else {
    parts.push(`datadir=DATADIR`);
  }

  if ('environment' in overrides) {
    parts.push(`environment=${pyStringLiteral(String(overrides.environment))}`);
  } else {
    parts.push(`environment="Production"`);
  }

  if ('on_no_default' in overrides) {
    parts.push(`on_no_default=${pyStringLiteral(onNoDefaultStr(overrides.on_no_default))}`);
  } else if (func === 'get_or_raise') {
    parts.push(`on_no_default="error"`);
  } else if (!isRaise) {
    parts.push(`on_init_failure="return_zero_value"`);
  }

  return parts.join(', ');
}

function initFailureArgs(ic: InitFailureClient): string {
  const mode = ic.onInitFailure === null ? 'None' : pyStringLiteral(ic.onInitFailure);
  const urls = `[${ic.apiUrls.map(pyStringLiteral).join(', ')}]`;
  const statuses = `[${(ic.apiStatuses ?? []).join(', ')}]`;
  const apiBody = ic.apiBody === null ? 'None' : pyStringLiteral(ic.apiBody);
  return `${mode}, ${urls}, ${statuses}, ${apiBody}, ${ic.initTimeoutMs}`;
}

/**
 * Init-failure case body. function: init asserts the init() raise: the
 * QuonfigInitError family (B.4; checked by MRO name so the module still
 * imports on an SDK that predates the class), split on
 * QuonfigInitTimeoutError. A getter case runs on a continue client.
 */
/** YAML type -> sdk-python public typed details getter (no default parameter). */
const PY_DETAILS_GETTERS: Record<DetailsType, string> = {
  STRING: 'get_string_details',
  INT: 'get_int_details',
  DOUBLE: 'get_float_details',
  BOOLEAN: 'get_bool_details',
  STRING_LIST: 'get_string_list_details',
  JSON: 'get_json_details',
};

function renderInitFailureBody(kase: YamlCase, exceptions: Set<string>): string {
  const ic = initFailureClient(kase);
  const fn = (kase.function ?? 'get').toString();
  const i = '    ';
  let body = '';
  body += `${i}c, err, elapsed_ms, close = _init_failure_client(${initFailureArgs(ic)})\n`;
  body += `${i}try:\n`;
  const j = i + '    ';
  if (fn === 'init') {
    const want = initRaiseExpectation(kase);
    if (kase.input && Object.keys(kase.input).length > 0) throw new Error('function: init cases take no input');
    exceptions.add('QuonfigInitTimeoutError');
    body += `${j}assert err is not None, "init() must raise (on_init_failure ${ic.onInitFailure ?? 'default = fail'})"\n`;
    body += `${j}assert "QuonfigInitError" in [k.__name__ for k in type(err).__mro__], repr(err)\n`;
    if (want.error === 'initialization_timeout') {
      body += `${j}assert isinstance(err, QuonfigInitTimeoutError), repr(err)\n`;
    } else {
      body += `${j}assert not isinstance(err, QuonfigInitTimeoutError), "reason ${want.reason}, not the init timeout"\n`;
    }
    body += `${j}assert getattr(err, "reason", None) == ${pyStringLiteral(want.reason)}, f"reason {getattr(err, 'reason', None)!r}"\n`;
    if (want.raisesWithinMs !== null) {
      body += `${j}assert elapsed_ms < ${want.raisesWithinMs}, f"init() raised after {elapsed_ms:.0f}ms"\n`;
    }
    if (want.messageExcludes.length > 0) {
      // The message and every exception down __cause__/__context__ (Decision 9).
      body += `${j}chain: "list[BaseException]" = []\n`;
      body += `${j}e: "BaseException | None" = err\n`;
      body += `${j}while e is not None and e not in chain:\n`;
      body += `${j}    chain.append(e)\n`;
      body += `${j}    e = e.__cause__ or e.__context__\n`;
      body += `${j}for link in chain:\n`;
      for (const sub of want.messageExcludes) {
        body += `${j}    assert ${pyStringLiteral(sub)} not in str(link), repr(link)\n`;
      }
    }
  } else if (isDetailsCase(kase)) {
    // get_details (qfg-8seuf.29.17, shared/details.ts): the public typed
    // details getter on the client init() returned.
    assertGetterAfterContinue(ic);
    const d = detailsExpectation(kase);
    body += `${j}assert err is None, f"on_init_failure continue: init() must return, raised {err!r}"\n`;
    body += `${j}details = c.${PY_DETAILS_GETTERS[d.type]}(${pyStringLiteral(d.key)})\n`;
    body += `${j}assert details.reason == ${pyStringLiteral(d.reason)}, details\n`;
    body += `${j}assert details.error_code == ${pyStringLiteral(d.errorCode)}, details\n`;
    body += `${j}assert details.value is None, details\n`;
  } else {
    assertGetterAfterContinue(ic);
    if (Object.keys(kase.env_vars ?? {}).length > 0) throw new Error('env_vars on an init-failure case is unsupported');
    const expected = kase.expected ?? {};
    const msg = messageExpectations(expected);
    const input = kase.input ?? {};
    const key = (input.key ?? input.flag) as string | undefined;
    if (!key) throw new Error('case has no input.key/flag');
    const getterCall = makeGetterCall(kase, key, mergeContexts(kase.contexts));
    body += `${j}assert err is None, f"on_init_failure continue: init() must return, raised {err!r}"\n`;
    if (expected.status === 'raise') {
      const errKey = (expected.error ?? '').toString();
      const errClass = lookupErrorClass('python', errKey);
      if (!errClass) throw new Error(`no Python error mapping for expected.error="${errKey}"`);
      if (errClass.startsWith('Quonfig')) exceptions.add(errClass);
      const hasMsg = msg.contains.length > 0 || msg.excludes.length > 0;
      body += `${j}with pytest.raises(${errClass})${hasMsg ? ' as excinfo' : ''}:\n`;
      body += `${j}    ${getterCall}\n`;
      if (hasMsg) {
        body += `${j}message = str(excinfo.value)\n`;
        for (const sub of msg.contains) body += `${j}assert ${pyStringLiteral(sub)} in message\n`;
        for (const sub of msg.excludes) body += `${j}assert ${pyStringLiteral(sub)} not in message\n`;
      }
    } else {
      body += `${j}result = ${getterCall}\n`;
      body += renderAssertion(j, expected);
    }
  }
  body += `${i}finally:\n`;
  body += `${i}    close()\n`;
  return body;
}

// Self-contained: the public Quonfig kwargs from the init-failure spec (B.1:
// on_init_failure, init_timeout_ms, api_urls). on_init_failure None = not
// passed (the SDK default). api_statuses non-empty = one local server per
// entry answering every request with that status (and api_body, if set),
// used as the legs in order; a 0 entry is the verbatim leg api_urls[i]. init() is the init call; its exception is caught
// and returned with the client.
const PY_INIT_FAILURE_HELPER = `def _init_failure_client(
    on_init_failure: "str | None",
    api_urls: "list[str]",
    api_statuses: "list[int]",
    api_body: "str | None",
    init_timeout_ms: int,
) -> "tuple[Quonfig, BaseException | None, float, Callable[[], None]]":
    servers: "list[ThreadingHTTPServer]" = []
    if api_statuses:
        payload = (api_body or "").encode("utf-8")

        def _status_handler(status: int) -> "type[BaseHTTPRequestHandler]":
            class _StatusHandler(BaseHTTPRequestHandler):
                def do_GET(self) -> None:  # noqa: N802
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            return _StatusHandler

        fixed_urls = api_urls
        api_urls = []
        for i, status in enumerate(api_statuses):
            if status == 0:
                api_urls.append(fixed_urls[i])
                continue
            server = ThreadingHTTPServer(("127.0.0.1", 0), _status_handler(status))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            servers.append(server)
            api_urls.append(f"http://127.0.0.1:{server.server_address[1]}")
    kwargs: "dict[str, Any]" = {
        "sdk_key": "itd-init-failure",
        "api_urls": api_urls,
        "init_timeout_ms": init_timeout_ms,
        "enable_sse": False,
        "fallback_poll_enabled": False,
        "collect_evaluation_summaries": False,
        "context_upload_mode": "none",
        "on_no_default": "error",
    }
    if on_init_failure is not None:
        kwargs["on_init_failure"] = on_init_failure
    client = Quonfig(**kwargs)
    start = time.monotonic()
    err: "BaseException | None" = None
    try:
        client.init()
    except Exception as e:  # noqa: BLE001 - the case asserts the class
        err = e
    elapsed_ms = (time.monotonic() - start) * 1000

    def close() -> None:
        client.close()
        for s in servers:
            s.shutdown()

    return client, err, elapsed_ms, close


`;

/**
 * Map the cross-SDK `on_no_default` integer to the Python SDK string
 * argument. Mirrors the old generator's mapping. 2 historically meant
 * "strict" but the cross-SDK suite still expects None on missing keys, so
 * we use "warn" — flipping to "error" would break unrelated cases.
 */
function onNoDefaultStr(val: unknown): string {
  if (val === 0) return 'ignore';
  if (val === 1) return 'warn';
  if (val === 2) return 'warn';
  return 'warn';
}

/**
 * Build the getter-call expression: `c.get_string(key, default=…, contexts=…)`,
 * `c.is_feature_enabled(flag, contexts=…)`, etc.
 */
function makeGetterCall(kase: YamlCase, key: string, merged: ContextTypes): string {
  const input = kase.input ?? {};
  const func = (kase.function ?? 'get').toString();
  const yamlType = (kase.type ?? 'STRING').toString().toUpperCase();
  const hasDefault = Object.prototype.hasOwnProperty.call(input, 'default');
  const def = (input as { default?: unknown }).default;

  // Any other function (get_details, init, ...) has its own renderer; never
  // let it fall back to a plain getter here (that would make it vacuous).
  if (!['get', 'get_or_raise', 'get_feature_flag', 'enabled'].includes(func)) {
    throw new Error(`no python getter call for function: ${func}`);
  }

  const ctxLit = renderContextsLiteral(merged);
  const keyLit = pyStringLiteral(key);

  if (func === 'enabled') {
    if (ctxLit !== '{}') {
      return `c.is_feature_enabled(${keyLit}, contexts=${ctxLit})`;
    }
    return `c.is_feature_enabled(${keyLit})`;
  }

  const methodMap: Record<string, string> = {
    STRING: 'get_string',
    INT: 'get_int',
    DOUBLE: 'get_float',
    BOOLEAN: 'get_bool',
    STRING_LIST: 'get_string_list',
    JSON: 'get_json',
    DURATION: 'get_duration',
    LOG_LEVEL: 'get_string',
  };
  const method = methodMap[yamlType] ?? 'get_string';

  const kwargs: string[] = [];
  if (hasDefault) {
    // YAML duration defaults are milliseconds; get_duration takes seconds.
    const pyDef = yamlType === 'DURATION' && typeof def === 'number' ? def / 1000 : def;
    kwargs.push(`default=${pyLiteral(pyDef)}`);
  }
  if (ctxLit !== '{}') kwargs.push(`contexts=${ctxLit}`);

  if (kwargs.length === 0) {
    return `c.${method}(${keyLit})`;
  }
  return `c.${method}(${keyLit}, ${kwargs.join(', ')})`;
}

/** Render a merged-context map as a Python dict literal, or `{}` if empty. */
function renderContextsLiteral(merged: ContextTypes): string {
  if (Object.keys(merged).length === 0) return '{}';
  return pyLiteral(merged);
}

/**
 * Render the assertion line(s) for a happy-path expectation. Handles
 * `expected.millis` (duration), array/dict equality, bool identity,
 * float tolerance, and the catch-all equality check.
 */
function renderAssertion(indent: string, expected: { value?: unknown; millis?: number; [k: string]: unknown }): string {
  if (Object.prototype.hasOwnProperty.call(expected, 'millis')) {
    // Exact, no tolerance (plan decision 2). get_duration returns float
    // seconds; a correct SDK returns exactly millis / 1000 (int / int true
    // division is correctly rounded, and distinct whole-ms values in range
    // map to distinct floats), so == catches any off-by-one-ms rounding.
    const millis = expected.millis as number;
    if (!Number.isInteger(millis)) {
      throw new Error(`expected.millis must be an integer, got ${millis}`);
    }
    return `${indent}assert result == ${millis} / 1000, f"Expected exactly ${millis}ms (${millis} / 1000 s), got {result!r}s"\n`;
  }
  if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
    throw new Error('case has no expected.value or expected.millis');
  }
  const v = expected.value;
  if (v === null || v === undefined) {
    return `${indent}assert result is None\n`;
  }
  if (Array.isArray(v) || (typeof v === 'object' && v !== null)) {
    return `${indent}assert result == ${pyLiteral(v)}\n`;
  }
  if (typeof v === 'boolean') {
    return `${indent}assert result is ${pyLiteral(v)}\n`;
  }
  if (typeof v === 'number' && !Number.isInteger(v)) {
    return `${indent}assert abs(result - ${pyLiteral(v)}) < 1e-9\n`;
  }
  return `${indent}assert result == ${pyLiteral(v)}\n`;
}

// ---------------------------------------------------------------------------
// datadir_environment.yaml renderer
// ---------------------------------------------------------------------------

function renderDatadirBody(kase: YamlCase, exceptions: Set<string>): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars ?? {};
  const func = (kase.function ?? 'get').toString();
  const isRaise = expected.status === 'raise';

  const indent = '    ';
  const hasEnv = Object.keys(envVars).length > 0;
  const inner = hasEnv ? '        ' : indent;

  const opts: string[] = [];
  if ('datadir' in overrides) {
    opts.push('datadir=DATADIR');
  }
  if ('environment' in overrides) {
    opts.push(`environment=${pyStringLiteral(String(overrides.environment))}`);
  }
  const optsRendered = opts.join(', ');

  let body = '';
  if (hasEnv) {
    body += `${indent}env_backup: dict[str, str | None] = {}\n`;
    for (const [k, v] of Object.entries(envVars)) {
      const sval = v === null || v === undefined ? '' : String(v);
      body += `${indent}env_backup[${pyStringLiteral(k)}] = os.environ.get(${pyStringLiteral(k)})\n`;
      body += `${indent}os.environ[${pyStringLiteral(k)}] = ${pyStringLiteral(sval)}\n`;
    }
    body += `${indent}try:\n`;
  }

  if (func === 'init' && isRaise) {
    const errKey = (expected.error ?? '').toString();
    if (errKey.length === 0) {
      throw new Error('init raise case missing expected.error');
    }
    const errClass = lookupErrorClass('python', errKey);
    if (!errClass) {
      throw new Error(
        `no Python error mapping for expected.error="${errKey}" in datadir init case.`,
      );
    }
    if (errClass.startsWith('Quonfig')) {
      exceptions.add(errClass);
    }
    body += `${inner}c = Quonfig(${optsRendered})\n`;
    body += `${inner}with pytest.raises(${errClass}):\n`;
    body += `${inner}    c.init()\n`;
  } else {
    const key = (input.key ?? input.flag) as string | undefined;
    if (!key || key.toString().length === 0) {
      throw new Error('datadir get-case has no input.key/flag');
    }
    if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
      throw new Error('datadir get-case has no expected.value');
    }
    const yamlType = (kase.type ?? 'STRING').toString().toUpperCase();
    const methodMap: Record<string, string> = {
      STRING: 'get_string',
      INT: 'get_int',
      DOUBLE: 'get_float',
      BOOLEAN: 'get_bool',
      STRING_LIST: 'get_string_list',
      JSON: 'get_json',
      DURATION: 'get_duration',
    };
    const method = methodMap[yamlType] ?? 'get_string';

    body += `${inner}c = Quonfig(${optsRendered})\n`;
    body += `${inner}c.init()\n`;
    body += `${inner}result = c.${method}(${pyStringLiteral(key)})\n`;
    body += renderAssertion(inner, expected);
  }

  if (hasEnv) {
    body += `${indent}finally:\n`;
    body += `${indent}    for k, v in env_backup.items():\n`;
    body += `${indent}        if v is None:\n`;
    body += `${indent}            os.environ.pop(k, None)\n`;
    body += `${indent}        else:\n`;
    body += `${indent}            os.environ[k] = v\n`;
  }
  return body;
}

// ---------------------------------------------------------------------------
// datadir_value_type.yaml renderer
// ---------------------------------------------------------------------------

/**
 * Render a datadir_value_type.yaml case body. Constructs a datadir-mode
 * Quonfig client, asserts the public typed getter's coerced value, and — when
 * `expected.raw_value_type == "number"` — ALSO asserts the LOADED envelope's
 * raw Value is a real number, not a string.
 *
 * NOTE: this references `c.raw_config(key)`, a PUBLIC accessor that does not
 * exist in sdk-python yet — it is added under the same bead (qfg-bwwj, Work
 * item B2), mirroring sdk-node's existing `rawConfig`. Until that accessor
 * lands the generated test raises AttributeError, which is the desired
 * fail-loud surface. `raw_config(key)` returns a ConfigResponse dataclass;
 * the raw Value for a simple single-rule ALWAYS_TRUE config lives at
 * `.default.rules[0].value.value`.
 */
function renderDatadirValueTypeBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};

  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('datadir_value_type case has no input.key/flag');
  }
  if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
    throw new Error('datadir_value_type case has no expected.value');
  }
  const rawType = expected.raw_value_type;
  if (rawType !== undefined && rawType !== 'number') {
    throw new Error(
      `datadir_value_type case has unsupported expected.raw_value_type=${JSON.stringify(rawType)} (only "number" is supported)`,
    );
  }

  const opts: string[] = [];
  if ('datadir' in overrides) {
    opts.push('datadir=DATADIR');
  }
  if ('environment' in overrides) {
    opts.push(`environment=${pyStringLiteral(String(overrides.environment))}`);
  }
  const optsRendered = opts.join(', ');

  const yamlType = (kase.type ?? 'STRING').toString().toUpperCase();
  const methodMap: Record<string, string> = {
    INT: 'get_int',
    DOUBLE: 'get_float',
  };
  const method = methodMap[yamlType];
  if (!method) {
    throw new Error(`datadir_value_type case has unsupported type: ${yamlType}`);
  }

  const keyLit = pyStringLiteral(key);
  const indent = '    ';

  let body = '';
  body += `${indent}c = Quonfig(${optsRendered})\n`;
  body += `${indent}c.init()\n`;
  body += `${indent}result = c.${method}(${keyLit})\n`;
  body += renderAssertion(indent, expected);
  if (rawType === 'number') {
    // Inspect the LOADED envelope's raw Value, before unwrap. raw_config is
    // the public accessor added under qfg-bwwj (does not exist yet).
    body += `${indent}# raw_config(...) is added under qfg-bwwj; until then this raises AttributeError.\n`;
    body += `${indent}raw = c.raw_config(${keyLit})\n`;
    body += `${indent}assert raw is not None, ${pyStringLiteral(`raw_config(${key}) should be loaded`)}\n`;
    body += `${indent}raw_value = raw.default.rules[0].value.value\n`;
    body += `${indent}assert isinstance(raw_value, (int, float)) and not isinstance(\n`;
    body += `${indent}    raw_value, bool\n`;
    body += `${indent}), (\n`;
    body += `${indent}    ${pyStringLiteral(`datadir loader must coerce ${key} to a number, `)}\n`;
    body += `${indent}    f"got {type(raw_value).__name__} ({raw_value!r})"\n`;
    body += `${indent})\n`;
  }
  return body;
}

// ---------------------------------------------------------------------------
// post.yaml / telemetry.yaml renderer
// ---------------------------------------------------------------------------

/**
 * Render a post.yaml / telemetry.yaml case body using the uniform
 * three-call aggregator helper API:
 *
 *   agg = build_aggregator(kind, overrides)
 *   feed_aggregator(agg, kind, data, contexts=…)
 *   assert aggregator_post(agg, kind, endpoint=…) == expected_data
 *
 * None of those helpers exist in `sdk-python/tests/integration/aggregator_helpers`
 * today. That's fine — at runtime the import (or the call) raises, which
 * is the *desired* surfacing behavior. Hiding the case via a generator-side
 * omission is strictly worse.
 */
/**
 * Render a delivery_environment.yaml case body. Cross-SDK DELIVERY-WIRE-SHAPE
 * gate (qfg-xpln): stands up a real threaded http.server returning the literal
 * `envelope` JSON on `/api/v2/configs`, builds a real `Quonfig(...)` in SDK-key
 * mode (NO environment pin unless client_overrides.environment is set), calls
 * init() (which fetches + installs the wire envelope), and asserts the
 * resolved boolean. Exercises the wire parse + meta.environment selection path
 * the datadir tests never touch.
 */
function renderDeliveryBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envelope = kase.envelope;
  const indent = '    ';

  if (!envelope || typeof envelope !== 'object') {
    throw new Error('delivery case has no `envelope` wire shape');
  }
  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('delivery case has no input.key/flag');
  }
  if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
    throw new Error('delivery case has no expected.value');
  }
  const expVal = expected.value;
  if (typeof expVal !== 'boolean') {
    throw new Error(`delivery case currently only handles boolean expected.value, got ${typeof expVal}`);
  }
  if (!('sdk_key' in overrides)) {
    throw new Error('delivery case must set client_overrides.sdk_key (SDK-key mode)');
  }

  const envelopeJson = JSON.stringify(envelope);
  const sdkKey = String(overrides.sdk_key);
  const expPy = expVal === true ? 'True' : 'False';

  const kwargs: string[] = [
    `sdk_key=${pyStringLiteral(sdkKey)}`,
    `api_urls=[f"http://127.0.0.1:{port}"]`,
    `fallback_poll_enabled=False`,
    `collect_evaluation_summaries=False`,
    `context_upload_mode="none"`,
    `init_timeout_ms=5000`,
    `on_init_failure="raise"`,
  ];
  if ('environment' in overrides) {
    kwargs.push(`environment=${pyStringLiteral(String(overrides.environment))}`);
  }

  let body = '';
  body += `${indent}envelope_json = ${pyStringLiteral(envelopeJson)}\n`;
  body += `${indent}server, port = start_delivery_server(envelope_json)\n`;
  body += `${indent}try:\n`;
  body += `${indent}    client = Quonfig(\n`;
  for (const kw of kwargs) {
    body += `${indent}        ${kw},\n`;
  }
  body += `${indent}    )\n`;
  body += `${indent}    try:\n`;
  body += `${indent}        client.init()\n`;
  body += `${indent}        assert client.get_bool(${pyStringLiteral(key)}, default=None) is ${expPy}, (\n`;
  body += `${indent}            "delivery-wire env override: expected ${expPy} for ${key}"\n`;
  body += `${indent}        )\n`;
  body += `${indent}    finally:\n`;
  body += `${indent}        client.close()\n`;
  body += `${indent}finally:\n`;
  body += `${indent}    server.shutdown()\n`;
  return body;
}

function renderPostBody(kase: YamlCase): string {
  const aggregator = (kase.aggregator ?? '').toString();
  if (aggregator.length === 0) {
    throw new Error('post/telemetry case missing aggregator');
  }
  const endpoint = (kase.endpoint ?? '').toString();
  if (endpoint.length === 0) {
    throw new Error('post/telemetry case missing endpoint');
  }

  const data = Object.prototype.hasOwnProperty.call(kase, 'data') ? kase.data : null;
  let expectedData = Object.prototype.hasOwnProperty.call(kase, 'expected_data')
    ? kase.expected_data
    : null;
  // selected_value {redacted: true} rows match {"string": "*****<5 hex>"}
  // (redaction shape only; the hash input is not pinned): swap the marker for
  // the generated file's matcher, compare the rest of the row exactly.
  if (redactedRowKeys(expectedData).length > 0) {
    if (aggregator !== 'evaluation_summary') {
      throw new Error('selected_value {redacted: true} is only valid for evaluation_summary');
    }
    expectedData = (expectedData as Array<Record<string, unknown>>).map((row) =>
      isRedactedMatcher(row.selected_value)
        ? { ...row, selected_value: new PyCode(`${PY_REDACTED_MATCHER}()`) }
        : row,
    );
  }
  const overrides = kase.client_overrides ?? {};
  const merged = mergeContexts(kase.contexts);

  const aggLit = pyStringLiteral(aggregator);
  const overridesLit = pyLiteral(overrides);
  const dataLit = pyLiteral(data);
  const expectedLit = pyLiteral(expectedData);
  const endpointLit = pyStringLiteral(endpoint);
  const ctxLit = renderContextsLiteral(merged);

  if (kase.env_vars) throw new Error('env_vars on a post/telemetry case is not supported');
  // keysets: the secret must decrypt for its evaluation to be counted.
  const env = envAssignments(kase);
  const outer = '    ';
  const indent = env.length > 0 ? '        ' : outer;
  let body = '';
  if (env.length > 0) body += envSetLines(outer, env) + `${outer}try:\n`;
  body += `${indent}agg = build_aggregator(${aggLit}, ${overridesLit})\n`;
  body += `${indent}feed_aggregator(agg, ${aggLit}, ${dataLit}, contexts=${ctxLit})\n`;
  // E711: use `is None` rather than `== None` when the right-hand side is the
  // None literal (happens when the YAML's expected_data is null/missing).
  const cmp = expectedLit === 'None' ? 'is' : '==';
  body += `${indent}assert aggregator_post(agg, ${aggLit}, endpoint=${endpointLit}) ${cmp} ${expectedLit}\n`;
  if (env.length > 0) body += envRestoreLines(outer);
  return body;
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

function renderFile(suite: SuiteEntry, result: RenderResult): string {
  const isDatadir =
    suite.yaml === 'datadir_environment.yaml' ||
    suite.yaml === 'datadir_value_type.yaml';
  const isDelivery = suite.yaml === 'delivery_environment.yaml';
  const isPost = suite.yaml === 'post.yaml' || suite.yaml === 'telemetry.yaml';

  let out = '';
  out += `# AUTO-GENERATED from integration-test-data/${suite.dir ?? 'tests/eval'}/${suite.yaml}. DO NOT EDIT.\n`;
  out += `# Regenerate with:\n`;
  out += `#   cd integration-test-data/generators && npm run generate -- --target=python${suite.dir ? ' --with=qf2' : ''}\n`;
  out += `# Source: ${GENERATOR_PATH}\n`;
  out += `\n`;
  out += `from __future__ import annotations\n\n`;

  if (isDelivery) {
    // Self-contained: a threaded HTTP server returning the literal wire
    // envelope on /api/v2/configs (the shape api-delivery emits in SDK-key
    // mode). No DATADIR, no fixture — each case builds its own client.
    out += `import threading\n`;
    out += `from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n\n`;
    out += `from quonfig import Quonfig\n\n\n`;
    out += `def start_delivery_server(\n`;
    out += `    envelope_json: str,\n`;
    out += `) -> "tuple[ThreadingHTTPServer, int]":\n`;
    out += `    body = envelope_json.encode("utf-8")\n\n`;
    out += `    class Handler(BaseHTTPRequestHandler):\n`;
    out += `        def do_GET(self) -> None:  # noqa: N802\n`;
    out += `            if self.path.startswith("/api/v2/configs"):\n`;
    out += `                self.send_response(200)\n`;
    out += `                self.send_header("Content-Type", "application/json")\n`;
    out += `                self.send_header("ETag", '"v1"')\n`;
    out += `                self.send_header("Content-Length", str(len(body)))\n`;
    out += `                self.end_headers()\n`;
    out += `                self.wfile.write(body)\n`;
    out += `            else:\n`;
    out += `                self.send_response(404)\n`;
    out += `                self.end_headers()\n\n`;
    out += `        def log_message(self, *args: object) -> None:  # silence test logs\n`;
    out += `            pass\n\n`;
    out += `    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)\n`;
    out += `    port = server.server_address[1]\n`;
    out += `    thread = threading.Thread(target=server.serve_forever, daemon=True)\n`;
    out += `    thread.start()\n`;
    out += `    return server, port\n\n\n`;
    result.rendered.forEach((r, i) => {
      out += r.source;
      if (i < result.rendered.length - 1) out += '\n\n';
    });
    if (!out.endsWith('\n')) out += '\n';
    return out;
  }

  // Eval/datadir suites use os (os.environ, os.path.join via the DATADIR
  // constant). pytest (pytest.raises, @pytest.fixture) is only used by suites
  // that actually raise or define a fixture — datadir_value_type does
  // neither, so emit `import pytest` only when something references it, to
  // keep ruff (F401) happy without a post-format pass.
  const usesPytest = result.rendered.some((r) => /\bpytest\b/.test(r.source));
  const usesInitFailure = result.rendered.some((r) => r.source.includes('_init_failure_client('));
  const usesQf1Keysets = result.rendered.some((r) => r.source.includes('_qf1_test_keyset('));
  const usesQf2Keysets = result.rendered.some((r) => r.source.includes('_qf2_test_keyset('));
  const usesXwingProbe = result.rendered.some((r) => r.source.includes('xwing_available()'));
  const qf1Imports = usesQf1Keysets || usesQf2Keysets ? `import base64\nimport hashlib\n` : '';
  if (!isPost) {
    if (usesInitFailure) {
      out += `${qf1Imports}import os\nimport threading\nimport time\nfrom http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\nfrom typing import Any, Callable\n\n`;
    } else {
      out += `${qf1Imports}import os\n\n`;
    }
    if (usesPytest || result.needsFixture) {
      out += `import pytest\n\n`;
    }
  }

  if (isPost) {
    // Aggregator helpers — these don't exist yet. Importing them will fail
    // at module-load time once that module doesn't exist. Either failure
    // surfaces the gap correctly.
    if (usesQf1Keysets) out += `${qf1Imports}import os\n`;
    if (result.rendered.some((r) => r.source.includes(`${PY_REDACTED_MATCHER}()`))) {
      out += `import re\n\n`;
      out += `from .aggregator_helpers import aggregator_post, build_aggregator, feed_aggregator\n\n\n`;
      out += pyRedactedMatcherClass();
    } else {
      if (usesQf1Keysets) out += `\n`;
      out += `from .aggregator_helpers import aggregator_post, build_aggregator, feed_aggregator\n\n\n`;
    }
  } else {
    out += `from quonfig import Quonfig\n`;
    if (result.exceptions.size > 0) {
      const sortedExc = Array.from(result.exceptions).sort();
      out += `from quonfig.exceptions import (\n`;
      for (const exc of sortedExc) {
        out += `    ${exc},\n`;
      }
      out += `)\n`;
    }
    // The SDK-owned capability probe (qf2 spec 9.4): tests/integration/qf2_runtime.py
    // exports xwing_available() -> bool, which calls the SDK's own
    // once-per-process probe. It must not compare version numbers.
    if (usesXwingProbe) out += `\nfrom .qf2_runtime import xwing_available\n`;
    out += `\n`;
    out += `DATADIR = os.path.join(\n`;
    out += `    os.path.dirname(__file__),\n`;
    out += `    "../../../integration-test-data/data/integration-tests",\n`;
    out += `)\n\n`;
    if (usesInitFailure) out += `\n` + PY_INIT_FAILURE_HELPER;
  }

  if (usesQf1Keysets) out += PY_QF1_TEST_KEYSET_HELPER;
  if (usesQf2Keysets) out += PY_QF2_TEST_KEYSET_HELPER;

  if (result.needsFixture && !isPost && !isDatadir) {
    out += `@pytest.fixture(scope="module")\n`;
    out += `def config_client():\n`;
    out += `    os.environ.setdefault("IS_A_NUMBER", "1234")\n`;
    out += `    os.environ.setdefault("NOT_A_NUMBER", "not_a_number")\n`;
    out += `    os.environ.pop("MISSING_ENV_VAR", None)\n`;
    out += `    c = Quonfig(\n`;
    out += `        datadir=DATADIR,\n`;
    out += `        environment="Production",\n`;
    out += `        on_init_failure="return_zero_value",\n`;
    out += `    )\n`;
    out += `    c.init()\n`;
    out += `    return c\n\n\n`;
  }

  result.rendered.forEach((r, i) => {
    out += r.source;
    if (i < result.rendered.length - 1) {
      out += '\n\n';
    }
  });
  if (!out.endsWith('\n')) out += '\n';
  return out;
}

// qf1 test keys (shared/qf1.ts): the value of a QUONFIG_KEYSET* env var
// holding the test keys with these labels. A private entry is "qf1-priv-" +
// base64url-no-pad(SHA-256("qf1 test vector private key: " + label)), as
// tests/secrets/qf1-vectors.json derives it, so no key material is written
// into the generated tests.
const PY_QF1_TEST_KEYSET_HELPER = `def _qf1_test_keyset(*labels: str) -> str:
    entries = []
    for label in labels:
        digest = hashlib.sha256(("qf1 test vector private key: " + label).encode("utf-8")).digest()
        entries.append("qf1-priv-" + base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii"))
    return ",".join(entries)


`;

// qf2 test keys (shared/qf2.ts): as _qf1_test_keyset, but a label starting
// "qf2:" names a qf2 test key, whose private entry is "qf2-priv-" +
// base64url-no-pad(SHA-256("quonfig qf2 test vector: key " + label + " #0")),
// exactly as tests/secrets/qf2-vectors.json derives it. Other labels are qf1
// test keys.
const PY_QF2_TEST_KEYSET_HELPER = `def _qf2_test_keyset(*labels: str) -> str:
    entries = []
    for label in labels:
        if label.startswith("qf2:"):
            seed = ("quonfig qf2 test vector: key " + label[4:] + " #0").encode("utf-8")
            prefix = "qf2-priv-"
        else:
            seed = ("qf1 test vector private key: " + label).encode("utf-8")
            prefix = "qf1-priv-"
        digest = hashlib.sha256(seed).digest()
        entries.append(prefix + base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii"))
    return ",".join(entries)


`;

/**
 * File-level matcher emitted when a case uses selected_value {redacted: true}:
 * equal to a selectedValue of exactly {"string": "*****<5 hex>"} and nothing
 * else (the redaction shape; the hash input is not pinned).
 */
function pyRedactedMatcherClass(): string {
  return (
    `class ${PY_REDACTED_MATCHER}:\n` +
    `    """Matches a selectedValue of exactly {"string": "*****<5 hex>"}.\n\n` +
    `    The redaction shape, without pinning the hash input (YAML\n` +
    `    \`selected_value: {redacted: true}\`).\n` +
    `    """\n\n` +
    `    PATTERN = re.compile(r"${REDACTED_SELECTED_VALUE_PATTERN}")\n\n` +
    `    def __eq__(self, other: object) -> bool:\n` +
    `        if not isinstance(other, dict) or list(other) != ["string"]:\n` +
    `            return False\n` +
    `        value = other["string"]\n` +
    `        return isinstance(value, str) and self.PATTERN.fullmatch(value) is not None\n\n` +
    `    __hash__ = None  # type: ignore[assignment]\n\n` +
    `    def __repr__(self) -> str:\n` +
    `        return f"{{'string': <matches {self.PATTERN.pattern}>}}"\n\n\n`
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface PythonRunResult {
  written: { path: string; cases: number }[];
}

export interface PythonRunOptions {
  /** Also emit the opt-in qf2 suite (--with=qf2). */
  qf2?: boolean;
}

/**
 * The opt-in qf2 suite (tests/eval-qf2/secrets_qf2.yaml, bead qfg-71so0.2),
 * emitted only with --with=qf2. Its `requires: xwing` cases import
 * xwing_available() from tests/integration/qf2_runtime.py, which sdk-python
 * provides (its own capability probe, qf2 spec 9.4).
 */
const QF2_SUITE: SuiteEntry = {
  yaml: QF2_CASES_FILE,
  dir: QF2_CASES_DIR,
  out: 'test_secrets_qf2.py',
};

/**
 * Entry point used by src/index.ts.
 *
 * @param dataRoot integration-test-data/tests/eval (absolute)
 * @param outDir   sdk-python/tests/integration     (absolute)
 */
export function runPythonTarget(
  dataRoot: string,
  outDir: string,
  opts: PythonRunOptions = {},
): PythonRunResult {
  mkdirSync(outDir, { recursive: true });
  const written: PythonRunResult['written'] = [];
  const suites = opts.qf2 ? [...SUITES, QF2_SUITE] : SUITES;

  for (const suite of suites) {
    // dataRoot is <repo>/tests/eval; a suite with `dir` lives elsewhere in the repo.
    const yamlPath = suite.dir ? resolve(dataRoot, '..', '..', suite.dir, suite.yaml) : resolve(dataRoot, suite.yaml);
    const cases = loadYamlFile(yamlPath, suite.yaml);
    const result = renderCases(suite.yaml, cases);
    const src = renderFile(suite, result);
    const outPath = resolve(outDir, suite.out);
    writeFileSync(outPath, src);
    written.push({ path: outPath, cases: result.rendered.length });
  }

  return { written };
}
