// Python target, opt-in qf2 suite (bead qfg-71so0.5): --with=qf2 emits
// test_secrets_qf2.py with one test per case, the requires: xwing case as an
// if/else on the SDK-owned xwing_available() probe, and a _qf2_test_keyset
// helper that derives the same entries as shared/qf2.ts. Without --with=qf2
// the output is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPythonTarget } from '../targets/python.js';
import { loadYamlFile } from '../yaml-loader.js';
import { QF2_CASES_DIR, QF2_CASES_FILE } from './qf2-fixtures.js';
import { testKeysetValue } from './qf2.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dataRoot = resolve(repoRoot, 'tests', 'eval');
const qf2Cases = loadYamlFile(resolve(repoRoot, QF2_CASES_DIR, QF2_CASES_FILE), QF2_CASES_FILE);

function generate(qf2: boolean): { dir: string; files: Map<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'py-qf2-'));
  runPythonTarget(dataRoot, dir, { qf2 });
  const files = new Map<string, string>();
  for (const f of readdirSync(dir)) files.set(f, readFileSync(join(dir, f), 'utf8'));
  return { dir, files };
}

function pythonAvailable(): boolean {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('without --with=qf2 the python output is unchanged and has no qf2 suite', () => {
  const plain = generate(false);
  const withQf2 = generate(true);
  try {
    assert.equal(plain.files.has('test_secrets_qf2.py'), false);
    assert.equal(withQf2.files.has('test_secrets_qf2.py'), true);
    for (const [name, src] of plain.files) assert.equal(withQf2.files.get(name), src, name);
    assert.equal(withQf2.files.size, plain.files.size + 1);
  } finally {
    rmSync(plain.dir, { recursive: true, force: true });
    rmSync(withQf2.dir, { recursive: true, force: true });
  }
});

test('the qf2 suite has one test per case and gates only requires: xwing on the probe', () => {
  const { dir, files } = generate(true);
  try {
    const src = files.get('test_secrets_qf2.py') ?? '';
    assert.match(src, /^# AUTO-GENERATED from integration-test-data\/tests\/eval-qf2\/secrets_qf2\.yaml\. DO NOT EDIT\.\n/);
    assert.match(src, /npm run generate -- --target=python --with=qf2\n/);
    assert.match(src, /\nfrom \.qf2_runtime import xwing_available\n/);
    assert.equal((src.match(/^def test_/gm) ?? []).length, qf2Cases.length);
    const gated = qf2Cases.filter((c) => (c.raw as { requires?: unknown }).requires !== undefined);
    assert.equal((src.match(/^ {4}if xwing_available\(\):$/gm) ?? []).length, gated.length);
    // Unformatted output (sdk-python runs ruff format on it): either quote style.
    assert.match(src, /assert result == ['"]sk_test_mixed_keyset_value['"]\n[\s\S]*?\n {4}else:\n[\s\S]*?assert result == ['"]DEFAULT['"]/);
    assert.ok(!src.includes('pytest.skip'), 'no skips');
    assert.ok(!/qf[12]-priv-[A-Za-z0-9_-]{43}/.test(src), 'no key material written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the emitted _qf2_test_keyset derives the same entries as shared/qf2.ts', { skip: !pythonAvailable() && 'python3 not on PATH' }, () => {
  const { dir, files } = generate(true);
  try {
    const src = files.get('test_secrets_qf2.py') ?? '';
    const start = src.indexOf('def _qf2_test_keyset(');
    const end = src.indexOf('\n\n\n', start);
    assert.ok(start >= 0 && end > start);
    const helper = src.slice(start, end);
    const labels = ['QUONFIG_KEYSET_TEST/1', 'qf2:QUONFIG_KEYSET_TEST_MIXED key 2'];
    const script = `import base64, hashlib, sys\n${helper}\nsys.stdout.write(_qf2_test_keyset(*sys.argv[1:]))\n`;
    const out = execFileSync('python3', ['-I', '-c', script, ...labels], { encoding: 'utf8' });
    assert.equal(out, testKeysetValue(labels));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
