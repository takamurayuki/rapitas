/**
 * split-criteria-wording.test
 *
 * The edges of reading a rewrite and aligning parts to it (#1891), and of the
 * parser that carries `replaces`. The production entries are covered by
 * split-rewrite-answer.test.ts.
 */
import { describe, it, expect, mock } from 'bun:test';
import { scopeTestCriteria } from '../../../../intake/criteria-autofix';
import { parseCriteriaReview, reviewWording } from '../../../criteria-review';
import {
  alignPartsToWording,
  ownShareCriterion,
  readCriteriaRewrite,
  type CriteriaRewrite,
} from '.';

// prepareParts is pure, but its module reaches the database config.
mock.module('../../../../../config', () => ({ prisma: {} }));
const { prepareParts } = await import('../task-fit-split-writes');

const part = (title: string, acceptanceCriteria: string[]) => ({
  title,
  scope: `${title}の範囲`,
  files: [],
  purposeIds: [title],
  acceptanceCriteria,
  dependsOn: [],
});
const criteriaOf = (parts: { acceptanceCriteria: string[] }[]) =>
  parts.map((p) => p.acceptanceCriteria);
const own = (list: string[]) =>
  list.filter((c) => !c.includes('300行') && !c.includes('直接 import しているテスト'));
const dbOf = (...records: (string | null)[]) => ({
  workflowTransition: {
    findFirst: async () => (records.length ? { metadata: records.at(-1) } : null),
  },
});
const record = (value: object) => JSON.stringify(value);
const REVISE = { verdict: 'revise', original: ['旧'], proposed: ['新'], replaces: [[0]] };

describe('reading the rewrite', () => {
  it('without a rewrite record the parts are unchanged', async () => {
    const parts = [part('a', ['旧']), part('b', ['別'])];
    for (const db of [
      dbOf(),
      dbOf(null),
      dbOf('{broken'),
      dbOf(record({ verdict: 'ok' })),
      dbOf(record({ verdict: 'revise', findings: [] })),
    ]) {
      const rewrite = await readCriteriaRewrite(db, 1);
      expect(rewrite).toBeNull();
      expect(alignPartsToWording(parts, ['新'], rewrite)).toBe(parts);
    }
  });

  it('reads the latest review record', async () => {
    const asked: unknown[] = [];
    const db = {
      workflowTransition: {
        findFirst: async (args: unknown) => {
          asked.push(args);
          return { metadata: record(REVISE) };
        },
      },
    };
    expect(await readCriteriaRewrite(db, 5)).toEqual({
      original: ['旧'],
      proposed: ['新'],
      replaces: [[0]],
    });
    expect(asked[0]).toMatchObject({
      where: { taskId: 5, cause: 'criteria_reviewed' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });
});

// Decided 2026-12-10: the same sentences on both sides are no rewrite, so
// `replaces` never swaps them — the record cannot say which one a part copied.
describe('a proposal with the same sentences as the original', () => {
  // [name, original, proposed, parts as copied, criteria now]
  type Row = [string, string[], string[], string[][], string[]];
  const AB = ['A', 'B'];
  const BA = ['B', 'A'];
  const spaced = ['A x', 'B y'];
  const joined = ['By', 'Ax'];
  const rows: Row[] = [
    ['reordered and adopted', AB, BA, [['A'], ['B']], BA],
    ['reordered and kept', AB, BA, [['B'], ['A']], AB],
    ['reordered with whitespace only, adopted', spaced, joined, [['A x'], ['B y']], joined],
    ['reordered with whitespace only, kept', spaced, joined, [['Ax'], ['By']], spaced],
    ['one sentence repeated', AB, ['A', 'A', 'B'], [['A'], ['B']], ['A', 'A', 'B']],
  ];

  it.each(rows)('%s: no rewrite', async (_name, original, proposed, copied, current) => {
    const replaces = [[0], [1]];
    const db = dbOf(record({ verdict: 'revise', original, proposed, replaces }));
    const rewrite = await readCriteriaRewrite(db, 1);
    expect(rewrite).toBeNull();
    const parts = [part('a', copied[0]!), part('b', copied[1]!)];
    expect(criteriaOf(alignPartsToWording(parts, current, rewrite))).toEqual(copied);
  });

  it('is still a rewrite when the proposal only adds a sentence', async () => {
    const added = { verdict: 'revise', original: ['A'], proposed: ['A', 'B'], replaces: [[0], []] };
    expect(await readCriteriaRewrite(dbOf(record(added)), 1)).not.toBeNull();
  });
});

// Decided 2026-12-10: when no sentence of the split shows which wording it was
// copied from, a sentence both wordings have is used as it is. The spelling,
// whitespace included, shows it when only one wording writes it that way.
describe('a split of sentences both wordings have', () => {
  // [name, original, proposed, parts as copied, adopted?, expected per part]
  type Row = [string, string[], string[], string[][], boolean, string[][]];
  const AB = ['A', 'B'];
  const BC = ['B', 'C'];
  const spaced = ['A', 'B x'];
  const joined = ['Bx', 'C'];
  const BB = [['B'], ['B']];
  const rows: Row[] = [
    // Out of scope: the same input is right or wrong by what was copied, so
    // `replaces` is not followed.
    ['out of scope, adopted: stays as it is', AB, BC, BB, true, BB],
    ['out of scope, kept: stays as it is', AB, BC, BB, false, BB],
    ['out of scope, one empty part: stays', AB, BC, [[], ['B']], true, [[], ['B']]],
    // The spelling shows the wording.
    ['original spelling, adopted', spaced, joined, [['B x'], ['B x']], true, [['C'], ['C']]],
    ['original spelling, kept', spaced, joined, [['B x'], ['B x']], false, [['B x'], ['B x']]],
    ['proposed spelling, adopted', spaced, joined, [['Bx'], ['Bx']], true, [['Bx'], ['Bx']]],
    ['proposed spelling, kept', spaced, joined, [['Bx'], ['Bx']], false, [['A'], ['A']]],
    ['spelling in one part only', spaced, joined, [[], ['B x']], true, [[], ['C']]],
    // Neither wording spells it so: nothing shows which was copied.
    ['third spelling, adopted', spaced, joined, [['B  x'], ['B  x']], true, [['Bx'], ['Bx']]],
  ];

  it.each(rows)('%s', (_name, original, proposed, copied, adopted, expected) => {
    const aligned = alignPartsToWording(
      [part('a', copied[0]!), part('b', copied[1]!)],
      adopted ? proposed : original,
      { original, proposed, replaces: [[0], [1]] },
    );
    expect(criteriaOf(aligned)).toEqual(expected);
  });
});

describe('aligning the parts', () => {
  it('follows one-to-many and many-to-one replacements', () => {
    const split: CriteriaRewrite = {
      original: ['両方', '甲', '乙'],
      proposed: ['両方の前半', '両方の後半', '甲と乙'],
      replaces: [[0], [0], [1, 2]],
    };
    const parts = [part('a', ['両方', '甲']), part('b', ['乙'])];
    expect(criteriaOf(alignPartsToWording(parts, split.proposed, split))).toEqual([
      ['両方の前半', '両方の後半', '甲と乙'],
      ['甲と乙'],
    ]);
    // Kept: parts that copied the proposal go back to the originals.
    const copied = [part('a', ['両方の前半', '両方の後半']), part('b', ['甲と乙'])];
    expect(criteriaOf(alignPartsToWording(copied, split.original, split))).toEqual([
      ['両方'],
      ['甲', '乙'],
    ]);
  });

  it('matches across whitespace and scoped test wording', () => {
    const whole = 'バックエンドのテストがすべて通る';
    const saved = scopeTestCriteria([whole])[0]!;
    expect(saved).not.toBe(whole);
    const rewrite = { original: ['旧 の条件'], proposed: [whole], replaces: [[0]] };
    const { parts, unassigned } = prepareParts(
      [part('a', ['旧の\n条件', whole]), part('b', ['別の条件'])],
      [saved],
      rewrite,
    );
    // Not through own(): the scoped wording reads like the common criterion.
    expect(parts[0]!.acceptanceCriteria.filter((c) => c === saved)).toEqual([saved]);
    expect(parts[0]!.acceptanceCriteria).not.toContain(whole);
    expect(unassigned).toEqual([]);
  });

  it('without replaces an emptied follow-up gets the own-share criterion', () => {
    const { parts, unassigned } = prepareParts(
      [part('a', ['旧A']), part('b', ['旧B'])],
      ['新A', '新B'],
      { original: ['旧A', '旧B'], proposed: ['新A', '新B'], replaces: [[], []] },
    );
    expect(own(parts[0]!.acceptanceCriteria)).toEqual(['新A', '新B']);
    expect(own(parts[1]!.acceptanceCriteria)).toEqual([ownShareCriterion('b')]);
    expect(unassigned).toEqual(['新A', '新B']);
  });

  it('keeps free-text criteria such as the file-split reference', () => {
    const reference = '分割元の本文のうち、担当ファイルの分を実装する';
    const { parts } = prepareParts(
      [part('a', []), part('b', [reference])],
      ['新'],
      REVISE as CriteriaRewrite,
    );
    expect(own(parts[0]!.acceptanceCriteria)).toEqual(['新']);
    expect(own(parts[1]!.acceptanceCriteria)).toEqual([reference]);
  });

  it('does not align an older split without purposes', () => {
    const older = [part('a', ['旧']), part('b', ['旧'])].map((p) => ({ ...p, purposeIds: [] }));
    const { parts, unassigned } = prepareParts(older, ['新'], REVISE as CriteriaRewrite);
    expect(parts.map((p) => own(p.acceptanceCriteria))).toEqual([['旧'], ['旧']]);
    expect(unassigned).toEqual([]);
  });
});

describe('a sentence both wordings share', () => {
  // [name, original, proposed, parts as copied, adopted?, expected per part]
  type Row = [string, string[], string[], string[][], boolean, string[][]];
  const AB = ['A', 'B'];
  const BC = ['B', 'C'];
  const rows: Row[] = [
    ['adopt, parts copied the original', AB, BC, [['A'], ['B']], true, [['B'], ['C']]],
    ['adopt, parts copied the proposal', AB, BC, [['B'], ['C']], true, [['B'], ['C']]],
    ['keep, parts copied the original', AB, BC, [['A'], ['B']], false, [['A'], ['B']]],
    ['keep, parts copied the proposal', AB, BC, [['B'], ['C']], false, [['A'], ['B']]],
    ['adopt, the shared one comes first', AB, BC, [['B'], ['A']], true, [['C'], ['B']]],
    [
      'adopt, shared only by whitespace',
      ['A', 'B x'],
      ['Bx', 'C'],
      [['A'], ['B x']],
      true,
      [['Bx'], ['C']],
    ],
    [
      'keep, shared only by whitespace',
      ['A', 'B x'],
      ['Bx', 'C'],
      [['Bx'], ['C']],
      false,
      [['A'], ['B x']],
    ],
  ];

  it.each(rows)('%s', (_name, original, proposed, copied, adopted, expected) => {
    const aligned = alignPartsToWording(
      [part('a', copied[0]!), part('b', copied[1]!)],
      adopted ? proposed : original,
      { original, proposed, replaces: [[0], [1]] },
    );
    expect(criteriaOf(aligned)).toEqual(expected);
  });

  it('keep reads the originals even when the proposal contains every one of them', () => {
    const rewrite = { original: ['A', 'B'], proposed: ['B', 'C', 'A'], replaces: [[0], [], [1]] };
    const parts = [part('a', ['B']), part('b', ['C', 'A'])];
    expect(criteriaOf(alignPartsToWording(parts, ['A', 'B'], rewrite))).toEqual([['A'], ['B']]);
  });

  it('keeps an unchanged sentence declared without a number', () => {
    const rewrite = { original: ['A', 'B'], proposed: ['A', 'C'], replaces: [[], [1]] };
    const parts = [part('a', ['A']), part('b', ['B'])];
    expect(criteriaOf(alignPartsToWording(parts, ['A', 'C'], rewrite))).toEqual([['A'], ['C']]);
  });

  it('follows a merge into a sentence the original already had', () => {
    const rewrite = { original: ['A', 'B'], proposed: ['A'], replaces: [[0, 1]] };
    const parts = [part('a', ['A']), part('b', ['B'])];
    expect(criteriaOf(alignPartsToWording(parts, ['A'], rewrite))).toEqual([['A'], ['A']]);
  });
});

describe('the review block', () => {
  const block = (extra: object) =>
    record({
      verdict: 'revise',
      findings: [{ index: 0, kind: 'ambiguous', problem: '割れる' }],
      proposed: ['甲', '  ', '乙', '丙'],
      ...extra,
    });

  it('parses replaces and keeps it aligned with proposed', () => {
    const review = parseCriteriaReview(
      block({ replaces: [[0, 2, -1], [1], [1.5, 1, '0'], 'x'] }),
      2,
    )!;
    expect(review.proposed).toEqual(['甲', '乙', '丙']);
    expect(review.replaces).toEqual([[0], [1], []]);
    expect(reviewWording(['旧A', '旧B'], review)).toEqual({
      original: ['旧A', '旧B'],
      proposed: review.proposed,
      replaces: review.replaces,
    });
  });

  it('leaves replaces out when the block has none or proposes nothing', () => {
    expect(parseCriteriaReview(block({}), 2)).not.toHaveProperty('replaces');
    const ok = parseCriteriaReview('{"verdict":"ok","replaces":[[0]]}', 2)!;
    expect(ok).not.toHaveProperty('replaces');
    expect(reviewWording(['旧'], ok)).toEqual({});
  });
});
