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
