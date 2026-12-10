// get_details cases (qfg-8seuf.29.17): the pre-ready *_details contract.
// Spec: project/plans/2026-11-03-sdk-sync-async-analysis.md section 3.2 and
// section 4 case 1. Every target parses a get_details case through this
// module, so a shape a target cannot express fails the generator instead of
// turning vacuous.
//
// YAML shape:
//   function: get_details
//   type: STRING | INT | DOUBLE | BOOLEAN | STRING_LIST | JSON
//   input: { key }            no default: not every SDK's details getter
//                              takes one (node, python, ruby, go do not)
//   expected:
//     reason: ERROR
//     error_code: PROVIDER_NOT_READY
//     value: ~                 the details carry no value (no default given)
//   client_overrides: an init-failure client with on_init_failure continue
//
// Each target calls the SDK's PUBLIC typed details getter for `type` on the
// client the init call returned (go has one untyped details getter,
// Client.EvaluateDetails, which it uses for every type). Never the evaluator.
//
// Only reached on init-failure clients: the details call is the whole point
// of the case, so other client shapes are rejected rather than half-supported.

import type { YamlCase } from '../types.js';
import { isInitFailureCase } from './init-failure.js';

export const DETAILS_TYPES = ['STRING', 'INT', 'DOUBLE', 'BOOLEAN', 'STRING_LIST', 'JSON'] as const;
export type DetailsType = (typeof DETAILS_TYPES)[number];

const REASONS = new Set(['ERROR']);
const ERROR_CODES = new Set(['PROVIDER_NOT_READY']);

export interface DetailsExpectation {
  type: DetailsType;
  key: string;
  /** OpenFeature-style reason name, e.g. ERROR. */
  reason: string;
  /** OpenFeature-style error code, e.g. PROVIDER_NOT_READY. */
  errorCode: string;
}

export function isDetailsCase(kase: YamlCase): boolean {
  return (kase.function ?? '').toString() === 'get_details';
}

/** Parse and validate a get_details case. */
export function detailsExpectation(kase: YamlCase): DetailsExpectation {
  if (!isDetailsCase(kase)) throw new Error('not a get_details case');
  if (!isInitFailureCase(kase)) {
    throw new Error('get_details is only supported on an init-failure client (client_overrides.on_init_failure continue)');
  }
  const type = String(kase.type ?? '').toUpperCase();
  if (!(DETAILS_TYPES as readonly string[]).includes(type)) {
    throw new Error(`get_details needs type ${DETAILS_TYPES.join(' | ')}, got ${JSON.stringify(kase.type)}`);
  }
  const input = (kase.input ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(input)) {
    if (k !== 'key') throw new Error(`get_details input.${k} is not supported (input.key only; no default)`);
  }
  const key = input.key;
  if (typeof key !== 'string' || key.length === 0) throw new Error('get_details needs input.key');
  if (kase.contexts && Object.keys(kase.contexts).length > 0) throw new Error('get_details takes no contexts');
  if (Object.keys(kase.env_vars ?? {}).length > 0) throw new Error('get_details takes no env_vars');
  const e = (kase.expected ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(e)) {
    if (!['reason', 'error_code', 'value'].includes(k)) throw new Error(`get_details expected.${k} is not supported`);
  }
  const reason = e.reason;
  if (typeof reason !== 'string' || !REASONS.has(reason)) {
    throw new Error(`get_details expected.reason must be one of ${[...REASONS].join(', ')}, got ${JSON.stringify(reason)}`);
  }
  const errorCode = e.error_code;
  if (typeof errorCode !== 'string' || !ERROR_CODES.has(errorCode)) {
    throw new Error(`get_details expected.error_code must be one of ${[...ERROR_CODES].join(', ')}, got ${JSON.stringify(errorCode)}`);
  }
  if (!('value' in e) || e.value !== null) {
    throw new Error('get_details expected.value must be ~ (no default is passed, so the details carry no value)');
  }
  return { type: type as DetailsType, key, reason, errorCode };
}

/** PROVIDER_NOT_READY -> ProviderNotReady (sdk-net enum member spelling). */
export function pascalCase(upperSnake: string): string {
  return upperSnake
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}
