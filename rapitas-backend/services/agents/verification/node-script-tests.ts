/**
 * node-script-tests
 *
 * Reads, from a project's own package.json scripts, how `node --test` is to be
 * started for a TypeScript test file (its `--import` preloads). Not responsible
 * for deciding what a node test is or for building the command
 * (node-test-runner.ts).
 */
import { readFileSync } from 'fs';
import { join } from 'path';

/** Nothing a shell acts on; the value is written into a command unquoted. */
const SAFE_IMPORT_RE = /^(?!-)[@\w./-]+$/;
/** Shell syntax: such a script is more than one plain command. */
const SHELL_SYNTAX_RE = /[&|;<>`$()"'\\]/;

/** The preloads and file patterns of one script, or null when any part is not understood. */
function parseNodeTestScript(script: string): { imports: string[]; patterns: string[] } | null {
  if (SHELL_SYNTAX_RE.test(script)) return null;
  const [command, ...args] = script.trim().split(/\s+/);
  if (command !== 'node' && command !== 'tsx') return null;
  const imports = command === 'tsx' ? ['tsx'] : [];
  const patterns: string[] = [];
  let isTest = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--test') isTest = true;
    else if (arg === '--import' || arg.startsWith('--import=')) {
      const value = arg === '--import' ? args[(i += 1)] : arg.slice('--import='.length);
      if (!value || !SAFE_IMPORT_RE.test(value)) return null;
      imports.push(value);
      // NOTE: Any other flag may change what the run means, so the script is not imitated.
    } else if (arg.startsWith('-')) return null;
    else patterns.push(arg);
  }
  return isTest ? { imports, patterns } : null;
}

/**
 * The `--import` values the project's own script uses to run one test file.
 *
 * @param projectRoot - Directory of the package.json, and the cwd of its scripts / プロジェクトルート
 * @param file - Test file relative to projectRoot / 対象のテスト
 * @returns The preloads (possibly none), or null when no script covers the file or
 *   the covering scripts disagree / 先読みの一覧。どのスクリプトも扱わない・食い違うときは null
 */
export function findScriptImports(projectRoot: string, file: string): string[] | null {
  let scripts: unknown[];
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    scripts = Object.values(pkg.scripts ?? {});
  } catch {
    return null;
  }
  const target = file.replace(/\\/g, '/');
  const covering = scripts
    .map((s) => (typeof s === 'string' ? parseNodeTestScript(s) : null))
    .filter((s) => s !== null)
    .filter((s) => s.patterns.some((p) => new Bun.Glob(p.replace(/^\.\//, '')).match(target)));
  const ways = new Set(covering.map((s) => s.imports.join(' ')));
  return ways.size === 1 ? covering[0]!.imports : null;
}
