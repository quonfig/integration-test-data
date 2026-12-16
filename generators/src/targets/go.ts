// Go target — generates *_generated_test.go files under
// sdk-go/internal/fixtures/, one per YAML suite.
//
// Every case drives the PUBLIC quonfig.Client exactly as a customer would
// (qfg-2agi.31): typed getters chosen by the YAML `type:`, FeatureIsOn for
// `function: enabled`, the (value, ok, err) triple as both the no-default and
// the get_or_raise form, context tiers fed through WithGlobalContext /
// WithContext / the per-call ctx (never pre-merged here), and telemetry
// asserted on the wire bytes the real client flushes on Close(). The
// hand-written helpers in sdk-go/internal/fixtures/*_helpers_test.go only
// build clients and decode payloads; they must never evaluate, resolve,
// coerce or aggregate on the SDK's behalf.
//
// Hard rules (set by project owner):
//
//   1. NO auto-skips, NO omissions, NO defensive shortcuts. Every YAML case
//      becomes a real, runnable Go test function against the public API.
//
//   2. Unmapped raise errors, unsupported shapes and missing input keys FAIL
//      the generator (not the test). Better to stop here with a clear
//      pointer than to silently emit broken code.
//
// The opt-in qf2 suite (--with=qf2, tests/eval-qf2/secrets_qf2.yaml) renders
// a `requires: xwing` case as an if/else on xwingAvailable(), which sdk-go
// provides in the hand-written internal/fixtures/qf2_runtime_test.go: it calls
// the SDK's own build-time capability probe (qf2 spec 9.4), never a version
// comparison.

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadYamlFile } from '../yaml-loader.js';
import { lookupErrorClass } from '../shared/error-mapping.js';
import { caseKeysets, rejectKeysets } from '../shared/qf1.js';
import { caseRequires, hasQf2Label } from '../shared/qf2.js';
import { QF2_CASES_DIR, QF2_CASES_FILE } from '../shared/qf2-fixtures.js';
import { detailsExpectation, isDetailsCase } from '../shared/details.js';
import {
  goSuiteName,
  goTestFunctionName,
  uniqueGoSuffix,
} from '../shared/case-id.js';
import { repeatSpec, repeatValueType } from '../shared/repeat.js';
import {
  assertGetterAfterContinue,
  hasUrlLegs,
  initFailureClient,
  initRaiseExpectation,
  isInitFailureCase,
  type InitFailureClient,
  uniformStatus,
} from '../shared/init-failure.js';
import {
  messageExpectations,
  redactedRowKeys,
  REDACTED_SELECTED_VALUE_PATTERN,
} from '../shared/message-and-redaction.js';
import type { ContextTypes, NormalizedCase, YamlCase } from '../types.js';

interface SuiteEntry {
  yaml: string;
  /** Directory of the YAML relative to the repo root; default tests/eval. */
  dir?: string;
  out: string;
  // packagePrefix is currently always "fixtures"; here for symmetry
  // with the Ruby `className` field.
  suite: string;
}

const SUITES: SuiteEntry[] = [
  { yaml: 'get.yaml', out: 'get_generated_test.go', suite: 'Get' },
  { yaml: 'enabled.yaml', out: 'enabled_generated_test.go', suite: 'Enabled' },
  { yaml: 'get_or_raise.yaml', out: 'get_or_raise_generated_test.go', suite: 'GetOrRaise' },
  { yaml: 'get_feature_flag.yaml', out: 'get_feature_flag_generated_test.go', suite: 'GetFeatureFlag' },
  { yaml: 'get_weighted_values.yaml', out: 'get_weighted_values_generated_test.go', suite: 'GetWeightedValues' },
  { yaml: 'context_precedence.yaml', out: 'context_precedence_generated_test.go', suite: 'ContextPrecedence' },
  { yaml: 'enabled_with_contexts.yaml', out: 'enabled_with_contexts_generated_test.go', suite: 'EnabledWithContexts' },
  { yaml: 'datadir_environment.yaml', out: 'datadir_environment_generated_test.go', suite: 'DatadirEnvironment' },
  { yaml: 'datadir_value_type.yaml', out: 'datadir_value_type_generated_test.go', suite: 'DatadirValueType' },
  { yaml: 'delivery_environment.yaml', out: 'delivery_environment_generated_test.go', suite: 'DeliveryEnvironment' },
  { yaml: 'post.yaml', out: 'post_generated_test.go', suite: 'Post' },
  { yaml: 'telemetry.yaml', out: 'telemetry_generated_test.go', suite: 'Telemetry' },
  { yaml: 'dev_overrides.yaml', out: 'dev_overrides_generated_test.go', suite: 'DevOverrides' },
];

const GENERATOR_PATH = 'integration-test-data/generators/src/targets/go.ts';

class GeneratorError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'GeneratorError';
  }
}

// ---------------------------------------------------------------------------
// Go literal rendering
// ---------------------------------------------------------------------------

/** Quote a string the way Go's strconv.Quote does for the safe ASCII subset. */
function goStringLiteral(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\') {
      out += '\\' + ch;
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < 0x20 || code === 0x7f) {
      out += '\\x' + code.toString(16).padStart(2, '0').toUpperCase();
    } else if (code === 0xfeff) {
      // U+FEFF escaped: invisible in source, and Go rejects a raw BOM
      // after the start of a file (qf1 vector leading-bom-kept).
      out += '\\u' + code.toString(16);
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/** Render a value as a Go expression of type `interface{}`. */
function goLiteralValue(value: unknown): string {
  if (value === null || value === undefined) return 'nil';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return value.toString();
    return value.toString();
  }
  if (typeof value === 'string') return goStringLiteral(value);
  if (Array.isArray(value)) {
    return '[]interface{}{' + value.map(goLiteralValue).join(', ') + '}';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${goStringLiteral(k)}: ${goLiteralValue(v)}`,
    );
    return 'map[string]interface{}{' + entries.join(', ') + '}';
  }
  return goStringLiteral(String(value));
}

/**
 * Render a `[]string` literal — used by {@link assertStringListValue} which
 * takes a typed `[]string` rather than `[]interface{}`.
 */
function goStringListLiteral(values: unknown[]): string {
  const parts = values.map((v) => {
    if (typeof v !== 'string') {
      throw new Error(`expected string list element, got ${typeof v}: ${JSON.stringify(v)}`);
    }
    return goStringLiteral(v);
  });
  return '[]string{' + parts.join(', ') + '}';
}

/**
 * Render a context-tier as a Go literal of type
 * `map[string]map[string]interface{}` (or the bare keyword `nil` if empty).
 *
 * A merged-context structure looks like:
 *   { user: { key: "michael" }, "": { domain: "prefab.cloud" } }
 */
function goContextLiteral(ctx: ContextTypes): string {
  const keys = Object.keys(ctx);
  if (keys.length === 0) return 'nil';
  const lines: string[] = [];
  for (const [type, props] of Object.entries(ctx)) {
    const entries = Object.entries(props as Record<string, unknown>).map(
      ([k, v]) => `${goStringLiteral(k)}: ${goLiteralValue(v)}`,
    );
    lines.push(
      `${goStringLiteral(type)}: {${entries.join(', ')}}`,
    );
  }
  return 'map[string]map[string]interface{}{' + lines.join(', ') + '}';
}

// ---------------------------------------------------------------------------
// Per-suite rendering
// ---------------------------------------------------------------------------

interface RenderedCase {
  source: string;
}

interface RenderResult {
  rendered: RenderedCase[];
  /**
   * Set of "feature tags" the renderer used — used to decide which Go
   * imports to emit on the generated file (e.g. `quonfig`, `assert`,
   * `require`, `eval`, `telemetry`).
   */
  features: Set<string>;
}

function renderCases(suite: SuiteEntry, cases: NormalizedCase[]): RenderResult {
  const rendered: RenderedCase[] = [];
  const seen = new Map<string, number>();
  const features = new Set<string>();

  for (const nc of cases) {
    const kase = nc.raw;
    const rawName = (kase.name ?? '').toString();
    const baseName = goTestFunctionName(rawName);
    const fnSuffix = uniqueGoSuffix(seen, baseName);

    let body: string;
    try {
      body = renderBody(suite, kase, features);
    } catch (e) {
      throw new GeneratorError(
        `[${suite.yaml}] case "${rawName}": ${(e as Error).message}`,
      );
    }

    const block =
      `\n` +
      `// ${rawName}\n` +
      `func Test${suite.suite}_${fnSuffix}(t *testing.T) {\n` +
      body +
      `}\n`;
    rendered.push({ source: block });
  }

  return { rendered, features };
}

/** Render one context tier as a `contextSet(...)` call (a `*quonfig.ContextSet`). */
function goContextSetExpr(ctx: ContextTypes): string {
  return `contextSet(${goContextLiteral(ctx)})`;
}

function nonEmptyTier(ctx: unknown): ContextTypes | null {
  if (!ctx || typeof ctx !== 'object') return null;
  if (Object.keys(ctx as object).length === 0) return null;
  return ctx as ContextTypes;
}

interface Tiers {
  global: ContextTypes | null;
  block: ContextTypes | null;
  local: ContextTypes | null;
}

function caseTiers(kase: YamlCase): Tiers {
  const c = kase.contexts ?? {};
  return {
    global: nonEmptyTier(c.global),
    block: nonEmptyTier(c.block),
    local: nonEmptyTier(c.local),
  };
}

/**
 * Render a public getter call on client `c` with the case's context tiers
 * fed through the SDK's own APIs (never pre-merged here):
 *   global -> quonfig.WithGlobalContext at construction (see clientSetup)
 *   block  -> c.WithContext(block)          (ContextBoundClient)
 *   local  -> the per-call ctx argument, or .WithContext(local) on a bound client
 */
function getterCallExpr(method: string, keyLit: string, tiers: Tiers): string {
  if (tiers.block) {
    let recv = `c.WithContext(${goContextSetExpr(tiers.block)})`;
    if (tiers.local) recv += `.WithContext(${goContextSetExpr(tiers.local)})`;
    return `${recv}.${method}(${keyLit})`;
  }
  const local = tiers.local ? goContextSetExpr(tiers.local) : 'nil';
  return `c.${method}(${keyLit}, ${local})`;
}

/**
 * The `c := ...` line: the shared datadir client, a fresh one carrying the
 * global tier via quonfig.WithGlobalContext, or an init-timeout client for
 * the client-construction overrides.
 */
function clientSetup(kase: YamlCase, tiers: Tiers, features: Set<string>): string {
  const overrides = kase.client_overrides ?? {};
  if (isInitFailureCase(kase)) {
    if (tiers.global) {
      throw new Error('global context with init-failure client overrides is unsupported');
    }
    const ic = initFailureClient(kase);
    assertGetterAfterContinue(ic);
    return (
      initFailureLegs(ic, features) +
      `\tc, err := ${initFailureClientCall(ic)}\n` +
      `\trequire.NoError(t, err, "on_init_failure continue: init must return")\n` +
      `\trequire.NotNil(t, c)\n`
    );
  }
  for (const k of Object.keys(overrides)) {
    // on_no_default only selects which YAML expectation applies (absent
    // value vs raise); Go's (value, ok, err) getters carry both.
    if (k !== 'on_no_default') {
      throw new Error(`unsupported client_override for an eval case: ${k}`);
    }
  }
  if (tiers.global) {
    return `\tc := newPublicClient(t, quonfig.WithGlobalContext(${goContextSetExpr(tiers.global)}))\n`;
  }
  return `\tc := mustPublicClient(t)\n`;
}

function envVarLines(kase: YamlCase): string {
  const envVars = kase.env_vars;
  let out = '';
  if (envVars && typeof envVars === 'object') {
    for (const [k, v] of Object.entries(envVars)) {
      const sval = v === null || v === undefined ? '' : String(v);
      out += `\tt.Setenv(${goStringLiteral(k)}, ${goStringLiteral(sval)})\n`;
    }
  }
  out += keysetLines(kase);
  return out;
}

/**
 * `keysets:` (shared/qf1.ts): each keyset env var set to the test keys with
 * these labels, derived at run time by qf1TestKeyset in
 * qf1_test_keys_generated_test.go.
 */
function keysetLines(kase: YamlCase): string {
  let out = '';
  for (const ks of caseKeysets(kase)) {
    // A keyset holding a qf2 test key (opt-in qf2 suite) uses qf2TestKeyset,
    // which derives labels of both formats; qf1-only keysets are unchanged.
    const helper = hasQf2Label(ks.labels) ? 'qf2TestKeyset' : 'qf1TestKeyset';
    out += `\tt.Setenv(${goStringLiteral(ks.name)}, ${helper}(${ks.labels.map(goStringLiteral).join(', ')}))\n`;
  }
  return out;
}

interface GoGetter {
  method: string;
  /** Render the expected value as a Go expression of the getter's type. */
  lit: (v: unknown) => string;
  /** JSON values compare through assertJSONValue, not assert.Equal. */
  json?: boolean;
}

function intLit(v: unknown): string {
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new Error(`expected an integer, got ${JSON.stringify(v)}`);
  }
  return `int64(${v})`;
}

function millisLit(v: unknown): string {
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new Error(`duration milliseconds must be an integer, got ${JSON.stringify(v)}`);
  }
  return `time.Duration(${v}) * time.Millisecond`;
}

/** Pick the public typed getter for the YAML `type:` (or infer it from the value). */
function goGetterFor(yamlType: string, sample: unknown): GoGetter {
  switch (yamlType) {
    case 'STRING':
    case 'LOG_LEVEL':
      return {
        method: 'GetStringValue',
        lit: (v) => {
          if (typeof v !== 'string') throw new Error(`STRING value is ${typeof v}`);
          return goStringLiteral(v);
        },
      };
    case 'INT':
      return { method: 'GetIntValue', lit: intLit };
    case 'DOUBLE':
      return {
        method: 'GetFloatValue',
        lit: (v) => {
          if (typeof v !== 'number') throw new Error(`DOUBLE value is ${typeof v}`);
          return formatDouble(v);
        },
      };
    case 'BOOLEAN':
      return {
        method: 'GetBoolValue',
        lit: (v) => {
          if (typeof v !== 'boolean') throw new Error(`BOOLEAN value is ${typeof v}`);
          return String(v);
        },
      };
    case 'STRING_LIST':
      return {
        method: 'GetStringSliceValue',
        lit: (v) => {
          if (!Array.isArray(v)) throw new Error('STRING_LIST value is not a list');
          return goStringListLiteral(v);
        },
      };
    case 'JSON':
      return { method: 'GetJSONValue', lit: goLiteralValue, json: true };
    case 'DURATION':
      return { method: 'GetDurationValue', lit: millisLit };
    case '':
      if (typeof sample === 'string') return goGetterFor('STRING', sample);
      if (typeof sample === 'boolean') return goGetterFor('BOOLEAN', sample);
      if (typeof sample === 'number' && Number.isInteger(sample)) return goGetterFor('INT', sample);
      if (typeof sample === 'number') return goGetterFor('DOUBLE', sample);
      throw new Error(`case has no type and value ${JSON.stringify(sample)}; can't pick a getter`);
    default:
      throw new Error(`unsupported YAML type: ${yamlType}`);
  }
}


/**
 * Render a single test function body (everything between the opening `{`
 * and closing `}`). Returns text with a trailing newline.
 *
 * Every branch drives the PUBLIC quonfig.Client (qfg-2agi.31):
 *   - datadir_environment / datadir_value_type / delivery_environment:
 *     their own quonfig.NewClient(...) construction cases
 *   - post.yaml / telemetry.yaml: a real client with telemetry pointed at a
 *     local recorder, drained by Close()
 *   - everything else: typed getter / FeatureIsOn on a datadir client, with
 *     the YAML's `type:` and `function:` honoured and the context tiers fed
 *     through WithGlobalContext / WithContext / the ctx argument.
 */
function renderBody(
  suite: SuiteEntry,
  kase: YamlCase,
  features: Set<string>,
): string {
  const requires = caseRequires(kase);
  if (requires === undefined) return renderBodyInner(suite, kase, features);
  if (suite.yaml !== QF2_CASES_FILE) throw new Error(`requires: is only supported in ${QF2_CASES_FILE}`);
  // A `requires: xwing` case (shared/qf2.ts) renders its body twice and picks
  // one at run time with the SDK's own capability probe.
  const { requires: _r, expected_without_xwing: alt, ...rest } = kase as YamlCase & {
    requires: unknown;
    expected_without_xwing: YamlCase['expected'];
  };
  const withXwing = renderBodyInner(suite, rest as YamlCase, features);
  const without = renderBodyInner(suite, { ...rest, expected: alt } as YamlCase, features);
  const indent = (body: string): string =>
    body
      .split('\n')
      .map((line) => (line.length > 0 ? '\t' + line : line))
      .join('\n');
  return `\tif xwingAvailable() {\n` + indent(withXwing) + `\t} else {\n` + indent(without) + `\t}\n`;
}

function renderBodyInner(
  suite: SuiteEntry,
  kase: YamlCase,
  features: Set<string>,
): string {
  if (suite.yaml === 'datadir_environment.yaml') {
    rejectKeysets(kase, suite.yaml);
    features.add('quonfig');
    features.add('require');
    features.add('assert');
    return renderDatadirBody(kase);
  }

  if (suite.yaml === 'datadir_value_type.yaml') {
    rejectKeysets(kase, suite.yaml);
    features.add('quonfig');
    features.add('require');
    features.add('assert');
    return renderDatadirValueTypeBody(kase, features);
  }

  if (suite.yaml === 'delivery_environment.yaml') {
    rejectKeysets(kase, suite.yaml);
    features.add('quonfig');
    features.add('require');
    features.add('assert');
    features.add('http');
    features.add('httptest');
    features.add('time');
    return renderDeliveryBody(kase);
  }

  // raw_value_type is a datadir-only field — see datadir_value_type.yaml. A
  // server-mode case carrying it would silently lose the raw-Value assertion,
  // so fail the generator loudly instead.
  if (
    kase.expected &&
    Object.prototype.hasOwnProperty.call(kase.expected, 'raw_value_type')
  ) {
    throw new Error(
      `expected.raw_value_type is only valid in datadir_value_type.yaml, not ${suite.yaml}`,
    );
  }

  if (suite.yaml === 'post.yaml' || suite.yaml === 'telemetry.yaml') {
    return renderTelemetryBody(kase, features);
  }

  return renderEvalBody(kase, features);
}

/**
 * get_details (qfg-8seuf.29.17, shared/details.ts). sdk-go has one public
 * details getter, Client.EvaluateDetails (untyped), so every YAML type calls
 * it on the client the init-failure constructor returned.
 */
function renderDetailsBody(kase: YamlCase, features: Set<string>): string {
  const d = detailsExpectation(kase);
  features.add('assert');
  features.add('require');
  features.add('quonfig');
  const reason = ({ ERROR: 'quonfig.ReasonError' } as Record<string, string>)[d.reason];
  const code = ({ PROVIDER_NOT_READY: 'quonfig.ErrorCodeProviderNotReady' } as Record<string, string>)[d.errorCode];
  if (!reason || !code) throw new Error(`no sdk-go constant for reason ${d.reason} / error code ${d.errorCode}`);
  let body = clientSetup(kase, caseTiers(kase), features);
  body += `\td := c.EvaluateDetails(${goStringLiteral(d.key)}, nil)\n`;
  body += `\tassert.Equal(t, ${reason}, d.Reason)\n`;
  body += `\tassert.Equal(t, ${code}, d.ErrorCode)\n`;
  body += `\tassert.Nil(t, d.Value)\n`;
  return body;
}

function renderEvalBody(kase: YamlCase, features: Set<string>): string {
  if ((kase.function ?? '').toString() === 'init') {
    rejectKeysets(kase, 'function: init');
    return renderInitFailureInitBody(kase, features);
  }
  if (isDetailsCase(kase)) {
    rejectKeysets(kase, 'function: get_details');
    return renderDetailsBody(kase, features);
  }
  const expected = kase.expected ?? {};
  // Rejects message_contains/message_excludes on a non-raise case.
  messageExpectations(expected);
  const input = kase.input ?? {};
  const fn = (kase.function ?? 'get').toString();
  const yamlType = (kase.type ?? '').toString().toUpperCase();
  const tiers = caseTiers(kase);

  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('case has no input.key/flag');
  }
  const keyLit = goStringLiteral(key);

  if (fn !== 'get' && fn !== 'get_or_raise' && fn !== 'enabled') {
    throw new Error(`unsupported function: ${fn}`);
  }

  features.add('assert');
  if (isInitFailureCase(kase)) features.add('require');
  if (tiers.global) features.add('quonfig');

  let body = '';
  body += envVarLines(kase);
  body += clientSetup(kase, tiers, features);

  // repeat + values_seen (qfg-t9wo): evaluate N times through the public
  // getter and assert the SET of values seen.
  const rspec = repeatSpec(kase);
  if (rspec) {
    if (fn === 'enabled') throw new Error('repeat is not supported with function: enabled');
    const vt = repeatValueType(kase, rspec);
    const getter = goGetterFor(vt === 'INT' ? 'INT' : 'STRING', rspec.valuesSeen[0]);
    const goType = vt === 'INT' ? 'int64' : 'string';
    features.add('require');
    body += `\tseen := map[${goType}]bool{}\n`;
    body += `\tfor i := 0; i < ${rspec.repeat}; i++ {\n`;
    body += `\t\tgot, ok, err := ${getterCallExpr(getter.method, keyLit, tiers)}\n`;
    body += `\t\trequire.NoError(t, err)\n`;
    body += `\t\trequire.True(t, ok, "evaluation %d of %q found no value", i, ${keyLit})\n`;
    body += `\t\tseen[got] = true\n`;
    body += `\t}\n`;
    body += `\tassert.Equal(t, map[${goType}]bool{${rspec.valuesSeen
      .map((v) => `${getter.lit(v)}: true`)
      .join(', ')}}, seen, "values seen over ${rspec.repeat} evaluations")\n`;
    return body;
  }

  // function: enabled -> FeatureIsOn (absent / non-boolean -> false).
  if (fn === 'enabled') {
    if (expected.status === 'raise') throw new Error('enabled cannot raise');
    if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
      throw new Error('enabled case has no expected.value');
    }
    const want = expected.value === true;
    if (expected.value !== null && typeof expected.value !== 'boolean') {
      throw new Error(`enabled expected.value must be a boolean, got ${JSON.stringify(expected.value)}`);
    }
    body += `\ton, _ := ${getterCallExpr('FeatureIsOn', keyLit, tiers)}\n`;
    body += `\tassert.Equal(t, ${want}, on, "FeatureIsOn(%q)", ${keyLit})\n`;
    return body;
  }

  // Raise: the (value, ok, err) form IS Go's get_or_raise — the error is
  // the raise, compared by sentinel with errors.Is.
  if (expected.status === 'raise') {
    const errKey = (expected.error ?? '').toString();
    const sentinel = lookupErrorClass('go', errKey);
    if (!sentinel) {
      throw new Error(
        `no Go error mapping for expected.error="${errKey}"; add it to GO_ERRORS in src/shared/error-mapping.ts`,
      );
    }
    const getter = goGetterFor(yamlType === '' ? 'STRING' : yamlType, undefined);
    features.add('quonfig');
    body += `\t_, ok, err := ${getterCallExpr(getter.method, keyLit, tiers)}\n`;
    body += `\tassert.False(t, ok, "%q must have no value", ${keyLit})\n`;
    features.add('require');
    body += `\trequire.ErrorIs(t, err, ${sentinel})\n`;
    const msg = messageExpectations(expected);
    for (const sub of msg.contains) {
      body += `\tassert.Contains(t, err.Error(), ${goStringLiteral(sub)})\n`;
    }
    for (const sub of msg.excludes) {
      body += `\tassert.NotContains(t, err.Error(), ${goStringLiteral(sub)})\n`;
    }
    return body;
  }


  // Value expectations.
  let expectedValue: unknown;
  let isMillis = false;
  if (Object.prototype.hasOwnProperty.call(expected, 'millis')) {
    expectedValue = expected.millis;
    isMillis = true;
    if (yamlType !== 'DURATION') throw new Error('expected.millis on a non-DURATION case');
  } else if (Object.prototype.hasOwnProperty.call(expected, 'value')) {
    expectedValue = expected.value;
    if (yamlType === 'DURATION' && expectedValue !== null && expectedValue !== undefined) {
      throw new Error('DURATION type with a non-null expected.value (use expected.millis)');
    }
  } else {
    throw new Error('case has no expected.value or expected.millis');
  }

  const hasDefault = Object.prototype.hasOwnProperty.call(input, 'default');
  const def = (input as { default?: unknown }).default;
  const getter = goGetterFor(yamlType, hasDefault ? def : expectedValue);
  if (yamlType === 'DURATION' || isMillis) features.add('time');
  const call = getterCallExpr(getter.method, keyLit, tiers);

  // No value expected (on_no_default / absent): Go's absent value is the
  // zero value with ok=false.
  if (expectedValue === null || expectedValue === undefined) {
    if (hasDefault) throw new Error('a default with a null expected value is contradictory');
    body += `\tgot, ok, _ := ${call}\n`;
    body += `\tassert.False(t, ok, "%q must have no value", ${keyLit})\n`;
    body += `\tassert.Zero(t, got)\n`;
    return body;
  }

  const wantLit = getter.lit(expectedValue);
  if (hasDefault) {
    // Go has no default-argument getter; a customer applies the default
    // when the getter reports ok=false. A getter that reports ok=true with
    // a wrong value bypasses the default and fails here.
    body += `\tgot, ok, _ := ${call}\n`;
    body += `\tif !ok {\n`;
    body += `\t\tgot = ${getter.lit(def)}\n`;
    body += `\t}\n`;
    body += `\twant := ${wantLit}\n`;
    body += getter.json ? `\tassertJSONValue(t, want, got)\n` : `\tassert.Equal(t, want, got)\n`;
    return body;
  }

  features.add('require');
  body += `\tgot, ok, err := ${call}\n`;
  body += `\trequire.NoError(t, err)\n`;
  body += `\trequire.True(t, ok, "%q found no value", ${keyLit})\n`;
  // Bind want at statement level so gofmt keeps the emitted spacing.
  body += `\twant := ${wantLit}\n`;
  if (getter.json) {
    body += `\tassertJSONValue(t, want, got)\n`;
  } else {
    body += `\tassert.Equal(t, want, got)\n`;
  }
  return body;
}

/**
 * Render a datadir_environment.yaml case body. Uses
 * `quonfig.NewClient(WithDataDir(testDataDir), WithEnvironment(...))` and
 * either calls Get or asserts construction returns an error.
 */
function renderDatadirBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars;
  const func = (kase.function ?? 'get').toString();
  const indent = '\t';

  let body = '';
  if (envVars && typeof envVars === 'object') {
    for (const [k, v] of Object.entries(envVars)) {
      const sval = v === null || v === undefined ? '' : String(v);
      body += `${indent}t.Setenv(${goStringLiteral(k)}, ${goStringLiteral(sval)})\n`;
    }
  }

  const opts: string[] = [];
  if ('datadir' in overrides) {
    opts.push('quonfig.WithDataDir(dataDir)');
  }
  if ('environment' in overrides) {
    opts.push(`quonfig.WithEnvironment(${goStringLiteral(String(overrides.environment))})`);
  }
  const optsRendered = opts.length > 0 ? opts.join(', ') : '';

  if (func === 'init' && expected.status === 'raise') {
    // Init-failure path — assert NewClient returns an error mentioning
    // the relevant token (env var name or invalid environment name).
    const errKey = (expected.error ?? '').toString();
    if (errKey.length === 0) {
      throw new Error('init raise case missing expected.error');
    }
    body += `${indent}_, err := quonfig.NewClient(${optsRendered})\n`;
    body += `${indent}require.Error(t, err)\n`;
    if (errKey === 'missing_environment') {
      body += `${indent}assert.Contains(t, err.Error(), "environment")\n`;
    } else if (errKey === 'invalid_environment') {
      const envName = String(overrides.environment ?? '');
      body += `${indent}assert.Contains(t, err.Error(), ${goStringLiteral(envName)})\n`;
    } else {
      const errClass = lookupErrorClass('go', errKey);
      if (!errClass) {
        throw new Error(`no Go error mapping for init expected.error="${errKey}"`);
      }
      body += `${indent}assert.ErrorIs(t, err, ${errClass})\n`;
    }
    return body;
  }

  // Happy path — construct, call Get, verify value.
  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('datadir get-case has no input.key/flag');
  }
  if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
    throw new Error('datadir get-case has no expected.value');
  }

  body += `${indent}client, err := quonfig.NewClient(${optsRendered})\n`;
  body += `${indent}require.NoError(t, err)\n`;
  body += `${indent}defer client.Close()\n`;
  body += `\n`;
  body += `${indent}val, ok, err := client.GetStringValue(${goStringLiteral(key)}, nil)\n`;
  body += `${indent}require.NoError(t, err)\n`;
  body += `${indent}require.True(t, ok)\n`;
  const expVal = expected.value;
  if (typeof expVal !== 'string') {
    throw new Error('datadir get-case currently only handles string values');
  }
  body += `${indent}assert.Equal(t, ${goStringLiteral(expVal)}, val)\n`;
  return body;
}

/**
 * Render a datadir_value_type.yaml case body. Constructs a real datadir-mode
 * client, asserts the public typed getter's coerced value, and — when
 * `expected.raw_value_type === "number"` — ALSO asserts the resolved-but-not-
 * coerced `*Value` returned by `client.EvaluateKey(key, nil)` carries a real
 * numeric `.Value` (float64 / int64 / json.Number), not a string. sdk-go
 * coerces int/double at load (`Value.UnmarshalJSON`), so this is green
 * immediately and doubles as confirmation the reference loader is correct.
 */
function renderDatadirValueTypeBody(kase: YamlCase, features: Set<string>): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const indent = '\t';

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
    opts.push('quonfig.WithDataDir(dataDir)');
  }
  if ('environment' in overrides) {
    opts.push(`quonfig.WithEnvironment(${goStringLiteral(String(overrides.environment))})`);
  }
  const optsRendered = opts.join(', ');

  const keyLit = goStringLiteral(key);
  const yamlType = (kase.type ?? '').toString().toUpperCase();
  const expVal = expected.value;

  let body = '';
  body += `${indent}client, err := quonfig.NewClient(${optsRendered})\n`;
  body += `${indent}require.NoError(t, err)\n`;
  body += `${indent}defer client.Close()\n`;
  body += `\n`;

  // Public typed getter — the coerced value.
  if (yamlType === 'INT') {
    if (typeof expVal !== 'number' || !Number.isInteger(expVal)) {
      throw new Error(`INT type but expected.value is not an integer: ${expVal}`);
    }
    body += `${indent}val, ok, err := client.GetIntValue(${keyLit}, nil)\n`;
    body += `${indent}require.NoError(t, err)\n`;
    body += `${indent}require.True(t, ok)\n`;
    body += `${indent}assert.Equal(t, int64(${expVal}), val)\n`;
  } else if (yamlType === 'DOUBLE') {
    if (typeof expVal !== 'number') {
      throw new Error(`DOUBLE type but expected.value is not a number: ${expVal}`);
    }
    body += `${indent}val, ok, err := client.GetFloatValue(${keyLit}, nil)\n`;
    body += `${indent}require.NoError(t, err)\n`;
    body += `${indent}require.True(t, ok)\n`;
    body += `${indent}assert.Equal(t, ${formatDouble(expVal)}, val)\n`;
  } else {
    throw new Error(`datadir_value_type case has unsupported type: ${yamlType}`);
  }

  if (rawType === 'number') {
    // Inspect the resolved-but-not-coerced *Value, before any typed-getter
    // coercion. A datadir loader that left int/double as on-disk strings
    // surfaces here as a string-typed raw.Value.
    features.add('json');
    body += `\n`;
    body += `${indent}raw, _, found, err := client.EvaluateKey(${keyLit}, nil)\n`;
    body += `${indent}require.NoError(t, err)\n`;
    body += `${indent}require.True(t, found)\n`;
    body += `${indent}require.NotNil(t, raw)\n`;
    body += `${indent}switch raw.Value.(type) {\n`;
    body += `${indent}case float64, float32, int, int64, int32, json.Number:\n`;
    body += `${indent}\t// ok — datadir loader coerced int/double to a real number\n`;
    body += `${indent}default:\n`;
    body += `${indent}\tt.Fatalf("datadir loader must coerce %s to a number, got %T (%v)", ${keyLit}, raw.Value, raw.Value)\n`;
    body += `${indent}}\n`;
  }
  return body;
}

/**
 * Render a delivery_environment.yaml case body. This is the cross-SDK
 * DELIVERY-WIRE-SHAPE regression gate (qfg-xpln): it stands up a real
 * httptest server returning the literal `envelope` JSON from the YAML on
 * `/api/v2/configs`, builds a public SDK-key-mode client against it (NO
 * environment pin unless `client_overrides.environment` is present), and
 * asserts the resolved boolean. The whole point is to exercise the wire
 * parse + meta.environment env-selection path the datadir tests never touch.
 */
function renderDeliveryBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envelope = kase.envelope;
  const indent = '\t';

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

  const opts: string[] = [
    `quonfig.WithSdkKey(${goStringLiteral(sdkKey)})`,
    `quonfig.WithAPIURLs([]string{server.URL})`,
    `quonfig.WithSSE(false)`,
    `quonfig.WithFallbackPoll(false, 0)`,
    `quonfig.WithAllTelemetryDisabled()`,
    `quonfig.WithInitTimeout(5*time.Second)`,
  ];
  if ('environment' in overrides) {
    // Explicit pin must win over meta.environment.
    opts.push(`quonfig.WithEnvironment(${goStringLiteral(String(overrides.environment))})`);
  }

  let body = '';
  body += `${indent}const envelopeJSON = ${goStringLiteral(envelopeJson)}\n`;
  body += `${indent}server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {\n`;
  body += `${indent}\tif r.URL.Path != "/api/v2/configs" {\n`;
  body += `${indent}\t\tw.WriteHeader(http.StatusNotFound)\n`;
  body += `${indent}\t\treturn\n`;
  body += `${indent}\t}\n`;
  body += `${indent}\tw.Header().Set("Content-Type", "application/json")\n`;
  body += `${indent}\tw.Header().Set("ETag", "\\"v1\\"")\n`;
  body += `${indent}\t_, _ = w.Write([]byte(envelopeJSON))\n`;
  body += `${indent}}))\n`;
  body += `${indent}defer server.Close()\n`;
  body += `\n`;
  body += `${indent}client, err := quonfig.NewClient(\n`;
  for (const o of opts) {
    body += `${indent}\t${o},\n`;
  }
  body += `${indent})\n`;
  body += `${indent}require.NoError(t, err)\n`;
  body += `${indent}defer client.Close()\n`;
  body += `\n`;
  body += `${indent}val, ok, err := client.GetBoolValue(${goStringLiteral(key)}, nil)\n`;
  body += `${indent}require.NoError(t, err)\n`;
  body += `${indent}require.True(t, ok, "expected config %q to be present from wire envelope", ${goStringLiteral(key)})\n`;
  body += `${indent}assert.Equal(t, ${expVal === true}, val, "delivery-wire env override: expected %v for %q", ${expVal === true}, ${goStringLiteral(key)})\n`;
  return body;
}

/** value_type in a telemetry expected row -> the public getter a customer would call. */
const TELEMETRY_GETTERS: Record<string, string> = {
  string: 'GetStringValue',
  log_level: 'GetStringValue',
  int: 'GetIntValue',
  double: 'GetFloatValue',
  bool: 'GetBoolValue',
  string_list: 'GetStringSliceValue',
  json: 'GetJSONValue',
  duration: 'GetDurationValue',
};

/**
 * Render post.yaml / telemetry.yaml case bodies: a real client whose
 * telemetry URL is a local recorder, driven through public getters, then
 * drained (Close() runs the SDK's shutdown flush) and asserted on the wire
 * bytes:
 *   tel := startTelemetryClient(t, overrides[, quonfig.WithGlobalContext(...)])
 *   c := tel.Client
 *   _, _, _ = c.WithContext(block).GetIntValue("key")   // evaluation_summary
 *   _, _, _ = c.GetStringValue(probe, contextSet(rec))  // context records
 *   assertTelemetryPost(t, tel, kind, expected, endpoint)
 */
function renderTelemetryBody(kase: YamlCase, features: Set<string>): string {
  const aggregator = (kase.aggregator ?? '').toString();
  if (aggregator.length === 0) throw new Error('post/telemetry case missing aggregator');
  const endpoint = (kase.endpoint ?? '').toString();
  if (endpoint.length === 0) throw new Error('post/telemetry case missing endpoint');

  const data = Object.prototype.hasOwnProperty.call(kase, 'data') ? kase.data : null;
  const expectedData = Object.prototype.hasOwnProperty.call(kase, 'expected_data')
    ? kase.expected_data
    : null;
  const overrides = kase.client_overrides ?? {};
  const tiers = caseTiers(kase);

  // keysets: the secret must decrypt for its evaluation to be counted.
  let body = keysetLines(kase);
  const extra = tiers.global ? `, quonfig.WithGlobalContext(${goContextSetExpr(tiers.global)})` : '';
  if (tiers.global) features.add('quonfig');
  body += `\ttel := startTelemetryClient(t, ${goLiteralValue(overrides)}${extra})\n`;
  body += `\tc := tel.Client\n`;

  if (aggregator === 'evaluation_summary') {
    const d = (data ?? {}) as Record<string, unknown>;
    const rows = Array.isArray(expectedData) ? (expectedData as Array<Record<string, unknown>>) : [];
    const getterFor = (key: string): string => {
      const row = rows.find((r) => r && r.key === key);
      const vt = row && typeof row.value_type === 'string' ? row.value_type : 'string';
      const m = TELEMETRY_GETTERS[vt];
      if (!m) throw new Error(`no getter for telemetry value_type ${vt}`);
      return m;
    };
    const keysOf = (v: unknown, field: string): string[] => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v) || v.some((k) => typeof k !== 'string')) {
        throw new Error(`data.${field} must be a list of keys`);
      }
      return v as string[];
    };
    for (const k of Object.keys(d)) {
      if (k !== 'keys' && k !== 'keys_without_context') {
        throw new Error(`unsupported evaluation_summary data field: ${k}`);
      }
    }
    for (const key of keysOf(d.keys, 'keys')) {
      body += `\t_, _, _ = ${getterCallExpr(getterFor(key), goStringLiteral(key), tiers)}\n`;
    }
    for (const key of keysOf(d.keys_without_context, 'keys_without_context')) {
      body += `\t_, _, _ = c.${getterFor(key)}(${goStringLiteral(key)}, nil)\n`;
    }
  } else if (aggregator === 'context_shape' || aggregator === 'example_contexts') {
    if (tiers.global || tiers.block || tiers.local) {
      throw new Error(`${aggregator} cases take their contexts from data, not contexts`);
    }
    const records = data === null ? [] : Array.isArray(data) ? data : [data];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        throw new Error(`${aggregator} data records must be context maps`);
      }
      body += `\t_, _, _ = c.GetStringValue(telemetryContextProbeKey, ${goContextSetExpr(rec as ContextTypes)})\n`;
    }
  } else {
    throw new Error(`unknown aggregator: ${aggregator}`);
  }

  const redacted = redactedRowKeys(expectedData);
  if (redacted.length > 0) {
    // {redacted: true} rows: check the wire selectedValue against the
    // redaction shape, then compare every row exactly through the same
    // decoder assertTelemetryPost uses (see checkRedactedSelectedValues).
    if (aggregator !== 'evaluation_summary') {
      throw new Error('selected_value {redacted: true} is only valid for evaluation_summary');
    }
    if (endpoint !== '/api/v1/telemetry') throw new Error(`unexpected endpoint ${endpoint}`);
    features.add('redactedHelper');
    features.add('assert');
    body += `\tsummaries := eventsOfKind(tel.events(t), "summaries")\n`;
    body += `\tcheckRedactedSelectedValues(t, summaries, ${redacted.map(goStringLiteral).join(', ')})\n`;
    body += `\tassertEvalSummaryWire(t, summaries, ${goLiteralValue(expectedData)})\n`;
    return body;
  }
  body += `\tassertTelemetryPost(t, tel, ${goStringLiteral(aggregator)}, ${goLiteralValue(expectedData)}, ${goStringLiteral(endpoint)})\n`;
  return body;
}

/**
 * File-level helper emitted when a case uses selected_value {redacted: true}.
 * It asserts each matching counter's wire selectedValue is exactly
 * {"string": "*****<5 hex>"} and then swaps it for the {redacted: true}
 * marker so assertEvalSummaryWire compares the remaining fields exactly.
 */
function goRedactedHelper(): string {
  return (
    `\n` +
    `// checkRedactedSelectedValues asserts every counter for keys reports a\n` +
    `// selectedValue of exactly {"string": "*****<5 hex>"} (the redaction shape;\n` +
    `// the hash input is not pinned), then replaces it with the YAML's\n` +
    `// {redacted: true} marker for the exact row comparison.\n` +
    `func checkRedactedSelectedValues(t *testing.T, summaries []map[string]interface{}, keys ...string) {\n` +
    `\tt.Helper()\n` +
    `\twant := map[string]bool{}\n` +
    `\tfor _, k := range keys {\n` +
    `\t\twant[k] = true\n` +
    `\t}\n` +
    `\tfor _, s := range summaries {\n` +
    `\t\tlist, _ := s["summaries"].([]interface{})\n` +
    `\t\tfor _, item := range list {\n` +
    `\t\t\tsm, _ := item.(map[string]interface{})\n` +
    `\t\t\tkey, _ := sm["key"].(string)\n` +
    `\t\t\tif !want[key] {\n` +
    `\t\t\t\tcontinue\n` +
    `\t\t\t}\n` +
    `\t\t\tcounters, _ := sm["counters"].([]interface{})\n` +
    `\t\t\tfor _, ci := range counters {\n` +
    `\t\t\t\tc, _ := ci.(map[string]interface{})\n` +
    `\t\t\t\tsv, _ := c["selectedValue"].(map[string]interface{})\n` +
    `\t\t\t\tstr, isString := sv["string"].(string)\n` +
    `\t\t\t\tif len(sv) != 1 || !isString {\n` +
    `\t\t\t\t\tt.Errorf("%s: selectedValue %v is not a redacted string", key, c["selectedValue"])\n` +
    `\t\t\t\t\tcontinue\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\tif !assert.Regexp(t, ${'`'}${REDACTED_SELECTED_VALUE_PATTERN}${'`'}, str, "%s: selectedValue is not redacted", key) {\n` +
    `\t\t\t\t\tcontinue\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\tc["selectedValue"] = map[string]interface{}{"redacted": true}\n` +
    `\t\t\t}\n` +
    `\t\t}\n` +
    `\t}\n` +
    `}\n`
  );
}

/**
 * `newInitFailureClient(t, onInitFailure, apiURLs, apiStatus, initTimeoutMs)`
 * is hand-written in sdk-go/internal/fixtures (test_helpers_test.go). Contract:
 * build the client with quonfig.NewClient and return NewClient's (client, err)
 * unchanged. onInitFailure "" = do not pass WithOnInitFailure (the SDK
 * default); any other value is mapped verbatim to the option of that name,
 * aliases included (raise, return). apiStatus != 0 = stand up two httptest
 * servers answering every request with that status and use them as the
 * legs; otherwise use apiURLs. initTimeoutMs -> WithInitTimeout (0 is passed
 * through: one attempt, Decision 8). SSE, the fallback poller and telemetry
 * off. Registers Close on a non-nil client.
 *
 * Legs the contract's apiStatus cannot express (a per-leg status list, a
 * response body, or a list mixing status legs with verbatim URL legs) are
 * stood up in the generated test itself (initFailureLegs) and passed as
 * apiURLs with apiStatus 0, so the hand-written half stays unchanged.
 */
function initFailureClientCall(ic: InitFailureClient): string {
  const status = uniformStatus(ic);
  let urls: string;
  if (ic.apiStatuses !== null && status === null) urls = 'legURLs';
  else urls = `[]string{${ic.apiUrls.map(goStringLiteral).join(', ')}}`;
  return (
    `newInitFailureClient(t, ${goStringLiteral(ic.onInitFailure ?? '')}, ${urls}, ` +
    `${status ?? 0}, ${ic.initTimeoutMs})`
  );
}

/** The inline local legs (legURLs) for a per-leg status list or a body; '' otherwise. */
function initFailureLegs(ic: InitFailureClient, features: Set<string>): string {
  if (ic.apiStatuses === null || uniformStatus(ic) !== null) return '';
  features.add('http');
  features.add('httptest');
  if (hasUrlLegs(ic)) {
    // A 0 status is the verbatim leg already in legURLs[i].
    let out = `\tlegURLs := []string{${ic.apiUrls.map(goStringLiteral).join(', ')}}\n`;
    out += `\tfor i, status := range []int{${ic.apiStatuses.join(', ')}} {\n`;
    out += `\t\tif status == 0 {\n`;
    out += `\t\t\tcontinue\n`;
    out += `\t\t}\n`;
    out += `\t\tsrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {\n`;
    out += `\t\t\tw.WriteHeader(status)\n`;
    if (ic.apiBody !== null) out += `\t\t\t_, _ = w.Write([]byte(${goStringLiteral(ic.apiBody)}))\n`;
    out += `\t\t}))\n`;
    out += `\t\tt.Cleanup(srv.Close)\n`;
    out += `\t\tlegURLs[i] = srv.URL\n`;
    out += `\t}\n`;
    return out;
  }
  let out = `\tvar legURLs []string\n`;
  out += `\tfor _, status := range []int{${ic.apiStatuses.join(', ')}} {\n`;
  out += `\t\tsrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {\n`;
  out += `\t\t\tw.WriteHeader(status)\n`;
  if (ic.apiBody !== null) out += `\t\t\t_, _ = w.Write([]byte(${goStringLiteral(ic.apiBody)}))\n`;
  out += `\t\t}))\n`;
  out += `\t\tt.Cleanup(srv.Close)\n`;
  out += `\t\tlegURLs = append(legURLs, srv.URL)\n`;
  out += `\t}\n`;
  return out;
}

/**
 * function: init on an init-failure client. Go has no client object under
 * fail (Decisions 4): NewClient returns (nil, err), a *quonfig.InitError
 * whose Reason is the YAML reason.
 */
function renderInitFailureInitBody(kase: YamlCase, features: Set<string>): string {
  const ic = initFailureClient(kase);
  const want = initRaiseExpectation(kase);
  if (kase.input && Object.keys(kase.input).length > 0) {
    throw new Error('function: init cases take no input');
  }
  features.add('assert');
  features.add('require');
  features.add('quonfig');
  features.add('time');
  features.add('errors');
  let body = initFailureLegs(ic, features);
  body += `\tstart := time.Now()\n`;
  body += `\tc, err := ${initFailureClientCall(ic)}\n`;
  body += `\telapsed := time.Since(start)\n`;
  body += `\trequire.Error(t, err, "init must fail (on_init_failure ${ic.onInitFailure ?? 'default = fail'})")\n`;
  body += `\tassert.Nil(t, c, "on_init_failure fail returns no client")\n`;
  if (want.error === 'initialization_timeout') {
    body += `\tassert.ErrorIs(t, err, quonfig.ErrInitializationTimeout)\n`;
  } else {
    body += `\tassert.NotErrorIs(t, err, quonfig.ErrInitializationTimeout, "reason ${want.reason}, not the init timeout")\n`;
  }
  body += `\tvar initErr *quonfig.InitError\n`;
  body += `\tif assert.True(t, errors.As(err, &initErr), "init error is a *quonfig.InitError: %v", err) {\n`;
  body += `\t\tassert.Equal(t, quonfig.InitErrorReason(${goStringLiteral(want.reason)}), initErr.Reason)\n`;
  body += `\t}\n`;
  if (want.raisesWithinMs !== null) {
    body += `\tassert.Less(t, elapsed, ${want.raisesWithinMs}*time.Millisecond, "init must raise within ${want.raisesWithinMs}ms")\n`;
  }
  if (want.messageExcludes.length > 0) {
    // The message and every error in the Unwrap chain (Decision 9).
    body += `\tfor e := err; e != nil; e = errors.Unwrap(e) {\n`;
    for (const sub of want.messageExcludes) {
      body += `\t\tassert.NotContains(t, e.Error(), ${goStringLiteral(sub)})\n`;
    }
    body += `\t}\n`;
  }
  return body;
}

function formatDouble(n: number): string {
  if (Number.isInteger(n)) return n.toFixed(1); // 0 → 0.0 so it parses as float
  return n.toString();
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

function renderFile(suite: SuiteEntry, rendered: RenderedCase[], features: Set<string>): string {
  const imports: string[] = ['"testing"'];
  if (features.has('errors')) {
    imports.push('"errors"');
  }
  if (features.has('json')) {
    imports.push('"encoding/json"');
  }
  if (features.has('http')) {
    imports.push('"net/http"');
  }
  if (features.has('httptest')) {
    imports.push('"net/http/httptest"');
  }
  if (features.has('time')) {
    imports.push('"time"');
  }
  // gofmt orders the stdlib block lexically (by the quoted path). Sort so the
  // emitted file is gofmt-clean without a post-pass.
  imports.sort((a, b) => a.localeCompare(b));
  // Third-party / project imports go in a separate block per gofmt style.
  const projectImports: string[] = [];
  if (features.has('quonfig')) {
    // sdk-go v2 (qfg-zvyy) moved the module path; the typed-getter contract
    // cases need v2, so v1 stays on the previous ITD tag.
    projectImports.push('quonfig "github.com/quonfig/sdk-go/v2"');
  }
  if (features.has('assert')) {
    projectImports.push('"github.com/stretchr/testify/assert"');
  }
  if (features.has('require')) {
    projectImports.push('"github.com/stretchr/testify/require"');
  }

  let out = '';
  out += `// Code generated from integration-test-data/${suite.dir ?? 'tests/eval'}/${suite.yaml}. DO NOT EDIT.\n`;
  out += `// Regenerate with:\n`;
  out += `//   cd integration-test-data/generators && npm run generate -- --target=go${suite.dir ? ' --with=qf2' : ''}\n`;
  out += `// Source: ${GENERATOR_PATH}\n`;
  out += `\n`;
  out += `package fixtures\n`;
  out += `\n`;
  out += `import (\n`;
  for (const imp of imports) {
    out += `\t${imp}\n`;
  }
  if (projectImports.length > 0) {
    out += `\n`;
    for (const imp of projectImports) {
      out += `\t${imp}\n`;
    }
  }
  out += `)\n`;

  for (const r of rendered) {
    out += r.source;
  }
  if (features.has('redactedHelper')) {
    out += goRedactedHelper();
  }

  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface GoRunResult {
  written: { path: string; cases: number }[];
}

export interface GoRunOptions {
  /** Also emit the opt-in qf2 suite (--with=qf2). */
  qf2?: boolean;
}

/**
 * The opt-in qf2 suite (tests/eval-qf2/secrets_qf2.yaml, bead qfg-71so0.2),
 * emitted only with --with=qf2. Its `requires: xwing` cases call
 * xwingAvailable() from sdk-go's hand-written
 * internal/fixtures/qf2_runtime_test.go (the SDK's own capability probe,
 * qf2 spec 9.4).
 */
const QF2_SUITE: SuiteEntry = {
  yaml: QF2_CASES_FILE,
  dir: QF2_CASES_DIR,
  out: 'secrets_qf2_generated_test.go',
  suite: 'SecretsQf2',
};

/**
 * @param dataRoot integration-test-data/tests/eval (absolute)
 * @param outDir   sdk-go/internal/fixtures         (absolute)
 */
export function runGoTarget(dataRoot: string, outDir: string, opts: GoRunOptions = {}): GoRunResult {
  mkdirSync(outDir, { recursive: true });
  const written: GoRunResult['written'] = [];
  let usesQf1Keysets = false;
  let usesQf2Keysets = false;
  const suites = opts.qf2 ? [...SUITES, QF2_SUITE] : SUITES;

  for (const suite of suites) {
    if (suite.suite !== goSuiteName(suite.yaml)) {
      // Sanity check: the SuiteEntry.suite name should agree with what
      // goSuiteName derives from the basename. If a future YAML is added
      // and the SUITES table forgotten, this catches it.
      throw new Error(
        `[go] suite name mismatch for ${suite.yaml}: ` +
          `entry=${suite.suite} derived=${goSuiteName(suite.yaml)}`,
      );
    }
    // dataRoot is <repo>/tests/eval; a suite with `dir` lives elsewhere in the repo.
    const yamlPath = suite.dir ? resolve(dataRoot, '..', '..', suite.dir, suite.yaml) : resolve(dataRoot, suite.yaml);
    const cases = loadYamlFile(yamlPath, suite.yaml);
    const { rendered, features } = renderCases(suite, cases);
    const src = renderFile(suite, rendered, features);
    const outPath = resolve(outDir, suite.out);
    writeFileSync(outPath, src);
    written.push({ path: outPath, cases: rendered.length });
    if (rendered.some((r) => r.source.includes('qf1TestKeyset('))) usesQf1Keysets = true;
    if (rendered.some((r) => r.source.includes('qf2TestKeyset('))) usesQf2Keysets = true;
  }

  // Every generated file is package fixtures, so the qf1 helper lives in one
  // file of its own rather than in each file that calls it.
  if (usesQf1Keysets) {
    const outPath = resolve(outDir, QF1_HELPER_FILE);
    writeFileSync(outPath, goQf1HelperFile());
    written.push({ path: outPath, cases: 0 });
  }
  if (usesQf2Keysets) {
    const outPath = resolve(outDir, QF2_HELPER_FILE);
    writeFileSync(outPath, goQf2HelperFile());
    written.push({ path: outPath, cases: 0 });
  }

  return { written };
}

const QF2_HELPER_FILE = 'qf2_test_keys_generated_test.go';

/**
 * qf2 test keys (shared/qf2.ts): as qf1TestKeyset, but a label starting
 * "qf2:" names a qf2 test key, whose private entry is "qf2-priv-" +
 * base64url-no-pad(SHA-256("quonfig qf2 test vector: key " + label + " #0")),
 * as tests/secrets/qf2-vectors.json derives it. Other labels are qf1 test
 * keys. Emitted only with --with=qf2.
 */
function goQf2HelperFile(): string {
  return (
    `// Code generated by integration-test-data/generators. DO NOT EDIT.\n` +
    `// Regenerate with:\n` +
    `//   cd integration-test-data/generators && npm run generate -- --target=go --with=qf2\n` +
    `// Source: ${GENERATOR_PATH}\n` +
    `\n` +
    `package fixtures\n` +
    `\n` +
    `import (\n` +
    `\t"crypto/sha256"\n` +
    `\t"encoding/base64"\n` +
    `\t"strings"\n` +
    `)\n` +
    `\n` +
    `// qf2TestKeyset returns the value of a QUONFIG_KEYSET* env var holding the\n` +
    `// test keys with these labels: a label starting "qf2:" is a qf2 test key of\n` +
    `// integration-test-data tests/secrets/qf2-vectors.json, any other label a qf1\n` +
    `// test key (qf1TestKeyset).\n` +
    `func qf2TestKeyset(labels ...string) string {\n` +
    `\tentries := make([]string, 0, len(labels))\n` +
    `\tfor _, label := range labels {\n` +
    `\t\tif rest, ok := strings.CutPrefix(label, "qf2:"); ok {\n` +
    `\t\t\tsum := sha256.Sum256([]byte("quonfig qf2 test vector: key " + rest + " #0"))\n` +
    `\t\t\tentries = append(entries, "qf2-priv-"+base64.RawURLEncoding.EncodeToString(sum[:]))\n` +
    `\t\t\tcontinue\n` +
    `\t\t}\n` +
    `\t\tentries = append(entries, qf1TestKeyset(label))\n` +
    `\t}\n` +
    `\treturn strings.Join(entries, ",")\n` +
    `}\n`
  );
}

const QF1_HELPER_FILE = 'qf1_test_keys_generated_test.go';

/**
 * qf1 test keys (shared/qf1.ts): the value of a QUONFIG_KEYSET* env var
 * holding the test keys with these labels. A private entry is "qf1-priv-" +
 * base64url-no-pad(SHA-256("qf1 test vector private key: " + label)), as
 * tests/secrets/qf1-vectors.json derives it, so no key material is written
 * into the generated tests.
 */
function goQf1HelperFile(): string {
  return (
    `// Code generated by integration-test-data/generators. DO NOT EDIT.\n` +
    `// Regenerate with:\n` +
    `//   cd integration-test-data/generators && npm run generate -- --target=go\n` +
    `// Source: ${GENERATOR_PATH}\n` +
    `\n` +
    `package fixtures\n` +
    `\n` +
    `import (\n` +
    `\t"crypto/sha256"\n` +
    `\t"encoding/base64"\n` +
    `\t"strings"\n` +
    `)\n` +
    `\n` +
    `// qf1TestKeyset returns the value of a QUONFIG_KEYSET* env var holding the\n` +
    `// qf1 test keys with these labels (integration-test-data\n` +
    `// tests/secrets/qf1-vectors.json derives every test key from its label).\n` +
    `func qf1TestKeyset(labels ...string) string {\n` +
    `\tentries := make([]string, 0, len(labels))\n` +
    `\tfor _, label := range labels {\n` +
    `\t\tsum := sha256.Sum256([]byte("qf1 test vector private key: " + label))\n` +
    `\t\tentries = append(entries, "qf1-priv-"+base64.RawURLEncoding.EncodeToString(sum[:]))\n` +
    `\t}\n` +
    `\treturn strings.Join(entries, ",")\n` +
    `}\n`
  );
}
