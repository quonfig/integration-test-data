// qf2 test data (bead qfg-71so0.2): the qf2 fixtures, the opt-in qf2 cases
// and their keysets agree with tests/secrets/qf2-vectors.json, and stay
// consistent with the qf1 corpus they run beside.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadYamlFile } from '../yaml-loader.js';
import { qf2Drift } from '../qf2-sync.js';
import { qf1Drift } from '../qf1-sync.js';
import { caseKeysets } from './qf1.js';
import { QF1_VECTORS_PATH, corpusKeysets, type Qf1Vectors } from './qf1-fixtures.js';
import { QF2_LABEL_PREFIX, caseRequires, qf2TestKeyEntry, testKeyEntry, testKeysetValue } from './qf2.js';
import {
  QF2_CASES_DIR,
  QF2_CASES_FILE,
  QF2_VECTORS_PATH,
  checkQf2Vectors,
  expectedQf2Value,
  qf2CorpusKeysets,
  qf2FixtureKeys,
  type Qf2Vectors,
} from './qf2-fixtures.js';
import type { NormalizedCase, YamlCase } from '../types.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const v1 = JSON.parse(readFileSync(resolve(repoRoot, QF1_VECTORS_PATH), 'utf8')) as Qf1Vectors;
const v2 = JSON.parse(readFileSync(resolve(repoRoot, QF2_VECTORS_PATH), 'utf8')) as Qf2Vectors;
const qf2Cases: NormalizedCase[] = loadYamlFile(resolve(repoRoot, QF2_CASES_DIR, QF2_CASES_FILE), QF2_CASES_FILE);
const evalCorpus: NormalizedCase[] = readdirSync(resolve(repoRoot, 'tests', 'eval'))
  .filter((f) => f.endsWith('.yaml'))
  .flatMap((f) => loadYamlFile(resolve(repoRoot, 'tests', 'eval', f), f));
const qf2Keys = new Set(qf2FixtureKeys().secrets);

// .gitleaks.toml exempts tests/secrets/qf2-vectors.json from secret scanning,
// so the file must stay the approved copy of project/plans/secrets-qf2/
// vectors.json. Changing it means changing this hash in the same reviewed PR.
// project fe8715d (qfg-71so0.1: qf2 spec and known-answer vectors).
const APPROVED_VECTORS_SHA256 = '49217b819a6ee37b47a6d935368ea3630b8403a3b54b91d7204760d68b104318';

test('tests/secrets/qf2-vectors.json is the approved vectors file', () => {
  const actual = createHash('sha256').update(readFileSync(resolve(repoRoot, QF2_VECTORS_PATH))).digest('hex');
  assert.equal(actual, APPROVED_VECTORS_SHA256);
});

test('qf2 fixtures (and quonfig.json) match what the vectors give', () => {
  assert.deepEqual(qf2Drift().problems, []);
  assert.deepEqual(qf1Drift().problems, []);
});

test('every qf2 test key is the label derivation the generated helpers implement', () => {
  checkQf2Vectors(v1, v2);
  for (const ks of v2.keysets) {
    for (const k of ks.keys) {
      if (k.version === 'qf2') assert.equal(qf2TestKeyEntry(k.label), k.privateKeyEntry, k.label);
    }
  }
  assert.equal(testKeyEntry(QF2_LABEL_PREFIX + 'QUONFIG_KEYSET_TEST key 1'), v2.keysets[0]!.keys[0]!.privateKeyEntry);
});

test('the qf2 corpus keysets are the qf1 corpus keysets plus the qf2 keysets the qf1 corpus does not name', () => {
  const qf1 = corpusKeysets(v1);
  const all = qf2CorpusKeysets(v1, v2);
  for (const [name, labels] of Object.entries(qf1)) assert.deepEqual(all[name], labels, name);
  const added = Object.keys(all).filter((n) => !(n in qf1));
  assert.deepEqual(added, ['QUONFIG_KEYSET_TEST_MIXED']);
  // The added keyset holds exactly the entries of the qf2 vectors' positiveEnv.
  const entries = (s: string): string[] => s.split(',').map((e) => e.trim()).filter((e) => e.length > 0).sort();
  assert.deepEqual(entries(testKeysetValue(all.QUONFIG_KEYSET_TEST_MIXED!)), entries(v2.positiveEnv.QUONFIG_KEYSET_TEST_MIXED ?? ''));
  // No qf1 case is touched: no case in tests/eval declares a qf2 key or a qf2-only keyset.
  for (const nc of evalCorpus) {
    for (const ks of caseKeysets(nc.raw)) {
      assert.ok(!added.includes(ks.name), `${nc.yamlBasename}: ${nc.raw.name} declares ${ks.name}`);
      assert.ok(!ks.labels.some((l) => l.startsWith(QF2_LABEL_PREFIX)), `${nc.yamlBasename}: ${nc.raw.name} declares a qf2 key`);
    }
  }
});

test('every qf2 case declares the qf2 corpus keysets', () => {
  const want = qf2CorpusKeysets(v1, v2);
  assert.ok(qf2Cases.length > 0);
  for (const nc of qf2Cases) {
    const got = caseKeysets(nc.raw);
    assert.deepEqual(Object.fromEntries(got.map((k) => [k.name, k.labels])), want, nc.raw.name);
  }
});

test('every qf2 case expects what the vectors say a read returns, with and without X-Wing', () => {
  for (const nc of qf2Cases) {
    const kase = nc.raw;
    const where = kase.name;
    const key = kase.input?.key;
    assert.ok(typeof key === 'string' && qf2Keys.has(key), `${where}: reads ${String(key)}, not a qf2 fixture`);
    assert.ok(Object.prototype.hasOwnProperty.call(kase.input, 'default'), `${where}: every qf2 case passes a default`);
    const withXwing = expectedQf2Value(v1, v2, key, true);
    const without = expectedQf2Value(v1, v2, key, false);
    assert.equal(kase.expected?.value, withXwing ?? kase.input?.default, where);
    const requires = caseRequires(kase);
    if (withXwing === without) {
      assert.equal(requires, undefined, `${where}: the result does not depend on X-Wing, so no requires:`);
    } else {
      assert.equal(requires, 'xwing', `${where}: the result depends on X-Wing, so requires: xwing`);
      const alt = (kase as { expected_without_xwing?: { value?: unknown } }).expected_without_xwing;
      assert.equal(alt?.value, without ?? kase.input?.default, where);
    }
  }
  for (const key of qf2Keys) {
    assert.ok(qf2Cases.some((nc) => nc.raw.input?.key === key), `no qf2 case reads ${key}`);
  }
});

test('no case in tests/eval reads a qf2 fixture or uses requires:', () => {
  for (const nc of evalCorpus) {
    const key = nc.raw.input?.key;
    assert.ok(!(typeof key === 'string' && qf2Keys.has(key)), `${nc.yamlBasename}: ${nc.raw.name}`);
    assert.equal(caseRequires(nc.raw), undefined, `${nc.yamlBasename}: ${nc.raw.name}`);
  }
});

test('requires: accepts only xwing, and only with expected_without_xwing', () => {
  const base = { name: 'x', expected: { value: 'a' } } as YamlCase;
  assert.equal(caseRequires(base), undefined);
  assert.equal(caseRequires({ ...base, requires: 'xwing', expected_without_xwing: { value: 'b' } } as YamlCase), 'xwing');
  assert.throws(() => caseRequires({ ...base, requires: 'mlkem', expected_without_xwing: {} } as YamlCase), /requires/);
  assert.throws(() => caseRequires({ ...base, requires: 'xwing' } as YamlCase), /expected_without_xwing/);
  assert.throws(() => caseRequires({ ...base, expected_without_xwing: { value: 'b' } } as YamlCase), /requires/);
});
