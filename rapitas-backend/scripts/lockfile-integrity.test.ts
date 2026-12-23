/**
 * lockfile-integrity.test
 *
 * Guards the frontend pnpm lockfile against hand edits that lose or orphan an entry.
 * NOTE: Bun.YAML.parse judges what is readable; the duplicate-key tests only require
 * that such a lockfile does not pass.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGate, type TestSuiteGate } from './ci-gates';
import { lockIntegrity } from './lockfile-integrity';
import { runTestSuiteGate } from './run-gate';

/** A small whole lockfile: two levels deep, with a reachable cycle. */
const WHOLE = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      app:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  app@1.0.0:
    resolution: {integrity: sha512-a}

  mid@1.0.0:
    resolution: {integrity: sha512-b}

  leaf@1.0.0:
    resolution: {integrity: sha512-c}

snapshots:

  app@1.0.0:
    dependencies:
      mid: 1.0.0
      leaf: 1.0.0

  mid@1.0.0:
    dependencies:
      app: 1.0.0
      leaf: 1.0.0

  leaf@1.0.0: {}
`;

type Sections = Record<string, Record<string, unknown>>;

/**
 * Removes one entry from one section of an in-memory lockfile.
 *
 * @param text - Lockfile content / ロックの内容
 * @param section - `packages` or `snapshots` / 対象の区画
 * @param key - Entry key / 項目キー
 * @returns The edited content as JSON, which is also YAML / 編集後の内容
 * @throws {Error} When the key is absent / キーが無い場合
 */
function dropEntry(text: string, section: 'packages' | 'snapshots', key: string): string {
  const doc = Bun.YAML.parse(text) as Sections;
  if (!(key in doc[section])) throw new Error(`${section} has no ${key}`);
  delete doc[section][key];
  return JSON.stringify(doc, null, 2);
}

/**
 * Deletes the first and last entry of each section and expects each deletion to be
 * reported. The keys come from the lockfile, so no dependency name or version is assumed.
 *
 * @param lock - Lockfile content without violations / 違反の無いロック
 */
function expectDeletionsDetected(lock: string): void {
  const doc = Bun.YAML.parse(lock) as Sections;
  for (const section of ['snapshots', 'packages'] as const) {
    const keys = Object.keys(doc[section]);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of new Set([keys[0], keys[keys.length - 1]])) {
      const found = lockIntegrity(dropEntry(lock, section, key));
      expect(found.some((message) => message.includes(key))).toBe(true);
    }
  }
}

describe('lockfile integrity', () => {
  const real = (): string =>
    readFileSync(
      join(import.meta.dir, '..', '..', 'rapitas-frontend/pnpm-lock.yaml'),
      'utf8',
    ).replace(/\r\n/g, '\n');

  it('実ロックは構造の整合を満たす', async () => {
    // Through the production entrance: the CI gate hands this file to bun, and bun really
    // runs its deletion test, so a check that stopped judging fails here. The `-t` filter
    // keeps the child from running this test again. The gate is told the run failed so
    // that it stops before the coverage floor.
    const target = 'scripts/lockfile-integrity.test.ts';
    let childExit: number | undefined;
    const spawn = ((command: string[], options: { cwd: string; env: Record<string, string> }) => {
      expect(command).toContain(target);
      const exited = Bun.spawn(
        ['bun', 'test', '--isolate', `./${target}`, '-t', '実ロックから項目を削除すると検出する'],
        { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'ignore'] },
      ).exited.then((code) => {
        childExit = code;
        return 1;
      });
      return { exited, pid: 0 };
    }) as unknown as typeof Bun.spawn;
    await runTestSuiteGate(getGate('backend-tests') as TestSuiteGate, null, { spawn });
    expect(childExit).toBe(0);
    expect(lockIntegrity(real())).toEqual([]);
  }, 60_000);

  it('整合した合成ロックは違反なし', () => {
    expect(lockIntegrity(WHOLE)).toEqual([]);
  });

  it('snapshots の項目の削除を検出する', () => {
    expect(lockIntegrity(dropEntry(WHOLE, 'snapshots', 'leaf@1.0.0'))).toEqual([
      'app@1.0.0 -> leaf@1.0.0 has no snapshot',
      'mid@1.0.0 -> leaf@1.0.0 has no snapshot',
      'leaf@1.0.0 has no snapshot',
    ]);
  });

  it('packages の項目の削除を検出する', () => {
    expect(lockIntegrity(dropEntry(WHOLE, 'packages', 'leaf@1.0.0'))).toEqual([
      'leaf@1.0.0 has no packages entry',
    ]);
  });

  it('どこからも参照されない項目を検出する', () => {
    const orphans = WHOLE.replace(
      'snapshots:\n',
      'snapshots:\n\n  lone@1.0.0: {}\n\n  a@1.0.0:\n    dependencies:\n      b: 1.0.0\n\n' +
        '  b@1.0.0:\n    dependencies:\n      a: 1.0.0\n',
    ).replace('packages:\n', 'packages:\n\n  lone@1.0.0:\n\n  a@1.0.0:\n\n  b@1.0.0:\n');
    expect(lockIntegrity(orphans)).toEqual([
      'lone@1.0.0 is unreachable',
      'a@1.0.0 is unreachable',
      'b@1.0.0 is unreachable',
    ]);
  });

  it('依存先の無い参照を検出する', () => {
    const lock = dropEntry(dropEntry(WHOLE, 'snapshots', 'leaf@1.0.0'), 'packages', 'leaf@1.0.0');
    expect(lockIntegrity(lock)).toEqual([
      'app@1.0.0 -> leaf@1.0.0 has no snapshot',
      'mid@1.0.0 -> leaf@1.0.0 has no snapshot',
    ]);
  });

  it('実ロックから項目を削除すると検出する', () => {
    expectDeletionsDetected(real());
  });

  // Normal dependency updates: which packages the graph holds must not matter.
  const renamed = (name: string, version: string): string =>
    WHOLE.replaceAll('leaf@1.0.0', `${name}@${version}`).replaceAll(
      'leaf: 1.0.0',
      `${name}: ${version}`,
    );

  it.each([
    ['parser が7系になり6系が無い', renamed('postcss-selector-parser', '7.0.0')],
    ['util-deprecate が無い', renamed('postcss-selector-parser', '6.1.6')],
    ['parser が無い', renamed('util-deprecate', '1.0.2')],
  ])('%sロックでも項目の削除を検出する', (_label, lock) => {
    expect(lockIntegrity(lock)).toEqual([]);
    expectDeletionsDetected(lock);
  });

  it('抽出が0件の区画は不合格', () => {
    const none = [
      'importers: no reference found',
      'packages: no entry found',
      'snapshots: no entry found',
    ];
    expect(lockIntegrity('')).toEqual(none);
    for (const [index, section] of ['importers', 'packages', 'snapshots'].entries()) {
      const lock = WHOLE.replace(`${section}:\n`, 'other:\n');
      expect(lockIntegrity(lock)).toContain(none[index]);
    }
  });

  it('CRLF と引用符と接尾辞と別名と link を読む', () => {
    const lock = `importers:

  .:
    dependencies:
      '@s/app':
        specifier: ^1.0.0
        version: 1.0.0(peer@2.0.0(x@1.0.0))
      local:
        specifier: workspace:*
        version: link:../local
      alias:
        specifier: npm:real@^1.0.0
        version: real@1.0.0

packages:

  '@s/app@1.0.0':
    peerDependencies:
      peer: '*'

  '@s/opt@1.0.0':

  peer@2.0.0:

  real@1.0.0:

snapshots:

  '@s/app@1.0.0(peer@2.0.0(x@1.0.0))':
    dependencies:
      peer: 2.0.0
    optionalDependencies:
      '@s/opt': 1.0.0
    transitivePeerDependencies:
      - x

  '@s/opt@1.0.0': {}

  peer@2.0.0: {}

  real@1.0.0: {}
`;
    expect(lockIntegrity(lock)).toEqual([]);
    expect(lockIntegrity(lock.replace(/\n/g, '\r\n'))).toEqual([]);
    // Proves the optional dependency above is really read, not skipped.
    const dropped = dropEntry(lock, 'snapshots', '@s/opt@1.0.0');
    expect(lockIntegrity(dropped.replace(/\n/g, '\r\n'))).toContain(
      '@s/app@1.0.0(peer@2.0.0(x@1.0.0)) -> @s/opt@1.0.0 has no snapshot',
    );
  });

  it('読めない依存行は不合格', () => {
    const lock = WHOLE.replace('      leaf: 1.0.0\n', '      leaf: 1.0.0\n      broken\n');
    expect(lockIntegrity(lock)).not.toEqual([]);
  });

  it('同じ snapshot キーが2回あるロックは通さない', () => {
    const lock =
      WHOLE.replace('      mid: 1.0.0\n', '      mid: 1.0.0\n      gone: 1.0.0\n') +
      '\n  app@1.0.0: {}\n';
    expect(lockIntegrity(lock)).not.toEqual([]);
  });

  const DEPS = '    dependencies:\n      mid: 1.0.0\n';
  const GONE = '      gone: 1.0.0\n';
  const DANGLING = 'app@1.0.0 -> gone@1.0.0 has no snapshot';
  const SHAPE = 'app@1.0.0: unreadable dependency line';
  const YAML = 'lockfile: unreadable YAML';

  it.each([
    ['dependencies の末尾空白', 'dependencies: ', GONE, DANGLING],
    ['dependencies の後のコメント', 'dependencies: # edited', GONE, DANGLING],
    ['optionalDependencies の末尾空白', 'optionalDependencies: ', GONE, DANGLING],
    ['optionalDependencies の後のコメント', 'optionalDependencies: # optional', GONE, DANGLING],
    ['dependencies のインライン形式', 'dependencies: {gone: 1.0.0}', '', YAML],
    ['optionalDependencies のインライン形式', 'optionalDependencies: {gone: 1.0.0}', '', YAML],
    ['コメント付き見出しの下の読めない行', 'dependencies: # edited', '      broken\n', YAML],
    ['未知の見出し', 'peers:', GONE, SHAPE],
    ['依存でない一覧の下の依存行', 'transitivePeerDependencies:', GONE, SHAPE],
  ])('依存群の見出し: %s を見逃さない', (_label, header, body, expected) => {
    const lock = WHOLE.replace(DEPS, `    ${header}\n${body}      mid: 1.0.0\n`);
    expect(lockIntegrity(lock)).toContain(expected);
  });

  const atEnd = (packagesExtra: string, snapshotsExtra: string): string =>
    WHOLE.replace('\nsnapshots:\n', `${packagesExtra}\nsnapshots:\n`) + snapshotsExtra;
  const CYCLE =
    '  a@1.0.0:\n    dependencies:\n      b: 1.0.0\n  b@1.0.0:\n    dependencies:\n      a: 1.0.0\n';

  it.each([
    [
      '孤立項目',
      atEnd('# c\n  lone@1.0.0:\n', '# c\n  lone@1.0.0: {}\n'),
      ['lone@1.0.0 is unreachable'],
    ],
    [
      '孤立した循環',
      atEnd('# c\n  a@1.0.0:\n  b@1.0.0:\n', `# c\n${CYCLE}`),
      ['a@1.0.0 is unreachable', 'b@1.0.0 is unreachable'],
    ],
    [
      'snapshots だけの項目',
      atEnd('', '# c\n  extra@1.0.0: {}\n'),
      ['extra@1.0.0 has no packages entry', 'extra@1.0.0 is unreachable'],
    ],
    ['packages だけの項目', atEnd('# c\n  extra@1.0.0:\n', ''), ['extra@1.0.0 has no snapshot']],
    [
      'importers の依存',
      WHOLE.replace(
        'version: 1.0.0\n',
        'version: 1.0.0\n# c\n      gone:\n        version: 1.0.0\n',
      ),
      ['. -> gone@1.0.0 has no snapshot'],
    ],
  ])('字下げなしのコメントの後の%sを検査する', (_label, lock, expected) => {
    expect(lockIntegrity(lock)).toEqual(expected);
  });

  it.each([
    [
      '未知の区画',
      WHOLE.replace('  mid@1.0.0:\n    dependencies:', 'other:\n  mid@1.0.0:\n    dependencies:'),
      'other: unexpected shape',
    ],
    [
      'packages のインライン項目',
      atEnd('  x@1.0.0: {resolution: {}}\n', ''),
      'x@1.0.0 has no snapshot',
    ],
    [
      'snapshots のインライン項目',
      atEnd('', '  x@1.0.0: {dependencies: {gone: 1.0.0}}\n'),
      'x@1.0.0 -> gone@1.0.0 has no snapshot',
    ],
    [
      'importers の未知の行',
      WHOLE.replace('    dependencies:\n      app:', '    extra: {}\n      app:'),
      'lockfile: unreadable YAML',
    ],
    [
      'version の無い依存',
      WHOLE.replace('        version: 1.0.0\n', ''),
      '. app: unexpected shape',
    ],
    ['マップでない packages の項目', atEnd('  x@1.0.0: text\n', ''), 'x@1.0.0: unexpected shape'],
    [
      '値の無い snapshot の項目',
      WHOLE.replace('leaf@1.0.0: {}', 'leaf@1.0.0:'),
      'leaf@1.0.0: unreadable dependency line',
    ],
  ])('想定外の形の%sは不合格', (_label, lock, expected) => {
    expect(lockIntegrity(lock)).toContain(expected);
  });

  it('区画の見出しのインライン形式は不合格', () => {
    expect(lockIntegrity(`${WHOLE}snapshots: {gone@1.0.0: {}}\n`)).not.toEqual([]);
  });

  // A second importer that alone refers to `extra`.
  const TWO = atEnd('  extra@1.0.0:\n', '\n  extra@1.0.0: {}\n').replace(
    '\npackages:\n',
    '  sub:\n    dependencies:\n      extra:\n        version: 1.0.0\n\npackages:\n',
  );
  const grouped = (group: string): string => WHOLE.replace('dependencies:', `${group}:`);
  const LOST = 'app@1.0.0 is unreachable';

  it.each([
    ...['dependencies', 'devDependencies', 'optionalDependencies'].map(
      (group) =>
        [
          `${group} 見出し`,
          grouped(group),
          grouped(group).replace(`    ${group}:\n`, ''),
          LOST,
        ] as const,
    ),
    ['importer のキー', WHOLE, WHOLE.replace('  .:\n', ''), LOST] as const,
    [
      '後続 importer の見出し',
      TWO,
      TWO.replace('  sub:\n    dependencies:\n', '  sub:\n'),
      'extra@1.0.0 is unreachable',
    ] as const,
    [
      '依存名の行',
      WHOLE,
      WHOLE.replace('      app:\n        specifier', '        specifier'),
      LOST,
    ] as const,
  ])('importers の%sを失った version は参照にしない', (_label, whole, broken, lost) => {
    expect(lockIntegrity(whole)).toEqual([]);
    const found = lockIntegrity(broken);
    expect(found).toContain(lost);
    expect(found.some((message) => message.endsWith(': unexpected shape'))).toBe(true);
  });

  it('version が重なる依存は通さない', () => {
    const lock = TWO.replace(
      'version: 1.0.0\n  sub:',
      'version: 1.0.0\n        version: extra@1.0.0\n  sub:',
    );
    expect(lockIntegrity(lock)).not.toEqual([]);
  });

  it('キーより前の snapshot の依存行は不合格', () => {
    const lock = WHOLE.replace(
      'snapshots:\n',
      'snapshots:\n    dependencies:\n      gone: 1.0.0\n',
    );
    expect(lockIntegrity(lock)).not.toEqual([]);
  });

  it('YAMLとして読めないロックは不合格', () => {
    const broken = WHOLE.replace('{integrity: sha512-a}', '{integrity: [}');
    expect(() => Bun.YAML.parse(broken)).toThrow();
    expect(lockIntegrity(broken)).toEqual(['lockfile: unreadable YAML']);
  });

  it('複数文書のロックは不合格', () => {
    expect(lockIntegrity(`${WHOLE}---\n${WHOLE}`)).toEqual(['lockfile: not a single mapping']);
  });

  // A `link:` value names a directory, so it must not reach an entry spelled the same way.
  const LINKED = atEnd('  lone@link:../local:\n', '\n  lone@link:../local: {}\n');
  const LINK_DEP = '      lone:\n        version: link:../local\n';

  it.each([
    ['importer の dependencies', '        version: 1.0.0\n', LINK_DEP],
    [
      'importer の devDependencies',
      '        version: 1.0.0\n',
      `    devDependencies:\n${LINK_DEP}`,
    ],
    [
      'importer の optionalDependencies',
      '        version: 1.0.0\n',
      `    optionalDependencies:\n${LINK_DEP}`,
    ],
    ['snapshot の dependencies', '      mid: 1.0.0\n', '      lone: link:../local\n'],
    [
      'snapshot の optionalDependencies',
      '      leaf: 1.0.0\n',
      '    optionalDependencies:\n      lone: link:../local\n',
    ],
  ])('%s の link 参照は項目への到達にしない', (_label, after, added) => {
    expect(lockIntegrity(LINKED.replace(after, `${after}${added}`))).toEqual([
      'lone@link:../local is unreachable',
    ]);
  });

  it('参照が残る依存行の削除は検出しない', () => {
    // Known limit: without the registry, mid still reaching leaf hides app's lost line.
    expect(lockIntegrity(WHOLE.replace('      leaf: 1.0.0\n', ''))).toEqual([]);
  });
});
