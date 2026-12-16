// Node target — generates Vitest files under sdk-node/test/integration/.
//
// Every YAML case runs through the PUBLIC `Quonfig` client exactly as a
// customer calls it (qfg-2agi.32, modelled on python.ts):
//
//   - `type:` + `function:` pick the public method: the typed getter
//     (getString / getInt / getNumber / getBool / getStringList / getJSON /
//     getDuration), called with the default as its third argument when the
//     case supplies one (qfg-zvyy, sdk-node 2.0), `isEnabled` for
//     `function: enabled`. `get_or_raise` is the same call on a client with
//     the SDK's default `onNoDefault: "error"`.
//   - Context tiers are NOT pre-merged here: `global` becomes the client's
//     `globalContext` option, `block` goes through `client.withContext(...)`,
//     `local` is the per-call contexts argument. The SDK's own merge rule is
//     what the case asserts.
//   - Telemetry (post.yaml / telemetry.yaml) drives a real client, closes it
//     so the real reporter drains, and asserts on the payload the reporter
//     POSTed to an in-process telemetry endpoint.
//
// There is no test-local resolver, no synthetic not-found error and no
// harness-side exception mapping. Cases whose shape has no mapping FAIL the
// generator rather than being skipped.

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadYamlFile } from '../yaml-loader.js';
import { lookupErrorClass } from '../shared/error-mapping.js';
import {
  messageExpectations,
  redactedRowKeys,
  isRedactedMatcher,
  REDACTED_SELECTED_VALUE_PATTERN,
} from '../shared/message-and-redaction.js';
import { repeatSpec, repeatValueType } from '../shared/repeat.js';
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
import { detailsExpectation, isDetailsCase, type DetailsType } from '../shared/details.js';
import type { ContextTypes, NormalizedCase, YamlCase } from '../types.js';

interface SuiteEntry {
  yaml: string;
  /** Directory of the YAML relative to the repo root; default tests/eval. */
  dir?: string;
  out: string; // basename of generated file (e.g. "get.generated.test.ts")
  describe: string; // describe(...) label
}

const SUITES: SuiteEntry[] = [
  { yaml: 'get.yaml', out: 'get.generated.test.ts', describe: 'get' },
  { yaml: 'enabled.yaml', out: 'enabled.generated.test.ts', describe: 'enabled' },
  { yaml: 'get_or_raise.yaml', out: 'get_or_raise.generated.test.ts', describe: 'get_or_raise' },
  {
    yaml: 'get_feature_flag.yaml',
    out: 'get_feature_flag.generated.test.ts',
    describe: 'get_feature_flag',
  },
  {
    yaml: 'get_weighted_values.yaml',
    out: 'get_weighted_values.generated.test.ts',
    describe: 'get_weighted_values',
  },
  {
    yaml: 'context_precedence.yaml',
    out: 'context_precedence.generated.test.ts',
    describe: 'context_precedence',
  },
  {
    yaml: 'enabled_with_contexts.yaml',
    out: 'enabled_with_contexts.generated.test.ts',
    describe: 'enabled_with_contexts',
  },
  {
    yaml: 'datadir_environment.yaml',
    out: 'datadir_environment.generated.test.ts',
    describe: 'datadir_environment',
  },
  {
    yaml: 'datadir_value_type.yaml',
    out: 'datadir_value_type.generated.test.ts',
    describe: 'datadir_value_type',
  },
  {
    yaml: 'delivery_environment.yaml',
    out: 'delivery_environment.generated.test.ts',
    describe: 'delivery_environment',
  },
  { yaml: 'post.yaml', out: 'post.generated.test.ts', describe: 'post' },
  { yaml: 'telemetry.yaml', out: 'telemetry.generated.test.ts', describe: 'telemetry' },
  {
    yaml: 'dev_overrides.yaml',
    out: 'dev_overrides.generated.test.ts',
    describe: 'dev_overrides',
  },
];

const GENERATOR_PATH = 'integration-test-data/generators/src/targets/node.ts';

/**
 * Cases sdk-node cannot express through its public API, with the reason
 * (mirrors java.ts). Each entry still renders a real test body but is emitted
 * as `it.skip(...)` preceded by the reason, so the gap is visible in every
 * test report instead of being faked green. Keyed by "<yaml>::<case name>".
 * A key listed here that no longer matches a case fails the generator.
 */
const UNSUPPORTED: Record<string, string> = {
  'get_or_raise.yaml::deprecated on_init_failure raise behaves as fail when every delivery leg refuses the connection':
    'sdk-node has no legacy on_init_failure spellings to keep as aliases (init-failure design B.2: "node: none")',
  'get_or_raise.yaml::deprecated on_init_failure return behaves as continue when every delivery leg refuses the connection':
    'sdk-node has no legacy on_init_failure spellings to keep as aliases (init-failure design B.2: "node: none")',
};

class GeneratorError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'GeneratorError';
  }
}

interface RenderedCase {
  source: string; // a complete `it(...)` block, indented two spaces
}

interface RenderResult {
  rendered: RenderedCase[];
}

/**
 * Format an arbitrary JS value as a TypeScript literal. Mirrors what
 * `JSON.stringify` would do for primitives, arrays, and plain objects, but
 * uses unquoted JS-identifier keys when possible so the emitted code reads
 * like hand-authored TypeScript.
 */
export function tsLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'undefined';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? value.toString() : 'NaN';
  if (typeof value === 'string') return tsStringLiteral(value);
  if (Array.isArray(value)) {
    return '[' + value.map(tsLiteral).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${tsObjectKey(k)}: ${tsLiteral(v)}`,
    );
    return '{ ' + entries.join(', ') + ' }';
  }
  return tsStringLiteral(String(value));
}

const JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function tsObjectKey(key: string): string {
  if (JS_IDENT_RE.test(key)) return key;
  return tsStringLiteral(key);
}

/** Quote a string with double quotes, escaping the usual suspects. */
export function tsStringLiteral(s: string): string {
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
    } else if (code < 0x20) {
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

/**
 * Quote a string for use as the description of `it(...)`. Vitest accepts
 * any string verbatim — no sanitization needed — but we still escape
 * embedded backticks/quotes via the standard double-quote literal helper.
 */
function describeLabel(name: string): string {
  return tsStringLiteral(name ?? '');
}

/**
 * Render the bodies of a suite's cases. Throws on unmappable cases so the
 * generator stops with a clear pointer instead of emitting a silent skip.
 * Every YAML case produces one `it(...)` — no omissions.
 */
function renderCases(
  yamlBasename: string,
  cases: NormalizedCase[],
  unsupportedSeen: Set<string>,
): RenderResult {
  const rendered: RenderedCase[] = [];

  for (const nc of cases) {
    const kase = nc.raw;
    let body: string;
    let testTimeout = '';
    try {
      const r = renderBody(yamlBasename, kase);
      body = r.body;
      testTimeout = r.timeoutMs ? `, ${r.timeoutMs}` : '';
    } catch (e) {
      throw new GeneratorError(
        `[${yamlBasename}] case "${kase.name ?? ''}": ${(e as Error).message}`,
      );
    }

    const unsupportedKey = `${yamlBasename}::${kase.name ?? ''}`;
    let prefix = '';
    let itFn = 'it';
    if (Object.prototype.hasOwnProperty.call(UNSUPPORTED, unsupportedKey)) {
      unsupportedSeen.add(unsupportedKey);
      prefix = `\n  // unsupported by sdk-node: ${UNSUPPORTED[unsupportedKey]}`;
      itFn = 'it.skip';
    }
    const block = `${prefix}\n  ${itFn}(${describeLabel(kase.name ?? '')}, async () => {\n${body}  }${testTimeout});\n`;
    rendered.push({ source: block });
  }

  return { rendered };
}

interface RenderedBody {
  body: string;
  /** vitest per-test timeout, ms (init-failure cases). */
  timeoutMs?: number;
}

/**
 * Render the body of a single `it(...)` callback (4-space indented).
 */
/**
 * A `requires: xwing` case (opt-in qf2 suite only, shared/qf2.ts) renders its
 * body twice and picks one at run time with the SDK's own capability probe,
 * `xwingAvailable()` from the SDK-owned test/integration/qf2-runtime.ts.
 * Every other case renders exactly as before.
 */
function renderBody(yamlBasename: string, kase: YamlCase): RenderedBody {
  const requires = caseRequires(kase);
  if (requires === undefined) return renderBodyInner(yamlBasename, kase);
  if (yamlBasename !== QF2_CASES_FILE) throw new Error(`requires: is only supported in ${QF2_CASES_FILE}`);
  const { requires: _r, expected_without_xwing: alt, ...rest } = kase as YamlCase & { expected_without_xwing: YamlCase['expected'] };
  const withXwing = renderBodyInner(yamlBasename, rest as YamlCase);
  const without = renderBodyInner(yamlBasename, { ...rest, expected: alt } as YamlCase);
  if (withXwing.timeoutMs !== without.timeoutMs) throw new Error('requires: both branches must share a timeout');
  const indent = (body: string): string =>
    body
      .split('\n')
      .map((line) => (line.length > 0 ? '  ' + line : line))
      .join('\n');
  let body = `    if (await xwingAvailable()) {\n`;
  body += indent(withXwing.body);
  body += `    } else {\n`;
  body += indent(without.body);
  body += `    }\n`;
  return { body, ...(withXwing.timeoutMs ? { timeoutMs: withXwing.timeoutMs } : {}) };
}

function renderBodyInner(yamlBasename: string, kase: YamlCase): RenderedBody {
  const expected = kase.expected ?? {};

  if (yamlBasename === 'datadir_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    return renderDatadirBody(kase);
  }

  if (yamlBasename === 'datadir_value_type.yaml') {
    rejectKeysets(kase, yamlBasename);
    return renderDatadirValueTypeBody(kase);
  }

  if (yamlBasename === 'delivery_environment.yaml') {
    rejectKeysets(kase, yamlBasename);
    return renderDeliveryBody(kase);
  }

  // raw_value_type is a datadir-only field — see datadir_value_type.yaml. A
  // server-mode case carrying it would silently lose the raw-Value assertion,
  // so fail the generator loudly instead.
  if (Object.prototype.hasOwnProperty.call(expected, 'raw_value_type')) {
    throw new Error(
      `expected.raw_value_type is only valid in datadir_value_type.yaml, not ${yamlBasename}`,
    );
  }

  if (yamlBasename === 'post.yaml' || yamlBasename === 'telemetry.yaml') {
    return renderTelemetryBody(kase);
  }

  // Init-failure cases (qfg-9p4i.6) build a real `new Quonfig({...})` with
  // the onInitFailure / initTimeout / apiUrls options so the SDK's own init
  // path runs; see shared/init-failure.ts.
  if (isInitFailureCase(kase) && (kase.function ?? '').toString() === 'init') {
    rejectKeysets(kase, 'function: init');
    return renderInitFailureInitBody(kase);
  }

  if (isDetailsCase(kase)) {
    rejectKeysets(kase, 'function: get_details');
    return renderDetailsBody(kase);
  }

  return renderEvalBody(kase);
}

/** YAML type -> sdk-node public typed details getter (no default parameter). */
const DETAILS_GETTERS: Record<DetailsType, string> = {
  STRING: 'getStringDetails',
  INT: 'getNumberDetails',
  DOUBLE: 'getNumberDetails',
  BOOLEAN: 'getBoolDetails',
  STRING_LIST: 'getStringListDetails',
  JSON: 'getJSONDetails',
};

/**
 * get_details (qfg-8seuf.29.17, shared/details.ts): the public typed details
 * getter on the client init() returned under on_init_failure continue.
 */
function renderDetailsBody(kase: YamlCase): RenderedBody {
  const d = detailsExpectation(kase);
  const ic = initFailureClient(kase);
  assertGetterAfterContinue(ic);
  const body = wrapEnv(kase, '    ', (i) => {
    const j = i + '  ';
    let out = `${i}const init = await initFailureClient(${initFailureArgs(ic)});\n`;
    out += `${i}try {\n`;
    out += `${j}expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();\n`;
    out += `${j}const details = init.client.${DETAILS_GETTERS[d.type]}(${tsStringLiteral(d.key)});\n`;
    out += `${j}expect(details.reason).toBe(${tsStringLiteral(d.reason)});\n`;
    out += `${j}expect(details.errorCode).toBe(${tsStringLiteral(d.errorCode)});\n`;
    out += `${j}expect(details.value ?? null).toBeNull();\n`;
    out += `${i}} finally {\n`;
    out += `${j}await init.close();\n`;
    out += `${i}}\n`;
    return out;
  });
  return { body, timeoutMs: INIT_FAILURE_TEST_TIMEOUT_MS };
}

// ---------------------------------------------------------------------------
// Eval cases: public client, typed getters, real context tiers
// ---------------------------------------------------------------------------

/** YAML `type:` -> the public typed getter on `Quonfig` / `BoundQuonfig`. */
const TYPED_GETTERS: Record<string, string> = {
  STRING: 'getString',
  // sdk-node 2.0 (qfg-zvyy): getInt is the INT getter (a whole double within
  // +/-(2^53-1) converts, 3.9 / 1e300 / 2^53 are type mismatches); getNumber
  // reads int or double as they are, so it is the DOUBLE getter.
  INT: 'getInt',
  DOUBLE: 'getNumber',
  BOOL: 'getBool',
  BOOLEAN: 'getBool',
  STRING_LIST: 'getStringList',
  JSON: 'getJSON',
  DURATION: 'getDuration',
};

const EVAL_FUNCTIONS = new Set(['get', 'get_or_raise', 'get_feature_flag', 'enabled']);

/** Map the cross-SDK `on_no_default` integer to Node's `onNoDefault` option. */
function onNoDefaultOption(val: unknown): string {
  if (val === 0) return 'ignore';
  if (val === 1 || val === 2) return 'warn';
  throw new Error(`unsupported client_overrides.on_no_default=${JSON.stringify(val)}`);
}

/** The case's context tiers, untouched (no pre-merge). */
function contextTiers(kase: YamlCase): {
  global?: ContextTypes;
  block?: ContextTypes;
  local?: ContextTypes;
} {
  const c = kase.contexts ?? {};
  const nonEmpty = (t: ContextTypes | undefined): ContextTypes | undefined =>
    t && typeof t === 'object' && Object.keys(t).length > 0 ? t : undefined;
  return { global: nonEmpty(c.global), block: nonEmpty(c.block), local: nonEmpty(c.local) };
}

/**
 * Client options for an eval case: the YAML `client_overrides` plus the
 * global context tier. `{}` means the shared customer-default client.
 */
function evalClientOptions(kase: YamlCase): string {
  const overrides = kase.client_overrides ?? {};
  const opts: string[] = [];
  for (const k of Object.keys(overrides)) {
    if (k !== 'on_no_default') {
      throw new Error(`unsupported client_overrides.${k} on an eval case`);
    }
  }
  if ('on_no_default' in overrides) {
    opts.push(`onNoDefault: ${tsStringLiteral(onNoDefaultOption(overrides.on_no_default))}`);
  }
  const { global } = contextTiers(kase);
  if (global) opts.push(`globalContext: ${tsLiteral(global)}`);
  return opts.length === 0 ? '{}' : `{ ${opts.join(', ')} }`;
}

/**
 * The public call for a case, against `recv` (`client`, or `scope` when a
 * block context is bound). Local context is the per-call argument.
 */
function publicCall(kase: YamlCase, recv: string, key: string): string {
  const input = kase.input ?? {};
  const fn = (kase.function ?? 'get').toString();
  if (!EVAL_FUNCTIONS.has(fn)) {
    throw new Error(`no public Node call for function: ${fn}`);
  }
  const { local } = contextTiers(kase);
  const keyLit = tsStringLiteral(key);
  const localLit = local ? tsLiteral(local) : undefined;
  const hasDefault = Object.prototype.hasOwnProperty.call(input, 'default');

  if (fn === 'enabled') {
    if (hasDefault) throw new Error('function: enabled with input.default has no public Node call');
    return `${recv}.isEnabled(${keyLit}${localLit ? `, ${localLit}` : ''})`;
  }

  const yamlType = kase.type === undefined ? undefined : String(kase.type).toUpperCase();
  let method = 'get';
  if (yamlType !== undefined) {
    const typed = TYPED_GETTERS[yamlType];
    if (!typed) throw new Error(`no Node typed getter for type: ${yamlType}`);
    method = typed;
  }

  if (hasDefault) {
    // The typed getter with a default (qfg-zvyy, sdk-node 2.0): only a typed
    // call can tell a wrong-type value from a found one, so a defaulted case
    // never goes through the untyped `get(key, contexts, default)`. DURATION
    // defaults are integer ms (the YAML unit), which is also what Node
    // returns for a duration.
    const def = (input as { default?: unknown }).default;
    return `${recv}.${method}(${keyLit}, ${localLit ?? 'undefined'}, ${tsLiteral(def)})`;
  }

  return `${recv}.${method}(${keyLit}${localLit ? `, ${localLit}` : ''})`;
}

/**
 * The case's env as a TS object literal, or null when it sets nothing:
 * `env_vars` as string literals, then each `keysets:` entry as a
 * qf1TestKeyset(...) call that derives the test keys at run time
 * (shared/qf1.ts).
 */
function envObjectLiteral(kase: YamlCase): string | null {
  const envVars = kase.env_vars && typeof kase.env_vars === 'object' ? stringifyEnvVars(kase.env_vars) : {};
  const entries = Object.entries(envVars).map(([k, v]) => `${tsObjectKey(k)}: ${tsStringLiteral(v)}`);
  for (const ks of caseKeysets(kase)) {
    // A keyset holding a qf2 test key (opt-in qf2 suite) uses qf2TestKeyset,
    // which derives labels of both formats; qf1-only keysets are unchanged.
    const helper = hasQf2Label(ks.labels) ? 'qf2TestKeyset' : 'qf1TestKeyset';
    entries.push(`${tsObjectKey(ks.name)}: ${helper}(${ks.labels.map(tsStringLiteral).join(', ')})`);
  }
  return entries.length === 0 ? null : `{ ${entries.join(', ')} }`;
}

/** Wrap `inner` (already indented by `indent + 2`) in a withEnv block if needed. */
function wrapEnv(kase: YamlCase, indent: string, inner: (indent: string) => string): string {
  const env = envObjectLiteral(kase);
  if (env !== null) {
    let out = `${indent}await withEnv(${env}, async () => {\n`;
    out += inner(indent + '  ');
    out += `${indent}});\n`;
    return out;
  }
  return inner(indent);
}

function renderEvalBody(kase: YamlCase): RenderedBody {
  const expected = kase.expected ?? {};
  // Rejects message_contains/message_excludes on a non-raise case.
  messageExpectations(expected);
  const input = kase.input ?? {};
  const key = (input.key ?? input.flag) as string | undefined;
  if (!key || key.toString().length === 0) {
    throw new Error('case has no input.key/flag');
  }
  const { block } = contextTiers(kase);
  const recv = block ? 'scope' : 'client';
  const call = publicCall(kase, recv, key);
  const initClient = isInitFailureCase(kase) ? initFailureClient(kase) : null;
  if (initClient) assertGetterAfterContinue(initClient);
  const optsLit = initClient ? '' : evalClientOptions(kase);

  let assertion: (indent: string) => string;
  const rspec = repeatSpec(kase);
  if (rspec) {
    // repeat + values_seen (qfg-t9wo): evaluate N times, assert the SET of
    // values seen equals values_seen exactly (order-free).
    repeatValueType(kase, rspec);
    assertion = (i) =>
      `${i}const seen = new Set<unknown>();\n` +
      `${i}for (let i = 0; i < ${rspec.repeat}; i++) seen.add(${call});\n` +
      `${i}expect(seen).toEqual(new Set(${tsLiteral(rspec.valuesSeen)}));\n`;
  } else if (expected.status === 'raise') {
    const errKey = expected.error;
    if (typeof errKey !== 'string' || errKey.length === 0) {
      throw new Error('expected.status: raise but no expected.error provided');
    }
    const errClass = lookupErrorClass('node', errKey);
    if (!errClass) {
      throw new Error(
        `no Node error mapping for expected.error="${errKey}". ` +
          `Add it to src/shared/error-mapping.ts (NODE_ERRORS) or remove the case from YAML.`,
      );
    }
    // errClass is a message matcher (sdk-node throws plain Error): it pins
    // WHICH failure raised, not just that something did.
    const msg = messageExpectations(expected);
    assertion = (i) => {
      let a = `${i}expect(() => ${call}).toThrow(${errClass});\n`;
      if (msg.contains.length === 0 && msg.excludes.length === 0) return a;
      // message_contains / message_excludes: inspect the raised message.
      a += `${i}let raised: unknown;\n`;
      a += `${i}try {\n${i}  ${call};\n${i}} catch (e) {\n${i}  raised = e;\n${i}}\n`;
      a += `${i}const raisedMessage = String((raised as Error | undefined)?.message);\n`;
      for (const sub of msg.contains) a += `${i}expect(raisedMessage).toContain(${tsStringLiteral(sub)});\n`;
      for (const sub of msg.excludes) a += `${i}expect(raisedMessage).not.toContain(${tsStringLiteral(sub)});\n`;
      return a;
    };
  } else if (Object.prototype.hasOwnProperty.call(expected, 'millis')) {
    const millis = expected.millis;
    if (typeof millis !== 'number' || !Number.isInteger(millis)) {
      throw new Error(`expected.millis must be an integer, got ${String(millis)}`);
    }
    assertion = (i) => `${i}expect(${call}).toBe(${millis});\n`;
  } else if (Object.prototype.hasOwnProperty.call(expected, 'value')) {
    const v = expected.value;
    const deep = Array.isArray(v) || (v !== null && typeof v === 'object');
    assertion = (i) => `${i}expect(${call}).${deep ? 'toEqual' : 'toBe'}(${tsLiteral(v)});\n`;
  } else {
    throw new Error('case has no expected.value, expected.millis or raise expectation');
  }

  if (initClient) {
    if (contextTiers(kase).global) throw new Error('global context on an init-failure client is unsupported');
    const body = wrapEnv(kase, '    ', (i) => {
      const j = i + '  ';
      let out = `${i}const init = await initFailureClient(${initFailureArgs(initClient)});\n`;
      out += `${i}try {\n`;
      out += `${j}expect(init.error, "on_init_failure continue: init() must resolve").toBeUndefined();\n`;
      out += `${j}const client = init.client;\n`;
      if (block) out += `${j}const scope = client.withContext(${tsLiteral(block)});\n`;
      out += assertion(j);
      out += `${i}} finally {\n`;
      out += `${j}await init.close();\n`;
      out += `${i}}\n`;
      return out;
    });
    return { body, timeoutMs: INIT_FAILURE_TEST_TIMEOUT_MS };
  }

  const body = wrapEnv(kase, '    ', (i) => {
    let out = `${i}await withClient(${optsLit}, (client) => {\n`;
    const j = i + '  ';
    if (block) out += `${j}const scope = client.withContext(${tsLiteral(block)});\n`;
    out += assertion(j);
    out += `${i}});\n`;
    return out;
  });
  return { body };
}

const INIT_FAILURE_TEST_TIMEOUT_MS = 20000;

function initFailureArgs(ic: InitFailureClient): string {
  return (
    `${ic.onInitFailure === null ? 'undefined' : tsStringLiteral(ic.onInitFailure)}, ` +
    `${tsLiteral(ic.apiUrls)}, ${tsLiteral(ic.apiStatuses ?? [])}, ` +
    `${ic.apiBody === null ? 'undefined' : tsStringLiteral(ic.apiBody)}, ${ic.initTimeoutMs}`
  );
}

/**
 * function: init on an init-failure client. sdk-node keeps the client object
 * after a rejected init() (Decisions 4), so the rejection is caught and
 * checked: a QuonfigInitError (B.4) whose .reason is the YAML reason.
 */
function renderInitFailureInitBody(kase: YamlCase): RenderedBody {
  const ic = initFailureClient(kase);
  const want = initRaiseExpectation(kase);
  if (kase.input && Object.keys(kase.input).length > 0) throw new Error('function: init cases take no input');
  let body = '';
  body += `    const init = await initFailureClient(${initFailureArgs(ic)});\n`;
  body += `    try {\n`;
  body += `      expect(init.error, "init() must reject (on_init_failure ${ic.onInitFailure ?? 'default = fail'})").toBeDefined();\n`;
  body += `      expect((init.error as Error).name).toBe("QuonfigInitError");\n`;
  body += `      expect((init.error as { reason?: unknown }).reason).toBe(${tsStringLiteral(want.reason)});\n`;
  if (want.raisesWithinMs !== null) {
    body += `      expect(init.elapsedMs).toBeLessThan(${want.raisesWithinMs});\n`;
  }
  if (want.messageExcludes.length > 0) {
    // The message and every message down the .cause chain (Decision 9).
    body += `      const messages: string[] = [];\n`;
    body += `      for (let e: unknown = init.error; e !== undefined && e !== null; e = (e as { cause?: unknown }).cause) {\n`;
    body += `        messages.push(e instanceof Error ? e.message : String(e));\n`;
    body += `        if (messages.length > 20) break;\n`;
    body += `      }\n`;
    body += `      for (const m of messages) {\n`;
    for (const sub of want.messageExcludes) body += `        expect(m).not.toContain(${tsStringLiteral(sub)});\n`;
    body += `      }\n`;
  }
  body += `    } finally {\n`;
  body += `      await init.close();\n`;
  body += `    }\n`;
  return { body, timeoutMs: INIT_FAILURE_TEST_TIMEOUT_MS };
}

/**
 * Render a datadir_environment.yaml case body. Drives `new Quonfig({...})`
 * directly with `datadir`/`environment` overrides, then exercises it (or
 * asserts init rejects). No try/catch wrapper around success cases —
 * failures surface.
 */
function renderDatadirBody(kase: YamlCase): RenderedBody {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envVars = kase.env_vars;
  const func = (kase.function ?? 'get').toString();

  const opts: string[] = [`sdkKey: "test-unused"`];
  if ('datadir' in overrides) {
    opts.push(`datadir: TEST_DATA_DIR`);
  }
  if ('environment' in overrides) {
    opts.push(`environment: ${tsStringLiteral(String(overrides.environment))}`);
  }
  // Standard belt-and-braces options — we never want network/SSE in
  // datadir tests.
  opts.push(`enableSSE: false`);
  opts.push(`enablePolling: false`);
  opts.push(`collectEvaluationSummaries: false`);
  opts.push(`contextUploadMode: "none"`);
  const optsLit = `{ ${opts.join(', ')} }`;

  const useEnv = envVars && typeof envVars === 'object';

  let body = '';
  if (useEnv) {
    body += `    const __prev: Record<string, string | undefined> = {};\n`;
    body += `    const __envVars = ${tsLiteral(stringifyEnvVars(envVars))};\n`;
    body += `    for (const [k, v] of Object.entries(__envVars)) { __prev[k] = process.env[k]; process.env[k] = v; }\n`;
    body += `    try {\n`;
  }
  const indent = useEnv ? '      ' : '    ';

  if (func === 'init' && expected.status === 'raise') {
    const errKey = expected.error;
    if (typeof errKey !== 'string' || errKey.length === 0) {
      throw new Error('init raise case missing expected.error');
    }
    const errClass = lookupErrorClass('node', errKey);
    if (!errClass) {
      throw new Error(
        `no Node error mapping for expected.error="${errKey}" in datadir init case. ` +
          `Add it to src/shared/error-mapping.ts (NODE_ERRORS).`,
      );
    }
    body += `${indent}const client = new Quonfig(${optsLit});\n`;
    body += `${indent}await expect(client.init()).rejects.toThrow(${errClass});\n`;
  } else {
    const key = (input.key ?? input.flag) as string | undefined;
    if (!key || key.toString().length === 0) {
      throw new Error('datadir get-case has no input.key/flag');
    }
    if (!Object.prototype.hasOwnProperty.call(expected, 'value')) {
      throw new Error('datadir get-case has no expected.value');
    }
    const expLit = tsLiteral(expected.value);
    const expectedValue = expected.value;
    const assertion =
      Array.isArray(expectedValue) ||
      (expectedValue !== null && typeof expectedValue === 'object')
        ? 'toEqual'
        : 'toBe';
    body += `${indent}const client = new Quonfig(${optsLit});\n`;
    body += `${indent}await client.init();\n`;
    body += `${indent}expect(client.get(${tsStringLiteral(key)}, {})).${assertion}(${expLit});\n`;
  }

  if (useEnv) {
    body += `    } finally {\n`;
    body += `      for (const [k, v] of Object.entries(__prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }\n`;
    body += `    }\n`;
  }
  return { body };
}

/**
 * Render a datadir_value_type.yaml case body. Drives `new Quonfig({...})` in
 * datadir mode, asserts the public getter's coerced value, and — when
 * `expected.raw_value_type === "number"` — ALSO asserts the LOADED envelope's
 * raw Value (via the public `rawConfig(key)` accessor) is a real number, not
 * a string. The raw assertion is what structurally catches a datadir loader
 * that left int/double as on-disk strings; the getter assertion alone would
 * stay green because `unwrapValue` coerces.
 */
function renderDatadirValueTypeBody(kase: YamlCase): RenderedBody {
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

  const opts: string[] = [`sdkKey: "test-unused"`];
  if ('datadir' in overrides) {
    opts.push(`datadir: TEST_DATA_DIR`);
  }
  if ('environment' in overrides) {
    opts.push(`environment: ${tsStringLiteral(String(overrides.environment))}`);
  }
  opts.push(`enableSSE: false`);
  opts.push(`enablePolling: false`);
  opts.push(`collectEvaluationSummaries: false`);
  opts.push(`contextUploadMode: "none"`);
  const optsLit = `{ ${opts.join(', ')} }`;

  const keyLit = tsStringLiteral(key);
  const expLit = tsLiteral(expected.value);

  let body = '';
  body += `    const client = new Quonfig(${optsLit});\n`;
  body += `    await client.init();\n`;
  body += `    expect(client.get(${keyLit}, {})).toBe(${expLit});\n`;
  if (rawType === 'number') {
    // Inspect the LOADED envelope's raw Value, before unwrap. rawConfig is a
    // public accessor; the matched config is a simple single-rule ALWAYS_TRUE
    // config so the raw Value lives at default.rules[0].value.
    body += `    const __raw = client.rawConfig(${keyLit});\n`;
    body += `    expect(__raw, ${tsStringLiteral(`rawConfig(${key}) should be loaded`)}).toBeDefined();\n`;
    body += `    const __rawValue = __raw!.default.rules[0].value.value;\n`;
    body += `    expect(\n`;
    body += `      typeof __rawValue,\n`;
    body += `      \`datadir loader must coerce ${key} to a number, got \${typeof __rawValue} (\${JSON.stringify(__rawValue)})\`,\n`;
    body += `    ).toBe("number");\n`;
  }
  return { body };
}

/**
 * Render a delivery_environment.yaml case body. Cross-SDK DELIVERY-WIRE-SHAPE
 * gate (qfg-xpln): stands up a real node http server returning the literal
 * `envelope` JSON on `/api/v2/configs`, builds a real `new Quonfig({...})` in
 * SDK-key mode (NO environment pin unless client_overrides.environment is
 * set), awaits init (which installs the wire envelope), and asserts the
 * resolved boolean. Exercises the wire parse + meta.environment selection
 * path the datadir tests never touch.
 */
function renderDeliveryBody(kase: YamlCase): RenderedBody {
  const expected = kase.expected ?? {};
  const input = kase.input ?? {};
  const overrides = kase.client_overrides ?? {};
  const envelope = kase.envelope;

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
    `sdkKey: ${tsStringLiteral(sdkKey)}`,
    `apiUrls: [\`http://127.0.0.1:\${__port}\`]`,
    `enableSSE: false`,
    `fallbackPollEnabled: false`,
    `collectEvaluationSummaries: false`,
    `contextUploadMode: "none"`,
    `initTimeout: 5000`,
  ];
  if ('environment' in overrides) {
    opts.push(`environment: ${tsStringLiteral(String(overrides.environment))}`);
  }
  const optsLit = `{ ${opts.join(', ')} }`;

  let body = '';
  body += `    const __envelope = ${envelopeJson ? tsStringLiteral(envelopeJson) : '"{}"'};\n`;
  body += `    const { server: __server, port: __port } = await startDeliveryServer(__envelope);\n`;
  body += `    try {\n`;
  body += `      const client = new Quonfig(${optsLit});\n`;
  body += `      await client.init();\n`;
  body += `      try {\n`;
  body += `        expect(client.getBool(${tsStringLiteral(key)})).toBe(${expVal === true});\n`;
  body += `      } finally {\n`;
  body += `        await client.close();\n`;
  body += `      }\n`;
  body += `    } finally {\n`;
  body += `      await new Promise<void>((res) => __server.close(() => res()));\n`;
  body += `    }\n`;
  return { body };
}

// ---------------------------------------------------------------------------
// post.yaml / telemetry.yaml: real client, real reporter
// ---------------------------------------------------------------------------

/** YAML `:shape_only` etc. -> Node's `contextUploadMode` option value. */
function contextUploadModeOption(raw: unknown): string {
  const v = String(raw).replace(/^:/, '').toLowerCase();
  if (v === 'none') return 'none';
  if (v === 'shape_only' || v === 'shapes_only') return 'shapes_only';
  if (v === 'periodic_example') return 'periodic_example';
  throw new Error(`unsupported client_overrides.context_upload_mode=${JSON.stringify(raw)}`);
}

/**
 * Render a post.yaml / telemetry.yaml case. Builds a real client (with the
 * YAML's telemetry options), evaluates through public `get` exactly as a
 * customer would, closes the client so the real reporter drains, and asserts
 * the drained payload projected onto the YAML's `expected_data` shape.
 *
 *   evaluation_summary: data.keys evaluated with the case's context tiers;
 *                       data.keys_without_context with no context at all.
 *   context_shape / example_contexts: each record in `data` is the context of
 *                       one public evaluation (contexts reach the telemetry
 *                       collectors only through an evaluation).
 */
function renderTelemetryBody(kase: YamlCase): RenderedBody {
  const aggregator = (kase.aggregator ?? '').toString();
  if (!['evaluation_summary', 'context_shape', 'example_contexts'].includes(aggregator)) {
    throw new Error(`unsupported aggregator: ${JSON.stringify(kase.aggregator)}`);
  }
  if ((kase.endpoint ?? '').toString().length === 0) {
    throw new Error('post/telemetry case missing endpoint');
  }
  if (kase.env_vars) throw new Error('env_vars on a telemetry case is not supported');

  const overrides = kase.client_overrides ?? {};
  const opts: string[] = [];
  for (const [k, v] of Object.entries(overrides)) {
    if (k === 'collect_evaluation_summaries') {
      opts.push(`collectEvaluationSummaries: ${v === false ? 'false' : 'true'}`);
    } else if (k === 'context_upload_mode') {
      opts.push(`contextUploadMode: ${tsStringLiteral(contextUploadModeOption(v))}`);
    } else {
      throw new Error(`unsupported client_overrides.${k} on a telemetry case`);
    }
  }
  const { global, block, local } = contextTiers(kase);
  if (global) opts.push(`globalContext: ${tsLiteral(global)}`);
  const optsLit = opts.length === 0 ? '{}' : `{ ${opts.join(', ')} }`;

  const data = Object.prototype.hasOwnProperty.call(kase, 'data') ? kase.data : null;
  const expectedData = Object.prototype.hasOwnProperty.call(kase, 'expected_data')
    ? kase.expected_data
    : null;

  const i = '      ';
  let calls = '';
  if (aggregator === 'evaluation_summary') {
    const payload = (data ?? {}) as { keys?: unknown; keys_without_context?: unknown };
    for (const k of Object.keys(payload)) {
      if (k !== 'keys' && k !== 'keys_without_context') {
        throw new Error(`unsupported evaluation_summary data.${k}`);
      }
    }
    const keys = (payload.keys ?? []) as string[];
    const bare = (payload.keys_without_context ?? []) as string[];
    if (block) calls += `${i}const scope = client.withContext(${tsLiteral(block)});\n`;
    const recv = block ? 'scope' : 'client';
    const localArg = local ? `, ${tsLiteral(local)}` : '';
    for (const key of keys) {
      const keyLit = tsStringLiteral(String(key));
      calls += `${i}observed.set(${keyLit}, ${recv}.get(${keyLit}${localArg}));\n`;
    }
    for (const key of bare) {
      const keyLit = tsStringLiteral(String(key));
      calls += `${i}observed.set(${keyLit}, client.get(${keyLit}));\n`;
    }
  } else {
    if (block || local) {
      throw new Error(`${aggregator} cases carry their contexts in data, not contexts:`);
    }
    const records =
      data === null || data === undefined ? [] : Array.isArray(data) ? data : [data];
    for (const rec of records) {
      calls += `${i}client.get(TELEMETRY_PROBE_KEY, ${tsLiteral(rec)});\n`;
    }
  }

  // keysets: the secret must decrypt for its evaluation to be counted; the
  // env stays set until the client has closed and the reporter drained.
  const env = envObjectLiteral(kase);
  let body = '';
  body += `    const observed = new Map<string, unknown>();\n`;
  if (env !== null) {
    body += `    const posted = await withEnvResult(${env}, () => collectTelemetry(${optsLit}, (client) => {\n`;
    body += calls;
    body += `    }));\n`;
  } else {
    body += `    const posted = await collectTelemetry(${optsLit}, (client) => {\n`;
    body += calls;
    body += `    });\n`;
  }
  // selected_value {redacted: true} rows match {string: "*****<5 hex>"}
  // (redaction shape only; the hash input is not pinned).
  const redacted = redactedRowKeys(expectedData);
  if (redacted.length > 0 && aggregator !== 'evaluation_summary') {
    throw new Error('selected_value {redacted: true} is only valid for evaluation_summary');
  }
  const expectedLit =
    redacted.length === 0
      ? tsLiteral(expectedData)
      : '[' +
        (expectedData as Array<Record<string, unknown>>)
          .map((row) => {
            if (!isRedactedMatcher(row.selected_value)) return tsLiteral(row);
            const entries = Object.entries(row).map(([k, v]) =>
              k === 'selected_value'
                ? `${tsObjectKey(k)}: { string: expect.stringMatching(/${REDACTED_SELECTED_VALUE_PATTERN}/) }`
                : `${tsObjectKey(k)}: ${tsLiteral(v)}`,
            );
            return '{ ' + entries.join(', ') + ' }';
          })
          .join(', ') +
        ']';
  body += `    expect(telemetryPost(posted, ${tsStringLiteral(aggregator)}, observed)).toEqual(${expectedLit});\n`;
  return { body };
}

/** Returns true iff any rendered case body uses the init-failure helper. */
function suiteUsesInitFailureClient(rendered: RenderedCase[]): boolean {
  return rendered.some((r) => r.source.includes('await initFailureClient('));
}

function stringifyEnvVars(env: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    out[String(k)] = v === null || v === undefined ? '' : String(v);
  }
  return out;
}

function renderFile(suite: SuiteEntry, result: RenderResult): string {
  const isDatadir =
    suite.yaml === 'datadir_environment.yaml' ||
    suite.yaml === 'datadir_value_type.yaml';
  const isDelivery = suite.yaml === 'delivery_environment.yaml';
  const isPost = suite.yaml === 'post.yaml' || suite.yaml === 'telemetry.yaml';

  let out = '';
  out += `// Code generated from integration-test-data/${suite.dir ?? 'tests/eval'}/${suite.yaml}. DO NOT EDIT.\n`;
  out += `// Regenerate with:\n`;
  out += `//   cd integration-test-data/generators && npm run generate -- --target=node${suite.dir ? ' --with=qf2' : ''}\n`;
  out += `// Source: ${GENERATOR_PATH}\n`;
  out += `\n`;

  if (isDelivery) {
    out += `import { describe, it, expect } from "vitest";\n`;
    out += `import * as http from "node:http";\n`;
    out += `import type { AddressInfo } from "node:net";\n`;
    out += `import { Quonfig } from "../../src/quonfig";\n`;
    out += `\n`;
    out += `// Stand up a mock api-delivery returning the literal wire envelope on\n`;
    out += `// /api/v2/configs (the exact shape api-delivery emits in SDK-key mode).\n`;
    out += `function startDeliveryServer(\n`;
    out += `  envelopeJson: string\n`;
    out += `): Promise<{ server: http.Server; port: number }> {\n`;
    out += `  return new Promise((resolve) => {\n`;
    out += `    const server = http.createServer((req, res) => {\n`;
    out += `      if (req.url?.startsWith("/api/v2/configs")) {\n`;
    out += `        res.writeHead(200, {\n`;
    out += `          "Content-Type": "application/json",\n`;
    out += `          ETag: '"v1"',\n`;
    out += `        });\n`;
    out += `        res.end(envelopeJson);\n`;
    out += `        return;\n`;
    out += `      }\n`;
    out += `      res.writeHead(404);\n`;
    out += `      res.end();\n`;
    out += `    });\n`;
    out += `    server.listen(0, "127.0.0.1", () => {\n`;
    out += `      const addr = server.address() as AddressInfo;\n`;
    out += `      resolve({ server, port: addr.port });\n`;
    out += `    });\n`;
    out += `  });\n`;
    out += `}\n`;
    out += `\n`;
    out += `describe(${tsStringLiteral(suite.describe)}, () => {\n`;
    for (const r of result.rendered) {
      out += r.source;
    }
    out += `});\n`;
    return out;
  }

  if (isDatadir) {
    out += `import { describe, it, expect } from "vitest";\n`;
    out += `import * as path from "path";\n`;
    out += `import { Quonfig } from "../../src/quonfig";\n`;
    out += `\n`;
    out += `const TEST_DATA_DIR = path.resolve(\n`;
    out += `  __dirname,\n`;
    out += `  "../../../integration-test-data/data/integration-tests"\n`;
    out += `);\n`;
    out += `\n`;
    out += `describe(${tsStringLiteral(suite.describe)}, () => {\n`;
    for (const r of result.rendered) {
      out += r.source;
    }
    out += `});\n`;
    return out;
  }

  // Every other suite drives the public client through setup.ts, which only
  // BUILDS clients (shared customer-default client, fresh client for
  // overrides, telemetry client + endpoint). It evaluates nothing itself.
  out += `import { describe, it, expect } from "vitest";\n`;
  const usesQf1Keysets = result.rendered.some((r) => r.source.includes('qf1TestKeyset('));
  const usesQf2Keysets = result.rendered.some((r) => r.source.includes('qf2TestKeyset('));
  if (usesQf1Keysets || usesQf2Keysets) out += `import { createHash } from "node:crypto";\n`;
  if (result.rendered.some((r) => r.source.includes('xwingAvailable()'))) {
    out += `import { xwingAvailable } from "./qf2-runtime";\n`;
  }
  if (isPost) {
    out += `import { collectTelemetry, telemetryPost, TELEMETRY_PROBE_KEY } from "./setup";\n`;
    if (result.rendered.some((r) => r.source.includes('withEnvResult('))) {
      out += NODE_WITH_ENV_RESULT_HELPER;
    }
  } else {
    const usesEnv = result.rendered.some((r) => r.source.includes('await withEnv('));
    out += usesEnv
      ? `import { withClient, withEnv } from "./setup";\n`
      : `import { withClient } from "./setup";\n`;
  }
  out += `\n`;

  if (!isPost) {
    if (suiteUsesInitFailureClient(result.rendered)) out += NODE_INIT_FAILURE_HELPER;
  }

  if (usesQf1Keysets) out += NODE_QF1_TEST_KEYSET_HELPER;
  if (usesQf2Keysets) out += NODE_QF2_TEST_KEYSET_HELPER;

  out += `describe(${tsStringLiteral(suite.describe)}, () => {\n`;
  for (const r of result.rendered) {
    out += r.source;
  }
  out += `});\n`;
  return out;
}

// qf1 test keys (shared/qf1.ts): the value of a QUONFIG_KEYSET* env var
// holding the test keys with these labels. A test key's private entry is
// "qf1-priv-" + base64url-no-pad(SHA-256("qf1 test vector private key: " +
// label)), exactly as tests/secrets/qf1-vectors.json derives it, so no key
// material is written into this file.
const NODE_QF1_TEST_KEYSET_HELPER = `function qf1TestKeyset(...labels: string[]): string {
  return labels
    .map((label) => "qf1-priv-" + createHash("sha256").update("qf1 test vector private key: " + label, "utf8").digest("base64url"))
    .join(",");
}

`;

// qf2 test keys (shared/qf2.ts): as qf1TestKeyset, but a label starting
// "qf2:" names a qf2 test key, whose private entry is "qf2-priv-" +
// base64url-no-pad(SHA-256("quonfig qf2 test vector: key " + label + " #0")),
// exactly as tests/secrets/qf2-vectors.json derives it. Other labels are qf1
// test keys.
const NODE_QF2_TEST_KEYSET_HELPER = `function qf2TestKeyset(...labels: string[]): string {
  return labels
    .map((label) =>
      label.startsWith("qf2:")
        ? "qf2-priv-" + createHash("sha256").update("quonfig qf2 test vector: key " + label.slice(4) + " #0", "utf8").digest("base64url")
        : "qf1-priv-" + createHash("sha256").update("qf1 test vector private key: " + label, "utf8").digest("base64url"),
    )
    .join(",");
}

`;

// Telemetry files import collectTelemetry, not withEnv; this sets the env for
// the whole collect (evaluations, close, drain) and returns its result.
const NODE_WITH_ENV_RESULT_HELPER = `
async function withEnvResult<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
`;

// Self-contained: the public Quonfig options from the init-failure spec
// (B.1: onInitFailure, initTimeout, apiUrls). onInitFailure undefined = not
// passed (the SDK default). apiStatuses non-empty = one local server per
// entry answering every request with that status (and apiBody, if set), used
// as the legs in order; a 0 entry is the verbatim leg apiUrls[i]. The rejection of init() is caught and returned; the
// client object survives it (Decisions 4).
const NODE_INIT_FAILURE_HELPER = `async function initFailureClient(
  onInitFailure: string | undefined,
  apiUrls: string[],
  apiStatuses: number[],
  apiBody: string | undefined,
  initTimeoutMs: number,
): Promise<{ client: any; error: unknown; elapsedMs: number; close: () => Promise<void> }> {
  const { Quonfig } = await import("../../src/quonfig");
  const http = await import("node:http");
  const servers: import("node:http").Server[] = [];
  let urls = apiUrls;
  if (apiStatuses.length > 0) {
    urls = [];
    for (const [i, status] of apiStatuses.entries()) {
      if (status === 0) {
        urls.push(apiUrls[i]);
        continue;
      }
      const server = http.createServer((_req, res) => {
        res.writeHead(status);
        res.end(apiBody);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      servers.push(server);
      urls.push(\`http://127.0.0.1:\${(server.address() as import("node:net").AddressInfo).port}\`);
    }
  }
  const opts: Record<string, unknown> = {
    sdkKey: "itd-init-failure",
    apiUrls: urls,
    initTimeout: initTimeoutMs,
    enableSSE: false,
    enablePolling: false,
    collectEvaluationSummaries: false,
    contextUploadMode: "none",
    onNoDefault: "error",
  };
  if (onInitFailure !== undefined) opts.onInitFailure = onInitFailure;
  const client = new Quonfig(opts as ConstructorParameters<typeof Quonfig>[0]);
  const start = Date.now();
  let error: unknown;
  try {
    await client.init();
  } catch (e) {
    error = e;
  }
  const elapsedMs = Date.now() - start;
  const close = async (): Promise<void> => {
    await client.close();
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  };
  return { client, error, elapsedMs, close };
}

`;

export interface NodeRunResult {
  written: { path: string; cases: number }[];
}

export interface NodeRunOptions {
  /** Also emit the opt-in qf2 suite (--with=qf2). */
  qf2?: boolean;
}

/**
 * The opt-in qf2 suite (tests/eval-qf2/secrets_qf2.yaml, bead qfg-71so0.2),
 * emitted only with --with=qf2. Its `requires: xwing` cases import
 * xwingAvailable() from test/integration/qf2-runtime.ts, which sdk-node
 * provides (its own capability probe, qf2 spec 9.4).
 */
const QF2_SUITE: SuiteEntry = {
  yaml: QF2_CASES_FILE,
  dir: QF2_CASES_DIR,
  out: 'secrets_qf2.generated.test.ts',
  describe: 'secrets_qf2',
};

/**
 * Entry point used by src/index.ts.
 *
 * @param dataRoot integration-test-data/tests/eval (absolute)
 * @param outDir   sdk-node/test/integration         (absolute)
 */
export function runNodeTarget(dataRoot: string, outDir: string, opts: NodeRunOptions = {}): NodeRunResult {
  mkdirSync(outDir, { recursive: true });
  const written: NodeRunResult['written'] = [];
  const unsupportedSeen = new Set<string>();
  const suites = opts.qf2 ? [...SUITES, QF2_SUITE] : SUITES;

  for (const suite of suites) {
    // dataRoot is <repo>/tests/eval; a suite with `dir` lives elsewhere in the repo.
    const yamlPath = suite.dir ? resolve(dataRoot, '..', '..', suite.dir, suite.yaml) : resolve(dataRoot, suite.yaml);
    const cases = loadYamlFile(yamlPath, suite.yaml);
    const result = renderCases(suite.yaml, cases, unsupportedSeen);
    const src = renderFile(suite, result);
    const outPath = resolve(outDir, suite.out);
    writeFileSync(outPath, src);
    written.push({ path: outPath, cases: result.rendered.length });
  }

  const stale = Object.keys(UNSUPPORTED).filter((k) => !unsupportedSeen.has(k));
  if (stale.length > 0) {
    throw new GeneratorError(`UNSUPPORTED entries match no case: ${stale.join('; ')}`);
  }

  return { written };
}
