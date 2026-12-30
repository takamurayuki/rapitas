/**
 * lockfile-security-floors
 *
 * Fails when one of the three npm lockfiles resolves semver, glob, terser,
 * minimatch, parse5, es-toolkit or postcss-selector-parser below the release that
 * fixes its advisory (tasks 2033, 2030, 2188, 2229 and 2231). It also holds tao, zbus and
 * zvariant in the desktop Cargo.lock at their fixed releases (tasks 2291 and 2370). It does
 * not scan for new advisories; osv-scanner does that.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Lowest fixed version per package, keyed by major. A major without an entry is not judged. */
type Floors = Record<string, Record<string, string>>;

/** One resolved `name@version` found in a lockfile. */
interface Resolved {
  name: string;
  version: string;
}

const FRONTEND_FLOORS: Floors = {
  semver: { '6': '6.3.2', '7': '7.8.6' },
  glob: { '14': '14.0.6' },
  terser: { '5': '5.51.3' },
  // 3.x is outside both advisory ranges (they start at 7.0.0), so it has no floor.
  // 10.x and 11.x are held at the GHSA-p9q2-3w37-w9wr fix (task 2372).
  minimatch: { '7': '11.0.8', '8': '11.0.8', '9': '11.0.8', '10': '11.0.25', '11': '11.0.25' },
  // GHSA-wp8c-jm64-5g84 covers >=7.0.0 <8.1.1; jsdom (tests only) pulls it in.
  parse5: { '7': '8.1.1', '8': '8.1.1' },
  // GHSA-mc5p-3gj7-h877; shipped through mermaid and recharts.
  'es-toolkit': { '1': '1.53.1' },
  // GHSA-67xj-gfww-g738; build time only, through @tailwindcss/typography.
  'postcss-selector-parser': { '6': '6.1.6' },
};
const SEMVER_FLOORS: Floors = { semver: { '7': '7.8.6' } };

const CARGO_FLOORS: Floors = {
  // RUSTSEC-2026-0717; pulled into the desktop app through tauri-runtime-wry.
  tao: { '0': '0.37.2' },
  // RUSTSEC-2026-0740. The advisory also covers 6.x below 6.10.0, so a later move to 6 must
  // not land on an affected release.
  zbus: { '5': '5.19.2', '6': '6.10.0' },
  // RUSTSEC-2026-0741.
  zvariant: { '5': '5.15.2' },
};

// terser is absent here: it is only an optional peer of vite, so zero entries is legitimate.
const FRONTEND_REQUIRED = [
  'semver',
  'glob',
  'minimatch',
  'parse5',
  'es-toolkit',
  'postcss-selector-parser',
];

const ROOT = join(import.meta.dir, '..', '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/**
 * Reads resolved entries from the `packages:` / `snapshots:` keys of a pnpm lockfile.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns Resolved entries / 解決済みの項目
 */
function fromPnpmLock(text: string): Resolved[] {
  const key =
    /^ {2}['"]?(semver|glob|terser|minimatch|parse5|es-toolkit|postcss-selector-parser)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\(.*\))?['"]?:/;
  return text.split(/\r?\n/).flatMap((line) => {
    const match = key.exec(line);
    return match ? [{ name: match[1], version: match[2] }] : [];
  });
}

/**
 * Lists dependency references to one package of a pnpm lockfile that point at no entry.
 * A hand-edited lockfile can keep such a reference after its entry is deleted.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @param name - Package name without regex metacharacters / 正規表現の特殊文字を含まないパッケージ名
 * @returns One message per violation / 違反ごとの説明
 */
function danglingRefs(text: string, name: string): string[] {
  const ref = new RegExp(String.raw`^ {6}${name}: (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\(.*\))?$`);
  const refs = text.split(/\r?\n/).flatMap((line) => ref.exec(line)?.[1] ?? []);
  // Finding no reference at all means the pattern stopped matching, not that all is well.
  if (refs.length === 0) return [`${name}: no reference found`];
  const entries = new Set(
    fromPnpmLock(text)
      .filter((e) => e.name === name)
      .map((e) => e.version),
  );
  return refs.filter((v) => !entries.has(v)).map((v) => `${name}: ${v} has no entry`);
}

/**
 * Lists the dependency lines of every 6.x postcss-selector-parser snapshot of a pnpm lockfile.
 * 6.1.6 dropped cssesc, the one dependency change approved for task 2231.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns One list per snapshot that has dependencies / 依存を持つ snapshot ごとの依存行
 */
function parserSixDeps(text: string): string[][] {
  const block =
    /^ {2}postcss-selector-parser@6\.[^\n]*:\n {4}dependencies:\n((?: {6}[^\n]*(?:\n|$))+)/gm;
  return [...text.replace(/\r\n/g, '\n').matchAll(block)].map((m) =>
    m[1]
      .trimEnd()
      .split('\n')
      .map((line) => line.trim()),
  );
}

/**
 * Lists cssesc entries nothing refers to, and cssesc references that have no entry.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns One message per violation; empty when cssesc is absent altogether / 違反ごとの説明
 */
function cssescMismatches(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const versions = (pattern: RegExp) => new Set(lines.flatMap((l) => pattern.exec(l)?.[1] ?? []));
  const entries = versions(/^ {2}cssesc@(\d+\.\d+\.\d+):/);
  const refs = versions(/^ {6}cssesc: (\d+\.\d+\.\d+)$/);
  return [
    ...[...entries].filter((v) => !refs.has(v)).map((v) => `cssesc@${v} is orphaned`),
    ...[...refs].filter((v) => !entries.has(v)).map((v) => `cssesc: ${v} has no entry`),
  ];
}

/**
 * Reads resolved semver entries from a bun.lock, including nested ones.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns Resolved entries / 解決済みの項目
 */
function fromBunLock(text: string): Resolved[] {
  return [...text.matchAll(/\["semver@([^"]+)"/g)].map((m) => ({ name: 'semver', version: m[1] }));
}

/**
 * Reads resolved semver entries from an npm package-lock.json, including nested ones.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns Resolved entries / 解決済みの項目
 * @throws {SyntaxError} When the content is not JSON / JSON でない場合
 */
function fromPackageLock(text: string): Resolved[] {
  const { packages = {} } = JSON.parse(text) as {
    packages?: Record<string, { version?: string }>;
  };
  return Object.entries(packages).flatMap(([path, entry]) =>
    /(^|\/)node_modules\/semver$/.test(path) && entry.version
      ? [{ name: 'semver', version: entry.version }]
      : [],
  );
}

/**
 * Reads the resolved versions of one crate from a Cargo.lock.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @param name - Crate name without regex metacharacters / 正規表現の特殊文字を含まないクレート名
 * @returns Resolved entries / 解決済みの項目
 */
function fromCargoLock(text: string, name: string): Resolved[] {
  // The closing quote keeps similarly named crates (tao-macros) out.
  const entry = new RegExp(String.raw`^name = "${name}"\nversion = "([^"]+)"`, 'gm');
  return [...text.replace(/\r\n/g, '\n').matchAll(entry)].map((m) => ({ name, version: m[1] }));
}

/** Numeric comparison against a floor; a prerelease of the floor itself counts as below it. */
function isBelow(version: string, floor: string): boolean {
  const [core, ...prerelease] = version.split('-');
  const have = core.split('.').map(Number);
  const need = floor.split('.').map(Number);
  const first = need.findIndex((n, i) => have[i] !== n);
  return first === -1 ? prerelease.length > 0 : have[first] < need[first];
}

/**
 * Lists what is wrong with the entries of one lockfile.
 *
 * @param entries - Resolved entries / 解決済みの項目
 * @param floors - Lowest fixed versions / 修正版の下限
 * @param required - Packages that must appear at least once / 1件以上必要なパッケージ
 * @returns One message per violation / 違反ごとの説明
 */
function violations(entries: Resolved[], floors: Floors, required: string[]): string[] {
  // An extractor that stops matching must not turn into a silent pass.
  const missing = required
    .filter((name) => !entries.some((e) => e.name === name))
    .map((name) => `${name}: no entry found`);
  const low = entries.flatMap(({ name, version }) => {
    const floor = floors[name]?.[version.split('.')[0]];
    return floor && isBelow(version, floor) ? [`${name}@${version} < ${floor}`] : [];
  });
  return [...missing, ...low];
}

const judgePnpm = (text: string): string[] =>
  violations(fromPnpmLock(text), FRONTEND_FLOORS, FRONTEND_REQUIRED);
const judgeCargo = (text: string): string[] =>
  violations(fromCargoLock(text, 'tao'), CARGO_FLOORS, ['tao']);
const judgeZbus = (text: string): string[] =>
  violations([...fromCargoLock(text, 'zbus'), ...fromCargoLock(text, 'zvariant')], CARGO_FLOORS, [
    'zbus',
    'zvariant',
  ]);
const crate = (name: string, version: string): string =>
  `name = "${name}"\nversion = "${version}"\n`;

describe('lockfile security floors', () => {
  it('frontend のロックに下限未満の版が無い', () => {
    expect(judgePnpm(read('rapitas-frontend/pnpm-lock.yaml'))).toEqual([]);
  });

  it('bun.lock の semver に下限未満の版が無い', () => {
    const entries = fromBunLock(read('rapitas-backend/bun.lock'));
    expect(violations(entries, SEMVER_FLOORS, ['semver'])).toEqual([]);
  });

  it('package-lock.json の semver に下限未満の版が無い', () => {
    const entries = fromPackageLock(read('package-lock.json'));
    expect(violations(entries, SEMVER_FLOORS, ['semver'])).toEqual([]);
  });

  it('下限ちょうどは合格し1つ下は不合格', () => {
    for (const [floor, lower] of [
      ['6.3.2', '6.3.1'],
      ['7.8.6', '7.8.5'],
      ['14.0.6', '14.0.5'],
      ['5.51.3', '5.51.2'],
      ['11.0.8', '11.0.7'],
      ['11.0.25', '11.0.24'],
      ['6.1.6', '6.1.5'],
    ]) {
      expect(isBelow(floor, floor)).toBe(false);
      expect(isBelow(lower, floor)).toBe(true);
    }
    expect(isBelow('7.8.6-beta', '7.8.6')).toBe(true);
    expect(isBelow('7.10.0', '7.8.6')).toBe(false);
    const esToolkit = fromPnpmLock('  es-toolkit@1.53.1:\n  es-toolkit@1.53.0:');
    expect(violations(esToolkit, FRONTEND_FLOORS, [])).toEqual(['es-toolkit@1.53.0 < 1.53.1']);
    const parser = fromPnpmLock(
      '  postcss-selector-parser@6.1.6:\n  postcss-selector-parser@6.1.5:',
    );
    expect(violations(parser, FRONTEND_FLOORS, [])).toEqual([
      'postcss-selector-parser@6.1.5 < 6.1.6',
    ]);
  });

  it('項目が無い terser は違反にしない', () => {
    const lock = [
      '  semver@7.8.6:',
      '  glob@14.0.6:',
      '  minimatch@11.0.25:',
      '  parse5@8.1.1:',
      '  es-toolkit@1.53.1:',
      '  postcss-selector-parser@6.1.6:',
      '      terser: ^5.16.0',
      '  terser@>=5.0.0 <5.51.3: ^5.51.3',
    ].join('\n');
    expect(judgePnpm(lock)).toEqual([]);
  });

  it('抽出が0件のロックは不合格', () => {
    expect(judgePnpm('')).toEqual([
      'semver: no entry found',
      'glob: no entry found',
      'minimatch: no entry found',
      'parse5: no entry found',
      'es-toolkit: no entry found',
      'postcss-selector-parser: no entry found',
    ]);
    expect(violations(fromBunLock(''), SEMVER_FLOORS, ['semver'])).toHaveLength(1);
    expect(violations(fromPackageLock('{}'), SEMVER_FLOORS, ['semver'])).toHaveLength(1);
    expect(() => fromPackageLock('')).toThrow();
    expect(() => read('no-such-lockfile')).toThrow();
  });

  it('CRLF と引用符と接尾辞のある行も読む', () => {
    const lock = [
      "  '@types/semver@7.5.0':",
      "  'semver@7.7.4':",
      '  "glob@14.0.4":',
      '  terser@5.46.2(acorn@8.16.0(x@1.0.0)):',
      "  'minimatch@10.2.5':",
      '  parse5@8.0.1(x@1.0.0):',
      "  'es-toolkit@1.46.1(x@1.0.0)':",
      "  'postcss-selector-parser@6.1.5':",
    ].join('\r\n');
    expect(judgePnpm(lock)).toEqual([
      'semver@7.7.4 < 7.8.6',
      'glob@14.0.4 < 14.0.6',
      'terser@5.46.2 < 5.51.3',
      'minimatch@10.2.5 < 11.0.25',
      'parse5@8.0.1 < 8.1.1',
      'es-toolkit@1.46.1 < 1.53.1',
      'postcss-selector-parser@6.1.5 < 6.1.6',
    ]);
    expect(fromBunLock('["@types/semver@7.5.0", ""]\r\n')).toEqual([]);
    expect(
      fromPackageLock(
        JSON.stringify({
          packages: {
            'node_modules/@types/semver': { version: '7.5.0' },
            'node_modules/a/node_modules/semver': { version: '7.7.4' },
          },
        }),
      ),
    ).toEqual([{ name: 'semver', version: '7.7.4' }]);
  });

  it('minimatch は 7〜9 系の 11.0.8 未満と 10・11 系の 11.0.25 未満を不合格にし 3 系は判定しない', () => {
    const versions = ['3.1.5', '7.0.0', '8.0.4', '9.0.9', '10.2.5'];
    const lock = [...versions, '11.0.7', '11.0.8', '11.0.24', '11.0.25']
      .map((v) => `  minimatch@${v}:`)
      .join('\n');
    expect(violations(fromPnpmLock(lock), FRONTEND_FLOORS, [])).toEqual([
      'minimatch@7.0.0 < 11.0.8',
      'minimatch@8.0.4 < 11.0.8',
      'minimatch@9.0.9 < 11.0.8',
      'minimatch@10.2.5 < 11.0.25',
      'minimatch@11.0.7 < 11.0.25',
      'minimatch@11.0.8 < 11.0.25',
      'minimatch@11.0.24 < 11.0.25',
    ]);
  });

  it('minimatch の参照がすべて解決済みの項目を指す', () => {
    expect(danglingRefs(read('rapitas-frontend/pnpm-lock.yaml'), 'minimatch')).toEqual([]);
    const lock = ['  minimatch@11.0.10:', '      minimatch: 11.0.10', '      minimatch: 10.2.5'];
    expect(danglingRefs(lock.join('\r\n'), 'minimatch')).toEqual([
      'minimatch: 10.2.5 has no entry',
    ]);
    expect(danglingRefs(lock.slice(0, 1).join('\n'), 'minimatch')).toEqual([
      'minimatch: no reference found',
    ]);
  });

  it('postcss-selector-parser の参照がすべて解決済みの項目を指す', () => {
    const name = 'postcss-selector-parser';
    expect(danglingRefs(read('rapitas-frontend/pnpm-lock.yaml'), name)).toEqual([]);
    const lock = [`  ${name}@6.1.6:`, `      ${name}: 6.1.6`, `      ${name}: 6.1.5`];
    expect(danglingRefs(lock.join('\r\n'), name)).toEqual([`${name}: 6.1.5 has no entry`]);
    expect(danglingRefs(lock.slice(0, 1).join('\n'), name)).toEqual([
      `${name}: no reference found`,
    ]);
  });

  it('postcss-selector-parser の override がロックと workspace で一致する', () => {
    for (const path of [
      'rapitas-frontend/pnpm-lock.yaml',
      'rapitas-frontend/pnpm-workspace.yaml',
    ]) {
      const lines = read(path).split(/\r?\n/);
      expect(lines).toContain('  postcss-selector-parser@<6.1.6: ^6.1.6');
    }
  });

  it('6 系の postcss-selector-parser の依存は util-deprecate だけ', () => {
    const lock = read('rapitas-frontend/pnpm-lock.yaml');
    expect(parserSixDeps(lock)).toEqual([['util-deprecate: 1.0.2']]);
    const stale = [
      '  postcss-selector-parser@6.1.5:',
      '    dependencies:',
      '      cssesc: 3.0.0',
      '      util-deprecate: 1.0.2',
      '',
    ].join('\r\n');
    expect(parserSixDeps(stale)).toEqual([['cssesc: 3.0.0', 'util-deprecate: 1.0.2']]);
    expect(parserSixDeps('')).toEqual([]);
  });

  it('cssesc は項目と参照が食い違わない', () => {
    expect(cssescMismatches(read('rapitas-frontend/pnpm-lock.yaml'))).toEqual([]);
    expect(cssescMismatches('  cssesc@3.0.0: {}')).toEqual(['cssesc@3.0.0 is orphaned']);
    expect(cssescMismatches('      cssesc: 3.0.0')).toEqual(['cssesc: 3.0.0 has no entry']);
    expect(cssescMismatches('  cssesc@3.0.0: {}\r\n      cssesc: 3.0.0')).toEqual([]);
  });

  it('Cargo.lock の tao に下限未満の版が無い', () => {
    expect(judgeCargo(read('rapitas-desktop/src-tauri/Cargo.lock'))).toEqual([]);
  });

  it('tao の項目が無い Cargo.lock は不合格', () => {
    expect(judgeCargo('')).toEqual(['tao: no entry found']);
    expect(judgeCargo('[[package]]\nname = "wry"\nversion = "0.55.0"\n')).toEqual([
      'tao: no entry found',
    ]);
  });

  it('tao は 0.37.2 ちょうどは合格し 0.37.1 は不合格', () => {
    expect(judgeCargo('name = "tao"\nversion = "0.37.2"\n')).toEqual([]);
    expect(judgeCargo('name = "tao"\nversion = "0.37.1"\n')).toEqual(['tao@0.37.1 < 0.37.2']);
  });

  it('CRLF の Cargo.lock を読み tao-macros を拾わない', () => {
    const lock = [
      'name = "tao"',
      'version = "0.37.1"',
      '',
      'name = "tao-macros"',
      'version = "0.1.4"',
    ].join('\r\n');
    expect(fromCargoLock(lock, 'tao')).toEqual([{ name: 'tao', version: '0.37.1' }]);
  });

  it('Cargo.lock の zbus と zvariant に下限未満の版が無い', () => {
    expect(judgeZbus(read('rapitas-desktop/src-tauri/Cargo.lock'))).toEqual([]);
  });

  it('zbus と zvariant の項目が無い Cargo.lock は不合格', () => {
    expect(judgeZbus('')).toEqual(['zbus: no entry found', 'zvariant: no entry found']);
    expect(judgeZbus(crate('zbus', '5.19.2'))).toEqual(['zvariant: no entry found']);
    expect(judgeZbus(crate('zvariant', '5.15.2'))).toEqual(['zbus: no entry found']);
  });

  it('zbus と zvariant は下限ちょうどは合格し下限未満は不合格', () => {
    const judge = (zbus: string, zvariant: string) =>
      judgeZbus(crate('zbus', zbus) + crate('zvariant', zvariant));
    expect(judge('5.19.2', '5.15.2')).toEqual([]);
    expect(judge('5.19.1', '5.15.1')).toEqual(['zbus@5.19.1 < 5.19.2', 'zvariant@5.15.1 < 5.15.2']);
    expect(judge('5.18.0', '5.13.1')).toEqual(['zbus@5.18.0 < 5.19.2', 'zvariant@5.13.1 < 5.15.2']);
  });

  it('zbus の 6 系は 6.10.0 未満が不合格', () => {
    const judge = (zbus: string) => judgeZbus(crate('zbus', zbus) + crate('zvariant', '5.15.2'));
    expect(judge('6.9.0')).toEqual(['zbus@6.9.0 < 6.10.0']);
    expect(judge('6.10.0')).toEqual([]);
  });

  it('zbus と zvariant の似た名前を拾わず CRLF と複数の版を読む', () => {
    const lock = [
      crate('zbus', '5.19.2'),
      crate('zbus', '5.18.0'),
      crate('zbus_macros', '5.18.0'),
      crate('zbus_names', '4.3.4'),
      crate('zvariant', '5.13.1'),
      crate('zvariant', '5.15.2'),
      crate('zvariant_derive', '5.13.1'),
      crate('zvariant_utils', '3.5.0'),
    ].join('\n');
    const expected = ['zbus@5.18.0 < 5.19.2', 'zvariant@5.13.1 < 5.15.2'];
    expect(judgeZbus(lock)).toEqual(expected);
    expect(judgeZbus(lock.replace(/\n/g, '\r\n'))).toEqual(expected);
  });
});
