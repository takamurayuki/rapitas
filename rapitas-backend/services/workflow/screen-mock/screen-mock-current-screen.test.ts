/**
 * screen-mock-current-screen.test
 *
 * The mock is drawn from the screen as it is today: the files a task plans to
 * change are filtered to the screen sources, read under the repository root only,
 * and reach the instruction together with the task's constraints.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_SCREEN_CHARS,
  CURRENT_SCREEN_MAX_FILES,
  formatCurrentScreenSection,
  pickScreenFiles,
  readCurrentScreen,
} from './screen-mock-current-screen';
import { buildMockPrompt } from './screen-mock-question';

const SCREEN = 'rapitas-frontend/src/app/x/_components/result-phase.tsx';

describe('pickScreenFiles', () => {
  it.each([
    ['a screen source', [SCREEN], [SCREEN]],
    ['a test beside it', ['rapitas-frontend/src/app/x/result-phase.test.tsx'], []],
    ['a test in __tests__', ['rapitas-frontend/src/app/x/__tests__/result-phase.tsx'], []],
    ['a type file', ['rapitas-frontend/src/app/x/_types/types.ts'], []],
    ['a backend file', ['rapitas-backend/services/a.tsx'], []],
    ['a path that climbs out', ['rapitas-frontend/src/../../secret.tsx'], []],
    ['an absolute path', ['C:/Projects/rapitas/rapitas-frontend/src/a.tsx'], []],
    ['a rooted path', ['/rapitas-frontend/src/a.tsx'], []],
    ['backslashes', ['rapitas-frontend\\src\\app\\x\\a.tsx'], ['rapitas-frontend/src/app/x/a.tsx']],
    ['the same file twice', [SCREEN, SCREEN], [SCREEN]],
  ])('%s', (_name, planned, expected) => {
    expect(pickScreenFiles(planned)).toEqual(expected);
  });

  it('keeps the first files only', () => {
    const many = Array.from({ length: 6 }, (_, i) => `rapitas-frontend/src/app/x/s${i}.tsx`);
    expect(pickScreenFiles(many)).toEqual(many.slice(0, CURRENT_SCREEN_MAX_FILES));
  });
});

describe('readCurrentScreen', () => {
  let root = '';
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'mock-screen-'));
    await mkdir(path.join(root, 'rapitas-frontend/src/app/x/_components'), { recursive: true });
    await writeFile(path.join(root, SCREEN), 'export const A = <AgentPicker />;');
    await writeFile(
      path.join(root, 'rapitas-frontend/src/app/x/big.tsx'),
      'x'.repeat(CURRENT_SCREEN_CHARS + 10),
    );
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads the screen and skips a file that does not exist yet', async () => {
    const files = await readCurrentScreen([SCREEN, 'rapitas-frontend/src/app/x/new.tsx'], root);
    expect(files).toEqual([
      { path: SCREEN, source: 'export const A = <AgentPicker />;', clipped: false },
    ]);
  });

  it('cuts at the total budget and says so', async () => {
    const files = await readCurrentScreen([SCREEN, 'rapitas-frontend/src/app/x/big.tsx'], root);
    expect(files).toHaveLength(2);
    expect(files[1].clipped).toBe(true);
    expect(files[0].source.length + files[1].source.length).toBe(CURRENT_SCREEN_CHARS);
  });

  it('returns nothing when no planned file is a screen', async () => {
    expect(await readCurrentScreen(['rapitas-backend/a.ts'], root)).toEqual([]);
  });
});

describe('formatCurrentScreenSection', () => {
  it('carries the path and the source in a fence the source cannot close', () => {
    const source = 'const s = `a`;\n```\nconst t = 1;';
    const section = formatCurrentScreenSection([{ path: SCREEN, source, clipped: false }]);
    expect(section).toContain(SCREEN);
    expect(section).toContain(source);
    expect(section).toContain('````tsx');
    expect(section).toContain('土台');
  });

  it('marks a file that was cut', () => {
    const section = formatCurrentScreenSection([{ path: SCREEN, source: 'a', clipped: true }]);
    expect(section).toContain('途中まで');
  });

  it('says so when no screen was read, and forbids inventing one', () => {
    const section = formatCurrentScreenSection([]);
    expect(section).toContain('渡されていない');
    expect(section).toContain('想像');
  });
});

describe('buildMockPrompt', () => {
  const prompt = buildMockPrompt({
    title: 't',
    description: 'd',
    criteria: ['条件A'],
    constraints: ['画面の配置・色・部品の追加はしない'],
    currentScreenSection: '## 今の画面\nSECTION-BODY',
    researchExcerpt: '',
    designDoc: '',
    variant: 2,
    previous: [],
    rejections: [],
  });

  it('carries the constraints and the current screen', () => {
    expect(prompt).toContain('画面の配置・色・部品の追加はしない');
    expect(prompt).toContain('SECTION-BODY');
  });

  it('puts the constraints above the aim of the variant', () => {
    expect(prompt).toContain('制約を優先');
  });
});
