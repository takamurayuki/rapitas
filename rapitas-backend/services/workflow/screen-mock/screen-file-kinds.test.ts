/**
 * screen-file-kinds.test
 *
 * Which paths count as screen files (#2056), for any project.
 */
import { describe, it, expect } from 'bun:test';
import { isScreenFile, screenFilesOf } from './screen-file-kinds';

describe('isScreenFile', () => {
  it('accepts every screen extension, in any project', () => {
    for (const ext of ['tsx', 'jsx', 'vue', 'svelte', 'css', 'scss', 'sass', 'less', 'html']) {
      expect(isScreenFile(`src/pages/SettingsPage.${ext}`)).toBe(true);
    }
    expect(isScreenFile('rapitas-frontend/src/a.tsx')).toBe(true);
    expect(isScreenFile('index.html')).toBe(true);
  });

  it('matches uppercase extension', () => {
    expect(isScreenFile('src/A.TSX')).toBe(true);
    expect(isScreenFile('src/画面.Css')).toBe(true);
  });

  it('normalizes backslashes', () => {
    expect(isScreenFile('src\\components\\A.tsx')).toBe(true);
    expect(isScreenFile('src\\__tests__\\A.tsx')).toBe(false);
  });

  it('types and tests only stay quiet', () => {
    expect(
      screenFilesOf([
        'src/types.ts',
        'src/global.d.ts',
        'src/A.test.tsx',
        'src/A.spec.jsx',
        'src/__tests__/B.tsx',
        '__tests__/C.vue',
        '.wf-screens/page.html',
        '.worktrees/task-1/src/A.tsx',
        'src/components/*',
        'README.md',
        '',
      ]),
    ).toEqual([]);
  });

  // Task 2307: a test-only helper beside its tests raised a screen mock for a test-only change.
  it('test helper files stay quiet', () => {
    expect(
      screenFilesOf([
        'rapitas-frontend/src/components/workflow/screen-mock-comment-test-helpers.tsx',
        'src/a-test-helper.tsx',
        'src/a-test-utils.tsx',
        'src/a-test-util.jsx',
        'src/A-TEST-HELPERS.TSX',
      ]),
    ).toEqual([]);
  });

  it('a name that only contains the words stays a screen file', () => {
    expect(isScreenFile('src/TestHelpersPanel.tsx')).toBe(true);
    expect(isScreenFile('src/latest-helpers.tsx')).toBe(true);
    expect(isScreenFile('src/contest-utils-page.tsx')).toBe(true);
  });

  it('keeps only the screen files, in order', () => {
    expect(screenFilesOf(['a.ts', 'b.tsx', 'docs/c.html'])).toEqual(['b.tsx', 'docs/c.html']);
    expect(screenFilesOf([])).toEqual([]);
  });
});

// Task 2346: the mobile app's screens are Dart files under rapitas-mobile/lib.
describe('isScreenFile for Flutter', () => {
  it('lib の .dart は画面と判定する', () => {
    expect(isScreenFile('rapitas-mobile/lib/screens/x.dart')).toBe(true);
    expect(isScreenFile('rapitas-mobile/lib/x.DART')).toBe(true);
    expect(isScreenFile('rapitas-mobile\\lib\\screens\\画面.dart')).toBe(true);
  });

  it('test の _test.dart は画面でない', () => {
    expect(isScreenFile('rapitas-mobile/test/x_test.dart')).toBe(false);
    expect(isScreenFile('rapitas-mobile/test/screens/x_screenshot_test.dart')).toBe(false);
  });

  it('生成物の .g.dart と .freezed.dart は画面でない', () => {
    expect(isScreenFile('rapitas-mobile/lib/models/x.g.dart')).toBe(false);
    expect(isScreenFile('rapitas-mobile/lib/models/x.freezed.dart')).toBe(false);
  });

  it('rapitas-mobile/lib の外と作業用の場所の .dart は画面でない', () => {
    for (const file of [
      'lib/x.dart',
      'other/lib/x.dart',
      'not-rapitas-mobile/lib/x.dart',
      '.worktrees/task-1/rapitas-mobile/lib/x.dart',
      '.wf-screens/rapitas-mobile/lib/x.dart',
      'rapitas-mobile/lib/__tests__/x.dart',
      'rapitas-mobile/lib/x.dart.orig',
    ]) {
      expect({ file, screen: isScreenFile(file) }).toEqual({ file, screen: false });
    }
  });
});
