// Ruby target, opt-in qf2 suite (--with=qf2, bead qfg-71so0.6): the suite is
// emitted only when asked, a `requires: xwing` case renders as an if/else on
// the SDK-owned IntegrationTestHelpers.xwing_available? probe, and the
// qf2_test_keyset helper is emitted. sdk-ruby's CI runs the generated tests,
// which is what proves the helper derives the same keys as shared/qf2.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRubyTarget } from '../targets/ruby.js';

const dataRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'eval');

function generate(qf2: boolean): { dir: string; files: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'ruby-qf2-'));
  runRubyTarget(dataRoot, dir, { qf2 });
  return { dir, files: readdirSync(dir).sort() };
}

test('ruby: without --with=qf2 no qf2 file is emitted', () => {
  const { dir, files } = generate(false);
  try {
    assert.ok(!files.includes('test_secrets_qf2.rb'));
    for (const f of files) assert.ok(!readFileSync(join(dir, f), 'utf8').includes('qf2_test_keyset'), f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ruby: --with=qf2 emits the suite, the probe branch and the key helper', () => {
  const { dir, files } = generate(true);
  try {
    assert.ok(files.includes('test_secrets_qf2.rb'));
    const suite = readFileSync(join(dir, 'test_secrets_qf2.rb'), 'utf8');
    assert.match(suite, /^# AUTO-GENERATED from integration-test-data\/tests\/eval-qf2\/secrets_qf2\.yaml\.$/m);
    assert.match(suite, /npm run generate -- --target=ruby --with=qf2$/m);
    assert.equal((suite.match(/^ {2}def test_/gm) ?? []).length, 7);
    // Exactly one case requires X-Wing, and it asserts both expectations.
    assert.equal((suite.match(/^ {4}if IntegrationTestHelpers\.xwing_available\?$/gm) ?? []).length, 1);
    assert.ok(suite.includes("assert_equal 'sk_test_mixed_keyset_value', actual"));
    assert.ok(suite.includes("qf2_test_keyset('QUONFIG_KEYSET_TEST/1', 'qf2:QUONFIG_KEYSET_TEST_MIXED key 2')"));
    assert.ok(suite.includes('"quonfig qf2 test vector: key #{label.delete_prefix(\'qf2:\')} #0"'));
    assert.ok(suite.includes('def qf1_test_keyset(*labels)'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
