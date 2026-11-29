/**
 * decision-timeline.test
 *
 * Decisions are numbered in the order the operator entered them.
 */
import { describe, test, expect } from 'bun:test';
import { orderDecisions, type TimelineRow } from './decision-timeline';
import { buildDescriptionRecord } from './description-record';
import { listDescriptionSections } from './description-sections';

const at = (ms: number) => new Date(ms);

function update(id: number, ms: number, before: string, after: string): TimelineRow {
  const record = buildDescriptionRecord({
    before,
    after,
    source: 'task_update',
    workspaceId: null,
  })!;
  return { id, createdAt: at(ms), cause: record.cause, metadata: record.metadata };
}

function revision(id: number, ms: number, instruction: string): TimelineRow {
  return {
    id,
    createdAt: at(ms),
    cause: 'plan_revision_requested',
    metadata: JSON.stringify({ instruction, source: 'ユーザー' }),
  };
}

const order = (description: string, rows: TimelineRow[]) =>
  orderDecisions(listDescriptionSections(description), rows).map((d) => d.text);

const DECIDED = '## 決定事項\n- runner が CAS で claim する';

describe('orderDecisions', () => {
  test('a decision written after a revision comes after it', () => {
    const rows = [revision(1, 100, '読むだけにする'), update(2, 200, '', DECIDED)];
    expect(order(DECIDED, rows)).toEqual(['読むだけにする', '- runner が CAS で claim する']);
  });

  test('an answer given after the decision section comes after it', () => {
    const rows = [update(1, 100, '', DECIDED), revision(2, 200, '読むだけにする')];
    expect(order(DECIDED, rows)).toEqual(['- runner が CAS で claim する', '読むだけにする']);
  });

  test('a section without any record is a creation-time decision, before every transition', () => {
    expect(order(DECIDED, [revision(1, 1, 'X')])).toEqual(['- runner が CAS で claim する', 'X']);
  });

  test('an unrelated edit does not move an existing section', () => {
    const rows = [
      update(1, 100, '', DECIDED),
      revision(2, 200, 'X'),
      update(3, 300, DECIDED, `${DECIDED}\n\n## 注意\n- n`),
    ];
    expect(order(`${DECIDED}\n\n## 注意\n- n`, rows)).toEqual([
      '- runner が CAS で claim する',
      'X',
    ]);
  });

  test('same time is broken by id, and unreadable or auto-adopted rows are skipped', () => {
    const rows: TimelineRow[] = [
      revision(5, 100, 'later id'),
      revision(4, 100, 'earlier id'),
      { id: 6, createdAt: at(101), cause: 'plan_revision_requested', metadata: 'not json' },
      {
        id: 7,
        createdAt: at(102),
        cause: 'plan_revision_requested',
        metadata: JSON.stringify({ instruction: 'auto', source: 'システム（自動採用）' }),
      },
    ];
    expect(order('', rows)).toEqual(['earlier id', 'later id']);
  });

  test('nothing anywhere gives nothing', () => {
    expect(order('', [])).toEqual([]);
  });
});
