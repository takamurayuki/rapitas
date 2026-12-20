/**
 * repo-theme-selection.test
 *
 * Pins which theme receives a filed task, for both jobs that share the
 * selection (security_alert_tasks and dependency_pr_fix_tasks).
 */
import { describe, it, expect } from 'bun:test';
import { chooseTargetTheme, type ThemeSelectionDeps } from './repo-theme-selection';

function deps(
  themes: { id: number; dir: string; repo: string | null | 'throw' }[],
): ThemeSelectionDeps {
  return {
    listEnabledThemes: async () => themes.map((t) => ({ id: t.id, workingDirectory: t.dir })),
    resolveRepo: async (dir) => {
      const t = themes.find((x) => x.dir === dir);
      if (t?.repo === 'throw') throw new Error('gh failed');
      return t?.repo ?? null;
    },
  };
}

describe('chooseTargetTheme', () => {
  const cases: [string, Parameters<typeof deps>[0], number | null][] = [
    [
      'smallest id among several themes on the repo',
      [
        { id: 9, dir: '/9', repo: 'owner/repo' },
        { id: 4, dir: '/4', repo: 'owner/repo' },
      ],
      4,
    ],
    [
      'skips a theme on another repo',
      [
        { id: 1, dir: '/1', repo: 'owner/other' },
        { id: 5, dir: '/5', repo: 'owner/repo' },
      ],
      5,
    ],
    ['repo names compare case-insensitively', [{ id: 2, dir: '/2', repo: 'Owner/Repo' }], 2],
    ['a theme without a repo never qualifies', [{ id: 1, dir: '/1', repo: null }], null],
    ['no themes', [], null],
  ];
  for (const [label, themes, want] of cases) {
    it(label, async () => {
      expect((await chooseTargetTheme(deps(themes), 'owner/repo')).themeId).toBe(want);
    });
  }
});

describe('chooseTargetTheme: a failed repo resolve is recorded, not fatal by itself', () => {
  const rows: [
    string,
    Parameters<typeof deps>[0],
    number | null,
    { themeId: number; reason: string }[],
  ][] = [
    [
      'first theme fails, a later one matches: that one is used, failure kept',
      [
        { id: 1, dir: '/1', repo: 'throw' },
        { id: 3, dir: '/3', repo: 'owner/repo' },
      ],
      3,
      [{ themeId: 1, reason: 'gh failed' }],
    ],
    [
      'a smaller id matches before the failing theme: failure never reached',
      [
        { id: 1, dir: '/1', repo: 'owner/repo' },
        { id: 2, dir: '/2', repo: 'throw' },
      ],
      1,
      [],
    ],
    [
      'every theme fails: no choice, every reason kept',
      [
        { id: 1, dir: '/1', repo: 'throw' },
        { id: 2, dir: '/2', repo: 'throw' },
      ],
      null,
      [
        { themeId: 1, reason: 'gh failed' },
        { themeId: 2, reason: 'gh failed' },
      ],
    ],
    [
      'one theme fails and the rest do not match: unknown, failure kept',
      [
        { id: 1, dir: '/1', repo: 'throw' },
        { id: 2, dir: '/2', repo: 'owner/other' },
      ],
      null,
      [{ themeId: 1, reason: 'gh failed' }],
    ],
    [
      'no failure and no match: plain no theme',
      [{ id: 2, dir: '/2', repo: 'owner/other' }],
      null,
      [],
    ],
  ];
  for (const [label, themes, want, failures] of rows) {
    it(label, async () => {
      expect(await chooseTargetTheme(deps(themes), 'owner/repo')).toEqual({
        themeId: want,
        failures,
      });
    });
  }
});
