/**
 * roadmap-draft.exam-cap.test
 *
 * The step limit never drops the application step, however many steps have to
 * come before it.
 */
import { describe, expect, test, mock } from 'bun:test';
import type { RoadmapDraft } from './roadmap-types';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: { findFirst: async () => null },
    project: { findMany: async () => [] },
  },
}));
let reply = '{}';
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async () => ({ content: reply, tokensUsed: 0 }),
}));
mock.module('../system/rapi-profile-store', () => ({
  MAX_RAPI_PROFILE_LENGTH: 1200,
  readRapiProfile: async () => null,
  writeRapiProfile: async () => {},
  readRapiCharacter: async () => null,
  writeRapiCharacter: async () => {},
}));
mock.module('./research-materials', () => ({ researchStudyMaterials: async () => [] }));

const { draftRoadmap } = await import('./roadmap-draft');

const SOURCE = 'https://www.ipa.go.jp/shiken/2026/ap_koudo_sc_kikan.html';
const FACTS = {
  application: { start: '2027-01-27', end: '2027-02-16', sourceUrl: SOURCE },
  exam: { start: '2027-02-06', end: '2027-03-15', sourceUrl: SOURCE },
};

const step = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  action: `${title}を実行する`,
  done: ['1件終える', '結果を記録する', '見直しを1回する'],
  ...extra,
});
const apply = (uses: string[]) => step('受験を申し込む', { exam: 'application', uses });
const maker = (thing: string, uses: string[]) =>
  step(`${thing}を整える`, { produces: [thing], uses });

const draftOf = async (steps: unknown[]) => {
  reply = JSON.stringify({
    goal: '合格する',
    themeChoice: { kind: 'none' },
    projectChoice: { kind: 'none' },
    examName: '応用情報技術者試験 令和8年度後期',
    steps,
  });
  return (await draftRoadmap(
    '合格したい',
    { themes: [], projects: [] },
    { today: new Date('2026-12-23T03:00:00Z'), examLookup: async () => FACTS },
  )) as RoadmapDraft;
};
const applyAt = (draft: RoadmapDraft) => draft.steps.findIndex((s) => s.title.includes('申し込み'));

const chain = Array.from({ length: 11 }, (_, i) =>
  maker(`資料${i + 1}`, [i === 0 ? '素材' : `資料${i}`]),
);

describe('step limit with many prerequisites', () => {
  test.each<[string, unknown[], string[]]>([
    [
      '既存の作成手順4件と自動追加8件',
      [
        apply(['甲', '乙', '丙']),
        apply(['丁']),
        ...['甲', '乙', '丙', '丁'].map((t) => maker(t, [`${t}の元1`, `${t}の元2`])),
        step('過去問を解く'),
      ],
      ['甲を整える', '丁の元2を作る'],
    ],
    [
      '3個の成果物の作成手順がさらに3個ずつ使う',
      [
        apply(['甲', '乙', '丙']),
        ...['甲', '乙', '丙'].map((t) => maker(t, [`${t}1`, `${t}2`, `${t}3`])),
        step('過去問を解く'),
      ],
      ['甲を整える', '丙3を作る'],
    ],
    [
      '依存先11件と未作成の成果物1件',
      [apply(['資料11']), ...chain],
      ['素材を作る', '資料11を整える'],
    ],
  ])('%s: 申込手順が残り、前提は1件にまとまる', async (_case, steps, listed) => {
    const draft = await draftOf(steps);
    const at = applyAt(draft);

    expect(draft.steps.length).toBeLessThanOrEqual(12);
    expect(at).toBe(1);
    expect(draft.steps[at].dueDate).toBe('2027-01-27');
    expect(draft.steps[0].dueDate).toBe('2027-01-27');
    for (const title of listed) expect(draft.steps[0].description).toContain(title);
    expect(draft.assumptions.join('\n')).toContain('1件にまとめた');
    if (steps.length < 12) expect(draft.steps.at(-1)!.title).toBe('過去問を解く');
  });

  test('前提が11件なら、まとめずに申込手順が12件目に残る', async () => {
    const draft = await draftOf([apply(['資料11']), ...chain.slice(1)]);

    // 資料1 is now unmade: 10 drafted makers and 1 added one.
    expect(draft.steps).toHaveLength(12);
    expect(applyAt(draft)).toBe(11);
    expect(draft.assumptions.join('\n')).not.toContain('1件にまとめた');
  });
});
