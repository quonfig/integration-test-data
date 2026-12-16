// qf2 secrets in the opt-in qf2 corpus (bead qfg-71so0.2; format:
// project/plans/secrets-qf2-spec.md, a delta on the qf1 spec).
//
// The qf2 cases live in tests/eval-qf2/, NOT tests/eval/, so no target
// generates them unless the SDK asks for them (`npm run generate --
// --target=<sdk> --with=qf2`). A released qf1-only SDK that bumps its pin
// gets byte-identical generated tests.
//
// Test keys are named by LABEL in `keysets:`, as for qf1 (shared/qf1.ts). A
// label starting `qf2:` names a qf2 test key of tests/secrets/qf2-vectors.json;
// any other label is a qf1 test key. A qf2 test key's private entry is
//
//   seed  = SHA-256("quonfig qf2 test vector: key " + label + " #0")   (32 bytes)
//   entry = "qf2-priv-" + base64url-no-pad(seed)
//
// (the vectors' labelBytes("key " + label, 32); generate.go). Generators emit
// a helper that derives both kinds at run time, so no private entry is
// written into this repo's YAML or into any SDK's generated tests.
//
// `requires: xwing` marks a case whose result depends on whether the runtime
// can perform X-Wing (qf2 spec 9.4). Its generated test asks the SDK's own
// capability probe and asserts `expected` when the runtime can and
// `expected_without_xwing` when it cannot (unsupported_runtime fails that one
// value, spec 9.3). A case without `requires:` must give the same result on
// every runtime and on a qf1-only reader.

import { createHash } from 'node:crypto';
import type { YamlCase } from '../types.js';
import { qf1TestKeyEntry } from './qf1.js';

/** A `keysets:` label with this prefix names a qf2 test key. */
export const QF2_LABEL_PREFIX = 'qf2:';

/** The SHA-256 input prefix and suffix of a qf2 test key seed (generate.go labelBytes). */
export const QF2_TEST_KEY_SEED_PREFIX = 'quonfig qf2 test vector: key ';
export const QF2_TEST_KEY_SEED_SUFFIX = ' #0';

/** The one capability a case may require. */
export const XWING = 'xwing';

/** The private key entry for a qf2 test-key label (the vectors' label, without the `qf2:` prefix). */
export function qf2TestKeyEntry(label: string): string {
  const seed = createHash('sha256').update(QF2_TEST_KEY_SEED_PREFIX + label + QF2_TEST_KEY_SEED_SUFFIX, 'utf8').digest();
  return 'qf2-priv-' + seed.toString('base64url');
}

/** The private key entry for a `keysets:` label of either format. */
export function testKeyEntry(label: string): string {
  return label.startsWith(QF2_LABEL_PREFIX) ? qf2TestKeyEntry(label.slice(QF2_LABEL_PREFIX.length)) : qf1TestKeyEntry(label);
}

/** The env var value the generated helper produces for `labels` (either format). */
export function testKeysetValue(labels: string[]): string {
  return labels.map(testKeyEntry).join(',');
}

/** True iff any label names a qf2 test key. */
export function hasQf2Label(labels: string[]): boolean {
  return labels.some((l) => l.startsWith(QF2_LABEL_PREFIX));
}

/**
 * The case's `requires:` (only `xwing`), validated: it must come with
 * `expected_without_xwing`, and that key must not appear without it.
 */
export function caseRequires(kase: YamlCase): typeof XWING | undefined {
  const requires = (kase as { requires?: unknown }).requires;
  const alt = (kase as { expected_without_xwing?: unknown }).expected_without_xwing;
  if (requires === undefined) {
    if (alt !== undefined) throw new Error('expected_without_xwing needs requires: xwing');
    return undefined;
  }
  if (requires !== XWING) throw new Error(`requires: must be ${XWING}, got ${JSON.stringify(requires)}`);
  if (alt === null || typeof alt !== 'object' || Array.isArray(alt)) {
    throw new Error('requires: xwing needs an expected_without_xwing map');
  }
  return XWING;
}
