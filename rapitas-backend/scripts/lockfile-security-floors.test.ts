/**
 * lockfile-security-floors
 *
 * Fails when one of the three npm lockfiles resolves semver, glob or terser below
 * the release that fixes its advisory (task 2033). It does not scan for new
 * advisories; osv-scanner does that.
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
};
const SEMVER_FLOORS: Floors = { semver: { '7': '7.8.6' } };

// terser is absent here: it is only an optional peer of vite, so zero entries is legitimate.
const FRONTEND_REQUIRED = ['semver', 'glob'];

const ROOT = join(import.meta.dir, '..', '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/**
 * Reads resolved entries from the `packages:` / `snapshots:` keys of a pnpm lockfile.
 *
 * @param text - Lockfile content / ロックファイルの内容
 * @returns Resolved entries / 解決済みの項目
 */
function fromPnpmLock(text: string): Resolved[] {
  const key = /^ {2}['"]?(semver|glob|terser)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\(.*\))?['"]?:/;
  return text.split(/\r?\n/).flatMap((line) => {
    const match = key.exec(line);
    return match ? [{ name: match[1], version: match[2] }] : [];
  });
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
    ]) {
      expect(isBelow(floor, floor)).toBe(false);
      expect(isBelow(lower, floor)).toBe(true);
    }
    expect(isBelow('7.8.6-beta', '7.8.6')).toBe(true);
    expect(isBelow('7.10.0', '7.8.6')).toBe(false);
  });

  it('項目が無い terser は違反にしない', () => {
    const lock = [
      '  semver@7.8.6:',
      '  glob@14.0.6:',
      '      terser: ^5.16.0',
      '  terser@>=5.0.0 <5.51.3: ^5.51.3',
    ].join('\n');
    expect(judgePnpm(lock)).toEqual([]);
  });

  it('抽出が0件のロックは不合格', () => {
    expect(judgePnpm('')).toEqual(['semver: no entry found', 'glob: no entry found']);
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
    ].join('\r\n');
    expect(judgePnpm(lock)).toEqual([
      'semver@7.7.4 < 7.8.6',
      'glob@14.0.4 < 14.0.6',
      'terser@5.46.2 < 5.51.3',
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
});
