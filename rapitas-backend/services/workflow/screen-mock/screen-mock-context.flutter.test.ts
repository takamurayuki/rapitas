/**
 * screen-mock-context.flutter.test
 *
 * What the implementer and verifier of a Flutter screen are told about the screenshot (#2346).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { ScreenDiff } from './screen-diff-check';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let chosen = false;
let plan: string | null = null;
let planFails = false;
const prisma = {
  workflowTransition: {
    findFirst: async (a: { where: { cause?: unknown } }) =>
      chosen && a.where.cause === 'screen_mock_chosen'
        ? {
            id: 1,
            cause: 'screen_mock_chosen',
            metadata: JSON.stringify({ round: 1, mockId: 'b', summary: '案B', html: '<p>b</p>' }),
          }
        : null,
    findMany: async () => [],
  },
  workflowFile: {
    findFirst: async () => {
      if (planFails) throw new Error('db down');
      return plan === null ? null : { content: plan };
    },
  },
};
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
let diff: ScreenDiff = { kind: 'none' };
mock.module('./screen-diff-check', () => ({ checkScreenDiff: async () => diff }));

const { buildChosenMockSection } = await import('./screen-mock-context');

const DART = 'rapitas-mobile/lib/screens/x.dart';
const declare = (file: string) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({ version: 1, files: [file], commands: [], externalHosts: [] })}\n\`\`\`\n`;
const screen = (...files: string[]): ScreenDiff => ({ kind: 'screen', files });

beforeEach(() => {
  chosen = false;
  plan = null;
  planFails = false;
  diff = { kind: 'none' };
});

describe('Flutter の撮影の指示', () => {
  for (const language of ['ja', 'en'] as const) {
    it(`Flutter の役に撮影の指示が入る (${language})`, async () => {
      for (const withMock of [true, false]) {
        chosen = withMock;
        diff = screen(DART);
        const implementer = await buildChosenMockSection(1, 'implementer', language);
        for (const part of [
          '_screenshot_test.dart',
          '_SCREENSHOT_DIR',
          'result.png',
          'result-dark.png',
          '/usr/share/fonts/opentype/noto/',
          'C:/Windows/Fonts/meiryo.ttc',
        ]) {
          expect(implementer).toContain(part);
        }
        const verifier = await buildChosenMockSection(1, 'verifier', language);
        expect(verifier).toContain('rapitas');
        expect(verifier).toContain(language === 'ja' ? '不合格にしない' : 'Do not fail');
        expect(verifier).not.toContain(language === 'ja' ? '完了としない' : 'do not mark');
        expect(verifier).not.toContain(language === 'ja' ? 'ヘッドレス' : 'headless');
        expect(verifier).toContain(language === 'ja' ? '共通の点検項目' : 'Common UX checklist');
        expect(verifier.includes('<p>b</p>')).toBe(withMock);
      }
    });
  }

  it('計画の宣言だけでも実装役に指示が出る', async () => {
    plan = declare(DART);
    expect(await buildChosenMockSection(1, 'implementer', 'ja')).toContain('_screenshot_test.dart');
  });

  it('計画を読めなくても役は始まり、差分から判定する', async () => {
    planFails = true;
    expect(await buildChosenMockSection(1, 'implementer', 'ja')).toBe('');
    diff = screen(DART);
    expect(await buildChosenMockSection(1, 'implementer', 'ja')).toContain('_screenshot_test.dart');
  });

  it('計画役には出さない', async () => {
    chosen = true;
    plan = declare(DART);
    diff = screen(DART);
    expect(await buildChosenMockSection(1, 'planner', 'ja')).not.toContain('_screenshot_test.dart');
  });

  it('混在の検証役は今の文面のまま', async () => {
    diff = screen('src/A.tsx', DART);
    expect(await buildChosenMockSection(1, 'verifier', 'ja')).toContain('ヘッドレス');
    chosen = true;
    expect(await buildChosenMockSection(1, 'verifier', 'ja')).toContain('完了としない');
  });

  it('Web だけのタスクに指示は出ない', async () => {
    plan = declare('src/A.tsx');
    diff = screen('src/A.tsx');
    expect(await buildChosenMockSection(1, 'implementer', 'ja')).toBe('');
  });
});
