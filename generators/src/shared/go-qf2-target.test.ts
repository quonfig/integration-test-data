// Go target, opt-in qf2 suite (--with=qf2, bead qfg-71so0.3): the suite is
// emitted only when asked, a `requires: xwing` case renders as an if/else on
// the SDK-owned xwingAvailable() probe, and the qf2TestKeyset helper is
// emitted. sdk-go's CI runs the generated tests, which is what proves the
// helper derives the same keys as shared/qf2.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGoTarget } from '../targets/go.js';

const dataRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'eval');

function generate(qf2: boolean): { dir: string; files: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'go-qf2-'));
  runGoTarget(dataRoot, dir, { qf2 });
  return { dir, files: readdirSync(dir).sort() };
}

test('go: without --with=qf2 no qf2 file is emitted', () => {
  const { dir, files } = generate(false);
  try {
    assert.ok(!files.includes('secrets_qf2_generated_test.go'));
    assert.ok(!files.includes('qf2_test_keys_generated_test.go'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('go: --with=qf2 emits the suite, the probe branch and the key helper', () => {
  const { dir, files } = generate(true);
  try {
    assert.ok(files.includes('secrets_qf2_generated_test.go'));
    assert.ok(files.includes('qf2_test_keys_generated_test.go'));
    const suite = readFileSync(join(dir, 'secrets_qf2_generated_test.go'), 'utf8');
    assert.match(suite, /^\/\/ Code generated from integration-test-data\/tests\/eval-qf2\/secrets_qf2\.yaml\. DO NOT EDIT\./);
    assert.equal((suite.match(/^func TestSecretsQf2_/gm) ?? []).length, 7);
    // Exactly one case requires X-Wing, and it asserts both expectations.
    assert.equal((suite.match(/\tif xwingAvailable\(\) \{\n/g) ?? []).length, 1);
    assert.ok(suite.includes('want := "sk_test_mixed_keyset_value"'));
    assert.ok(suite.includes('qf2TestKeyset("QUONFIG_KEYSET_TEST/1", "qf2:QUONFIG_KEYSET_TEST_MIXED key 2")'));
    const helper = readFileSync(join(dir, 'qf2_test_keys_generated_test.go'), 'utf8');
    assert.ok(helper.includes('"quonfig qf2 test vector: key " + rest + " #0"'));
    assert.ok(helper.includes('entries = append(entries, qf1TestKeyset(label))'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
