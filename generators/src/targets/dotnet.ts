// .NET target — generates xUnit test classes under
// sdk-net/tests/Quonfig.Sdk.Tests/Integration/.
//
// Hard rules (set by project owner):
//
//   1. NO auto-skips, NO omissions, NO defensive shortcuts. Every YAML case
//      becomes a real, runnable `[Fact]` method.
//
//   2. Unmapped raise errors and missing input keys FAIL the generator
//      (rather than silently skipping the case at runtime).
//
//   3. PUBLIC API ONLY (qfg-2agi.34). Every case runs through the public
//      `Quonfig` client exactly as a customer would call it, modelled on
//      python.ts:
//        - YAML `type:` picks the typed getter (GetString / GetLong /
//          GetDouble / GetBool / GetStringList / GetJson / GetDuration);
//          `function: enabled` calls IsFeatureEnabled; `get_or_raise` is the
//          typed getter with no default under the default OnNoDefault.Throw.
//        - The context tiers are fed through the SDK's own layering API
//          instead of being pre-merged here: `global` -> QuonfigOptions.
//          GlobalContext, `block` -> client.WithContext(...), `local` -> the
//          per-call contexts argument (or a nested WithContext when a block
//          tier is also present).
//        - Telemetry cases evaluate through the real client with a capturing
//          ITelemetrySender and drain the real reporter by disposing the
//          client; the assertion reads what was actually sent.
//        - Raise cases assert the SDK's specific exception type with
//          Assert.Throws<T> (exact type). The harness never throws on the
//          SDK's behalf and never maps one exception type to another.
//      No test-only resolver, parser, or synthetic config lives in the
//      harness (sdk-net/tests/Quonfig.Sdk.Tests/Integration/TestSetup.cs).
//
//   4. Opt-in qf2 suite (--with=qf2, bead qfg-71so0.8): tests/eval-qf2/
//      secrets_qf2.yaml renders to SecretsQf2Tests.cs. A `requires: xwing`
//      case renders as an if/else on `Qf2Runtime.XWingAvailable()`, which
//      sdk-net provides in its hand-written
//      tests/Quonfig.Sdk.Tests/Integration/Qf2Runtime.cs: it asks the SDK's
//      own once-per-process capability probe (qf2 spec 9.4) and never
//      compares version numbers. A keyset holding a `qf2:` label uses the
//      emitted Qf2TestKeyset helper (shared/qf2.ts).

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadYamlFile } from '../yaml-loader.js';
import {
  dotnetSuiteClassName,
  dotnetTestMethodName,
  uniqueSuffix,
} from '../shared/case-id.js';
import { repeatSpec, repeatValueType } from '../shared/repeat.js';
import { isMalformedDurationWithDefault } from '../shared/malformed-duration.js';
import {
  messageExpectations,
  redactedRowKeys,
  REDACTED_SELECTED_VALUE_PATTERN,
} from '../shared/message-and-redaction.js';
import {
  assertGetterAfterContinue,
  initFailureClient,
  initRaiseExpectation,
  isInitFailureCase,
  type InitFailureClient,
} from '../shared/init-failure.js';
import { caseKeysets, rejectKeysets } from '../shared/qf1.js';
import { caseRequires, hasQf2Label } from '../shared/qf2.js';
import { QF2_CASES_DIR, QF2_CASES_FILE } from '../shared/qf2-fixtures.js';
import { detailsExpectation, isDetailsCase, pascalCase, type DetailsType } from '../shared/details.js';
import type { ContextTypes, NormalizedCase, YamlCase } from '../types.js';

interface SuiteEntry {
  yaml: string;
  /** Repo-relative directory of `yaml` when it is not tests/eval (the opt-in qf2 suite). */
  dir?: string;
  out: string; // basename of generated file (e.g. "GetTests.cs")
  className: string; // public class name (matches `out` basename without .cs)
}

const SUITES: SuiteEntry[] = [
  { yaml: 'get.yaml', out: 'GetTests.cs', className: 'GetTests' },
  { yaml: 'enabled.yaml', out: 'EnabledTests.cs', className: 'EnabledTests' },
  { yaml: 'get_or_raise.yaml', out: 'GetOrRaiseTests.cs', className: 'GetOrRaiseTests' },
  {
    yaml: 'get_feature_flag.yaml',
    out: 'GetFeatureFlagTests.cs',
    className: 'GetFeatureFlagTests',
  },
  {
    yaml: 'get_weighted_values.yaml',
    out: 'GetWeightedValuesTests.cs',
    className: 'GetWeightedValuesTests',
  },
  {
    yaml: 'context_precedence.yaml',
    out: 'ContextPrecedenceTests.cs',
    className: 'ContextPrecedenceTests',
  },
  {
    yaml: 'enabled_with_contexts.yaml',
    out: 'EnabledWithContextsTests.cs',
    className: 'EnabledWithContextsTests',
  },
  {
    yaml: 'datadir_environment.yaml',
    out: 'DatadirEnvironmentTests.cs',
    className: 'DatadirEnvironmentTests',
  },
  {
    yaml: 'datadir_value_type.yaml',
    out: 'DatadirValueTypeTests.cs',
    className: 'DatadirValueTypeTests',
  },
  {
    yaml: 'delivery_environment.yaml',
    out: 'DeliveryEnvironmentTests.cs',
    className: 'DeliveryEnvironmentTests',
  },
  { yaml: 'post.yaml', out: 'PostTests.cs', className: 'PostTests' },
  { yaml: 'telemetry.yaml', out: 'TelemetryTests.cs', className: 'TelemetryTests' },
  {
    yaml: 'dev_overrides.yaml',
    out: 'DevOverridesTests.cs',
    className: 'DevOverridesTests',
  },
];

const NAMESPACE = 'Quonfig.Sdk.Tests.Integration';
const GENERATOR_PATH = 'integration-test-data/generators/src/targets/dotnet.ts';

// The exceptions sdk-net actually raises, keyed by YAML `expected.error`.
// Target-local on purpose: shared/error-mapping.ts DOTNET_ERRORS maps
// unable_to_coerce_env_var to QuonfigKeyNotFoundException, which hid the
// real QuonfigCoercionException (qfg-2agi.17). Asserting the exact type
// here is what makes the generated suite able to fail on a wrong type.
const DOTNET_ERRORS: Readonly<Record<string, string>> = {
  missing_default: 'QuonfigKeyNotFoundException',
  initialization_timeout: 'QuonfigInitTimeoutException',
  missing_env_var: 'QuonfigEnvVarNotSetException',
  unable_to_coerce_env_var: 'QuonfigCoercionException',
  unable_to_decrypt: 'QuonfigDecryptionException',
  // Typed-getter contract (qfg-zvyy). Does not exist yet; the sdk-net minor
  // adds it.
  type_mismatch: 'QuonfigTypeMismatchException',
  missing_environment: 'InvalidOperationException',
  invalid_environment: 'InvalidOperationException',
};

function errorClass(errKey: string): string {
  if (errKey.length === 0) {
    throw new Error('expected.status: raise but no expected.error provided');
  }
  const cls = DOTNET_ERRORS[errKey];
  if (!cls) {
    throw new Error(`no .NET exception mapping for expected.error="${errKey}" (DOTNET_ERRORS in dotnet.ts)`);
  }
  return cls;
}

// A key that exists in the integration datadir. Context-telemetry cases
// evaluate it so the real client records the context's shape / example.
const TELEMETRY_CONTEXT_PROBE_KEY = 'brand.new.string';

class GeneratorError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'GeneratorError';
  }
}

// ---------------------------------------------------------------------------
// C# literal rendering
// ---------------------------------------------------------------------------

/**
 * Render a value as a C# expression of static type `object?`. Used for JSON
 * values and telemetry expectations, where the SDK hands back nested
 * dictionaries / lists.
 */
export function csLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return formatCsNumber(value);
  if (typeof value === 'string') return csStringLiteral(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return 'TestSetup.List()';
    return 'TestSetup.List(' + value.map(csLiteral).join(', ') + ')';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return 'TestSetup.Map()';
    const args = entries.flatMap(([k, v]) => [csStringLiteral(k), csLiteral(v)]);
    return 'TestSetup.Map(' + args.join(', ') + ')';
  }
  return csStringLiteral(String(value));
}

/**
 * Integers render with an `L` suffix (System.Int64, the SDK's INT type);
 * non-integers with `d`.
 */
function formatCsNumber(n: number): string {
  if (Number.isNaN(n)) return 'double.NaN';
  if (!Number.isFinite(n)) return n > 0 ? 'double.PositiveInfinity' : 'double.NegativeInfinity';
  if (Number.isInteger(n)) return n.toString() + 'L';
  return n.toString() + 'd';
}

function formatCsDouble(n: number): string {
  if (Number.isNaN(n)) return 'double.NaN';
  if (!Number.isFinite(n)) return n > 0 ? 'double.PositiveInfinity' : 'double.NegativeInfinity';
  return n.toString() + 'd';
}

/** Quote a string with double quotes, escaping the usual suspects. */
export function csStringLiteral(s: string): string {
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
      out += '\\u' + code.toString(16).padStart(4, '0');
    } else if (code > 0xffff) {
      // Surrogate pair — C# string literals are UTF-16 so we need two units.
      const cp = code - 0x10000;
      const hi = 0xd800 + (cp >> 10);
      const lo = 0xdc00 + (cp & 0x3ff);
      out += '\\u' + hi.toString(16).padStart(4, '0');
      out += '\\u' + lo.toString(16).padStart(4, '0');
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

function csStringArray(values: unknown[]): string {
  if (values.length === 0) return 'Array.Empty<string>()';
  return 'new[] { ' + values.map((v) => csStringLiteral(String(v))).join(', ') + ' }';
}

/**
 * Render one tier of YAML contexts as a public `ContextSet` initializer.
 * A null property means "explicitly absent" in the YAML (IS_PRESENT /
 * IS_NOT_PRESENT cases), so it is left out of the context, which is how a
 * customer expresses absence.
 */
function csContextSet(tier: ContextTypes | undefined): string {
  if (!tier || Object.keys(tier).length === 0) return 'new ContextSet()';
  const named: string[] = [];
  for (const [name, props] of Object.entries(tier)) {
    if (!props || typeof props !== 'object') {
      throw new Error(`context "${name}" is not a map`);
    }
    const entries: string[] = [];
    for (const [prop, v] of Object.entries(props)) {
      if (v === null || v === undefined) continue;
      entries.push(`[${csStringLiteral(prop)}] = ${csContextValue(v)}`);
    }
    const inner = entries.length === 0 ? 'new ContextProperties()' : `new ContextProperties { ${entries.join(', ')} }`;
    named.push(`[${csStringLiteral(name)}] = ${inner}`);
  }
  return `new ContextSet { ${named.join(', ')} }`;
}

function csContextValue(v: unknown): string {
  if (typeof v === 'string') return csStringLiteral(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    return Number.isInteger(v) ? `new ContextValueLong(${v}L)` : `new ContextValueDouble(${formatCsDouble(v)})`;
  }
  if (Array.isArray(v)) {
    return `new ContextValueStringList(${csStringArray(v)})`;
  }
  throw new Error(`unsupported context value ${JSON.stringify(v)}`);
}

// ---------------------------------------------------------------------------
// Per-suite rendering
// ---------------------------------------------------------------------------

interface RenderedCase {
  source: string;
}

function renderCases(suite: SuiteEntry, cases: NormalizedCase[]): RenderedCase[] {
  const rendered: RenderedCase[] = [];
  const seen = new Map<string, number>();

  for (const nc of cases) {
    const kase = nc.raw;
    const rawName = (kase.name ?? '').toString();
    const methodName = uniqueSuffix(seen, dotnetTestMethodName(rawName));

    let body: string;
    try {
      body = renderBody(suite, kase);
    } catch (e) {
      throw new GeneratorError(`[${suite.yaml}] case "${rawName}": ${(e as Error).message}`);
    }

    rendered.push({
      source:
        `\n` +
        `    [Fact(DisplayName = ${csStringLiteral(rawName)})]\n` +
        `    public async Task ${methodName}()\n` +
        `    {\n` +
        body +
        `    }\n`,
    });
  }
  return rendered;
}

/** Body of one test method (indented eight spaces, trailing newline). */
const NON_EVAL_SUITES = new Set([
  'datadir_environment.yaml',
  'datadir_value_type.yaml',
  'delivery_environment.yaml',
  'post.yaml',
  'telemetry.yaml',
]);

/** Only the eval raise paths honour message_contains/message_excludes; fail elsewhere. */
function rejectMessageExpectations(kase: YamlCase, yaml: string): void {
  const msg = messageExpectations(kase.expected);
  if (msg.contains.length > 0 || msg.excludes.length > 0) {
    throw new Error(`message_contains/message_excludes are not supported in ${yaml}`);
  }
}

/**
 * A `requires: xwing` case (opt-in qf2 suite only, shared/qf2.ts) renders its
 * body twice and picks one at run time with the SDK's own capability probe,
 * `Qf2Runtime.XWingAvailable()` (sdk-net's hand-written
 * tests/Quonfig.Sdk.Tests/Integration/Qf2Runtime.cs). Every other case renders
 * exactly as before.
 */
function renderBody(suite: SuiteEntry, kase: YamlCase): string {
  const requires = caseRequires(kase);
  if (requires === undefined) return renderBodyInner(suite, kase);
  if (suite.yaml !== QF2_CASES_FILE) throw new Error(`requires: is only supported in ${QF2_CASES_FILE}`);
  const { requires: _r, expected_without_xwing: alt, ...rest } = kase as YamlCase & {
    requires: unknown;
    expected_without_xwing: YamlCase['expected'];
  };
  const withXwing = renderBodyInner(suite, rest as YamlCase);
  const without = renderBodyInner(suite, { ...rest, expected: alt } as YamlCase);
  const indent = (body: string): string =>
    body
      .split('\n')
      .map((line) => (line.length > 0 ? '    ' + line : line))
      .join('\n');
  let body = `${I}if (Qf2Runtime.XWingAvailable())\n`;
  body += `${I}{\n`;
  body += indent(withXwing);
  body += `${I}}\n`;
  body += `${I}else\n`;
  body += `${I}{\n`;
  body += indent(without);
  body += `${I}}\n`;
  return body;
}

function renderBodyInner(suite: SuiteEntry, kase: YamlCase): string {
  if (NON_EVAL_SUITES.has(suite.yaml)) rejectMessageExpectations(kase, suite.yaml);
  if (suite.yaml === 'datadir_environment.yaml' || suite.yaml === 'datadir_value_type.yaml' || suite.yaml === 'delivery_environment.yaml') {
    rejectKeysets(kase, suite.yaml);
  }
  if (suite.yaml === 'datadir_environment.yaml') return renderDatadirBody(kase);
  if (suite.yaml === 'datadir_value_type.yaml') return renderDatadirValueTypeBody(kase);
  if (suite.yaml === 'delivery_environment.yaml') return renderDeliveryBody(kase);
  if (suite.yaml === 'post.yaml' || suite.yaml === 'telemetry.yaml') return renderTelemetryBody(kase);
  // raw_value_type is a datadir-only field — see datadir_value_type.yaml. A
  // server-mode case carrying it would silently lose the raw-Value assertion,
  // so fail the generator loudly instead.
  if (kase.expected && Object.prototype.hasOwnProperty.call(kase.expected, 'raw_value_type')) {
    throw new Error(`expected.raw_value_type is only valid in datadir_value_type.yaml, not ${suite.yaml}`);
  }
  return renderEvalBody(kase);
}

const I = '        ';

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

/**
 * `await using var client = TestSetup.NewClient(new QuonfigOptions { ... });`
 * TestSetup.NewClient only routes env lookups through the per-test env
 * overrides and turns off what a test must not touch (dev-context
 * injection, datadir file watching, telemetry when no sender is injected).
 */
function renderNewClient(optionInits: string[], indent = I, varName = 'client'): string {
  let out = `${indent}await using var ${varName} = TestSetup.NewClient(new QuonfigOptions\n`;
  out += `${indent}{\n`;
  for (const o of optionInits) out += `${indent}    ${o},\n`;
  out += `${indent}});\n`;
  return out;
}

function datadirOptionInits(): string[] {
  return ['Datadir = TestSetup.DATADIR', 'Environment = TestSetup.ENV_ID'];
}

/**
 * YAML on_no_default follows the Prefab numbering: 1 = raise, 2 = return
 * nil. sdk-net's equivalents are OnNoDefault.Throw (the default) and
 * OnNoDefault.Ignore.
 */
function onNoDefaultEnum(val: unknown): string {
  if (val === 1) return 'OnNoDefault.Throw';
  if (val === 2) return 'OnNoDefault.Ignore';
  throw new Error(`unsupported client_overrides.on_no_default=${JSON.stringify(val)}`);
}

/**
 * The case's env scope: `env_vars` as string literals, then each `keysets:`
 * entry as a Qf1TestKeyset(...) call that derives the test keys at run time
 * (shared/qf1.ts); a keyset holding a `qf2:` label (opt-in qf2 suite) uses
 * Qf2TestKeyset(...), which derives both formats (shared/qf2.ts).
 */
function renderCaseEnvScope(kase: YamlCase): string {
  const args: string[] = [];
  for (const [k, v] of Object.entries(kase.env_vars ?? {})) {
    args.push(csStringLiteral(k), csStringLiteral(v === null || v === undefined ? '' : String(v)));
  }
  for (const ks of caseKeysets(kase)) {
    const helper = hasQf2Label(ks.labels) ? 'Qf2TestKeyset' : 'Qf1TestKeyset';
    args.push(csStringLiteral(ks.name), `${helper}(${ks.labels.map(csStringLiteral).join(', ')})`);
  }
  if (args.length === 0) return '';
  return `${I}using var env = TestSetup.Env(${args.join(', ')});\n`;
}

function renderEnvScope(envVars: Record<string, unknown>): string {
  const entries = Object.entries(envVars);
  if (entries.length === 0) return '';
  const args = entries.flatMap(([k, v]) => [
    csStringLiteral(k),
    csStringLiteral(v === null || v === undefined ? '' : String(v)),
  ]);
  return `${I}using var env = TestSetup.Env(${args.join(', ')});\n`;
}

// ---------------------------------------------------------------------------
// Getter calls
// ---------------------------------------------------------------------------

interface Receiver {
  /** Setup lines (e.g. `var scoped = client.WithContext(...)`). */
  setup: string;
  /** Expression the getter is called on. */
  target: string;
  /** Per-call contexts argument, or null when the target is a bound client. */
  callContext: string | null;
  bound: boolean;
}

/**
 * Feed the block / local tiers through the public layering API:
 *   block + local -> client.WithContext(block).WithContext(local)
 *   block         -> client.WithContext(block)
 *   local         -> client.GetX(key, local, ...)
 * The global tier goes into QuonfigOptions.GlobalContext (see
 * renderEvalBody).
 */
function receiverFor(kase: YamlCase, clientVar = 'client'): Receiver {
  const block = kase.contexts?.block;
  const local = kase.contexts?.local;
  const hasBlock = !!block && Object.keys(block).length > 0;
  const hasLocal = !!local && Object.keys(local).length > 0;
  if (hasBlock) {
    let setup = `${I}var scoped = ${clientVar}.WithContext(${csContextSet(block)});\n`;
    if (hasLocal) {
      setup = `${I}var scoped = ${clientVar}.WithContext(${csContextSet(block)})\n${I}    .WithContext(${csContextSet(local)});\n`;
    }
    return { setup, target: 'scoped', callContext: null, bound: true };
  }
  if (hasLocal) {
    return { setup: '', target: clientVar, callContext: csContextSet(local), bound: false };
  }
  return { setup: '', target: clientVar, callContext: null, bound: false };
}

interface GetterSpec {
  method: string;
  renderDefault: (v: unknown) => string;
}

const GETTERS: Record<string, GetterSpec> = {
  STRING: { method: 'GetString', renderDefault: (v) => csStringLiteral(String(v)) },
  INT: {
    method: 'GetLong',
    renderDefault: (v) => {
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`INT default must be an integer, got ${JSON.stringify(v)}`);
      return `${v}L`;
    },
  },
  DOUBLE: {
    method: 'GetDouble',
    renderDefault: (v) => {
      if (typeof v !== 'number') throw new Error(`DOUBLE default must be a number, got ${JSON.stringify(v)}`);
      return formatCsDouble(v);
    },
  },
  BOOLEAN: {
    method: 'GetBool',
    renderDefault: (v) => {
      if (typeof v !== 'boolean') throw new Error(`BOOLEAN default must be a bool, got ${JSON.stringify(v)}`);
      return v ? 'true' : 'false';
    },
  },
  STRING_LIST: {
    method: 'GetStringList',
    renderDefault: (v) => {
      if (!Array.isArray(v)) throw new Error(`STRING_LIST default must be a list, got ${JSON.stringify(v)}`);
      return csStringArray(v);
    },
  },
  JSON: { method: 'GetJson', renderDefault: (v) => csLiteral(v) },
  // input.default on a DURATION case is integer milliseconds (get.yaml).
  DURATION: {
    method: 'GetDuration',
    renderDefault: (v) => {
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`DURATION default must be integer ms, got ${JSON.stringify(v)}`);
      return `TimeSpan.FromTicks(${v}L * TimeSpan.TicksPerMillisecond)`;
    },
  },
};

function yamlTypeOf(kase: YamlCase): string {
  if (kase.type === undefined || kase.type === null) {
    throw new Error('case has no `type:`; the typed getter cannot be chosen');
  }
  const t = kase.type.toString().toUpperCase();
  if (!GETTERS[t]) throw new Error(`unsupported type: ${t}`);
  return t;
}

/** Build `<target>.<Method>(key[, ctx][, defaultValue: d])`, optionally a Details variant. */
function getterCall(kase: YamlCase, recv: Receiver, key: string, details = false): string {
  const input = kase.input ?? {};
  const func = (kase.function ?? 'get').toString();
  const keyLit = csStringLiteral(key);

  if (func === 'enabled') {
    if (details) throw new Error('enabled has no Details variant');
    const args = [keyLit];
    if (recv.callContext) args.push(recv.callContext);
    return `${recv.target}.IsFeatureEnabled(${args.join(', ')})`;
  }
  if (func !== 'get' && func !== 'get_or_raise') {
    throw new Error(`unsupported function: ${func}`);
  }
  const spec = GETTERS[yamlTypeOf(kase)]!;
  const args = [keyLit];
  if (recv.callContext) args.push(recv.callContext);
  if (Object.prototype.hasOwnProperty.call(input, 'default')) {
    args.push(`defaultValue: ${spec.renderDefault((input as { default?: unknown }).default)}`);
  }
  return `${recv.target}.${spec.method}${details ? 'Details' : ''}(${args.join(', ')})`;
}

function caseKey(kase: YamlCase): string {
  const input = kase.input ?? {};
  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('case has no input.key/flag');
  }
  return key.toString();
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

function renderValueAssertion(kase: YamlCase, actualExpr: string): string {
  const expected = kase.expected ?? {};
  if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
    throw new Error('case has no expected.value or expected.millis');
  }
  const v = expected.value;
  const func = (kase.function ?? 'get').toString();
  const t = func === 'enabled' ? 'BOOLEAN' : yamlTypeOf(kase);

  let out = `${I}var actual = ${actualExpr};\n`;
  if (v === null || v === undefined) {
    if (func === 'enabled') throw new Error('IsFeatureEnabled returns bool; expected.value cannot be null');
    return out + `${I}Assert.Null(actual);\n`;
  }
  switch (t) {
    case 'BOOLEAN':
      if (typeof v !== 'boolean') throw new Error(`BOOLEAN case expects a bool, got ${JSON.stringify(v)}`);
      return out + `${I}Assert.${v ? 'True' : 'False'}(actual);\n`;
    case 'INT':
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`INT case expects an integer, got ${JSON.stringify(v)}`);
      return out + `${I}Assert.Equal(${v}L, actual);\n`;
    case 'DOUBLE':
      if (typeof v !== 'number') throw new Error(`DOUBLE case expects a number, got ${JSON.stringify(v)}`);
      return out + `${I}TestSetup.AssertDoubleEquals(${formatCsDouble(v)}, actual);\n`;
    case 'STRING':
      if (typeof v !== 'string') throw new Error(`STRING case expects a string, got ${JSON.stringify(v)}`);
      return out + `${I}Assert.Equal(${csStringLiteral(v)}, actual);\n`;
    case 'STRING_LIST':
      if (!Array.isArray(v)) throw new Error(`STRING_LIST case expects a list, got ${JSON.stringify(v)}`);
      return out + `${I}Assert.Equal(${csStringArray(v)}, actual);\n`;
    case 'JSON':
      return out + `${I}Assert.Equal(${csLiteral(v)}, actual);\n`;
    case 'DURATION':
      throw new Error('DURATION cases assert expected.millis (or a null value)');
    default:
      throw new Error(`unsupported type ${t}`);
  }
}

/**
 * DURATION: integer-exact milliseconds through GetDuration AND
 * GetDurationDetails (qfg-2agi.4). With no default the Details reason must
 * not be Error; with a default (malformed-value cases) the default is
 * returned and the reason MUST be Error (plan 2026-10-01-duration-validity,
 * decision 3).
 */
function renderDurationAssertion(kase: YamlCase, recv: Receiver, key: string): string {
  const expected = kase.expected ?? {};
  const millis = expected.millis;
  if (typeof millis !== 'number' || !Number.isInteger(millis)) {
    throw new Error('expected.millis must be an integer');
  }
  if (yamlTypeOf(kase) !== 'DURATION') {
    throw new Error('expected.millis is only valid on DURATION cases');
  }
  const input = (kase.input ?? {}) as Record<string, unknown>;
  const hasDefault = Object.prototype.hasOwnProperty.call(input, 'default');
  const malformed = isMalformedDurationWithDefault('DURATION', key, input, millis);
  const want = `TimeSpan.FromTicks(${millis}L * TimeSpan.TicksPerMillisecond)`;
  let out = '';
  out += `${I}Assert.Equal(${want}, ${getterCall(kase, recv, key)});\n`;
  out += `${I}var details = ${getterCall(kase, recv, key, true)};\n`;
  out += `${I}Assert.Equal(${want}, details.Value);\n`;
  if (malformed) {
    out += `${I}Assert.Equal(Reason.Error, details.Reason);\n`;
  } else if (!hasDefault) {
    out += `${I}Assert.NotEqual(Reason.Error, details.Reason);\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Eval-style body (get / enabled / get_or_raise / contexts / weighted)
// ---------------------------------------------------------------------------

function renderEvalBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  // Rejects message_contains/message_excludes on a non-raise case.
  messageExpectations(expected);
  if (isInitFailureCase(kase)) {
    rejectKeysets(kase, 'init-failure');
    return renderInitFailureBody(kase);
  }
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars ?? {};
  const isRaise = expected.status === 'raise';
  const key = caseKey(kase);

  const opts = datadirOptionInits();
  const global = kase.contexts?.global;
  if (global && Object.keys(global).length > 0) {
    opts.push(`GlobalContext = ${csContextSet(global)}`);
  }
  if ('on_no_default' in overrides) {
    opts.push(`OnNoDefault = ${onNoDefaultEnum(overrides.on_no_default)}`);
  }
  for (const k of Object.keys(overrides)) {
    if (k !== 'on_no_default') throw new Error(`unsupported client_overrides.${k} on an eval case`);
  }

  let body = renderCaseEnvScope(kase);
  body += renderNewClient(opts);
  const recv = receiverFor(kase);
  body += recv.setup;

  // repeat + values_seen (qfg-t9wo): evaluate N times through the public
  // getter, assert the SET of values seen equals values_seen exactly.
  const rspec = repeatSpec(kase);
  if (rspec) {
    if (isRaise) throw new Error('`repeat` cannot be combined with a raise expectation');
    repeatValueType(kase, rspec);
    const want = rspec.valuesSeen.map((v) => csLiteral(v)).join(', ');
    body += `${I}var seen = new HashSet<object?>();\n`;
    body += `${I}for (var i = 0; i < ${rspec.repeat}; i++)\n`;
    body += `${I}{\n`;
    body += `${I}    seen.Add(${getterCall(kase, recv, key)});\n`;
    body += `${I}}\n`;
    body += `${I}Assert.True(\n`;
    body += `${I}    seen.SetEquals(new object?[] { ${want} }),\n`;
    body += `${I}    $"values seen over ${rspec.repeat} evaluations: {string.Join(", ", seen)}");\n`;
    return body;
  }

  if (isRaise) {
    const cls = errorClass((expected.error ?? '').toString());
    body += renderRaiseAssertion(kase, cls, getterCall(kase, recv, key));
    return body;
  }

  if (Object.prototype.hasOwnProperty.call(expected, 'millis')) {
    body += renderDurationAssertion(kase, recv, key);
    return body;
  }

  body += renderValueAssertion(kase, getterCall(kase, recv, key));
  return body;
}

/**
 * Assert.Throws<cls> on `call`; with message_contains / message_excludes the
 * raised exception's Message is checked too.
 */
function renderRaiseAssertion(kase: YamlCase, cls: string, call: string): string {
  const msg = messageExpectations(kase.expected);
  if (msg.contains.length === 0 && msg.excludes.length === 0) {
    return `${I}Assert.Throws<${cls}>(() => ${call});\n`;
  }
  let out = `${I}var raised = Assert.Throws<${cls}>(() => ${call});\n`;
  for (const sub of msg.contains) out += `${I}Assert.Contains(${csStringLiteral(sub)}, raised.Message, StringComparison.Ordinal);\n`;
  for (const sub of msg.excludes) out += `${I}Assert.DoesNotContain(${csStringLiteral(sub)}, raised.Message, StringComparison.Ordinal);\n`;
  return out;
}

/** YAML on_init_failure spelling -> sdk-net enum member (B.1, B.2 aliases). */
function onInitFailureEnum(v: string): string {
  switch (v) {
    case 'fail':
      return 'OnInitFailure.Fail';
    case 'wait':
      return 'OnInitFailure.Wait';
    case 'continue':
      return 'OnInitFailure.Continue';
    case 'raise':
      return 'OnInitFailure.Throw'; // [Obsolete] alias of Fail
    case 'return':
      return 'OnInitFailure.ReturnDefaults'; // [Obsolete] alias of Continue
    default:
      throw new Error(`unsupported on_init_failure=${v}`);
  }
}

/**
 * Init-failure case body (qfg-9p4i.6; shared/init-failure.ts): a real
 * delivery-mode client, InitAsync as the init call. function: init asserts
 * the QuonfigInitException family (B.4), split on QuonfigInitTimeoutException.
 * A getter case runs on a continue client. api_status = two WireMock servers
 * answering every request with that status, used as the legs.
 */
/** YAML type -> sdk-net public typed details getter on IQuonfig (no default passed). */
const NET_DETAILS_GETTERS: Record<DetailsType, string> = {
  STRING: 'GetStringDetails',
  INT: 'GetIntDetails',
  DOUBLE: 'GetDoubleDetails',
  BOOLEAN: 'GetBoolDetails',
  STRING_LIST: 'GetStringListDetails',
  JSON: 'GetJsonDetails',
};

function renderInitFailureBody(kase: YamlCase): string {
  const ic: InitFailureClient = initFailureClient(kase);
  const fn = (kase.function ?? 'get').toString();
  if (Object.keys(kase.env_vars ?? {}).length > 0) throw new Error('env_vars on an init-failure case is unsupported');
  let body = '';
  let urls: string;
  if (ic.apiStatuses !== null) {
    ic.apiStatuses.forEach((status, n) => {
      if (status === 0) return; // the verbatim leg ic.apiUrls[n]
      const respond = ic.apiBody === null
        ? `Response.Create().WithStatusCode(${status})`
        : `Response.Create().WithStatusCode(${status}).WithBody(${csStringLiteral(ic.apiBody)})`;
      body += `${I}using var leg${n} = WireMockServer.Start();\n`;
      body += `${I}leg${n}.Given(Request.Create().UsingAnyMethod()).RespondWith(${respond});\n`;
    });
    const legs = ic.apiStatuses.map((status, n) => (status === 0 ? csStringLiteral(ic.apiUrls[n] as string) : `leg${n}.Urls[0]`));
    urls = `new[] { ${legs.join(', ')} }`;
  } else {
    urls = `new[] { ${ic.apiUrls.map(csStringLiteral).join(', ')} }`;
  }
  const opts = [
    'SdkKey = "itd-init-failure"',
    `ApiUrls = ${urls}`,
    // No SSE / fallback polling against the unreachable legs.
    'StreamUrls = Array.Empty<string>()',
    'FallbackPollEnabled = false',
    `InitTimeout = TimeSpan.FromMilliseconds(${ic.initTimeoutMs})`,
  ];
  if (ic.onInitFailure !== null) opts.push(`OnInitFailure = ${onInitFailureEnum(ic.onInitFailure)}`);
  body += renderNewClient(opts);
  if (fn === 'init') {
    const want = initRaiseExpectation(kase);
    if (kase.input && Object.keys(kase.input).length > 0) throw new Error('function: init cases take no input');
    body += `${I}var stopwatch = System.Diagnostics.Stopwatch.StartNew();\n`;
    body += `${I}var raised = await Assert.ThrowsAnyAsync<QuonfigInitException>(() => client.InitAsync());\n`;
    body += `${I}stopwatch.Stop();\n`;
    if (want.error === 'initialization_timeout') {
      body += `${I}Assert.IsAssignableFrom<QuonfigInitTimeoutException>(raised);\n`;
    } else {
      body += `${I}Assert.False(raised is QuonfigInitTimeoutException, ${csStringLiteral(`reason ${want.reason}, not the init timeout`)});\n`;
    }
    const reasonMember = want.reason.charAt(0).toUpperCase() + want.reason.slice(1);
    body += `${I}Assert.Equal(QuonfigInitFailureReason.${reasonMember}, raised.Reason);\n`;
    if (want.raisesWithinMs !== null) {
      body += `${I}Assert.True(stopwatch.ElapsedMilliseconds < ${want.raisesWithinMs}, $"InitAsync raised after {stopwatch.ElapsedMilliseconds}ms");\n`;
    }
    if (want.messageExcludes.length > 0) {
      // The message and every exception down InnerException (Decision 9).
      body += `${I}for (Exception? e = raised; e != null; e = e.InnerException)\n${I}{\n`;
      for (const sub of want.messageExcludes) {
        body += `${I}    Assert.DoesNotContain(${csStringLiteral(sub)}, e.Message, StringComparison.Ordinal);\n`;
      }
      body += `${I}}\n`;
    }
    return body;
  }
  if (isDetailsCase(kase)) {
    // get_details (qfg-8seuf.29.17, shared/details.ts): the public typed
    // Get*Details getter, no default, on the client after InitAsync returns.
    // The error code is compared by name so the test compiles on an SDK whose
    // ErrorCode enum lacks the member yet (sdk-net 2.x has no
    // ProviderNotReady): it fails at run time instead, which is the point.
    assertGetterAfterContinue(ic);
    const d = detailsExpectation(kase);
    body += `${I}await client.InitAsync();\n`;
    body += `${I}var details = client.${NET_DETAILS_GETTERS[d.type]}(${csStringLiteral(d.key)});\n`;
    body += `${I}Assert.Equal(global::Quonfig.Sdk.Reason.${pascalCase(d.reason)}, details.Reason);\n`;
    body += `${I}Assert.Equal(${csStringLiteral(pascalCase(d.errorCode))}, details.ErrorCode?.ToString());\n`;
    body += `${I}Assert.Null(details.Value);\n`;
    return body;
  }
  assertGetterAfterContinue(ic);
  const key = caseKey(kase);
  const recv = receiverFor(kase);
  body += `${I}await client.InitAsync();\n`;
  body += recv.setup;
  if ((kase.expected ?? {}).status === 'raise') {
    return body + renderRaiseAssertion(kase, errorClass((kase.expected?.error ?? '').toString()), getterCall(kase, recv, key));
  }
  return body + renderValueAssertion(kase, getterCall(kase, recv, key));
}

// ---------------------------------------------------------------------------
// datadir_environment.yaml
// ---------------------------------------------------------------------------

function datadirOverrideInits(kase: YamlCase): string[] {
  const overrides = kase.client_overrides ?? {};
  const opts: string[] = [];
  for (const k of Object.keys(overrides)) {
    if (k !== 'datadir' && k !== 'environment') throw new Error(`unsupported client_overrides.${k} on a datadir case`);
  }
  if ('datadir' in overrides) {
    if (overrides.datadir !== 'integration-tests') {
      throw new Error(`unsupported client_overrides.datadir=${JSON.stringify(overrides.datadir)}`);
    }
    opts.push('Datadir = TestSetup.DATADIR');
  }
  if ('environment' in overrides) {
    opts.push(`Environment = ${csStringLiteral(String(overrides.environment))}`);
  }
  return opts;
}

function renderDatadirBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const func = (kase.function ?? 'get').toString();
  const opts = datadirOverrideInits(kase);

  let body = renderEnvScope(kase.env_vars ?? {});
  if (func === 'init') {
    if (expected.status !== 'raise') throw new Error('init case without a raise expectation');
    const cls = errorClass((expected.error ?? '').toString());
    body += `${I}var options = new QuonfigOptions\n${I}{\n`;
    for (const o of opts) body += `${I}    ${o},\n`;
    body += `${I}};\n`;
    body += `${I}Assert.Throws<${cls}>(() => TestSetup.NewClient(options));\n`;
    body += `${I}await Task.CompletedTask;\n`;
    return body;
  }
  const key = caseKey(kase);
  body += renderNewClient(opts);
  body += renderValueAssertion(kase, getterCall(kase, receiverFor(kase), key));
  return body;
}

// ---------------------------------------------------------------------------
// datadir_value_type.yaml
// ---------------------------------------------------------------------------

/**
 * Asserts the public typed getter's value and, when
 * `expected.raw_value_type == "number"`, that the datadir loader produced a
 * real number (not a string) for the key. The public getters coerce a
 * numeric string, so only the loaded envelope can show the difference.
 */
function renderDatadirValueTypeBody(kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const rawType = expected.raw_value_type;
  if (rawType !== undefined && rawType !== 'number') {
    throw new Error(
      `unsupported expected.raw_value_type=${JSON.stringify(rawType)} (only "number" is supported)`,
    );
  }
  const key = caseKey(kase);
  const opts = datadirOverrideInits(kase);
  let body = renderNewClient(opts);
  body += renderValueAssertion(kase, getterCall(kase, receiverFor(kase), key));
  if (rawType === 'number') {
    const env = 'environment' in (kase.client_overrides ?? {}) ? csStringLiteral(String(kase.client_overrides!.environment)) : 'TestSetup.ENV_ID';
    body += `${I}TestSetup.AssertLoadedValueNumeric(${env}, ${csStringLiteral(key)});\n`;
  }
  return body;
}

// ---------------------------------------------------------------------------
// delivery_environment.yaml (self-contained WireMock server)
// ---------------------------------------------------------------------------

/**
 * Cross-SDK DELIVERY-WIRE-SHAPE gate (qfg-xpln): stands up a WireMock server
 * returning the literal `envelope` JSON on /api/v2/configs, builds a real
 * Quonfig in SDK-key mode (NO Environment pin unless
 * client_overrides.environment is set), awaits InitAsync, and asserts the
 * typed getter's value.
 */
function renderDeliveryBody(kase: YamlCase): string {
  const overrides = kase.client_overrides ?? {};
  const envelope = kase.envelope;
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('delivery case has no `envelope` wire shape');
  }
  if (!('sdk_key' in overrides)) {
    throw new Error('delivery case must set client_overrides.sdk_key (SDK-key mode)');
  }
  const key = caseKey(kase);

  const opts: string[] = [
    `SdkKey = ${csStringLiteral(String(overrides.sdk_key))}`,
    `ApiUrls = new[] { server.Urls[0] }`,
    `StreamUrls = Array.Empty<string>()`,
    `FallbackPollEnabled = false`,
    `InitTimeout = TimeSpan.FromSeconds(5)`,
  ];
  if ('environment' in overrides) {
    opts.push(`Environment = ${csStringLiteral(String(overrides.environment))}`);
  }

  let body = '';
  body += `${I}using var server = WireMockServer.Start();\n`;
  body += `${I}server\n`;
  body += `${I}    .Given(Request.Create().WithPath("/api/v2/configs").UsingGet())\n`;
  body += `${I}    .RespondWith(Response.Create().WithStatusCode(200)\n`;
  body += `${I}        .WithHeader("Content-Type", "application/json")\n`;
  body += `${I}        .WithHeader("ETag", "\\"v1\\"")\n`;
  body += `${I}        .WithBody(${csStringLiteral(JSON.stringify(envelope))}));\n`;
  body += `\n`;
  body += renderNewClient(opts);
  body += `${I}await client.InitAsync();\n`;
  body += `\n`;
  body += renderValueAssertion(kase, getterCall(kase, receiverFor(kase), key));
  return body;
}

// ---------------------------------------------------------------------------
// post.yaml / telemetry.yaml
// ---------------------------------------------------------------------------

function contextUploadModeEnum(raw: unknown): string {
  const s = String(raw).replace(/^:/, '').toLowerCase();
  if (s === 'none') return 'ContextUploadMode.None';
  if (s === 'shape_only' || s === 'shapes_only') return 'ContextUploadMode.ShapesOnly';
  if (s === 'periodic_example') return 'ContextUploadMode.PeriodicExample';
  throw new Error(`unsupported context_upload_mode=${JSON.stringify(raw)}`);
}

/**
 * Evaluate through a real datadir client whose ITelemetrySender captures
 * what the reporter sends; disposing the client drains the reporter (one
 * POST of the live window). The assertion reads the captured wire payload,
 * normalized to the YAML's expected_data shape.
 */
function renderTelemetryBody(kase: YamlCase): string {
  const aggregator = (kase.aggregator ?? '').toString();
  if (!['context_shape', 'evaluation_summary', 'example_contexts'].includes(aggregator)) {
    throw new Error(`unsupported aggregator=${JSON.stringify(aggregator)}`);
  }
  if ((kase.endpoint ?? '').toString().length === 0) {
    throw new Error('post/telemetry case missing endpoint');
  }
  const overrides = kase.client_overrides ?? {};
  const data = Object.prototype.hasOwnProperty.call(kase, 'data') ? kase.data : null;
  const expectedData = Object.prototype.hasOwnProperty.call(kase, 'expected_data') ? kase.expected_data : null;

  const opts = [...datadirOptionInits(), 'TelemetrySender = telemetry.Sender'];
  for (const [k, v] of Object.entries(overrides)) {
    if (k === 'context_upload_mode') opts.push(`ContextUploadMode = ${contextUploadModeEnum(v)}`);
    else if (k === 'collect_evaluation_summaries') {
      if (typeof v !== 'boolean') throw new Error('collect_evaluation_summaries must be a bool');
      opts.push(`CollectEvaluationSummaries = ${v ? 'true' : 'false'}`);
    } else throw new Error(`unsupported client_overrides.${k} on a telemetry case`);
  }
  if (kase.contexts?.global || kase.contexts?.local) {
    throw new Error('telemetry cases support only the block context tier');
  }

  const J = I + '    ';
  let calls = '';
  if (aggregator === 'evaluation_summary') {
    const d = (data ?? {}) as Record<string, unknown>;
    const keys = Array.isArray(d.keys) ? d.keys : [];
    const without = Array.isArray(d.keys_without_context) ? d.keys_without_context : [];
    for (const k of Object.keys(d)) {
      if (k !== 'keys' && k !== 'keys_without_context') throw new Error(`unsupported data.${k}`);
    }
    if (keys.length > 0) {
      calls += `${J}var scoped = client.WithContext(${csContextSet(kase.contexts?.block)});\n`;
      for (const k of keys) calls += `${J}telemetry.Evaluate(scoped, ${csStringLiteral(String(k))});\n`;
    }
    if (without.length > 0) {
      calls += `${J}var unscoped = client.WithContext(new ContextSet());\n`;
      for (const k of without) calls += `${J}telemetry.Evaluate(unscoped, ${csStringLiteral(String(k))});\n`;
    }
  } else {
    if (kase.contexts?.block) throw new Error('context telemetry cases take their contexts from data');
    const records = Array.isArray(data) ? data : [data ?? {}];
    for (const r of records) {
      calls += `${J}telemetry.Evaluate(client.WithContext(${csContextSet(r as ContextTypes)}), ${csStringLiteral(TELEMETRY_CONTEXT_PROBE_KEY)});\n`;
    }
  }

  // keysets: the secret must decrypt for its evaluation to be counted; the
  // env scope lasts the whole method, past the client's disposal.
  if (kase.env_vars) throw new Error('env_vars on a telemetry case is not supported');
  let body = renderCaseEnvScope(kase);
  body += `${I}var telemetry = new TestSetup.TelemetryCapture();\n`;
  body += `${I}await using (var client = TestSetup.NewClient(new QuonfigOptions\n`;
  body += `${I}{\n`;
  for (const o of opts) body += `${I}    ${o},\n`;
  body += `${I}}))\n`;
  body += `${I}{\n`;
  body += calls;
  body += `${I}}\n`;
  const post = `telemetry.Sent(${csStringLiteral(aggregator)})`;
  // selected_value {redacted: true} rows: the wire selectedValue must be
  // exactly {string: "*****<5 hex>"} (redaction shape; the hash input is not
  // pinned). Check it on the projected rows, then swap in the YAML marker so
  // the exact comparison covers every other field.
  const redacted = redactedRowKeys(expectedData);
  if (redacted.length > 0) {
    if (aggregator !== 'evaluation_summary') {
      throw new Error('selected_value {redacted: true} is only valid for evaluation_summary');
    }
    const keysLit = redacted.map(csStringLiteral).join(', ');
    body += `${I}var posted = Assert.IsType<List<object?>>(${post});\n`;
    body += `${I}var redactedKeys = new HashSet<string> { ${keysLit} };\n`;
    body += `${I}foreach (var o in posted)\n`;
    body += `${I}{\n`;
    body += `${J}if (o is not IDictionary<string, object?> row || row["key"] is not string rowKey) continue;\n`;
    body += `${J}if (!redactedKeys.Contains(rowKey)) continue;\n`;
    body += `${J}row.TryGetValue("selected_value", out var sv);\n`;
    body += `${J}Assert.True(\n`;
    body += `${J}    sv is IDictionary<string, object?> svm && svm.Count == 1\n`;
    body += `${J}        && svm.TryGetValue("string", out var svs) && svs is string svStr\n`;
    body += `${J}        && Regex.IsMatch(svStr, ${csStringLiteral(REDACTED_SELECTED_VALUE_PATTERN)}),\n`;
    body += `${J}    $"{rowKey}: selectedValue {(sv is IDictionary<string, object?> d ? string.Join(", ", d) : sv)} is not redacted");\n`;
    body += `${J}row["selected_value"] = TestSetup.Map("redacted", true);\n`;
    body += `${I}}\n`;
    body += `${I}Assert.Equal(${csLiteral(expectedData)}, posted);\n`;
    return body;
  }
  if (expectedData === null || expectedData === undefined) {
    body += `${I}Assert.Null(${post});\n`;
  } else {
    body += `${I}Assert.Equal(${csLiteral(expectedData)}, ${post});\n`;
  }
  return body;
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

function renderFile(suite: SuiteEntry, rendered: RenderedCase[]): string {
  const src = rendered.map((r) => r.source).join('');
  const usings = new Set<string>(['System', 'System.Threading.Tasks', 'Xunit']);
  if (/\b(HashSet|List|IDictionary)<\b/.test(src)) usings.add('System.Collections.Generic');
  if (/\bRegex\./.test(src)) usings.add('System.Text.RegularExpressions');
  if (/\bQuonfig[A-Za-z]*Exception\b/.test(src)) usings.add('Quonfig.Sdk.Exceptions');
  if (/\bWireMockServer\b/.test(src)) {
    usings.add('WireMock.RequestBuilders');
    usings.add('WireMock.ResponseBuilders');
    usings.add('WireMock.Server');
  }
  const sorted = Array.from(usings).sort((a, b) => {
    const aSystem = a === 'System' || a.startsWith('System.');
    const bSystem = b === 'System' || b.startsWith('System.');
    if (aSystem && !bSystem) return -1;
    if (!aSystem && bSystem) return 1;
    return a.localeCompare(b);
  });

  let out = '';
  out += `// AUTO-GENERATED from integration-test-data/${suite.dir ?? 'tests/eval'}/${suite.yaml}. DO NOT EDIT.\n`;
  out += `// Regenerate with:\n`;
  out += `//   cd integration-test-data/generators && npm run generate -- --target=dotnet${suite.dir ? ' --with=qf2' : ''}\n`;
  out += `// Source: ${GENERATOR_PATH}\n`;
  out += `\n`;
  for (const ns of sorted) out += `using ${ns};\n`;
  out += `\n`;
  out += `namespace ${NAMESPACE};\n`;
  out += `\n`;
  out += `public sealed class ${suite.className}\n`;
  out += `{\n`;
  if (src.includes('Qf1TestKeyset(')) out += DOTNET_QF1_TEST_KEYSET_HELPER;
  if (src.includes('Qf2TestKeyset(')) out += DOTNET_QF2_TEST_KEYSET_HELPER;
  out += src;
  out += `}\n`;
  return out;
}

// qf1 test keys (shared/qf1.ts): the value of a QUONFIG_KEYSET* env var
// holding the test keys with these labels. A private entry is "qf1-priv-" +
// base64url-no-pad(SHA-256("qf1 test vector private key: " + label)), as
// tests/secrets/qf1-vectors.json derives it, so no key material is written
// into the generated tests.
// SHA256.HashData on net8.0 (CA1850 asks for it under sdk-net's
// AnalysisMode=AllEnabledByDefault + TreatWarningsAsErrors); net48 has no
// HashData, so the test project's other target uses an instance.
const DOTNET_QF1_TEST_KEYSET_HELPER =
  `    private static string Qf1TestKeyset(params string[] labels)\n` +
  `    {\n` +
  `        var entries = new System.Collections.Generic.List<string>();\n` +
  `        foreach (var label in labels)\n` +
  `        {\n` +
  `            var input = System.Text.Encoding.UTF8.GetBytes("qf1 test vector private key: " + label);\n` +
  `#if NET8_0_OR_GREATER\n` +
  `            var digest = System.Security.Cryptography.SHA256.HashData(input);\n` +
  `#else\n` +
  `            using var sha256 = System.Security.Cryptography.SHA256.Create();\n` +
  `            var digest = sha256.ComputeHash(input);\n` +
  `#endif\n` +
  `            entries.Add("qf1-priv-" + Convert.ToBase64String(digest).TrimEnd('=').Replace('+', '-').Replace('/', '_'));\n` +
  `        }\n` +
  `        return string.Join(",", entries);\n` +
  `    }\n`;

// qf2 test keys (shared/qf2.ts): as Qf1TestKeyset, but a label starting
// "qf2:" names a qf2 test key, whose private entry is "qf2-priv-" +
// base64url-no-pad(SHA-256("quonfig qf2 test vector: key " + label + " #0")),
// exactly as tests/secrets/qf2-vectors.json derives it. Other labels are qf1
// test keys, derived as Qf1TestKeyset does.
export const DOTNET_QF2_TEST_KEYSET_HELPER =
  `    private static string Qf2TestKeyset(params string[] labels)\n` +
  `    {\n` +
  `        var entries = new System.Collections.Generic.List<string>();\n` +
  `        foreach (var label in labels)\n` +
  `        {\n` +
  `            bool qf2 = label.StartsWith("qf2:", StringComparison.Ordinal);\n` +
  `            var input = System.Text.Encoding.UTF8.GetBytes(qf2\n` +
  `                ? "quonfig qf2 test vector: key " + label.Remove(0, 4) + " #0"\n` +
  `                : "qf1 test vector private key: " + label);\n` +
  `#if NET8_0_OR_GREATER\n` +
  `            var digest = System.Security.Cryptography.SHA256.HashData(input);\n` +
  `#else\n` +
  `            using var sha256 = System.Security.Cryptography.SHA256.Create();\n` +
  `            var digest = sha256.ComputeHash(input);\n` +
  `#endif\n` +
  `            entries.Add((qf2 ? "qf2-priv-" : "qf1-priv-") + Convert.ToBase64String(digest).TrimEnd('=').Replace('+', '-').Replace('/', '_'));\n` +
  `        }\n` +
  `        return string.Join(",", entries);\n` +
  `    }\n`;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface DotnetRunResult {
  written: { path: string; cases: number }[];
}

export interface DotnetRunOptions {
  /** Also emit the opt-in qf2 suite (--with=qf2). */
  qf2?: boolean;
}

/**
 * The opt-in qf2 suite (tests/eval-qf2/secrets_qf2.yaml, bead qfg-71so0.2),
 * emitted only with --with=qf2. Its `requires: xwing` cases call
 * Qf2Runtime.XWingAvailable(), which sdk-net provides.
 */
const QF2_SUITE: SuiteEntry = {
  yaml: QF2_CASES_FILE,
  dir: QF2_CASES_DIR,
  out: 'SecretsQf2Tests.cs',
  className: 'SecretsQf2Tests',
};

/**
 * @param dataRoot integration-test-data/tests/eval (absolute)
 * @param outDir   sdk-net/tests/Quonfig.Sdk.Tests/Integration (absolute)
 */
export function runDotnetTarget(dataRoot: string, outDir: string, opts: DotnetRunOptions = {}): DotnetRunResult {
  mkdirSync(outDir, { recursive: true });
  const written: DotnetRunResult['written'] = [];
  const suites = opts.qf2 ? [...SUITES, QF2_SUITE] : SUITES;

  for (const suite of suites) {
    if (suite.className !== dotnetSuiteClassName(suite.yaml)) {
      throw new Error(
        `[dotnet] class name mismatch for ${suite.yaml}: ` +
          `entry=${suite.className} derived=${dotnetSuiteClassName(suite.yaml)}`,
      );
    }
    // dataRoot is <repo>/tests/eval; a suite with `dir` lives elsewhere in the repo.
    const yamlPath = suite.dir ? resolve(dataRoot, '..', '..', suite.dir, suite.yaml) : resolve(dataRoot, suite.yaml);
    const cases = loadYamlFile(yamlPath, suite.yaml);
    const rendered = renderCases(suite, cases);
    const outPath = resolve(outDir, suite.out);
    writeFileSync(outPath, renderFile(suite, rendered));
    written.push({ path: outPath, cases: rendered.length });
  }

  return { written };
}
