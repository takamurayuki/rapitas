/**
 * concern-location-staleness.test
 *
 * A concern about a file that no longer exists is retired; everything that
 * cannot be shown to be gone is promoted as before.
 */
import { describe, expect, test } from 'bun:test';
import {
  isConcernLocationGone,
  pathOfLocation,
  retireConcernIfLocationGone,
  type LocationDeps,
} from './concern-location-staleness';

const NOW = new Date('2026-12-15T12:00:00+09:00').getTime();
const OLD = new Date('2026-12-10T12:00:00+09:00');
const deps = (over: Partial<LocationDeps> = {}): LocationDeps => ({
  now: () => NOW,
  workdirOf: async () => 'C:/repo',
  subdirsOf: () => ['rapitas-backend', 'rapitas-frontend'],
  exists: () => false,
  taskStatusOf: async () => 'done',
  ...over,
});
const concern = (over: Record<string, unknown> = {}) => ({
  location: 'services/workflow/old-module.ts',
  originTaskId: 1880,
  themeId: 1,
  createdAt: OLD,
  ...over,
});

describe('pathOfLocation', () => {
  test.each([
    ['services/a/b.ts', 'services/a/b.ts'],
    ['services/a/b.ts:120', 'services/a/b.ts'],
    ['src/app/Page.tsx (useEffect)', 'src/app/Page.tsx'],
    ['rapitas-backend\\services\\a.ts', 'rapitas-backend/services/a.ts'],
  ])('%s → %s', (location, expected) => {
    expect(pathOfLocation(location)).toBe(expected);
  });

  test.each([
    [null],
    [''],
    ['CiRepairRoundClose.tsx'], // no directory: could be anywhere
    ['services/workflow'], // a directory or an area
    ['../outside/file.ts'],
    ['C:/Projects/rapitas/a/b.ts'],
    ['/etc/passwd.ts'],
    ['services/**/x.ts'],
    ['自動実行の選定'],
  ])('%s is not a checkable path', (location) => {
    expect(pathOfLocation(location)).toBeNull();
  });
});

describe('isConcernLocationGone', () => {
  test('the file exists nowhere under the working directory → gone', async () => {
    expect(await isConcernLocationGone(concern(), deps())).toBe(true);
  });

  test('the file exists at the root or under one top-level directory → not gone', async () => {
    for (const hit of [
      'C:/repo/services/workflow/old-module.ts',
      'C:/repo/rapitas-backend/services/workflow/old-module.ts',
    ]) {
      const r = await isConcernLocationGone(concern(), deps({ exists: (p) => p === hit }));
      expect(r).toBe(false);
    }
  });

  // The file of an unmerged branch is not in the primary checkout yet.
  test('the origin task is still open → unknown', async () => {
    for (const status of ['todo', 'in-progress', 'blocked']) {
      const r = await isConcernLocationGone(concern(), deps({ taskStatusOf: async () => status }));
      expect(r).toBeNull();
    }
  });

  // A merge the primary checkout has not pulled yet looks like a missing file.
  test('filed less than 24 hours ago → unknown', async () => {
    const recent = new Date(NOW - 23 * 3_600_000);
    expect(await isConcernLocationGone(concern({ createdAt: recent }), deps())).toBeNull();
    const dayOld = new Date(NOW - 24 * 3_600_000);
    expect(await isConcernLocationGone(concern({ createdAt: dayOld }), deps())).toBe(true);
  });

  test('no origin task: the age alone decides', async () => {
    const r = await isConcernLocationGone(
      concern({ originTaskId: null }),
      deps({ taskStatusOf: async () => null }),
    );
    expect(r).toBe(true);
  });

  test('nothing checkable, no working directory or a failing lookup → unknown', async () => {
    expect(await isConcernLocationGone(concern({ location: '検証の仕組み' }), deps())).toBeNull();
    expect(await isConcernLocationGone(concern({ themeId: null }), deps())).toBeNull();
    expect(
      await isConcernLocationGone(concern(), deps({ workdirOf: async () => null })),
    ).toBeNull();
    expect(
      await isConcernLocationGone(
        concern(),
        deps({
          exists: () => {
            throw new Error('EACCES');
          },
        }),
      ),
    ).toBeNull();
    expect(await isConcernLocationGone(concern({ createdAt: 'not a date' }), deps())).toBeNull();
  });

  // The origin task row was deleted: its branch can no longer hold the file.
  test('the origin task no longer exists → the age alone decides', async () => {
    const r = await isConcernLocationGone(concern(), deps({ taskStatusOf: async () => null }));
    expect(r).toBe(true);
  });
});

describe('retireConcernIfLocationGone', () => {
  const run = async (answer: boolean | null, markResolved = async () => true) => {
    const calls: string[] = [];
    const retired = await retireConcernIfLocationGone(
      1,
      { ...concern(), id: 501 },
      {
        isGone: async () => answer,
        markResolved: async (id) => {
          calls.push(`resolve:${id}`);
          return markResolved();
        },
        record: (themeId, id) => calls.push(`record:${themeId}:${id}`),
      },
    );
    return { retired, calls };
  };

  test('gone → resolved and recorded', async () => {
    expect(await run(true)).toEqual({ retired: true, calls: ['resolve:501', 'record:1:501'] });
  });

  test('present or unknown → nothing written', async () => {
    expect(await run(false)).toEqual({ retired: false, calls: [] });
    expect(await run(null)).toEqual({ retired: false, calls: [] });
  });

  test('the resolve fails → not retired, so the concern is promoted', async () => {
    const r = await run(true, async () => {
      throw new Error('db down');
    });
    expect(r).toEqual({ retired: false, calls: ['resolve:501'] });
  });
});
