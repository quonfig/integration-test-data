// PHP target — generates PHPUnit files under sdk-php/tests/Integration/.
//
// Plan: project/plans/2026-12-15-sdk-php.md, sections 3 and 8 (D8, D11).
//
// Rules (the same as every other target):
//
//   1. NO auto-skips, no omissions, no wrap-and-rescue. Every YAML case
//      becomes a runnable test method; verify.ts rejects markTestSkipped /
//      markTestIncomplete in the output.
//
//   2. Unmapped raise errors, unknown types/functions, unknown
//      client_overrides and missing input keys FAIL the generator.
//
//   3. PUBLIC API only. Every case drives Quonfig\Client the way a customer
//      does: the typed getter named by the YAML `type:` (getString / getInt /
//      getFloat / getBool / getStringList / getJson / getDuration),
//      isEnabled for `function: enabled`, and evaluateDetails for
//      `get_details` and the datadir raw-value check. A typed `get_or_raise`
//      case is that typed getter on a client with onNoDefault 'error' (D8:
//      there are no ...OrThrow methods), the same shape as the node and ruby
//      targets. Context tiers go through the client's globalContext option,
//      withContext() and the getter's per-call context argument; the SDK
//      merges them, the generator never does.
//
// Harness contract. Generated classes extend the hand-written
// Quonfig\Tests\Integration\IntegrationTestCase (sdk-php
// tests/Integration/IntegrationTestCase.php, a port of sdk-ruby's
// test/integration/test_helpers.rb). It provides:
//
//   buildClient(array $options = []): Client
//       A client on the shared corpus (datadir data/integration-tests,
//       environment Production), telemetry off, with $options merged in.
//   newClient(array $options): Client
//       `new Client($options)` plus only test isolation (a per-test store,
//       telemetry off unless $options sets it).
//   dataDir(): string
//       Absolute path of integration-test-data/data/integration-tests.
//   setEnv(array $vars): void
//       putenv() each var for the rest of the test (null = unset); restored
//       in tearDown. QUONFIG_ENVIRONMENT and QUONFIG_DIR start unset.
//   acknowledgeExpectedWarnings(): void
//       Accepts the WARN lines the harness allowlists; any other WARN or
//       ERROR fails the test at tearDown.
//   assertJsonSame(mixed $expected, mixed $actual, string $message): void
//       Recursive strict comparison for getJson values: string, bool, null,
//       list vs assoc array and stdClass vs array must match exactly; int
//       and float are accepted for each other only when numerically equal
//       (a JSON number may decode either way). Never loose (==) equality.
//   allowAnyLogs(): void
//       Disarms the tearDown log check (init-failure cases log on purpose).
//   initFailureClient(?string $onInitFailure, array $apiUrls,
//                     array $apiStatuses, ?string $apiBody,
//                     int $initTimeoutMs, array $options = []): array
//       Returns [?Client $client, ?\Throwable $err, float $elapsedMs]. One
//       local HTTP server per non-zero status (answering every request with
//       it and $apiBody); a 0 status is the verbatim leg $apiUrls[$i]. The
//       constructor is the init call (D9); its exception is caught and
//       returned. Servers and clients are torn down after the test.
//   startDeliveryServer(string $envelopeJson): string
//       A local server answering /api/v2/configs with the envelope and an
//       ETag; returns its base URL.
//   startTelemetryClient(array $options): array
//       Returns [Client $client, $sink]: a buildClient() client with
//       telemetry on, posting to a local sink. $options keys:
//       globalContext, collectEvaluationSummaries (bool), contextUploadMode
//       ('none' | 'shapes_only' | 'periodic_example').
//   assertTelemetryPost(Client $client, $sink, string $aggregator,
//                       mixed $expected, string $endpoint,
//                       ?string $redactedPattern = null): void
//       Flushes and closes the client, then compares the aggregator's
//       projection of what the sink received with $expected (null = nothing
//       sent). An expected row whose selected_value is ['redacted' => true]
//       matches a wire selectedValue of exactly ['string' => s] with s
//       matching $redactedPattern; the rest of the row compares exactly.
//
// SDK surface the generated tests assume (plan section 3): exception classes
// under Quonfig\Exception\ (PHP_ERRORS in shared/error-mapping.ts, plus
// InitializationError); InitializationError and InitializationTimeoutError
// expose a public `reason` ('unavailable' | 'unauthorized' | 'timeout');
// evaluateDetails() returns an object with public `value`, `reason` and
// `errorCode` (strings such as 'ERROR' and 'PROVIDER_NOT_READY').

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadYamlFile } from '../yaml-loader.js';
import { goSuiteName, goTestFunctionName } from '../shared/case-id.js';
import { lookupErrorClass } from '../shared/error-mapping.js';
import { caseKeysets, rejectKeysets, QF1_TEST_KEY_LABEL_PREFIX } from '../shared/qf1.js';
import { detailsExpectation, isDetailsCase } from '../shared/details.js';
import {
  assertGetterAfterContinue,
  initFailureClient,
  initRaiseExpectation,
  isInitFailureCase,
  type InitFailureClient,
} from '../shared/init-failure.js';
import { repeatSpec, repeatValueType } from '../shared/repeat.js';
import {
  messageExpectations,
  redactedRowKeys,
  REDACTED_SELECTED_VALUE_PATTERN,
} from '../shared/message-and-redaction.js';
import type { ContextTypes, NormalizedCase, YamlCase } from '../types.js';

const GENERATOR_PATH = 'integration-test-data/generators/src/targets/php.ts';
const NAMESPACE = 'Quonfig\\Tests\\Integration';
const BASE_CLASS = 'IntegrationTestCase';
const INIT_FAILED_CLASS = '\\Quonfig\\Exception\\InitializationError';
const INIT_TIMEOUT_CLASS = '\\Quonfig\\Exception\\InitializationTimeoutError';

/** YAML basename -> PHPUnit class name ("get.yaml" -> "GetTest"). */
export function phpSuiteClassName(yamlBasename: string): string {
  return goSuiteName(yamlBasename) + 'Test';
}

const SUITES: string[] = [
  'get.yaml',
  'enabled.yaml',
  'get_or_raise.yaml',
  'get_feature_flag.yaml',
  'get_weighted_values.yaml',
  'context_precedence.yaml',
  'enabled_with_contexts.yaml',
  'datadir_environment.yaml',
  'datadir_value_type.yaml',
  'delivery_environment.yaml',
  'post.yaml',
  'telemetry.yaml',
  'dev_overrides.yaml',
];

class GeneratorError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'GeneratorError';
  }
}

/** A pre-rendered PHP expression, emitted verbatim by phpLiteral. */
class PhpCode {
  constructor(readonly code: string) {}
}

export interface PhpLiteralOptions {
  /** Render an empty object as `new \stdClass()` (getJson values, plan D8.d). */
  json?: boolean;
  /** Render every number as a PHP float (DOUBLE values). */
  float?: boolean;
}

/** Format a JS value as a PHP literal. */
export function phpLiteral(value: unknown, opts: PhpLiteralOptions = {}): string {
  if (value instanceof PhpCode) return value.code;
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return opts.float ? phpFloat(value) : phpNumber(value);
  if (typeof value === 'string') return phpStringLiteral(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => phpLiteral(v, opts)).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return opts.json ? 'new \\stdClass()' : '[]';
    return '[' + entries.map(([k, v]) => `${phpStringLiteral(k)} => ${phpLiteral(v, opts)}`).join(', ') + ']';
  }
  throw new Error(`value ${String(value)} is not representable as a PHP literal`);
}

function phpNumber(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`number ${n} is not representable as a PHP literal`);
  if (Number.isInteger(n)) {
    if (!Number.isSafeInteger(n)) {
      throw new Error(`integer ${n} is outside the exact range and not representable as a PHP literal`);
    }
    return n.toString();
  }
  return n.toString();
}

function phpFloat(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`number ${n} is not representable as a PHP literal`);
  const s = n.toString();
  // JS prints 3.0 as "3"; PHP needs the ".0" to read a float. Exponent forms
  // ("1e+21", "1e-7") are already PHP float literals.
  return /^-?\d+$/.test(s) ? `${s}.0` : s;
}

/**
 * Single-quoted when the string has no control characters (only `\` and `'`
 * need escaping), else double-quoted with `\n` / `\$` / `\u{...}` escapes.
 */
function phpStringLiteral(s: string): string {
  let needsDouble = false;
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || code === 0xfeff) {
      needsDouble = true;
      break;
    }
  }
  if (!needsDouble) {
    return "'" + s.replace(/[\\']/g, (c) => '\\' + c) + "'";
  }
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\' || ch === '$') out += '\\' + ch;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || code === 0xfeff) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

/**
 * A `/.../D` PCRE literal for a JS regex source, as a PHP string. The D
 * (dollar-end-only) modifier makes `$` match only at the very end, as in JS;
 * without it PCRE's `$` also matches before a trailing newline.
 */
function phpRegexLiteral(source: string): string {
  return phpStringLiteral('/' + source.replace(/\//g, '\\/') + '/D');
}

function hasOwn(obj: unknown, prop: string): boolean {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, prop);
}

/** Non-empty context tier, or null. */
function tier(kase: YamlCase, name: 'global' | 'block' | 'local'): ContextTypes | null {
  const t = kase.contexts?.[name];
  if (!t || typeof t !== 'object' || Object.keys(t).length === 0) return null;
  return t;
}

function caseKey(kase: YamlCase): string {
  const input = kase.input ?? {};
  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) throw new Error('case has no input.key/flag');
  return key.toString();
}

/** YAML `type:` -> the public typed getter on Quonfig\Client / BoundClient. */
const TYPED_GETTERS: Record<string, string> = {
  STRING: 'getString',
  INT: 'getInt',
  DOUBLE: 'getFloat',
  BOOL: 'getBool',
  BOOLEAN: 'getBool',
  STRING_LIST: 'getStringList',
  JSON: 'getJson',
  DURATION: 'getDuration',
};

function yamlType(kase: YamlCase): string {
  return (kase.type ?? '').toString().toUpperCase();
}

function typedGetter(kase: YamlCase): string {
  const m = TYPED_GETTERS[yamlType(kase)];
  if (!m) {
    throw new Error(`no PHP typed getter for type ${JSON.stringify(kase.type)} (function ${kase.function ?? 'get'})`);
  }
  return m;
}

/** Literal for a value read or passed through the typed getter for `type`. */
function typedLiteral(type: string, v: unknown): string {
  if (type === 'DOUBLE' && typeof v === 'number') return phpLiteral(v, { float: true });
  if (type === 'JSON') return phpLiteral(v, { json: true });
  return phpLiteral(v);
}

/** The cross-SDK on_no_default integer -> the PHP onNoDefault option. */
function onNoDefaultOption(val: unknown): string {
  // 1 = raise, 2 = return nil (the YAML meaning; see sdk-ruby's mapping).
  // 'warn' returns null and logs, as sdk-node maps 2.
  if (val === 1) return 'error';
  if (val === 2) return 'warn';
  throw new Error(`unsupported client_overrides.on_no_default=${JSON.stringify(val)} (1 = raise, 2 = return nil)`);
}

function contextUploadModeOption(val: unknown): string {
  const v = String(val).replace(/^:/, '');
  switch (v) {
    case 'none':
      return 'none';
    case 'shape_only':
    case 'shapes_only':
      return 'shapes_only';
    case 'periodic_example':
      return 'periodic_example';
    default:
      throw new Error(`unsupported client_overrides.context_upload_mode=${JSON.stringify(val)}`);
  }
}

function raiseClass(kase: YamlCase): string {
  const errKey = (kase.expected ?? {}).error;
  if (typeof errKey !== 'string' || errKey.length === 0) {
    throw new Error('expected.status: raise but no expected.error provided');
  }
  const cls = lookupErrorClass('php', errKey);
  if (!cls) {
    throw new Error(
      `no Quonfig\\Exception mapping for expected.error="${errKey}". ` +
        `Add it to src/shared/error-mapping.ts (PHP_ERRORS) or remove the case from YAML.`,
    );
  }
  return '\\' + cls;
}

/** `['k' => v, ...]` from already-rendered entries, or `[]`. */
function phpArray(entries: Array<[string, string]>): string {
  if (entries.length === 0) return '[]';
  return '[' + entries.map(([k, v]) => `${phpStringLiteral(k)} => ${v}`).join(', ') + ']';
}

/** Lines that expect `call` to throw `cls`, with optional message checks. */
function raiseLines(cls: string, call: string, contains: string[] = [], excludes: string[] = []): string[] {
  const lines = [
    'try {',
    `    ${call};`,
    `    self::fail(${phpStringLiteral(`expected ${cls}`)});`,
    `} catch (${cls} $e) {`,
    `    self::assertInstanceOf(${cls}::class, $e);`,
  ];
  for (const sub of contains) lines.push(`    self::assertStringContainsString(${phpStringLiteral(sub)}, $e->getMessage());`);
  for (const sub of excludes) lines.push(`    self::assertStringNotContainsString(${phpStringLiteral(sub)}, $e->getMessage());`);
  lines.push('}');
  return lines;
}

/**
 * The case's env as setEnv() entries, or null when it sets nothing:
 * `env_vars` as strings, then each `keysets:` entry as a
 * self::qf1TestKeyset(...) call that derives the test keys at run time
 * (shared/qf1.ts).
 */
function envEntries(kase: YamlCase): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  const envVars = kase.env_vars;
  if (envVars && typeof envVars === 'object') {
    for (const [k, v] of Object.entries(envVars)) {
      out.push([k, phpStringLiteral(v === null || v === undefined ? '' : String(v))]);
    }
  }
  for (const ks of caseKeysets(kase)) {
    out.push([ks.name, `self::qf1TestKeyset(${ks.labels.map(phpStringLiteral).join(', ')})`]);
  }
  return out.length === 0 ? null : out;
}

function envLines(kase: YamlCase): string[] {
  const env = envEntries(kase);
  return env === null ? [] : [`$this->setEnv(${phpArray(env)});`];
}

interface CallPlan {
  setup: string[];
  call: string;
}

/**
 * The receiver + call for an eval case, through the public API:
 *   global tier -> the client's globalContext option (clientOptions)
 *   block tier  -> $client->withContext($block), a BoundClient
 *   local tier  -> the per-call context argument
 */
function planCall(kase: YamlCase): CallPlan {
  const fn = (kase.function ?? 'get').toString();
  const input = kase.input ?? {};
  const keyLit = phpStringLiteral(caseKey(kase));
  const block = tier(kase, 'block');
  const local = tier(kase, 'local');
  const setup: string[] = [];
  let receiver = '$client';
  if (block) {
    setup.push(`$scope = $client->withContext(${phpLiteral(block)});`);
    receiver = '$scope';
  }
  const localLit = local ? phpLiteral(local) : null;
  const hasDefault = hasOwn(input, 'default');

  if (fn === 'enabled') {
    if (hasDefault) throw new Error('function: enabled does not take input.default');
    return { setup, call: `${receiver}->isEnabled(${[keyLit, ...(localLit ? [localLit] : [])].join(', ')})` };
  }
  if (fn !== 'get' && fn !== 'get_or_raise') {
    throw new Error(`unsupported function ${JSON.stringify(fn)}`);
  }
  if (kase.type === undefined) {
    // sdk-php has no untyped getter (D8): one typed getter per type.
    throw new Error(`function ${fn} without a type has no public PHP call`);
  }
  const method = typedGetter(kase);
  const args = [keyLit];
  if (hasDefault) {
    args.push(localLit ?? 'null', typedLiteral(yamlType(kase), (input as { default?: unknown }).default));
  } else if (localLit) {
    args.push(localLit);
  }
  return { setup, call: `${receiver}->${method}(${args.join(', ')})` };
}

function clientOptions(kase: YamlCase): Array<[string, string]> {
  const opts: Array<[string, string]> = [];
  const global = tier(kase, 'global');
  if (global) opts.push(['globalContext', phpLiteral(global)]);
  const overrides = kase.client_overrides ?? {};
  for (const k of Object.keys(overrides)) {
    if (k === 'on_no_default') {
      opts.push(['onNoDefault', phpStringLiteral(onNoDefaultOption(overrides.on_no_default))]);
    } else {
      throw new Error(`unsupported client_overrides.${k} on an eval case`);
    }
  }
  // Typed get_or_raise: the typed getter raises on a failed read only under
  // onNoDefault 'error'. That is the default; spelled out so the case does
  // not depend on it.
  if (kase.function === 'get_or_raise' && !hasOwn(overrides, 'on_no_default')) {
    opts.push(['onNoDefault', "'error'"]);
  }
  return opts;
}

/** Assertion lines for a non-raise eval case, reading `$actual`. */
function valueAssertion(kase: YamlCase, call: string): string[] {
  const expected = kase.expected ?? {};
  const msg = phpStringLiteral(call);
  const type = kase.function === 'enabled' ? 'BOOLEAN' : yamlType(kase);
  const isDuration = type === 'DURATION';

  if (hasOwn(expected, 'millis')) {
    if (!isDuration) throw new Error('expected.millis is only valid on a DURATION case');
    const millis = expected.millis;
    if (!Number.isInteger(millis)) {
      throw new Error(`DURATION case must set expected.millis to an integer, got ${JSON.stringify(millis)}`);
    }
    // Integer-exact milliseconds (getDuration returns int ms).
    return [`self::assertSame(${phpNumber(millis as number)}, $actual, ${msg});`];
  }
  if (!hasOwn(expected, 'value')) throw new Error('case has no expected.value or expected.millis');
  const v = expected.value;
  if (v === null || v === undefined) return [`self::assertNull($actual, ${msg});`];
  if (isDuration) {
    throw new Error(`DURATION case must set expected.millis (or expected.value: ~), got value ${JSON.stringify(v)}`);
  }
  // getJson decodes objects to arrays (stdClass for {}), and a JSON number
  // may decode to int or float, so JSON compares with the harness's
  // assertJsonSame (strict on types, int == float only for equal numbers).
  // assertEquals would let '1' pass for 1 and 'yes' for true. Every other
  // type compares with assertSame, with the literal typed for the getter.
  if (type === 'JSON') return [`$this->assertJsonSame(${typedLiteral(type, v)}, $actual, ${msg});`];
  return [`self::assertSame(${typedLiteral(type, v)}, $actual, ${msg});`];
}

/** Body lines for get / enabled / get_or_raise cases against the shared corpus. */
function renderEvalBody(kase: YamlCase): string[] {
  const expected = kase.expected ?? {};
  const msg = messageExpectations(expected);
  const plan = planCall(kase);
  const lines: string[] = [...envLines(kase)];
  const opts = clientOptions(kase);
  lines.push(`$client = $this->buildClient(${opts.length === 0 ? '' : phpArray(opts)});`);
  lines.push(...plan.setup);

  const rspec = repeatSpec(kase);
  if (rspec) {
    repeatValueType(kase, rspec);
    const sorted = [...rspec.valuesSeen].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
    lines.push('$seen = [];');
    lines.push(`for ($i = 0; $i < ${rspec.repeat}; ++$i) {`);
    lines.push(`    $seen[] = ${plan.call};`);
    lines.push('}');
    lines.push('$seen = array_values(array_unique($seen));');
    lines.push('sort($seen, SORT_STRING);');
    lines.push(
      `self::assertSame(${phpLiteral(sorted)}, $seen, ${phpStringLiteral(`expected values seen over ${rspec.repeat} evaluations`)});`,
    );
  } else if (expected.status === 'raise') {
    lines.push(...raiseLines(raiseClass(kase), plan.call, msg.contains, msg.excludes));
  } else {
    lines.push(`$actual = ${plan.call};`);
    lines.push(...valueAssertion(kase, plan.call));
  }
  lines.push('$this->acknowledgeExpectedWarnings();');
  return lines;
}

function initFailureArgs(ic: InitFailureClient, extra: Array<[string, string]>): string {
  const args = [
    ic.onInitFailure === null ? 'null' : phpStringLiteral(ic.onInitFailure),
    phpLiteral(ic.apiUrls),
    phpLiteral(ic.apiStatuses ?? []),
    ic.apiBody === null ? 'null' : phpStringLiteral(ic.apiBody),
    phpNumber(ic.initTimeoutMs),
  ];
  if (extra.length > 0) args.push(phpArray(extra));
  return args.join(', ');
}

/**
 * Init-failure case body (shared/init-failure.ts). The constructor is the
 * init call (D9): under fail it throws and there is no client.
 * InitializationError carries `reason`; InitializationTimeoutError is the deadline case (reason
 * timeout). A getter case runs on a continue client. The SDK logs the init
 * failure on purpose, so the tearDown log check is disarmed.
 */
function renderInitFailureBody(kase: YamlCase): string[] {
  const ic = initFailureClient(kase);
  const fn = (kase.function ?? 'get').toString();
  if (tier(kase, 'global') || tier(kase, 'block') || tier(kase, 'local')) {
    throw new Error('init-failure cases do not support contexts');
  }
  const extra: Array<[string, string]> = [];
  const overrides = kase.client_overrides ?? {};
  if (hasOwn(overrides, 'on_no_default')) {
    extra.push(['onNoDefault', phpStringLiteral(onNoDefaultOption(overrides.on_no_default))]);
  } else if (fn === 'get_or_raise') {
    // Same as clientOptions(): spell out the default so the case does not
    // depend on it.
    extra.push(['onNoDefault', "'error'"]);
  }
  const lines: string[] = [];
  if (fn === 'init') {
    const want = initRaiseExpectation(kase);
    if (kase.input && Object.keys(kase.input).length > 0) throw new Error('function: init cases take no input');
    lines.push(`[$client, $err, $elapsedMs] = $this->initFailureClient(${initFailureArgs(ic, extra)});`);
    lines.push(
      `self::assertNotNull($err, ${phpStringLiteral(`new Client() must throw (onInitFailure ${ic.onInitFailure ?? 'default = fail'})`)});`,
    );
    lines.push(`self::assertNull($client, 'onInitFailure fail returns no client');`);
    if (want.error === 'initialization_timeout') {
      lines.push(`self::assertInstanceOf(${INIT_TIMEOUT_CLASS}::class, $err);`);
    } else {
      lines.push(`self::assertInstanceOf(${INIT_FAILED_CLASS}::class, $err);`);
      lines.push(
        `self::assertNotInstanceOf(${INIT_TIMEOUT_CLASS}::class, $err, ${phpStringLiteral(`reason ${want.reason}, not the init timeout`)});`,
      );
    }
    lines.push(`self::assertSame(${phpStringLiteral(want.reason)}, $err->reason);`);
    if (want.raisesWithinMs !== null) {
      lines.push(`self::assertLessThan(${phpNumber(want.raisesWithinMs)}, $elapsedMs);`);
    }
    if (want.messageExcludes.length > 0) {
      // The message and every exception down getPrevious().
      lines.push('for ($e = $err; null !== $e; $e = $e->getPrevious()) {');
      for (const sub of want.messageExcludes) {
        lines.push(`    self::assertStringNotContainsString(${phpStringLiteral(sub)}, $e->getMessage());`);
      }
      lines.push('}');
    }
  } else if (isDetailsCase(kase)) {
    // get_details (shared/details.ts): evaluateDetails is sdk-php's one
    // details call for every type, as in sdk-go.
    assertGetterAfterContinue(ic);
    const d = detailsExpectation(kase);
    lines.push(`[$client, $err] = $this->initFailureClient(${initFailureArgs(ic, extra)});`);
    lines.push(`self::assertNull($err, 'onInitFailure continue: new Client() must return');`);
    lines.push('self::assertNotNull($client);');
    lines.push(`$details = $client->evaluateDetails(${phpStringLiteral(d.key)});`);
    lines.push(`self::assertSame(${phpStringLiteral(d.reason)}, $details->reason);`);
    lines.push(`self::assertSame(${phpStringLiteral(d.errorCode)}, $details->errorCode);`);
    lines.push('self::assertNull($details->value);');
  } else {
    assertGetterAfterContinue(ic);
    const plan = planCall(kase);
    if (plan.setup.length > 0) throw new Error('init-failure getter cases take no contexts');
    lines.push(`[$client, $err] = $this->initFailureClient(${initFailureArgs(ic, extra)});`);
    lines.push(`self::assertNull($err, 'onInitFailure continue: new Client() must return');`);
    lines.push('self::assertNotNull($client);');
    if ((kase.expected ?? {}).status === 'raise') {
      lines.push(...raiseLines(raiseClass(kase), plan.call));
    } else {
      lines.push(`$actual = ${plan.call};`);
      lines.push(...valueAssertion(kase, plan.call));
    }
  }
  lines.push('$this->allowAnyLogs();');
  return lines;
}

/** Typed getter call for the datadir / delivery suites, which have no contexts. */
function datadirCall(kase: YamlCase): string {
  if (tier(kase, 'global') || tier(kase, 'block') || tier(kase, 'local')) {
    throw new Error('datadir/delivery cases do not support contexts');
  }
  return `$client->${typedGetter(kase)}(${phpStringLiteral(caseKey(kase))})`;
}

function datadirOptions(kase: YamlCase, allowed: string[]): Array<[string, string]> {
  const overrides = kase.client_overrides ?? {};
  const opts: Array<[string, string]> = [];
  for (const k of Object.keys(overrides)) {
    if (!allowed.includes(k)) throw new Error(`unsupported client_overrides.${k} on a datadir case`);
  }
  if (hasOwn(overrides, 'datadir')) opts.push(['datadir', '$this->dataDir()']);
  if (hasOwn(overrides, 'environment')) opts.push(['environment', phpStringLiteral(String(overrides.environment))]);
  return opts;
}

/** datadir_environment.yaml: a client on datadir + environment, or an init raise. */
function renderDatadirBody(kase: YamlCase): string[] {
  const expected = kase.expected ?? {};
  const func = (kase.function ?? 'get').toString();
  if (kase.keysets !== undefined) throw new Error('keysets: is not supported on datadir cases');
  const opts = phpArray(datadirOptions(kase, ['datadir', 'environment']));
  const lines: string[] = [...envLines(kase)];
  if (func === 'init') {
    if (expected.status !== 'raise') throw new Error('datadir function: init case needs expected.status: raise');
    lines.push(...raiseLines(raiseClass(kase), `$this->newClient(${opts})`));
  } else {
    if (!hasOwn(expected, 'value')) throw new Error('datadir get-case has no expected.value');
    lines.push(`$client = $this->newClient(${opts});`);
    lines.push(`self::assertSame(${typedLiteral(yamlType(kase), expected.value)}, ${datadirCall(kase)});`);
  }
  return lines;
}

/**
 * datadir_value_type.yaml: the typed getter's value, and, for
 * raw_value_type: number, the LOADED raw value through the public untyped
 * evaluateDetails() must be an int or float, never a numeric string.
 */
function renderDatadirValueTypeBody(kase: YamlCase): string[] {
  const expected = kase.expected ?? {};
  const key = caseKey(kase);
  if (!hasOwn(expected, 'value')) throw new Error('datadir_value_type case has no expected.value');
  const rawType = expected.raw_value_type;
  if (rawType !== undefined && rawType !== 'number') {
    throw new Error(
      `datadir_value_type case has unsupported expected.raw_value_type=${JSON.stringify(rawType)} (only "number" is supported)`,
    );
  }
  if (kase.env_vars) throw new Error('env_vars on a datadir_value_type case is not supported');
  const lines: string[] = [];
  lines.push(`$client = $this->newClient(${phpArray(datadirOptions(kase, ['datadir', 'environment']))});`);
  lines.push(`self::assertSame(${typedLiteral(yamlType(kase), expected.value)}, ${datadirCall(kase)});`);
  if (rawType === 'number') {
    lines.push(`$raw = $client->evaluateDetails(${phpStringLiteral(key)})->value;`);
    lines.push(
      `self::assertTrue(is_int($raw) || is_float($raw), ${phpStringLiteral(`datadir loader must load ${key} as a number, got `)} . get_debug_type($raw));`,
    );
  }
  return lines;
}

/**
 * delivery_environment.yaml: a local /api/v2/configs server returning the
 * literal wire envelope, a client in SDK-key mode (environment pinned only
 * when client_overrides.environment is set, which delivery mode ignores with
 * a WARN), and the typed getter.
 */
function renderDeliveryBody(kase: YamlCase): string[] {
  const expected = kase.expected ?? {};
  const overrides = kase.client_overrides ?? {};
  const envelope = kase.envelope;
  if (!envelope || typeof envelope !== 'object') throw new Error('delivery case has no `envelope` wire shape');
  const key = caseKey(kase);
  if (!hasOwn(expected, 'value')) throw new Error('delivery case has no expected.value');
  const expVal = expected.value;
  if (typeof expVal !== 'boolean') {
    throw new Error(`delivery case currently only handles boolean expected.value, got ${typeof expVal}`);
  }
  if (!hasOwn(overrides, 'sdk_key')) throw new Error('delivery case must set client_overrides.sdk_key (SDK-key mode)');
  for (const k of Object.keys(overrides)) {
    if (k !== 'sdk_key' && k !== 'environment') throw new Error(`unsupported client_overrides.${k} on a delivery case`);
  }
  const opts: Array<[string, string]> = [
    ['sdkKey', phpStringLiteral(String(overrides.sdk_key))],
    ['apiUrls', '[$url]'],
  ];
  if (hasOwn(overrides, 'environment')) opts.push(['environment', phpStringLiteral(String(overrides.environment))]);
  return [
    `$this->setEnv(['QUONFIG_ENVIRONMENT' => null]);`,
    `$url = $this->startDeliveryServer(${phpStringLiteral(JSON.stringify(envelope))});`,
    `$client = $this->newClient(${phpArray(opts)});`,
    `self::assertSame(${expVal ? 'true' : 'false'}, ${datadirCall(kase)}, ${phpStringLiteral(`delivery-wire env override: expected ${expVal} for ${key}`)});`,
    '$this->acknowledgeExpectedWarnings();',
  ];
}

/**
 * Key evaluated to feed a context into telemetry (context_shape /
 * example_contexts): contexts reach telemetry only through an evaluation.
 */
const CONTEXT_PROBE_KEY = 'brand.new.string';

/** value_type of a telemetry expected row -> the typed getter (as go.ts). */
const TELEMETRY_GETTERS: Record<string, string> = {
  string: 'getString',
  log_level: 'getString',
  int: 'getInt',
  double: 'getFloat',
  bool: 'getBool',
  string_list: 'getStringList',
  json: 'getJson',
  duration: 'getDuration',
};

/**
 * post.yaml / telemetry.yaml: a corpus client with telemetry on, posting to
 * a local sink; evaluations through the public typed getters (picked from
 * the expected row's value_type, as the go target does; a key with no
 * expected row is read with getString); then assertTelemetryPost closes the
 * client so the SDK's own reporter flushes, and compares the projection.
 */
function renderTelemetryBody(kase: YamlCase): string[] {
  const aggregator = (kase.aggregator ?? '').toString();
  if (!['context_shape', 'evaluation_summary', 'example_contexts'].includes(aggregator)) {
    throw new Error(`post/telemetry case has unsupported aggregator ${JSON.stringify(aggregator)}`);
  }
  const endpoint = (kase.endpoint ?? '').toString();
  if (endpoint.length === 0) throw new Error('post/telemetry case missing endpoint');
  if (kase.env_vars) throw new Error('env_vars on a telemetry case is not supported');

  const opts: Array<[string, string]> = [];
  const global = tier(kase, 'global');
  if (global) opts.push(['globalContext', phpLiteral(global)]);
  for (const [k, v] of Object.entries(kase.client_overrides ?? {})) {
    if (k === 'context_upload_mode') opts.push(['contextUploadMode', phpStringLiteral(contextUploadModeOption(v))]);
    else if (k === 'collect_evaluation_summaries') {
      if (typeof v !== 'boolean') throw new Error('client_overrides.collect_evaluation_summaries must be a boolean');
      opts.push(['collectEvaluationSummaries', v ? 'true' : 'false']);
    } else throw new Error(`unsupported client_overrides.${k} on a telemetry case`);
  }

  const data = hasOwn(kase, 'data') ? kase.data : null;
  const expectedData = hasOwn(kase, 'expected_data') ? kase.expected_data : null;
  const block = tier(kase, 'block');
  const local = tier(kase, 'local');

  const lines: string[] = [...envLines(kase)];
  lines.push(`[$client, $sink] = $this->startTelemetryClient(${phpArray(opts)});`);

  if (aggregator === 'evaluation_summary') {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('evaluation_summary data must be { keys:, keys_without_context: }');
    }
    const d = data as Record<string, unknown>;
    for (const k of Object.keys(d)) {
      if (k !== 'keys' && k !== 'keys_without_context') throw new Error(`unsupported evaluation_summary data.${k}`);
    }
    const keysOf = (v: unknown, field: string): string[] => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v) || v.some((k) => typeof k !== 'string')) throw new Error(`data.${field} must be a list of keys`);
      return v as string[];
    };
    const rows = Array.isArray(expectedData) ? (expectedData as Array<Record<string, unknown>>) : [];
    const getterFor = (key: string): string => {
      const row = rows.find((r) => r && r.key === key);
      const vt = row && typeof row.value_type === 'string' ? row.value_type : 'string';
      const m = TELEMETRY_GETTERS[vt];
      if (!m) throw new Error(`no PHP getter for telemetry value_type ${vt}`);
      return m;
    };
    const keys = keysOf(d.keys, 'keys');
    const bare = keysOf(d.keys_without_context, 'keys_without_context');
    if (bare.length > 0 && !block) throw new Error('keys_without_context without a block context is meaningless');
    if (block && keys.length > 0) lines.push(`$scope = $client->withContext(${phpLiteral(block)});`);
    const recv = block ? '$scope' : '$client';
    const localArg = local ? `, ${phpLiteral(local)}` : '';
    for (const k of keys) lines.push(`${recv}->${getterFor(k)}(${phpStringLiteral(k)}${localArg});`);
    for (const k of bare) lines.push(`$client->${getterFor(k)}(${phpStringLiteral(k)});`);
  } else {
    if (block || local || global) throw new Error(`${aggregator} cases take their contexts from data, not contexts`);
    const records = data === null || data === undefined ? [] : Array.isArray(data) ? data : [data];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        throw new Error(`${aggregator} data must be a context map or a list of them`);
      }
      lines.push(`$client->getString(${phpStringLiteral(CONTEXT_PROBE_KEY)}, ${phpLiteral(rec)});`);
    }
  }

  const args = ['$client', '$sink', phpStringLiteral(aggregator), phpLiteral(expectedData), phpStringLiteral(endpoint)];
  if (redactedRowKeys(expectedData).length > 0) {
    if (aggregator !== 'evaluation_summary') {
      throw new Error('selected_value {redacted: true} is only valid for evaluation_summary');
    }
    args.push(phpRegexLiteral(REDACTED_SELECTED_VALUE_PATTERN));
  }
  lines.push(`$this->assertTelemetryPost(${args.join(', ')});`);
  return lines;
}

/** True when renderPhpCase routes the case to renderEvalBody. */
function isPlainEvalCase(yamlBasename: string, kase: YamlCase): boolean {
  const routedElsewhere = [
    'datadir_environment.yaml',
    'datadir_value_type.yaml',
    'delivery_environment.yaml',
    'post.yaml',
    'telemetry.yaml',
  ];
  return !routedElsewhere.includes(yamlBasename) && !isInitFailureCase(kase);
}

/**
 * Render one case's method body (8-space indented lines, trailing newline).
 * Throws for any shape the target cannot express.
 */
export function renderPhpCase(yamlBasename: string, kase: YamlCase): string {
  const expected = kase.expected ?? {};
  const msg = messageExpectations(expected);
  const initRaise = isInitFailureCase(kase) && (kase.function ?? '').toString() === 'init';
  if ((msg.contains.length > 0 || msg.excludes.length > 0) && !isPlainEvalCase(yamlBasename, kase) && !initRaise) {
    throw new Error('message_contains/message_excludes are only supported on eval (get/get_or_raise) cases');
  }

  let lines: string[];
  if (yamlBasename === 'datadir_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    lines = renderDatadirBody(kase);
  } else if (yamlBasename === 'datadir_value_type.yaml') {
    rejectKeysets(kase, yamlBasename);
    lines = renderDatadirValueTypeBody(kase);
  } else if (yamlBasename === 'delivery_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    lines = renderDeliveryBody(kase);
  } else {
    if (hasOwn(expected, 'raw_value_type')) {
      throw new Error(`expected.raw_value_type is only valid in datadir_value_type.yaml, not ${yamlBasename}`);
    }
    if (isInitFailureCase(kase)) {
      rejectKeysets(kase, 'init-failure');
      if (kase.env_vars) throw new Error('env_vars on an init-failure case is not supported');
      lines = renderInitFailureBody(kase);
    } else if (yamlBasename === 'post.yaml' || yamlBasename === 'telemetry.yaml') {
      lines = renderTelemetryBody(kase);
    } else {
      lines = renderEvalBody(kase);
    }
  }
  return lines.map((l) => `        ${l}\n`).join('');
}

interface RenderedCase {
  source: string;
}

/** Unique PHPUnit method name for a YAML case name within one class. */
function uniqueMethodName(taken: Set<string>, rawName: string): string {
  const base = 'test' + goTestFunctionName(rawName);
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}${n}`;
  // PHP method names are case-insensitive.
  taken.add(name.toLowerCase());
  return name;
}

function renderCases(yamlBasename: string, cases: NormalizedCase[]): RenderedCase[] {
  const rendered: RenderedCase[] = [];
  const taken = new Set<string>();
  for (const nc of cases) {
    const kase = nc.raw;
    const rawName = (kase.name ?? '').toString();
    if (/[\r\n]/.test(rawName) || rawName.includes('?>')) {
      // The name goes into a `//` comment that verify.ts reads.
      throw new GeneratorError(`[${yamlBasename}] case ${JSON.stringify(rawName)}: name cannot go in a PHP // comment`);
    }
    let body: string;
    try {
      body = renderPhpCase(yamlBasename, kase);
    } catch (e) {
      throw new GeneratorError(`[${yamlBasename}] case "${rawName}": ${(e as Error).message}`);
    }
    const method = uniqueMethodName(taken, rawName);
    rendered.push({
      source: `    // ${rawName}\n` + `    public function ${method}(): void\n` + `    {\n` + body + `    }\n`,
    });
  }
  return rendered;
}

/**
 * qf1 test keys (shared/qf1.ts): the value of a QUONFIG_KEYSET* env var
 * holding the test keys with these labels, derived at run time so no key
 * material is written into the generated tests.
 */
export const PHP_QF1_TEST_KEYSET_HELPER =
  `    private static function qf1TestKeyset(string ...$labels): string\n` +
  `    {\n` +
  `        return implode(',', array_map(\n` +
  `            static fn(string $label): string => 'qf1-priv-' . rtrim(strtr(base64_encode(hash('sha256', ${phpStringLiteral(QF1_TEST_KEY_LABEL_PREFIX)} . $label, true)), '+/', '-_'), '='),\n` +
  `            $labels,\n` +
  `        ));\n` +
  `    }\n`;

function renderFile(yamlBasename: string, rendered: RenderedCase[]): string {
  const className = phpSuiteClassName(yamlBasename);
  let out = '';
  out += `<?php\n\n`;
  out += `declare(strict_types=1);\n\n`;
  out += `// AUTO-GENERATED from integration-test-data/tests/eval/${yamlBasename}.\n`;
  out += `// Regenerate with:\n`;
  out += `//   cd integration-test-data/generators && npm run generate -- --target=php\n`;
  out += `// Source: ${GENERATOR_PATH}\n`;
  out += `// Do NOT edit by hand - changes will be overwritten.\n\n`;
  out += `namespace ${NAMESPACE};\n\n`;
  out += `final class ${className} extends ${BASE_CLASS}\n`;
  out += `{\n`;
  const parts: string[] = [];
  if (rendered.some((r) => r.source.includes('self::qf1TestKeyset('))) parts.push(PHP_QF1_TEST_KEYSET_HELPER);
  for (const r of rendered) parts.push(r.source);
  out += parts.join('\n');
  out += `}\n`;
  return out;
}

export interface PhpRunResult {
  written: { path: string; cases: number }[];
}

/**
 * Entry point used by src/index.ts.
 *
 * @param dataRoot integration-test-data/tests/eval (absolute)
 * @param outDir   sdk-php/tests/Integration        (absolute)
 */
export function runPhpTarget(dataRoot: string, outDir: string): PhpRunResult {
  // Render everything before writing anything, so a generator error leaves
  // the output directory untouched.
  const files: { path: string; src: string; cases: number }[] = [];
  for (const yaml of SUITES) {
    const cases = loadYamlFile(resolve(dataRoot, yaml), yaml);
    const rendered = renderCases(yaml, cases);
    files.push({ path: resolve(outDir, `${phpSuiteClassName(yaml)}.php`), src: renderFile(yaml, rendered), cases: rendered.length });
  }
  mkdirSync(outDir, { recursive: true });
  for (const f of files) writeFileSync(f.path, f.src);
  return { written: files.map((f) => ({ path: f.path, cases: f.cases })) };
}
