// CLI entry point. Selects targets via `--target=<name>` (repeatable) or
// runs all known targets when no flag is given. Unimplemented targets emit
// a friendly TBD note and exit 0 so the default invocation doesn't fail.

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRubyTarget } from './targets/ruby.js';
import { runGoTarget } from './targets/go.js';
import { runNodeTarget } from './targets/node.js';
import { runPythonTarget } from './targets/python.js';
import { runJavaTarget } from './targets/java.js';
import { runDotnetTarget } from './targets/dotnet.js';
import { runPhpTarget } from './targets/php.js';
import { wroteLine } from './shared/progress.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const KNOWN_TARGETS = ['ruby', 'go', 'node', 'python', 'java', 'dotnet', 'php'] as const;
type Target = (typeof KNOWN_TARGETS)[number];

// Opt-in suites (`--with=<name>`, repeatable). A suite outside tests/eval/
// is emitted only for a target that implements it and only when asked, so an
// SDK that bumps its pin without asking gets byte-identical output.
//   qf2  tests/eval-qf2/secrets_qf2.yaml (bead qfg-71so0.2)
const KNOWN_WITH = ['qf2'] as const;
type With = (typeof KNOWN_WITH)[number];

/** Targets that implement each opt-in suite. Add a target here with its rendering. */
const WITH_TARGETS: Record<With, readonly Target[]> = {
  qf2: ['node', 'go', 'python', 'ruby', 'java', 'dotnet'],
};

interface CliArgs {
  targets: Target[];
  with: Set<With>;
}

function parseArgs(argv: string[]): CliArgs {
  const targets: Target[] = [];
  const withs = new Set<With>();
  for (const arg of argv) {
    if (arg.startsWith('--target=')) {
      const v = arg.slice('--target='.length);
      if (!(KNOWN_TARGETS as readonly string[]).includes(v)) {
        throw new Error(
          `unknown --target=${v}. Known: ${KNOWN_TARGETS.join(', ')}`,
        );
      }
      targets.push(v as Target);
    } else if (arg.startsWith('--with=')) {
      const v = arg.slice('--with='.length);
      if (!(KNOWN_WITH as readonly string[]).includes(v)) {
        throw new Error(`unknown --with=${v}. Known: ${KNOWN_WITH.join(', ')}`);
      }
      withs.add(v as With);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg.length > 0) {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  const chosen = targets.length === 0 ? [...KNOWN_TARGETS] : targets;
  for (const w of withs) {
    const missing = chosen.filter((t) => !WITH_TARGETS[w].includes(t));
    if (missing.length > 0) {
      throw new Error(
        `--with=${w} is not implemented for target(s) ${missing.join(', ')} yet; ` +
          `add the rendering to generators/src/targets/<target>.ts (node.ts is the reference) and list the target in WITH_TARGETS`,
      );
    }
  }
  return { targets: chosen, with: withs };
}

function printHelp(): void {
  console.log(
    [
      'Usage: npm run generate -- [--target=<name>]',
      '',
      'Targets:',
      '  ruby     sdk-ruby/test/integration/test_*.rb (Minitest)',
      '  go       sdk-go/internal/fixtures/*_generated_test.go (go test)',
      '  node     sdk-node/test/integration/*.generated.test.ts (Vitest)',
      '  python   sdk-python/tests/integration/test_*.py (pytest)',
      '  java     sdk-java/core/src/test/java/com/quonfig/sdk/integration/*Test.java (JUnit 5)',
      '  dotnet   sdk-net/tests/Quonfig.Sdk.Tests/Integration/*Tests.cs (xUnit)',
      '  php      sdk-php/tests/Integration/*Test.php (PHPUnit)',
      '',
      'Pass --target multiple times to run a subset; default is all.',
      '',
      'Opt-in suites (not generated unless asked):',
      '  --with=qf2   tests/eval-qf2/secrets_qf2.yaml, qf2 secrets (targets: ' + WITH_TARGETS.qf2.join(', ') + ')',
    ].join('\n'),
  );
}

function repoRoot(): string {
  // src/index.ts lives at integration-test-data/generators/src/index.ts; go up
  // two levels to land on integration-test-data/.
  return resolve(__dirname, '..', '..');
}

async function main(): Promise<void> {
  const { targets, with: withs } = parseArgs(process.argv.slice(2));
  const dataRoot = resolve(repoRoot(), 'tests', 'eval');

  let hadError = false;
  for (const target of targets) {
    try {
      switch (target) {
        case 'ruby': {
          const outDir = resolve(repoRoot(), '..', 'sdk-ruby', 'test', 'integration');
          console.log(`[ruby] reading ${dataRoot}`);
          console.log(`[ruby] writing to ${outDir}`);
          const result = runRubyTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('ruby', w.path, w.cases));
          }
          break;
        }
        case 'node': {
          const outDir = resolve(repoRoot(), '..', 'sdk-node', 'test', 'integration');
          console.log(`[node] reading ${dataRoot}`);
          console.log(`[node] writing to ${outDir}`);
          const result = runNodeTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('node', w.path, w.cases));
          }
          break;
        }
        case 'go': {
          const outDir = resolve(repoRoot(), '..', 'sdk-go', 'internal', 'fixtures');
          console.log(`[go] reading ${dataRoot}`);
          console.log(`[go] writing to ${outDir}`);
          const result = runGoTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('go', w.path, w.cases));
          }
          break;
        }
        case 'python': {
          const outDir = resolve(repoRoot(), '..', 'sdk-python', 'tests', 'integration');
          console.log(`[python] reading ${dataRoot}`);
          console.log(`[python] writing to ${outDir}`);
          const result = runPythonTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('python', w.path, w.cases));
          }
          break;
        }
        case 'java': {
          const outDir = resolve(
            repoRoot(),
            '..',
            'sdk-java',
            'core',
            'src',
            'test',
            'java',
            'com',
            'quonfig',
            'sdk',
            'integration',
          );
          console.log(`[java] reading ${dataRoot}`);
          console.log(`[java] writing to ${outDir}`);
          const result = runJavaTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('java', w.path, w.cases));
          }
          break;
        }
        case 'dotnet': {
          const outDir = resolve(
            repoRoot(),
            '..',
            'sdk-net',
            'tests',
            'Quonfig.Sdk.Tests',
            'Integration',
          );
          console.log(`[dotnet] reading ${dataRoot}`);
          console.log(`[dotnet] writing to ${outDir}`);
          const result = runDotnetTarget(dataRoot, outDir, { qf2: withs.has('qf2') });
          for (const w of result.written) {
            console.log(wroteLine('dotnet', w.path, w.cases));
          }
          break;
        }
        case 'php': {
          const outDir = resolve(repoRoot(), '..', 'sdk-php', 'tests', 'Integration');
          console.log(`[php] reading ${dataRoot}`);
          console.log(`[php] writing to ${outDir}`);
          const result = runPhpTarget(dataRoot, outDir);
          for (const w of result.written) {
            console.log(wroteLine('php', w.path, w.cases));
          }
          break;
        }
      }
    } catch (e) {
      hadError = true;
      console.error(`[${target}] FAILED: ${(e as Error).message}`);
    }
  }
  if (hadError) {
    process.exit(1);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
