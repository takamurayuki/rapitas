/**
 * markdownlint-check — boundaries and entry points (task 1851)
 *
 * The tool launch is replaced everywhere, so nothing here needs the network.
 * The fake output follows markdownlint-cli2: banner and summary on stdout,
 * findings on stderr. markdownlint-check.real.test.ts runs the real tool.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runAutomatedVerification } from '../automated-verifier';
import { makeCatalogRepo, type CatalogRepo } from '../check-catalog/catalog-repo.fixture';
import type { CmdResult } from '../verify-command-runner';
import { runCiOnlyChecks } from './index';
import { markdownlintCheck, markdownlintFiles, markdownlintRunner } from './markdownlint-check';

setDefaultTimeout(180_000);

const WORKFLOW = '.github/workflows/markdownlint.yml';
const BANNER = 'markdownlint-cli2 v0.24.2 (markdownlint v0.41.1)';

const finding = (file: string, line: number, severity = 'error') =>
  `${file}:${line}:1 ${severity} MD018/no-missing-space-atx No space after hash`;

/** A completed run: the summary line proves the tool linted to the end. */
function completed(findings: string[] = [], code = findings.length ? 1 : 0): CmdResult {
  const stdout = [
    BANNER,
    'Finding: :docs/a.md',
    'Linting: 1 file',
    `Summary: ${findings.length} issues in 1 file`,
    '',
  ].join('\n');
  return { code, stdout, stderr: findings.join('\n') };
}

const CANNOT_START: CmdResult = { code: 1, stdout: '', stderr: 'npx missing', failure: 'spawn' };

let spy: ReturnType<typeof spyOn<typeof markdownlintRunner, 'run'>>;
let dir = '';
let repo: CatalogRepo | null = null;

beforeEach(() => {
  spy = spyOn(markdownlintRunner, 'run').mockResolvedValue(completed());
  dir = mkdtempSync(join(tmpdir(), 'rapitas-mdlint-'));
});
afterEach(() => {
  spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  repo?.cleanup();
  repo = null;
});

function write(...files: string[]): string[] {
  for (const rel of files) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), '# Title\n');
  }
  return files;
}

const commands = () => spy.mock.calls.map((call) => call[0]);

describe('markdownlint check', () => {
  test('fails with the file and line for MD018', async () => {
    spy.mockResolvedValue(completed([finding('docs/a.md', 3)]));
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ name: 'markdownlint', ran: true, ok: false, errorCount: 1 });
    expect(check.details).toContain('docs/a.md:3');
    expect(check.details).toContain('MD018');
    expect(check.details).toContain(BANNER);
    expect(check.failureFiles).toEqual(['docs/a.md']);
  });

  test('passes a clean changed markdown file', async () => {
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
    expect(commands()).toEqual(['npx --yes markdownlint-cli2 --no-globs ":docs/a.md"']);
    expect(spy.mock.calls[0]![1]).toBe(dir);
  });

  test('records not run when no markdown changed', async () => {
    for (const changed of [[], write('src/a.ts', 'docs/b.txt', 'docs/C.MD')]) {
      const check = await markdownlintCheck(dir, changed);
      expect(check).toMatchObject({ ran: false, ok: true, errorCount: 0 });
      expect(check.unverifiable).toBeUndefined();
      expect(check.details).toContain('走らせていません');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  test('passes only the changed markdown paths to the tool', async () => {
    write('docs/a.md', 'docs/unchanged.md', 'src/a.ts');
    await markdownlintCheck(dir, ['docs/a.md', 'src/a.ts']);
    expect(commands()).toEqual(['npx --yes markdownlint-cli2 --no-globs ":docs/a.md"']);
  });

  test('holds as unverifiable when the tool cannot start', async () => {
    spy.mockResolvedValue(CANNOT_START);
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ ran: false, ok: false, unverifiable: true });
    expect(check.details).toContain('npx missing');
  });

  test('never passes without a completed summary', async () => {
    const files = write('docs/a.md');
    const incomplete: CmdResult[] = [
      { ...completed(), code: 124, failure: 'timeout' },
      completed([], 2),
      completed([], 127),
      completed([], 9009),
      { code: 0, stdout: BANNER, stderr: '' },
      { code: 1, stdout: '', stderr: 'npm error network' },
    ];
    for (const result of incomplete) {
      spy.mockResolvedValue(result);
      const check = await markdownlintCheck(dir, files);
      expect(check).toMatchObject({ ran: false, ok: false, unverifiable: true });
    }
  });

  test('fails when exit 1 has no parsable finding', async () => {
    spy.mockResolvedValue({ ...completed([], 1), stderr: 'unknown shape of a finding' });
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check.unverifiable).toBeUndefined();
    expect(check.details).toContain('unknown shape of a finding');
  });

  test('does not count warnings as errors', async () => {
    spy.mockResolvedValue(completed([finding('docs/a.md', 3, 'warning')], 0));
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
  });

  test('batches many files without dropping any', async () => {
    const files = write(
      ...Array.from({ length: 200 }, (_, i) => `docs/long-document-name-${1000 + i}.md`),
    );
    const check = await markdownlintCheck(dir, files);
    expect(check.ok).toBe(true);
    expect(commands().length).toBeGreaterThan(1);
    for (const command of commands()) expect(command.length).toBeLessThanOrEqual(6000);
    const passed = commands().flatMap((c) => [...c.matchAll(/":([^"]+)"/g)].map((m) => m[1]!));
    expect(passed).toEqual(files);
  });

  test('skips deleted markdown files', async () => {
    mkdirSync(join(dir, 'docs', 'folder.md'), { recursive: true });
    const check = await markdownlintCheck(dir, ['docs/gone.md', 'docs/folder.md']);
    expect(check).toMatchObject({ ran: false, ok: true });
    expect(spy).not.toHaveBeenCalled();
  });

  test('reports findings even if another batch cannot start', async () => {
    const files = write(
      ...Array.from({ length: 200 }, (_, i) => `docs/long-document-name-${1000 + i}.md`),
    );
    for (const failingFirst of [true, false]) {
      let call = 0;
      spy.mockImplementation(async () =>
        (call++ === 0) === failingFirst
          ? CANNOT_START
          : completed([finding('docs/long-document-name-1000.md', 2)]),
      );
      const check = await markdownlintCheck(dir, files);
      expect(check).toMatchObject({ ran: true, ok: false });
      expect(check.unverifiable).toBeUndefined();
    }
  });

  test('passes quoted, bracketed and dot paths literally', async () => {
    write('docs/日本 語.md', 'app/[id]/#note (1).md', '.claude/a.md');
    // git's default core.quotePath form of the first path.
    const quoted = '"docs/\\346\\227\\245\\346\\234\\254 \\350\\252\\236.md"';
    await markdownlintCheck(dir, [quoted, 'app/[id]/#note (1).md', '.claude/a.md']);
    expect(commands()).toEqual([
      'npx --yes markdownlint-cli2 --no-globs ":docs/日本 語.md" ":app/[id]/#note (1).md" ":.claude/a.md"',
    ]);
  });

  test('refuses a path the shell would expand', async () => {
    // Quoted forms as git prints them; `"` and control characters exist only on POSIX.
    const unsafe = [
      'docs/$HOME.md',
      'docs/`id`.md',
      'docs/%PATH%.md',
      '"docs/a\\"b.md"',
      '"docs/a\\tb.md"',
      '"docs/a\\\\b.md"',
    ];
    for (const path of unsafe) {
      const stat = spyOn(markdownlintFiles, 'stat').mockReturnValue({ isFile: () => true });
      const check = await markdownlintCheck(dir, [path]);
      stat.mockRestore();
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(check.unverifiable).toBeUndefined();
      expect(check.details).toContain('改名');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  test('does not ask to rename a deleted file', async () => {
    const check = await markdownlintCheck(dir, ['docs/$HOME.md']);
    expect(check).toMatchObject({ ran: false, ok: true, errorCount: 0 });
  });

  test('holds as unverifiable when a changed file cannot be read', async () => {
    const stat = spyOn(markdownlintFiles, 'stat').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    stat.mockRestore();
    expect(check).toMatchObject({ ran: false, ok: false, unverifiable: true });
    expect(check.details).toContain('permission denied');
    expect(spy).not.toHaveBeenCalled();
  });

  test('parses CRLF output', async () => {
    const result = completed([finding('docs/a.md', 3), finding('docs/a.md', 9)]);
    spy.mockResolvedValue({
      code: 1,
      stdout: result.stdout.replace(/\n/g, '\r\n'),
      stderr: `${result.stderr.replace(/\n/g, '\r\n')}\r\n`,
    });
    const check = await markdownlintCheck(dir, write('docs/a.md'));
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 2 });
    expect(check.details).not.toContain('\r');
  });
});

describe('markdownlint through the self-verifier', () => {
  /** Base on `develop`, work on a feature branch — otherwise the diff base is HEAD. */
  function featureRepo(base: Record<string, string>): CatalogRepo {
    const r = makeCatalogRepo(base, { withScripts: false });
    r.git('checkout', '-q', '-b', 'feature');
    return r;
  }

  test('adds no check without the markdownlint workflow', async () => {
    repo = featureRepo({});
    repo.write('docs/a.md', '#1000: x\n');
    const names = (await runCiOnlyChecks(repo.dir, ['docs/a.md'])).map((c) => c.name);
    expect(names).not.toContain('markdownlint');
    expect(spy).not.toHaveBeenCalled();
  });

  test('a markdown error fails runAutomatedVerification', async () => {
    spy.mockResolvedValue(completed([finding('docs/a.md', 1)]));
    repo = featureRepo({ [WORKFLOW]: 'name: Markdownlint\n' });
    repo.write('docs/a.md', '#1000: x\n');
    const result = await runAutomatedVerification(repo.dir);
    const check = result.checks.find((c) => c.name === 'markdownlint')!;
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(check.failureFiles).toEqual(['docs/a.md']);
    expect(check.fixHint).toContain('npx --yes markdownlint-cli2');
    expect(check.gateMessage).toContain('Lint Markdown files');
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('markdownlint=NG(1)');
    expect(commands()).toEqual(['npx --yes markdownlint-cli2 --no-globs ":docs/a.md"']);
  });
});
