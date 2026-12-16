// The qf2 fixtures of data/integration-tests, derived from
// tests/secrets/qf2-vectors.json (bead qfg-71so0.2), next to the qf1 ones
// (shared/qf1-fixtures.ts). Nothing here is hand-copied: every ciphertext
// and public key comes out of the vectors file, and `npm run qf2:sync`
// rewrites the fixture files from it. `npm run qf2:check` (and
// shared/qf2.test.ts) fails when a fixture on disk differs from what this
// module renders.
//
// tests/secrets/qf2-vectors.json is a byte-identical copy of
// project/plans/secrets-qf2/vectors.json (qf2 spec section 14). Refresh it
// with `npm run qf2:sync -- --from <path to project/plans/secrets-qf2/vectors.json>`.
//
// The corpus env. Every case of the corpus runs with the same keyset values
// (shared/qf1.ts explains why: an SDK may cache a parsed keyset). The qf2
// cases therefore keep the qf1 corpus keysets exactly as they are, and add
// only the qf2 vectors' keysets that the qf1 corpus does not name:
// QUONFIG_KEYSET_TEST_MIXED (a qf1 key and a qf2 key). The qf2 vectors'
// QUONFIG_KEYSET_TEST (one qf2 key) is NOT added: the qf1 corpus already
// sets that name to the qf1 key. So in the corpus env a qf2 value on
// QUONFIG_KEYSET_TEST fails key_not_held (vector keyset-holds-only-qf1), and
// only fixtures whose outcome is the same in the corpus env as in their
// vector's env are used (checkQf2Vectors proves it per fixture). The qf2
// error classes that need the qf2 vectors' QUONFIG_KEYSET_TEST key
// (invalid_ephemeral_key, decrypt_failed, implicit rejection, ...) are the
// SDK unit tests' job, against tests/secrets/qf2-vectors.json.
//
// Every SDK loads data/integration-tests as a workspace, opted in or not.
// The qf2 documents have exactly the shape of the qf1 ones and a value is
// decrypted only when it is read, so an SDK that never reads a qf2.secret.*
// key is unaffected by them.

import { QF1_KEYSET_NAME } from './qf1.js';
import { FIXTURE_ROOT, corpusKeysets, json, rule, secretValue, type Qf1Vectors } from './qf1-fixtures.js';
import { QF2_LABEL_PREFIX, hasQf2Label, qf2TestKeyEntry, testKeysetValue } from './qf2.js';

export const QF2_VECTORS_PATH = 'tests/secrets/qf2-vectors.json';
/** The opt-in qf2 cases: tests/eval-qf2/secrets_qf2.yaml (not under tests/eval/). */
export const QF2_CASES_DIR = 'tests/eval-qf2';
export const QF2_CASES_FILE = 'secrets_qf2.yaml';

// --- vectors.json shape (only the members used here) -----------------------

export interface Qf2Key {
  label: string;
  version: 'qf1' | 'qf2';
  privateKeyHex: string;
  privateKeyEntry: string;
  publicKeyEntry: string;
  fingerprint: string;
}

export interface Qf2Vectors {
  format: string;
  keysets: Array<{ name: string; publicKeys: string[]; keys: Qf2Key[] }>;
  positiveEnv: Record<string, string>;
  positive: Array<{ name: string; keyset: string; ciphertext: string; plaintext: string }>;
  decryptOnly: Array<{ name: string; ciphertext: string; env: Record<string, string>; plaintext: string }>;
  negative: Array<{ name: string; ciphertext: string; env: Record<string, string>; expectedError: string; mustReject: boolean }>;
}

type VectorRef = { positive: string } | { decryptOnly: string } | { negative: string };
const pos = (name: string): VectorRef => ({ positive: name });
const only = (name: string): VectorRef => ({ decryptOnly: name });
const neg = (name: string): VectorRef => ({ negative: name });

export interface Qf2SecretFixture {
  key: string;
  value: VectorRef;
  /** Decrypts only on a runtime that can perform X-Wing; fails (unsupported_runtime / unsupported_version) elsewhere. */
  xwing?: true;
  /** Fails while parsing the value (qf2 spec 3.5), before any env var is read, so the corpus env does not matter. */
  parseStage?: true;
  /** Why the fixture exists; for a failing one, why it fails in the corpus env. */
  note: string;
}

/**
 * The qf2 documents in data/integration-tests/secrets/. As for qf1, a failing
 * one asserts only the SDK's mapped unable-to-decrypt behaviour; the qf2
 * error class is the SDK unit tests' job, against the vectors. Key names
 * avoid digits after `qf2.secret.` so the gitleaks key-name allowlist covers
 * them.
 */
// `gitleaks:allow` on the key lines: generic-api-key reads `key: '<name>'`
// as a credential; these are config key names.
export const QF2_SECRET_FIXTURES: Qf2SecretFixture[] = [
  {
    key: 'qf2.secret.mixed', // gitleaks:allow
    value: pos('mixed-keyset-qf2-key'),
    xwing: true,
    note: 'a qf2 value on QUONFIG_KEYSET_TEST_MIXED, which holds a qf1 and a qf2 key: decrypts where the runtime can perform X-Wing, unsupported_runtime (qf1-only SDK: unsupported_version) elsewhere',
  },
  {
    key: 'qf2.secret.mixed.legacy', // gitleaks:allow
    value: only('qf1-value-in-mixed-keyset'),
    note: 'a qf1 value on the same mixed keyset: decrypts on every runtime and on a qf1-only SDK (which skips the qf2-priv- entry; spec 6.2)',
  },
  {
    key: 'qf2.secret.names.legacy', // gitleaks:allow
    value: neg('fingerprint-names-a-qf1-key'),
    note: 'a qf2 value whose fingerprint names the mixed keyset\'s qf1 key: key_not_held (lookup is by keyset, format and fingerprint)',
  },
  {
    key: 'qf2.secret.legacy.names.pq', // gitleaks:allow
    value: neg('qf1-value-fingerprint-names-a-qf2-key'),
    note: 'a qf1 value whose fingerprint names the mixed keyset\'s qf2 key: key_not_held on every reader',
  },
  {
    key: 'qf2.secret.keyset.legacy.only', // gitleaks:allow
    value: neg('keyset-holds-only-qf1'),
    note: 'a qf2 value on QUONFIG_KEYSET_TEST, which in the corpus env holds only the qf1 key: key_not_held',
  },
  {
    key: 'qf2.secret.future.version', // gitleaks:allow
    value: neg('version-qf3'),
    parseStage: true,
    note: 'a qf3: value: unsupported_version, before any env var is read',
  },
  {
    key: 'qf2.secret.kem.top.bit', // gitleaks:allow
    value: neg('kem-ct-top-bit-set'),
    parseStage: true,
    note: 'top bit of the X-Wing ciphertext\'s X25519 part set: malformed, before any env var is read',
  },
];

// --- lookups -----------------------------------------------------------------

interface Found {
  ciphertext: string;
  plaintext: string | null;
  env: Record<string, string>;
  expectedError?: string;
}

function vectorFor(v: Qf2Vectors, ref: VectorRef): Found {
  if ('positive' in ref) {
    const p = v.positive.find((x) => x.name === ref.positive);
    if (!p) throw new Error(`qf2 vectors have no positive case ${ref.positive}`);
    return { ciphertext: p.ciphertext, plaintext: p.plaintext, env: v.positiveEnv };
  }
  if ('decryptOnly' in ref) {
    const d = v.decryptOnly.find((x) => x.name === ref.decryptOnly);
    if (!d) throw new Error(`qf2 vectors have no decryptOnly case ${ref.decryptOnly}`);
    return { ciphertext: d.ciphertext, plaintext: d.plaintext, env: d.env };
  }
  const n = v.negative.find((x) => x.name === ref.negative);
  if (!n) throw new Error(`qf2 vectors have no negative case ${ref.negative}`);
  return { ciphertext: n.ciphertext, plaintext: null, env: n.env, expectedError: n.expectedError };
}

function fixture(key: string): Qf2SecretFixture {
  const f = QF2_SECRET_FIXTURES.find((x) => x.key === key);
  if (!f) throw new Error(`${key} is not a qf2 secret fixture`);
  return f;
}

const entriesOf = (s: string): string[] =>
  s
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .sort();

/**
 * The keysets every qf2 case declares: the qf1 corpus keysets unchanged, plus
 * each qf2 vectors keyset the qf1 corpus does not name, with its positiveEnv
 * entries as labels in env order (`qf2:<label>` for a qf2 key, the qf1 label
 * for a qf1 key).
 */
export function qf2CorpusKeysets(v1: Qf1Vectors, v2: Qf2Vectors): Record<string, string[]> {
  const out = corpusKeysets(v1);
  const qf1Keys = v1.keysets.flatMap((ks) => ks.keys);
  const qf2Keys = v2.keysets.flatMap((ks) => ks.keys).filter((k) => k.version === 'qf2');
  for (const ks of v2.keysets) {
    if (ks.name in out) continue;
    const value = v2.positiveEnv[ks.name];
    if (value === undefined) throw new Error(`qf2 positiveEnv has no ${ks.name}`);
    out[ks.name] = value
      .split(',')
      .map((e) => e.trim())
      .filter((e) => e.length > 0)
      .map((e) => {
        const k2 = qf2Keys.find((k) => k.privateKeyEntry === e);
        if (k2) return QF2_LABEL_PREFIX + k2.label;
        const k1 = qf1Keys.find((k) => k.privateKeyEntry === e);
        if (k1) return k1.label;
        throw new Error(`qf2 positiveEnv ${ks.name} holds a key no vectors keyset describes`);
      });
  }
  return out;
}

/** The quonfig.json keysets the qf2 vectors add (those the qf1 vectors do not name). */
export function qf2WorkspaceKeysets(v1: Qf1Vectors, v2: Qf2Vectors): Record<string, { publicKeys: string[] }> {
  const qf1Names = new Set(v1.keysets.map((ks) => ks.name));
  const out: Record<string, { publicKeys: string[] }> = {};
  for (const ks of v2.keysets) if (!qf1Names.has(ks.name)) out[ks.name] = { publicKeys: ks.publicKeys };
  return out;
}

/** What a read of `key` returns in Production in the corpus env: the plaintext, or null (fails). */
export function expectedQf2Value(v1: Qf1Vectors, v2: Qf2Vectors, key: string, xwing: boolean): string | null {
  void v1;
  const f = fixture(key);
  const found = vectorFor(v2, f.value);
  if (f.xwing && !xwing) return null;
  return found.plaintext;
}

// --- consistency of the vectors themselves -------------------------------------

/**
 * Throws unless every qf2 test key is the label derivation the generated
 * helpers implement, every qf1 key the qf2 vectors use is a qf1 vectors key,
 * and every fixture's outcome in the corpus env is its vector's outcome.
 */
export function checkQf2Vectors(v1: Qf1Vectors, v2: Qf2Vectors): void {
  if (v2.format !== 'qf2') throw new Error(`${QF2_VECTORS_PATH} is not the qf2 vectors file`);
  const qf1Entries = new Set(v1.keysets.flatMap((ks) => ks.keys.map((k) => k.privateKeyEntry)));
  for (const ks of v2.keysets) {
    if (!QF1_KEYSET_NAME.test(ks.name)) throw new Error(`qf2 vectors keyset ${ks.name} is not a keyset name`);
    for (const k of ks.keys) {
      if (k.version === 'qf2') {
        if (qf2TestKeyEntry(k.label) !== k.privateKeyEntry) {
          throw new Error(`qf2 vectors key ${k.label}: privateKeyEntry differs from the label derivation`);
        }
      } else if (!qf1Entries.has(k.privateKeyEntry)) {
        throw new Error(`qf2 vectors key ${k.label}: a qf1 key the qf1 vectors do not hold`);
      }
    }
  }
  const corpus = qf2CorpusKeysets(v1, v2);
  for (const f of QF2_SECRET_FIXTURES) {
    const found = vectorFor(v2, f.value);
    const keyset = found.ciphertext.split(':')[1] ?? '';
    if (f.parseStage) {
      if (found.expectedError !== 'unsupported_version' && found.expectedError !== 'malformed') {
        throw new Error(`${f.key}: parseStage, but its vector fails ${found.expectedError ?? 'not at all'}`);
      }
      continue;
    }
    const labels = corpus[keyset];
    const want = found.env[keyset];
    if (labels === undefined || want === undefined) throw new Error(`${f.key}: the corpus or the vector env does not set ${keyset}`);
    if (JSON.stringify(entriesOf(testKeysetValue(labels))) !== JSON.stringify(entriesOf(want))) {
      throw new Error(`${f.key}: the corpus value of ${keyset} differs from the vector's env, so the outcome may differ`);
    }
    const isQf2Value = found.ciphertext.startsWith('qf2:');
    if (f.xwing && !(isQf2Value && found.plaintext !== null && hasQf2Label(labels))) {
      throw new Error(`${f.key}: xwing is only for a decrypting qf2 value on a keyset holding a qf2 key`);
    }
    if (!f.xwing && isQf2Value && found.plaintext !== null) {
      throw new Error(`${f.key}: a decrypting qf2 value needs xwing`);
    }
  }
}

// --- rendering ------------------------------------------------------------------

// Deterministic ids, as for qf1 but with their own prefix so the two sets
// never collide.
function fixtureId(n: number): string {
  return `1765000000000${String(n).padStart(4, '0')}`;
}

/** The qf2 documents, keyed by path relative to the repo root (quonfig.json is the qf1 renderer's, with qf2WorkspaceKeysets). */
export function renderQf2Fixtures(v1: Qf1Vectors, v2: Qf2Vectors): Map<string, string> {
  checkQf2Vectors(v1, v2);
  const files = new Map<string, string>();
  let n = 0;
  for (const f of QF2_SECRET_FIXTURES) {
    n += 1;
    const doc: Record<string, unknown> = {
      id: fixtureId(n),
      projectId: '124',
      key: f.key,
      type: 'secret',
      valueType: 'string',
      sendToClientSdk: false,
      default: { rules: [rule(secretValue(vectorFor(v2, f.value).ciphertext))] },
    };
    files.set(`${FIXTURE_ROOT}/secrets/${f.key}.json`, json(doc));
  }
  return files;
}

/** Every qf2 fixture key (all under secrets/). */
export function qf2FixtureKeys(): { secrets: string[] } {
  return { secrets: QF2_SECRET_FIXTURES.map((f) => f.key) };
}
