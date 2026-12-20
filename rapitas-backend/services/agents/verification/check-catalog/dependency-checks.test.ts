/**
 * check-catalog/dependency-checks.test
 *
 * The version check of a dependency-only change (task 2097): the pure judgement
 * over the three lockfile formats, and the "dependency only" decision on a
 * throw-away git repository.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runCmd } from '../verify-command-runner';
import { checkVersions, type DirState } from './dependency-consistency';
import { dependencyEvidence } from './dependency-checks';
import type { LockKind } from './dependency-lockfiles';
import { makeCatalogRepo, type CatalogRepo } from './catalog-repo.fixture';

const REPO = join(import.meta.dir, '..', '..', '..', '..', '..');
const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

type Deps = Record<string, string>;
interface Spec {
  deps?: Deps;
  resolved?: Deps;
  /** Extra installed copies as `parent` -> [name, version]. */
  nested?: Array<[string, string, string]>;
  overrides?: Deps;
  /** Recorded root specifiers when they differ from package.json. */
  recorded?: Deps;
}

/** One directory's package.json and lockfile text in one format. */
function state(kind: LockKind, spec: Spec): DirState {
  const { deps = {}, resolved = {}, nested = [], overrides, recorded = deps } = spec;
  const manifest: Record<string, unknown> = { name: 'f', dependencies: deps };
  if (overrides && kind !== 'pnpm-lock.yaml') manifest.overrides = overrides;
  let lock: string;
  if (kind === 'bun.lock') {
    const packages = Object.fromEntries([
      ...Object.entries(resolved).map(([n, v]) => [n, [`${n}@${v}`, '', {}, 'sha']]),
      ...nested.map(([p, n, v]) => [`${p}/${n}`, [`${n}@${v}`, '', {}, 'sha']]),
    ]);
    const root = { name: 'f', dependencies: recorded };
    const body = { lockfileVersion: 1, workspaces: { '': root }, overrides, packages };
    // bun.lock carries trailing commas.
    lock = JSON.stringify(body, null, 2).replace(/\n\s*\}\n\}$/, ',\n  },\n}');
  } else if (kind === 'package-lock.json') {
    const packages: Record<string, unknown> = { '': { name: 'f', dependencies: recorded } };
    for (const [n, v] of Object.entries(resolved)) packages[`node_modules/${n}`] = { version: v };
    for (const [p, n, v] of nested)
      packages[`node_modules/${p}/node_modules/${n}`] = { version: v };
    lock = JSON.stringify({ lockfileVersion: 3, packages }, null, 2);
  } else {
    const q = (s: string) => `'${s}'`;
    const lines = [`lockfileVersion: '9.0'`];
    if (overrides) {
      lines.push('overrides:');
      for (const [n, v] of Object.entries(overrides)) lines.push(`  ${q(n)}: ${q(v)}`);
    }
    lines.push('importers:', '  .:', '    dependencies:');
    for (const [n, s] of Object.entries(recorded)) {
      lines.push(`      ${q(n)}:`, `        specifier: ${q(s)}`, `        version: ${resolved[n]}`);
    }
    lines.push('packages:');
    for (const [n, v] of Object.entries(resolved)) lines.push(`  ${q(`${n}@${v}`)}: {}`);
    for (const [, n, v] of nested) lines.push(`  ${q(`${n}@${v}`)}: {}`);
    lock = lines.join('\n') + '\n';
  }
  return {
    manifest,
    workspaceOverrides: kind === 'pnpm-lock.yaml' ? (overrides ?? {}) : {},
    lock,
  };
}

const KINDS: LockKind[] = ['bun.lock', 'pnpm-lock.yaml', 'package-lock.json'];
const OLD: Spec = { deps: { a: '^1.0.0' }, resolved: { a: '1.0.0' } };
const NEW: Spec = { deps: { a: '^1.2.0' }, resolved: { a: '1.2.0' } };
const run = (kind: LockKind, before: Spec, after: Spec) =>
  checkVersions(kind, state(kind, before), state(kind, after));

describe('checkVersions', () => {
  test('bun.lock の版上げは通り、指定の不一致は落ちる', () => {
    expect(run('bun.lock', OLD, NEW)).toMatchObject({ problems: [] });
    expect(run('bun.lock', OLD, NEW).counted).toBeGreaterThan(0);
    const stale = { ...NEW, recorded: { a: '^1.0.0' } };
    expect(run('bun.lock', OLD, stale).problems).not.toEqual([]);
  });

  test('pnpm-lock の版上げは通り、指定の不一致は落ちる', () => {
    expect(run('pnpm-lock.yaml', OLD, NEW).problems).toEqual([]);
    const stale = { ...NEW, recorded: { a: '^1.0.0' } };
    expect(run('pnpm-lock.yaml', OLD, stale).problems).not.toEqual([]);
  });

  test('package-lock の版上げは通り、解決版の不一致は落ちる', () => {
    expect(run('package-lock.json', OLD, NEW).problems).toEqual([]);
    const stale = { ...NEW, resolved: { a: '1.0.0' } };
    expect(run('package-lock.json', OLD, stale).problems).not.toEqual([]);
  });

  test.each(KINDS)('下限は同じなら通り、下がれば落ちる (%s)', (kind) => {
    expect(run(kind, NEW, NEW).problems).toEqual([]);
    const lower = { deps: { a: '^1.1.9' }, resolved: { a: '1.2.0' } };
    expect(run(kind, NEW, lower).problems).not.toEqual([]);
  });

  test.each(KINDS)('排他的な下限を含む下限に変えると落ちる (%s)', (kind) => {
    const resolved = { a: '2.5.0' };
    const spec = (range: string): Spec => ({ deps: { a: range }, resolved });
    for (const [before, after] of [
      ['>1.0.0', '>=1.0.0'],
      ['>1', '>=1.0.0'],
      ['>1', '>=1.9.0'],
      ['>1.0', '>=1.0.0'],
      ['>1.x', '>=1.5.0'],
      ['>1.0.0-beta', '>=1.0.0-beta'],
    ]) {
      const result = run(kind, spec(before!), spec(after!));
      expect([before, result.problems.join()]).toEqual([before, expect.stringContaining('下限')]);
    }
    // Raising or keeping an exclusive floor is not a drop.
    for (const [before, after] of [
      ['>=1.0.0', '>1.0.0'],
      ['>1.0.0', '>1.0.0'],
      ['>1.0.0', '>=1.0.1'],
      ['>1', '>=2.0.0'],
      ['>1.0', '>=1.1.0'],
    ]) {
      expect(run(kind, spec(before!), spec(after!)).problems).toEqual([]);
    }
  });

  test.each(KINDS)('OR の範囲は major ごとに下限を比べる: override (%s)', (kind) => {
    const nested: Spec['nested'] = [['a', 'b', '3.5.0']];
    const spec = (b: string): Spec => ({ ...OLD, nested, overrides: { b } });
    const before = spec('^2.4.0 || ^3.4.0');
    for (const lowered of ['^2.4.0 || ^3.0.0', '^2.0.0 || ^3.4.0', '^3.4.0', '^2.4.0']) {
      expect(run(kind, before, spec(lowered)).problems.join()).toContain('override');
    }
    expect(run(kind, before, spec('^3.4.0 || ^2.4.0')).problems).toEqual([]);
    expect(run(kind, before, spec('^2.5.0 || ^3.5.0')).problems).toEqual([]);
  });

  test.each(KINDS)('OR の範囲は major ごとに下限を比べる: 指定 (%s)', (kind) => {
    const spec = (a: string): Spec => ({ deps: { a }, resolved: { a: '2.5.0' } });
    const before = spec('^1.0.0 || ^2.4.0');
    const lowered = run(kind, before, spec('^1.0.0 || ^2.0.0'));
    expect(lowered.problems.join()).toContain('下限');
    // Dropping the older line raises the floor.
    expect(run(kind, before, spec('^2.4.0')).problems).toEqual([]);
  });

  test.each(KINDS)('推移依存の版下げは落ちる (%s)', (kind) => {
    const before: Spec = { ...OLD, nested: [['a', 'b', '2.3.0']] };
    const after: Spec = { ...OLD, nested: [['a', 'b', '2.2.0']] };
    expect(run(kind, before, after).problems.join()).toContain('b');
  });

  test.each(KINDS)('override を消すと落ちる (%s)', (kind) => {
    const before: Spec = { ...OLD, overrides: { b: '^2.0.0' }, nested: [['a', 'b', '2.3.0']] };
    const after: Spec = { ...OLD, nested: [['a', 'b', '2.3.0']] };
    expect(run(kind, before, after).problems).not.toEqual([]);
  });

  test.each(KINDS)('override が解決版に効いていなければ落ちる (%s)', (kind) => {
    const nested: Spec['nested'] = [['a', 'b', '2.3.0']];
    const before: Spec = { ...OLD, nested, overrides: { b: '^2.0.0' } };
    const after: Spec = { ...OLD, nested, overrides: { b: '^2.4.0' } };
    expect(run(kind, before, after).problems).not.toEqual([]);
    const applied: Spec = { ...after, nested: [['a', 'b', '2.4.1']] };
    expect(run(kind, before, applied).problems).toEqual([]);
  });

  test.each(KINDS)('古い別コピーがあっても直接依存の版下げは落ちる (%s)', (kind) => {
    const nested: Spec['nested'] = [['p', 'a', '1.0.0']];
    const before: Spec = { deps: { a: '^1.0.0' }, resolved: { a: '1.5.0' }, nested };
    const after: Spec = { ...before, resolved: { a: '1.2.0' } };
    expect(run(kind, before, after).problems.join()).toContain('直接依存');
  });

  test('入れ子の override の削除は確かめられないので落ちる', () => {
    const before = state('package-lock.json', OLD);
    before.manifest.overrides = { p: { b: '^2.0.0' } };
    const result = checkVersions('package-lock.json', before, state('package-lock.json', OLD));
    expect(result.problems.join()).toContain('override p');
  });

  test('override を適用した specifier は一致とする', () => {
    const before: Spec = { deps: { a: '^1.0.0' }, resolved: { a: '1.0.0' } };
    const after: Spec = {
      deps: { a: '^1.0.0' },
      recorded: { a: '^1.2.0' },
      resolved: { a: '1.2.0' },
      overrides: { a: '^1.2.0' },
    };
    expect(run('pnpm-lock.yaml', before, after).problems).toEqual([]);
  });

  test('npm の入れ子の override は順序だけなら変更と扱わない', () => {
    const before = state('package-lock.json', OLD);
    before.manifest.overrides = { p: { b: '^2.0.0', c: '^1.0.0' } };
    const after = state('package-lock.json', NEW);
    after.manifest.overrides = { p: { c: '^1.0.0', b: '^2.0.0' } };
    expect(checkVersions('package-lock.json', before, after).problems).toEqual([]);
  });

  test('pnpm の peerDependencies は順序だけなら変更と扱わない', () => {
    const before = state('pnpm-lock.yaml', OLD);
    before.manifest.peerDependencies = { x: '^1.0.0', y: '^1.0.0' };
    const after = state('pnpm-lock.yaml', NEW);
    after.manifest.peerDependencies = { y: '^1.0.0', x: '^1.0.0' };
    expect(checkVersions('pnpm-lock.yaml', before, after).problems).toEqual([]);
  });

  test.each(KINDS)('解析できないロックファイルは通らない (%s)', (kind) => {
    for (const lock of ['{', 'lockfileVersion: 1', '[]', '']) {
      const broken = { ...state(kind, NEW), lock };
      const result = checkVersions(kind, state(kind, OLD), broken);
      expect(result.problems).not.toEqual([]);
      expect(result.counted).toBe(0);
    }
  });

  test.each(KINDS)('確かめた件数が0件なら通らない (%s)', (kind) => {
    const result = run(kind, {}, {});
    expect(result.counted).toBe(0);
    expect(result.problems).not.toEqual([]);
  });

  test.each(KINDS)('スコープ付きの名前を正しく読む (%s)', (kind) => {
    const before: Spec = { deps: { '@s/a': '^1.0.0' }, resolved: { '@s/a': '1.0.0' } };
    const after: Spec = { deps: { '@s/a': '^1.2.0' }, resolved: { '@s/a': '1.2.0' } };
    expect(run(kind, before, after).problems).toEqual([]);
    const stale: Spec = { ...after, resolved: { '@s/a': '1.1.0' } };
    expect(run(kind, before, stale).problems.join()).toContain('@s/a');
  });

  test.each(KINDS)('CRLF のロックファイルも同じ判定になる (%s)', (kind) => {
    const crlf = (s: DirState) => ({ ...s, lock: s.lock.replaceAll('\n', '\r\n') });
    const result = checkVersions(kind, crlf(state(kind, OLD)), crlf(state(kind, NEW)));
    expect(result).toEqual(run(kind, OLD, NEW));
  });

  test.each<[LockKind, string, string | null]>([
    ['bun.lock', 'rapitas-backend', null],
    ['pnpm-lock.yaml', 'rapitas-frontend', 'rapitas-frontend/pnpm-workspace.yaml'],
    ['pnpm-lock.yaml', 'rapitas-desktop', 'rapitas-desktop/pnpm-workspace.yaml'],
    ['package-lock.json', '.', null],
  ])('現行の %s (%s) は前後が同じなら問題なし', (kind, dir, workspace) => {
    const yaml = workspace ? (Bun.YAML.parse(read(workspace)) as Record<string, unknown>) : {};
    const current: DirState = {
      manifest: JSON.parse(read(join(dir, 'package.json'))),
      workspaceOverrides: (yaml.overrides ?? {}) as Record<string, unknown>,
      lock: read(join(dir, kind)),
    };
    const result = checkVersions(kind, current, current);
    expect(result.problems).toEqual([]);
    expect(result.counted).toBeGreaterThan(0);
  });
});

const pkg = (version: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: 'f', private: true, dependencies: { a: `^${version}` }, ...extra });
const npmLock = (version: string) =>
  state('package-lock.json', { deps: { a: `^${version}` }, resolved: { a: version } }).lock;

const repos: CatalogRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** A repository with one npm package, bumped from 1.0.0 to 1.2.0 and uncommitted. */
function bumped(base: Record<string, string> = {}): CatalogRepo {
  const repo = makeCatalogRepo(
    { 'package.json': pkg('1.0.0'), 'package-lock.json': npmLock('1.0.0'), ...base },
    { withScripts: false },
  );
  repos.push(repo);
  repo.write('package.json', pkg('1.2.0'));
  repo.write('package-lock.json', npmLock('1.2.0'));
  return repo;
}

const CHANGED = ['package.json', 'package-lock.json'];
const names = async (repo: CatalogRepo, changed = CHANGED, runner?: typeof runCmd) =>
  (await dependencyEvidence(repo.dir, changed, [], null, runner)).map((c) => c.name as string);
const ALL = ['dependency-only', 'dependency-versions', 'dependency-no-named-tests'];

describe('dependencyEvidence', () => {
  test('版上げには3つの記録が載る', async () => {
    expect(await names(bumped())).toEqual(ALL);
  }, 60000);

  test('名指しのテストがある・不明なら、名指し無しの証拠を出さない', async () => {
    const repo = bumped();
    for (const named of [['t/a.test.ts'], null]) {
      const checks = await dependencyEvidence(repo.dir, CHANGED, named, null);
      expect(checks.map((c) => c.name as string)).toEqual(ALL.slice(0, 2));
    }
  }, 60000);

  test('変更0件では依存の検査を出さない', async () => {
    expect(await names(bumped(), [])).toEqual([]);
  }, 60000);

  test('解析できないロックファイルは versions が落ちる', async () => {
    const repo = bumped();
    repo.write('package-lock.json', '{');
    const checks = await dependencyEvidence(repo.dir, CHANGED, [], null);
    expect(checks.find((c) => c.name === 'dependency-versions')).toMatchObject({
      ran: true,
      ok: false,
    });
  }, 60000);

  test('scripts が変わると依存だけと扱わない', async () => {
    const repo = bumped();
    repo.write('package.json', pkg('1.2.0', { scripts: { test: 'true' } }));
    expect(await names(repo)).toEqual([]);
  }, 60000);

  test('直接依存の削除は依存だけと扱わない', async () => {
    const repo = bumped();
    repo.write('package.json', '{"name":"f","private":true,"dependencies":{}}');
    expect(await names(repo)).toEqual([]);
  }, 60000);

  test('実ファイルの排他的な下限の低下で versions が落ちる', async () => {
    const manifest = (a: string) => JSON.stringify({ name: 'f', dependencies: { a } });
    const lock = (a: string) =>
      state('package-lock.json', { deps: { a }, resolved: { a: '1.5.0' } }).lock;
    const repo = makeCatalogRepo(
      { 'package.json': manifest('>1'), 'package-lock.json': lock('>1') },
      { withScripts: false },
    );
    repos.push(repo);
    repo.write('package.json', manifest('>=1.0.0'));
    repo.write('package-lock.json', lock('>=1.0.0'));
    const checks = await dependencyEvidence(repo.dir, CHANGED, [], null);
    expect(checks.find((c) => c.name === 'dependency-versions')?.ok).toBe(false);
  }, 60000);

  test('workspace の overrides 以外の変更は対象外', async () => {
    const repo = bumped({ 'pnpm-workspace.yaml': "packages:\n  - '.'\n" });
    const changed = [...CHANGED, 'pnpm-workspace.yaml'];
    repo.write('pnpm-workspace.yaml', "packages:\n  - '.'\noverrides:\n  a: ^1.2.0\n");
    expect(await names(repo, changed)).toEqual(ALL);
    repo.write('pnpm-workspace.yaml', "packages:\n  - '.'\nallowBuilds:\n  a: true\n");
    expect(await names(repo, changed)).toEqual([]);
  }, 60000);

  test('yarn.lock は対象外', async () => {
    expect(await names(bumped({ 'yarn.lock': '# yarn\n' }))).toEqual([]);
  }, 60000);

  test('コードの変更が差分にあれば、一覧から欠けていても印を出さない', async () => {
    const repo = bumped();
    repo.write('src/a.js', 'module.exports = 2;\n');
    expect(await names(repo)).toEqual([]);
  }, 60000);

  test('ロックファイルの削除は依存だけと扱わない', async () => {
    const repo = bumped();
    unlinkSync(join(repo.dir, 'package-lock.json'));
    expect(await names(repo)).toEqual([]);
  }, 60000);

  test('git の読み取りが1つでも失敗したら印を出さない', async () => {
    const repo = bumped();
    const reads = [
      /^git diff --no-renames --name-only -z \S+$/,
      /^git diff --cached /,
      /^git diff --no-renames --name-only -z \S+ HEAD$/,
      /^git ls-files -z --others /,
    ];
    for (const failing of reads) {
      let hit = false;
      const runner: typeof runCmd = async (command, cwd) => {
        if (!failing.test(command)) return runCmd(command, cwd);
        hit = true;
        return { code: 1, stdout: '', stderr: 'boom' };
      };
      expect(await names(repo, CHANGED, runner)).toEqual([]);
      expect(hit).toBe(true);
    }
  }, 60000);

  test('分岐元が不明なら印を出さない', async () => {
    const repo = bumped();
    repo.git('branch', '-m', 'trunk');
    expect(await names(repo)).toEqual([]);
  }, 60000);

  test('無視されたロックファイルは検査しない', async () => {
    const repo = bumped({ '.gitignore': 'bun.lock\n' });
    repo.write('bun.lock', '{ broken');
    const checks = await dependencyEvidence(repo.dir, CHANGED, [], null);
    expect(checks.find((c) => c.name === 'dependency-versions')?.ok).toBe(true);
  }, 60000);
});

describe('dependencyEvidence: キーの順序', () => {
  type Manifest = Record<string, unknown>;
  const scripts = { build: 'b', test: 't' };
  const conditions = { import: './a.mjs', default: './a.js' };
  const base: Manifest = {
    name: 'f',
    private: true,
    scripts,
    exports: { '.': conditions },
    files: ['a', 'b'],
  };

  /** The verdict after bumping `a` while the rest of package.json becomes `edited`. */
  const bumpWith = async (edited: Manifest) => {
    const text = (m: Manifest, v: string) => JSON.stringify({ ...m, dependencies: { a: `^${v}` } });
    const repo = bumped({ 'package.json': text(base, '1.0.0') });
    repo.write('package.json', text(edited, '1.2.0'));
    return names(repo);
  };

  test.each<[string, Manifest]>([
    [
      'トップレベルの name と private',
      { files: base.files, exports: base.exports, scripts, private: true, name: 'f' },
    ],
    ['scripts の中', { ...base, scripts: { test: 't', build: 'b' } }],
  ])(
    '%s の順序だけの違いは依存だけと扱う',
    async (_label, edited) => {
      expect(await bumpWith(edited)).toEqual(ALL);
    },
    60000,
  );

  test.each<[string, Manifest]>([
    ['scripts の値', { ...base, scripts: { test: 't', build: 'x' } }],
    ['配列の順序', { ...base, files: ['b', 'a'] }],
    [
      'exports の条件の順序',
      { ...base, exports: { '.': { default: './a.js', import: './a.mjs' } } },
    ],
  ])(
    '%s が変われば依存だけと扱わない',
    async (_label, edited) => {
      expect(await bumpWith(edited)).toEqual([]);
    },
    60000,
  );

  test('pnpm と workspace の他の設定の順序だけの違いは依存だけと扱う', async () => {
    const manifest = (pnpm: Manifest, a: string) =>
      JSON.stringify({ name: 'f', dependencies: { a: `^${a}` }, pnpm });
    const lock = (a: string, b: string) =>
      state('pnpm-lock.yaml', {
        deps: { a: `^${a}` },
        resolved: { a },
        nested: [['a', 'b', b]],
        overrides: { b: `^${b}` },
      }).lock;
    const repo = makeCatalogRepo(
      {
        'package.json': manifest({ x: 1, y: 2, overrides: { b: '^2.0.0' } }, '1.0.0'),
        'pnpm-lock.yaml': lock('1.0.0', '2.0.0'),
        'pnpm-workspace.yaml': "packages:\n  - '.'\nallowBuilds:\n  a: true\n  c: true\n",
      },
      { withScripts: false },
    );
    repos.push(repo);
    repo.write('package.json', manifest({ overrides: { b: '^2.4.0' }, y: 2, x: 1 }, '1.2.0'));
    repo.write('pnpm-lock.yaml', lock('1.2.0', '2.4.0'));
    repo.write('pnpm-workspace.yaml', "allowBuilds:\n  c: true\n  a: true\npackages:\n  - '.'\n");
    const changed = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
    const checks = await dependencyEvidence(repo.dir, changed, [], null);
    expect(checks.map((c) => c.name as string)).toEqual(ALL);
    expect(checks.find((c) => c.name === 'dependency-versions')?.ok).toBe(true);
  }, 60000);
});
