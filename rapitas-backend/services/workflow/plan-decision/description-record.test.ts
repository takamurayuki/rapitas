/**
 * description-record.test
 *
 * What one description update records, and which sections count as newly added.
 */
import { describe, test, expect } from 'bun:test';
import { buildDescriptionRecord } from './description-record';
import { extractIntakeAnswers, hashText, listDescriptionSections } from './description-sections';

const meta = (record: ReturnType<typeof buildDescriptionRecord>) =>
  JSON.parse(record!.metadata) as {
    descriptionHash: string;
    source: string;
    sections: { kind: string; hash: string; excerpt: string }[];
    added: { kind: string; hash: string }[];
  };

describe('buildDescriptionRecord', () => {
  test('same value, and null versus empty, record nothing', () => {
    for (const [before, after] of [
      ['a', 'a'],
      [null, ''],
      [null, null],
    ] as const) {
      expect(
        buildDescriptionRecord({ before, after, source: 'task_update', workspaceId: 1 }),
      ).toBeNull();
    }
  });

  test('records the hash, every section and only the new ones', () => {
    const before = '## 決定事項\n- A';
    const after = '## 決定事項\n- A\n\n## 仕様補足（ユーザー選択）\nB';
    const record = buildDescriptionRecord({
      before,
      after,
      source: 'intake_answer',
      workspaceId: 7,
    });

    expect(record).toMatchObject({
      fromStatus: null,
      toStatus: 'description_record',
      actor: 'system',
      cause: 'task_description_updated',
      workspaceId: 7,
    });
    expect(meta(record).source).toBe('intake_answer');
    expect(meta(record).descriptionHash).toBe(hashText(after));
    expect(meta(record).sections.map((s) => [s.kind, s.excerpt])).toEqual([
      ['decision', '- A'],
      ['intake_answer', 'B'],
    ]);
    expect(meta(record).added).toEqual([{ kind: 'intake_answer', hash: hashText('B') }]);
  });

  test('a second copy of an existing section counts as added', () => {
    const block = '## 仕様補足（ユーザー選択）\nB';
    const record = buildDescriptionRecord({
      before: block,
      after: `${block}\n\n${block}`,
      source: 'intake_answer',
      workspaceId: null,
    });
    expect(meta(record).added).toEqual([{ kind: 'intake_answer', hash: hashText('B') }]);
  });

  test('long sections are cut to 500 characters in the excerpt', () => {
    const record = buildDescriptionRecord({
      before: '',
      after: `## 決定事項\n${'あ'.repeat(900)}`,
      source: 'task_update',
      workspaceId: null,
    });
    expect(meta(record).sections[0].excerpt).toHaveLength(500);
  });
});

describe('intake answers end at a known section heading', () => {
  const answer = '## 仕様補足（ユーザー選択）\n## Q1: 方式\n方式Aにする';

  test('a later 申し送り heading neither joins the answer nor changes its hash', () => {
    const later = `${answer}\n\n## 申し送り（作業中には確かめられないため）\n- CI を見る`;
    expect(extractIntakeAnswers(later)).toEqual(['## Q1: 方式\n方式Aにする']);
    expect(listDescriptionSections(later)).toEqual(listDescriptionSections(answer));
  });

  test('背景 and 注意 headings close it too', () => {
    expect(extractIntakeAnswers(`${answer}\n## 背景\nx\n## 注意\ny`)).toEqual([
      '## Q1: 方式\n方式Aにする',
    ]);
  });
});
