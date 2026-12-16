// PHP target (sdk-php, plan project/plans/2026-12-15-sdk-php.md section 8,
// D11): renders every suite, keeps the zero-skip rule, maps every error key
// to a Quonfig\Exception\ class, and fails the generator on shapes it cannot
// express. When a `php` binary is on PATH the generated files are also linted
// with `php -l`, and the emitted qf1TestKeyset helper is checked against
// shared/qf1.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { phpLiteral, renderPhpCase, runPhpTarget, PHP_QF1_TEST_KEYSET_HELPER } from '../targets/php.js';
import { lookupErrorClass } from './error-mapping.js';
import { loadYamlFile } from '../yaml-loader.js';
import { qf1TestKeysetValue } from './qf1.js';
import { goSuiteName } from './case-id.js';
import type { YamlCase } from '../types.js';

const dataRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'eval');

function phpAvailable(): boolean {
  try {
    execFileSync('php', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('PHP_ERRORS maps every error key to a Quonfig\\Exception class', () => {
  const want: Record<string, string> = {
    missing_default: 'Quonfig\\Exception\\MissingDefaultError',
    type_mismatch: 'Quonfig\\Exception\\TypeMismatchError',
    unable_to_coerce_env_var: 'Quonfig\\Exception\\EnvVarParseError',
    missing_env_var: 'Quonfig\\Exception\\MissingEnvVarError',
    unable_to_decrypt: 'Quonfig\\Exception\\DecryptionError',
    initialization_timeout: 'Quonfig\\Exception\\InitializationTimeoutError',
    missing_environment: 'Quonfig\\Exception\\MissingEnvironmentError',
    invalid_environment: 'Quonfig\\Exception\\InvalidEnvironmentError',
  };
  for (const [key, cls] of Object.entries(want)) {
    assert.equal(lookupErrorClass('php', key), cls, key);
  }
  assert.equal(lookupErrorClass('php', 'no_such_error'), undefined);
});

test('phpLiteral renders PHP literals', () => {
  assert.equal(phpLiteral(null), 'null');
  assert.equal(phpLiteral(true), 'true');
  assert.equal(phpLiteral(42), '42');
  assert.equal(phpLiteral(-1.5), '-1.5');
  assert.equal(phpLiteral("it's a \\ test"), "'it\\'s a \\\\ test'");
  assert.equal(phpLiteral('cost $5'), "'cost $5'");
  assert.equal(phpLiteral('a\nb$c"'), '"a\\nb\\$c\\""');
  assert.equal(phpLiteral('﻿x'), '"\\u{feff}x"');
  assert.equal(phpLiteral(['a', 1]), "['a', 1]");
  assert.equal(phpLiteral({ user: { key: 'u1' } }), "['user' => ['key' => 'u1']]");
  assert.equal(phpLiteral({}), '[]');
  // JSON mode keeps {} distinct from [] (plan D8.d).
  assert.equal(phpLiteral({}, { json: true }), 'new \\stdClass()');
  assert.equal(phpLiteral({ a: {}, b: [] }, { json: true }), "['a' => new \\stdClass(), 'b' => []]");
  // Float mode: an integral number is still a PHP float.
  assert.equal(phpLiteral(3, { float: true }), '3.0');
  assert.equal(phpLiteral(9.95, { float: true }), '9.95');
  assert.equal(phpLiteral(1e21, { float: true }), '1e+21');
  assert.throws(() => phpLiteral(Number.NaN), /not representable/);
});

test('an unmapped expected.error fails the generator', () => {
  const kase: YamlCase = {
    name: 'bogus',
    function: 'get_or_raise',
    type: 'STRING',
    input: { key: 'k' },
    expected: { status: 'raise', error: 'no_such_error' },
  };
  assert.throws(() => renderPhpCase('get_or_raise.yaml', kase), /PHP_ERRORS/);
});

test('an unknown type or function fails the generator', () => {
  assert.throws(
    () => renderPhpCase('get.yaml', { name: 'x', function: 'get', type: 'NOPE', input: { key: 'k' }, expected: { value: 1 } }),
    /no PHP typed getter/,
  );
  assert.throws(
    () => renderPhpCase('get.yaml', { name: 'x', function: 'frobnicate', type: 'STRING', input: { key: 'k' }, expected: { value: 1 } }),
    /unsupported function/,
  );
});

test('typed get_or_raise runs the typed getter on an onNoDefault error client', () => {
  const body = renderPhpCase('get_or_raise.yaml', {
    name: 'x',
    function: 'get_or_raise',
    type: 'STRING',
    input: { key: 'missing' },
    expected: { status: 'raise', error: 'missing_default' },
  });
  assert.match(body, /\$client = \$this->buildClient\(\['onNoDefault' => 'error'\]\);/);
  assert.match(body, /\$client->getString\('missing'\);/);
  assert.match(body, /catch \(\\Quonfig\\Exception\\MissingDefaultError \$e\)/);
});

test('function: enabled calls isEnabled (sdk-node name, parity review P8)', () => {
  const body = renderPhpCase('enabled.yaml', {
    name: 'x',
    function: 'enabled',
    input: { flag: 'f' },
    expected: { value: true },
  });
  assert.match(body, /\$client->isEnabled\('f'\)/);
  assert.doesNotMatch(body, /featureIsOn/);
});

test('a datadir override passes the datadir option (sdk-node name, parity review P7)', () => {
  const body = renderPhpCase('datadir_environment.yaml', {
    name: 'x',
    function: 'get',
    type: 'STRING',
    input: { key: 'james.test.key' },
    client_overrides: { datadir: 'integration-tests', environment: 'Production' },
    expected: { value: 'test4' },
  });
  assert.match(body, /'datadir' => \$this->dataDir\(\)/);
  assert.doesNotMatch(body, /'dataDir' =>/);
});

test('init failures assert the Ruby-named InitializationError classes (parity review P12)', () => {
  const src = readFileSync(new URL('../targets/php.ts', import.meta.url), 'utf8');
  assert.match(src, /'\\\\Quonfig\\\\Exception\\\\InitializationError'/);
  assert.match(src, /'\\\\Quonfig\\\\Exception\\\\InitializationTimeoutError'/);
});

test('renders every suite with one test per YAML case and no skips', () => {
  const out = mkdtempSync(join(tmpdir(), 'itd-php-'));
  try {
    const { written } = runPhpTarget(dataRoot, out);
    const yamls = readdirYaml();
    assert.deepEqual(
      written.map((w) => basename(w.path)).sort(),
      yamls.map((y) => `${goSuiteName(y)}Test.php`).sort(),
    );
    for (const w of written) {
      const yaml = yamls.find((y) => `${goSuiteName(y)}Test.php` === basename(w.path))!;
      const cases = loadYamlFile(resolve(dataRoot, yaml), yaml);
      const src = readFileSync(w.path, 'utf8');
      assert.ok(src.startsWith('<?php\n\ndeclare(strict_types=1);\n'), w.path);
      assert.match(src, /^namespace Quonfig\\Tests\\Integration;$/m);
      assert.match(src, new RegExp(`^final class ${goSuiteName(yaml)}Test extends IntegrationTestCase$`, 'm'));
      const methods = src.match(/^ {4}public function test\w+\(\): void$/gm) ?? [];
      assert.equal(methods.length, cases.length, `${yaml}: one test method per case`);
      assert.equal(w.cases, cases.length);
      const names = new Set(methods);
      assert.equal(names.size, methods.length, `${yaml}: method names are unique`);
      // Each method is preceded by `// <yaml name>` (verify.ts reads it).
      const lines = src.split('\n');
      const commented = lines
        .map((l, i) => (/^ {4}public function test/.test(l) ? (lines[i - 1] ?? '').trim() : null))
        .filter((l): l is string => l !== null);
      assert.deepEqual(
        commented,
        cases.map((c) => `// ${c.raw.name}`),
      );
      assert.doesNotMatch(src, /markTestSkipped|markTestIncomplete/);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('generated PHP passes php -l', { skip: phpAvailable() ? false : 'php not on PATH' }, () => {
  const out = mkdtempSync(join(tmpdir(), 'itd-php-lint-'));
  try {
    const { written } = runPhpTarget(dataRoot, out);
    for (const w of written) {
      execFileSync('php', ['-l', w.path], { stdio: 'pipe' });
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('emitted qf1TestKeyset matches shared/qf1.ts', { skip: phpAvailable() ? false : 'php not on PATH' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'itd-php-qf1-'));
  try {
    const labels = ['QUONFIG_KEYSET_TEST/1', 'QUONFIG_KEYSET_TEST_PROD/new'];
    const script = join(dir, 'qf1.php');
    writeFileSync(
      script,
      `<?php\nfinal class T\n{\n${PHP_QF1_TEST_KEYSET_HELPER}\n    public static function run(): string\n    {\n        return self::qf1TestKeyset(${labels.map((l) => `'${l}'`).join(', ')});\n    }\n}\necho T::run();\n`,
    );
    const got = execFileSync('php', [script], { encoding: 'utf8' });
    assert.equal(got, qf1TestKeysetValue(labels));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readdirYaml(): string[] {
  return readdirSync(dataRoot).filter((f) => f.endsWith('.yaml'));
}

test('JSON values compare with the strict assertJsonSame helper, not assertEquals', () => {
  const body = renderPhpCase('get.yaml', {
    name: 'json strict',
    function: 'get',
    type: 'JSON',
    input: { key: 'k' },
    expected: { value: { a: 1, b: 'c' } },
  });
  assert.match(body, /\$this->assertJsonSame\(\['a' => 1, 'b' => 'c'\], \$actual, /);
  assert.doesNotMatch(body, /assertEquals/);
});

test('the redacted selectedValue PCRE uses the D modifier so $ does not match before a newline', () => {
  const out = mkdtempSync(join(tmpdir(), 'php-target-redact-'));
  try {
    runPhpTarget(dataRoot, out);
    const src = readFileSync(join(out, 'TelemetryTest.php'), 'utf8');
    const lines = src.split('\n').filter((l) => l.includes('assertTelemetryPost(') && l.includes('[0-9a-f]{5}'));
    assert.ok(lines.length > 0, 'expected at least one redacted assertTelemetryPost call');
    for (const l of lines) assert.match(l, /\$\/D'\);$/, l);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('init-failure get_or_raise sets onNoDefault error like the eval path', () => {
  const body = renderPhpCase('get_or_raise.yaml', {
    name: 'get_or_raise after continue',
    client: 'config_client',
    function: 'get_or_raise',
    type: 'STRING',
    input: { key: 'any-key' },
    expected: { status: 'raise', error: 'missing_default' },
    client_overrides: {
      on_init_failure: 'continue',
      init_timeout_ms: 500,
      api_urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
    },
  } as YamlCase);
  assert.match(body, /\$this->initFailureClient\('continue', .*, 500, \['onNoDefault' => 'error'\]\);/);
});
