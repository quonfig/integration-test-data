import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import * as yaml from 'js-yaml';

// Self-check for bench/ (qfg-hcu43.1): bench/scenarios.yaml parses into the
// shape bench/README.md documents, and every key it names exists in
// bench/workspace (except the `miss` scenario's key, which must not).

const here = dirname(fileURLToPath(import.meta.url));
const benchDir = resolve(here, '../../../bench');
const scenariosPath = resolve(benchDir, 'scenarios.yaml');

const WORKSPACE_DIRS = ['configs', 'feature-flags', 'segments', 'log-levels'];
const SCENARIO_IDS = ['flag-static', 'flag-targeted', 'log-level', 'miss'];
// getter -> config valueTypes it may read
const GETTERS: Record<string, string[]> = {
  bool: ['bool'],
  string: ['string', 'log_level'],
};

type ContextMap = Record<string, Record<string, unknown>> | null;
interface Expected {
  value?: unknown;
  one_of?: unknown[];
  found?: boolean;
}
interface Case {
  id: string;
  context: ContextMap;
  expected: Expected;
}
interface Scenario {
  id: string;
  key: string;
  getter: string;
  global_context: ContextMap;
  headline_case: string;
  cases: Case[];
}
interface ScenarioFile {
  version: number;
  workspace: string;
  environment: string;
  scenarios: Scenario[];
}

interface WorkspaceDoc {
  key: string;
  type: string;
  valueType: string;
  default?: { rules?: Rule[] };
  environments?: { id: string; rules?: Rule[] }[];
}
interface Rule {
  criteria?: { operator: string; valueToMatch?: { value?: unknown } }[];
}

function loadScenarios(): ScenarioFile {
  return yaml.load(readFileSync(scenariosPath, 'utf8')) as ScenarioFile;
}

function loadWorkspace(dir: string): Map<string, WorkspaceDoc> {
  const docs = new Map<string, WorkspaceDoc>();
  for (const sub of WORKSPACE_DIRS) {
    const subDir = resolve(dir, sub);
    assert.ok(existsSync(subDir), `workspace is missing ${sub}/`);
    for (const name of readdirSync(subDir).filter((n) => n.endsWith('.json'))) {
      const doc = JSON.parse(readFileSync(resolve(subDir, name), 'utf8')) as WorkspaceDoc;
      assert.equal(`${doc.key}.json`, name, `${sub}/${name}: file name must be <key>.json`);
      assert.ok(!docs.has(doc.key), `duplicate key ${doc.key}`);
      docs.set(doc.key, doc);
    }
  }
  return docs;
}

function assertContext(ctx: unknown, where: string): void {
  if (ctx === null) return;
  assert.ok(ctx && typeof ctx === 'object' && !Array.isArray(ctx), `${where}: context must be a map or null`);
  for (const [name, props] of Object.entries(ctx as object)) {
    assert.ok(
      props && typeof props === 'object' && !Array.isArray(props),
      `${where}: context "${name}" must be a map of properties`,
    );
  }
}

test('bench/scenarios.yaml has the documented shape', () => {
  const file = loadScenarios();
  assert.equal(typeof file.version, 'number');
  assert.equal(typeof file.environment, 'string');
  assert.deepEqual(
    file.scenarios.map((s) => s.id),
    SCENARIO_IDS,
  );
  for (const s of file.scenarios) {
    assert.ok(typeof s.key === 'string' && s.key.length > 0, `${s.id}: key`);
    assert.ok(s.getter in GETTERS, `${s.id}: getter "${s.getter}" must be one of ${Object.keys(GETTERS)}`);
    assertContext(s.global_context, `${s.id}.global_context`);
    assert.ok(Array.isArray(s.cases) && s.cases.length > 0, `${s.id}: cases`);
    const ids = s.cases.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, `${s.id}: duplicate case id`);
    assert.ok(ids.includes(s.headline_case), `${s.id}: headline_case "${s.headline_case}" is not a case`);
    for (const c of s.cases) {
      const where = `${s.id}/${c.id}`;
      assertContext(c.context, `${where}.context`);
      const forms = (['value', 'one_of', 'found'] as const).filter((f) => f in (c.expected ?? {}));
      assert.equal(forms.length, 1, `${where}: expected needs exactly one of value, one_of, found`);
      if (forms[0] === 'found') assert.equal(c.expected.found, false, `${where}: found may only be false`);
      if (forms[0] === 'one_of') assert.ok(Array.isArray(c.expected.one_of) && c.expected.one_of.length > 1);
    }
  }
});

test('every key bench/scenarios.yaml names exists in bench/workspace', () => {
  const file = loadScenarios();
  const workspaceDir = resolve(benchDir, file.workspace);
  const docs = loadWorkspace(workspaceDir);

  const quonfigJson = JSON.parse(readFileSync(resolve(workspaceDir, 'quonfig.json'), 'utf8'));
  assert.ok(quonfigJson.environments.includes(file.environment), `environment ${file.environment} not in quonfig.json`);

  for (const s of file.scenarios) {
    const missCase = s.cases.every((c) => c.expected.found === false);
    if (missCase) {
      assert.ok(!docs.has(s.key), `${s.id}: key ${s.key} must NOT exist in the workspace`);
      continue;
    }
    const doc = docs.get(s.key);
    assert.ok(doc, `${s.id}: key ${s.key} is not in the workspace`);
    assert.ok(
      (GETTERS[s.getter] ?? []).includes(doc.valueType),
      `${s.id}: getter ${s.getter} cannot read valueType ${doc.valueType}`,
    );
    for (const c of s.cases) {
      if ('value' in c.expected) {
        const t = s.getter === 'bool' ? 'boolean' : 'string';
        assert.equal(typeof c.expected.value, t, `${s.id}/${c.id}: expected value must be a ${t}`);
      }
    }
  }

  // Segments referenced by IN_SEG / NOT_IN_SEG must exist too.
  for (const doc of docs.values()) {
    const rules = [...(doc.default?.rules ?? []), ...(doc.environments ?? []).flatMap((e) => e.rules ?? [])];
    for (const r of rules) {
      for (const cr of r.criteria ?? []) {
        if (cr.operator === 'IN_SEG' || cr.operator === 'NOT_IN_SEG') {
          const seg = String(cr.valueToMatch?.value);
          assert.equal(docs.get(seg)?.type, 'segment', `${doc.key}: segment ${seg} is not in the workspace`);
        }
      }
    }
  }
});
