import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import type { YamlCase } from '../types.js';
import { DETAILS_TYPES, detailsExpectation, isDetailsCase, pascalCase } from './details.js';

const continueClient = {
  on_init_failure: 'continue',
  init_timeout_ms: 500,
  api_urls: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
};

function kase(extra: Partial<YamlCase> = {}): YamlCase {
  return {
    name: 'c',
    function: 'get_details',
    type: 'STRING',
    input: { key: 'any-key' },
    expected: { reason: 'ERROR', error_code: 'PROVIDER_NOT_READY', value: null },
    client_overrides: continueClient,
    ...extra,
  } as YamlCase;
}

test('a valid get_details case parses', () => {
  assert.equal(isDetailsCase(kase()), true);
  assert.deepEqual(detailsExpectation(kase()), {
    type: 'STRING',
    key: 'any-key',
    reason: 'ERROR',
    errorCode: 'PROVIDER_NOT_READY',
  });
});

test('get_details is rejected off an init-failure client', () => {
  assert.throws(() => detailsExpectation(kase({ client_overrides: undefined })), /init-failure client/);
});

test('get_details rejects a default, contexts, other expectations and unknown types', () => {
  assert.throws(() => detailsExpectation(kase({ input: { key: 'k', default: 'D' } })), /input\.default/);
  assert.throws(() => detailsExpectation(kase({ type: 'DURATION' })), /type/);
  assert.throws(() => detailsExpectation(kase({ contexts: { local: { user: { key: 'u' } } } } as Partial<YamlCase>)), /contexts/);
  assert.throws(
    () => detailsExpectation(kase({ expected: { reason: 'ERROR', error_code: 'FLAG_NOT_FOUND', value: null } })),
    /error_code/,
  );
  assert.throws(
    () => detailsExpectation(kase({ expected: { reason: 'ERROR', error_code: 'PROVIDER_NOT_READY', value: 'x' } })),
    /value/,
  );
  assert.throws(
    () => detailsExpectation(kase({ expected: { reason: 'ERROR', error_code: 'PROVIDER_NOT_READY' } })),
    /value/,
  );
});

test('pascalCase gives the sdk-net enum member names', () => {
  assert.equal(pascalCase('PROVIDER_NOT_READY'), 'ProviderNotReady');
  assert.equal(pascalCase('ERROR'), 'Error');
});

test('the corpus has one pre-ready details case per details type (qfg-8seuf.29.17)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const doc = yaml.load(readFileSync(resolve(here, '../../../tests/eval/get_or_raise.yaml'), 'utf8')) as {
    tests: Array<{ cases: YamlCase[] }>;
  };
  const cases = doc.tests.flatMap((t) => t.cases).filter(isDetailsCase);
  assert.deepEqual(cases.map((c) => detailsExpectation(c).type).sort(), [...DETAILS_TYPES].sort());
});
