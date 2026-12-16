// .NET target, opt-in qf2 suite (bead qfg-71so0.8): --with=qf2 emits
// SecretsQf2Tests.cs from tests/eval-qf2/secrets_qf2.yaml; without it the
// output is the same set of files as before. The `requires: xwing` case is an
// if/else on sdk-net's Qf2Runtime.XWingAvailable(), and the emitted
// Qf2TestKeyset helper derives keys exactly as shared/qf2.ts does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOTNET_QF2_TEST_KEYSET_HELPER, runDotnetTarget } from '../targets/dotnet.js';
import { QF2_TEST_KEY_SEED_PREFIX, QF2_TEST_KEY_SEED_SUFFIX } from './qf2.js';

const dataRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'eval');

function generate(qf2: boolean): { files: string[]; read: (f: string) => string; done: () => void } {
  const out = mkdtempSync(join(tmpdir(), 'dotnet-qf2-'));
  runDotnetTarget(dataRoot, out, { qf2 });
  return {
    files: readdirSync(out).sort(),
    read: (f) => readFileSync(join(out, f), 'utf8'),
    done: () => rmSync(out, { recursive: true, force: true }),
  };
}

test('without --with=qf2 the dotnet target emits no qf2 suite, and the other files are unchanged', () => {
  const plain = generate(false);
  const withQf2 = generate(true);
  try {
    assert.ok(!plain.files.includes('SecretsQf2Tests.cs'));
    assert.deepEqual(withQf2.files, [...plain.files, 'SecretsQf2Tests.cs'].sort());
    for (const f of plain.files) assert.equal(withQf2.read(f), plain.read(f), f);
  } finally {
    plain.done();
    withQf2.done();
  }
});

test('the qf2 suite renders every case, gating only requires: xwing on the SDK probe', () => {
  const g = generate(true);
  try {
    const src = g.read('SecretsQf2Tests.cs');
    assert.match(src, /^\/\/ AUTO-GENERATED from integration-test-data\/tests\/eval-qf2\/secrets_qf2\.yaml\. DO NOT EDIT\./);
    assert.ok(src.includes('npm run generate -- --target=dotnet --with=qf2'));
    assert.equal((src.match(/\[Fact\(/g) ?? []).length, 7);
    assert.equal((src.match(/Qf2Runtime\.XWingAvailable\(\)/g) ?? []).length, 1);
    const gated = src.slice(src.indexOf('if (Qf2Runtime.XWingAvailable())'));
    const elseAt = gated.indexOf('else');
    assert.ok(gated.slice(0, elseAt).includes('Assert.Equal("sk_test_mixed_keyset_value", actual);'));
    assert.ok(gated.slice(elseAt, gated.indexOf('[Fact(')).includes('Assert.Equal("DEFAULT", actual);'));
    // The mixed keyset uses the qf2 helper; qf1-only keysets keep the qf1 helper.
    assert.ok(src.includes('"QUONFIG_KEYSET_TEST_MIXED", Qf2TestKeyset("QUONFIG_KEYSET_TEST/1", "qf2:QUONFIG_KEYSET_TEST_MIXED key 2")'));
    assert.ok(src.includes('"QUONFIG_KEYSET_TEST", Qf1TestKeyset("QUONFIG_KEYSET_TEST/1")'));
    assert.ok(!src.includes('qf2-priv-') || src.split('qf2-priv-').length === 2, 'only the helper names the prefix');
  } finally {
    g.done();
  }
});

test('the emitted Qf2TestKeyset helper derives keys as shared/qf2.ts does', () => {
  assert.ok(DOTNET_QF2_TEST_KEYSET_HELPER.includes(JSON.stringify(QF2_TEST_KEY_SEED_PREFIX) + ' + label.Remove(0, 4) + ' + JSON.stringify(QF2_TEST_KEY_SEED_SUFFIX)));
  assert.ok(DOTNET_QF2_TEST_KEYSET_HELPER.includes('"qf1 test vector private key: " + label'));
  assert.ok(DOTNET_QF2_TEST_KEYSET_HELPER.includes(`label.StartsWith("qf2:", StringComparison.Ordinal)`));
});
