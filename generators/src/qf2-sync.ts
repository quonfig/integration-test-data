// Regenerate (or check) the qf2 test data from the vectors (bead qfg-71so0.2).
//
//   npm run qf2:sync                      rewrite the qf2 fixtures (and quonfig.json) from
//                                         tests/secrets/qf2-vectors.json and qf1-vectors.json
//   npm run qf2:sync -- --from <path>     first copy <path> (project/plans/secrets-qf2/vectors.json)
//                                         to tests/secrets/qf2-vectors.json byte for byte
//   npm run qf2:check [-- --from <path>]  write nothing; exit 1 if the copy differs from <path>
//                                         or a qf2 fixture or quonfig.json differs from what the
//                                         vectors give
//
// qf1-sync.ts keeps owning the qf1 documents and the unknown-file check of
// data/integration-tests/secrets/; both render quonfig.json the same way
// (qf1-sync.ts renderSecretsFiles).
//
// Source: integration-test-data/generators/src/qf2-sync.ts

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_ROOT, QF1_VECTORS_PATH, type Qf1Vectors } from './shared/qf1-fixtures.js';
import { QF2_VECTORS_PATH } from './shared/qf2-fixtures.js';
import { renderSecretsFiles } from './qf1-sync.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const QUONFIG_JSON = `${FIXTURE_ROOT}/quonfig.json`;

/** The qf2 documents and quonfig.json, keyed by path relative to the repo root. */
function renderQf2Files(): Map<string, string> {
  const v1 = JSON.parse(readFileSync(resolve(repoRoot, QF1_VECTORS_PATH), 'utf8')) as Qf1Vectors;
  const { files, qf2Files } = renderSecretsFiles(v1);
  const out = new Map(qf2Files);
  const workspace = files.get(QUONFIG_JSON);
  if (workspace === undefined) throw new Error(`the qf1 renderer gave no ${QUONFIG_JSON}`);
  out.set(QUONFIG_JSON, workspace);
  return out;
}

/** Compare the repo's qf2 data with what the vectors give. `from`: the project vectors file, optional. */
export function qf2Drift(from?: string): { problems: string[] } {
  const problems: string[] = [];
  const copyPath = resolve(repoRoot, QF2_VECTORS_PATH);
  if (!existsSync(copyPath)) return { problems: [`${QF2_VECTORS_PATH} is missing`] };
  if (from !== undefined && !readFileSync(resolve(from)).equals(readFileSync(copyPath))) {
    problems.push(`${QF2_VECTORS_PATH} differs from ${from}; run npm run qf2:sync -- --from ${from}`);
  }
  for (const [rel, want] of renderQf2Files()) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) problems.push(`${rel} is missing`);
    else if (readFileSync(abs, 'utf8') !== want) problems.push(`${rel} differs from what the vectors give`);
  }
  return { problems };
}

function main(argv: string[]): void {
  let mode: 'sync' | 'check' | undefined;
  let from: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === 'sync' || a === 'check') mode = a;
    else if (a === '--from') from = argv[++i];
    else if (a.startsWith('--from=')) from = a.slice('--from='.length);
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!mode) throw new Error('usage: qf2-sync.ts sync|check [--from <vectors.json>]');
  if (from !== undefined && !existsSync(resolve(from))) throw new Error(`--from ${from}: no such file`);

  if (mode === 'sync') {
    const copyPath = resolve(repoRoot, QF2_VECTORS_PATH);
    if (from !== undefined) {
      mkdirSync(dirname(copyPath), { recursive: true });
      writeFileSync(copyPath, readFileSync(resolve(from)));
      console.log(`[qf2] copied ${from} -> ${QF2_VECTORS_PATH}`);
    }
    const files = renderQf2Files();
    for (const [rel, content] of files) {
      const abs = resolve(repoRoot, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    console.log(`[qf2] wrote ${files.size} files under ${FIXTURE_ROOT}`);
  }
  const { problems } = qf2Drift(from);
  for (const p of problems) console.error(`[qf2] ${p}`);
  if (problems.length > 0) process.exit(1);
  if (mode === 'check') console.log(`[qf2] fixtures match ${QF2_VECTORS_PATH}${from ? ` and it matches ${from}` : ''}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`[qf2] ${(e as Error).message}`);
    process.exit(1);
  }
}
