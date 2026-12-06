/**
 * adoption-metrics.test
 *
 * Pins how adoption and rewording are counted: denominator, period edges,
 * zero denominator and proposals without a record. Pure cases only, no database.
 */
import { describe, expect, test } from 'bun:test';
import { computeAdoptionMetrics, type DraftRow, type OutcomeRecord } from './adoption-metrics';

const at = (iso: string) => new Date(iso);
const FROM = at('2026-11-01T00:00:00Z');
const TO = at('2026-11-29T00:00:00Z');
const period = { from: FROM, to: TO };
const draft = (id: number, iso = '2026-11-10T00:00:00Z'): DraftRow => ({ id, createdAt: at(iso) });
const end = (
  proposalId: number,
  outcome: string,
  changed: string[] = [],
  resultJson?: string,
): OutcomeRecord => ({
  id: proposalId + 1000,
  proposalId,
  resultJson: resultJson ?? JSON.stringify({ kind: 'task', outcome, changed }),
});
const zero = { adoptedAsIs: 0, adoptedEdited: 0, declined: 0, pending: 0, orphan: 0, skipped: 0 };

describe('computeAdoptionMetrics: denominator and rate', () => {
  const cases: {
    name: string;
    drafts: DraftRow[];
    ends: OutcomeRecord[];
    expected: Partial<typeof zero> & { adoptionRate: number | null };
  }[] = [
    {
      name: 'all as is',
      drafts: [draft(1), draft(2)],
      ends: [end(1, 'adopted_as_is'), end(2, 'adopted_as_is')],
      expected: { adoptedAsIs: 2, adoptionRate: 1 },
    },
    {
      name: 'all declined',
      drafts: [draft(1), draft(2)],
      ends: [end(1, 'declined'), end(2, 'declined')],
      expected: { declined: 2, adoptionRate: 0 },
    },
    {
      name: 'mixed: only as-is is the numerator, edited stays in the denominator',
      drafts: [draft(1), draft(2), draft(3), draft(4)],
      ends: [
        end(1, 'adopted_as_is'),
        end(2, 'adopted_edited', ['title']),
        end(3, 'declined'),
        end(4, 'adopted_as_is'),
      ],
      expected: { adoptedAsIs: 2, adoptedEdited: 1, declined: 1, adoptionRate: 0.5 },
    },
    {
      name: 'pending drafts do not enter the denominator',
      drafts: [draft(1), draft(2), draft(3)],
      ends: [end(1, 'adopted_as_is'), end(2, 'declined')],
      expected: { adoptedAsIs: 1, declined: 1, pending: 1, adoptionRate: 0.5 },
    },
  ];
  test.each(cases)('$name', ({ drafts, ends, expected }) => {
    const out = computeAdoptionMetrics(drafts, ends, period);
    expect(out).toMatchObject({ ...zero, ...expected });
  });
});

describe('computeAdoptionMetrics: period edges are [from, to) on the draft time', () => {
  const cases: { name: string; drafts: DraftRow[]; count: number }[] = [
    { name: 'from itself is in', drafts: [draft(1, '2026-11-01T00:00:00.000Z')], count: 1 },
    { name: 'to itself is out', drafts: [draft(1, '2026-11-29T00:00:00.000Z')], count: 0 },
    { name: 'one ms before to is in', drafts: [draft(1, '2026-11-28T23:59:59.999Z')], count: 1 },
    { name: 'one ms before from is out', drafts: [draft(1, '2026-10-31T23:59:59.999Z')], count: 0 },
  ];
  test.each(cases)('$name', ({ drafts, count }) => {
    const out = computeAdoptionMetrics(drafts, [end(1, 'adopted_as_is')], period);
    expect(out.adoptedAsIs).toBe(count);
    // An outcome of an out-of-period draft is neither orphan nor pending.
    expect(out.orphan).toBe(0);
  });

  test('draft in period counts even when its outcome was recorded later', () => {
    const out = computeAdoptionMetrics([draft(1)], [end(1, 'declined')], period);
    expect(out.declined).toBe(1);
  });

  test('from >= to yields all zeros and a null rate', () => {
    const out = computeAdoptionMetrics([draft(1)], [end(1, 'declined')], { from: TO, to: FROM });
    expect(out).toMatchObject({ ...zero, adoptionRate: null });
    expect(out.rewordings).toEqual({});
    expect(computeAdoptionMetrics([draft(1)], [], { from: FROM, to: FROM }).pending).toBe(0);
  });
});

describe('computeAdoptionMetrics: zero denominator is null, never 0', () => {
  const cases: { name: string; drafts: DraftRow[]; ends: OutcomeRecord[] }[] = [
    { name: 'no rows', drafts: [], ends: [] },
    { name: 'pending only', drafts: [draft(1)], ends: [] },
    {
      name: 'everything outside the period',
      drafts: [draft(1, '2026-10-01T00:00:00Z')],
      ends: [end(1, 'adopted_as_is')],
    },
  ];
  test.each(cases)('$name', ({ drafts, ends }) => {
    expect(computeAdoptionMetrics(drafts, ends, period).adoptionRate).toBeNull();
  });
});

describe('computeAdoptionMetrics: proposals without a usable record', () => {
  test('outcome without a draft is an orphan and is not counted', () => {
    const out = computeAdoptionMetrics([], [end(9, 'adopted_as_is')], period);
    expect(out).toMatchObject({ orphan: 1, adoptedAsIs: 0, adoptionRate: null });
  });

  test('broken JSON is skipped, not thrown, and the draft is not pending', () => {
    const out = computeAdoptionMetrics([draft(1)], [end(1, '', [], '{oops')], period);
    expect(out).toMatchObject({ skipped: 1, pending: 0, adoptionRate: null });
  });

  test('an unknown outcome word is skipped', () => {
    const out = computeAdoptionMetrics([draft(1)], [end(1, 'mystery')], period);
    expect(out).toMatchObject({ skipped: 1, pending: 0 });
  });

  test('duplicate outcome rows of one proposal count once, the latest wins', () => {
    const ends = [end(1, 'declined'), { ...end(1, 'adopted_as_is'), id: 5000 }];
    const out = computeAdoptionMetrics([draft(1)], ends, period);
    expect(out).toMatchObject({ declined: 0, adoptedAsIs: 1, adoptionRate: 1 });
  });
});

describe('computeAdoptionMetrics: rewordings by kind', () => {
  const cases: { name: string; ends: OutcomeRecord[]; expected: Record<string, number> }[] = [
    {
      name: 'title, description, criteria',
      ends: [end(1, 'adopted_edited', ['title', 'description', 'criteria'])],
      expected: { title: 1, description: 1, criteria: 1 },
    },
    {
      name: 'indexed steps fold into one kind',
      ends: [end(1, 'adopted_edited', ['step0.title', 'step3.title', 'step1.criteria'])],
      expected: { 'step.title': 1, 'step.criteria': 1 },
    },
    {
      name: 'stepCount is its own kind',
      ends: [end(1, 'adopted_edited', ['stepCount'])],
      expected: { stepCount: 1 },
    },
    {
      name: 'an unknown word goes to other so totals hold',
      ends: [end(1, 'adopted_edited', ['title', 'colour'])],
      expected: { title: 1, other: 1 },
    },
    {
      name: 'declined changed list is counted too',
      ends: [end(1, 'declined', ['title'])],
      expected: { title: 1 },
    },
    {
      name: 'as-is never contributes',
      ends: [end(1, 'adopted_as_is', ['title'])],
      expected: {},
    },
    {
      name: 'the same kind twice in one edit counts once',
      ends: [end(1, 'adopted_edited', ['step0.title', 'step1.title'])],
      expected: { 'step.title': 1 },
    },
  ];
  test.each(cases)('$name', ({ ends, expected }) => {
    expect(computeAdoptionMetrics([draft(1)], ends, period).rewordings).toEqual(expected);
  });

  test('rewordings outside the period are not counted', () => {
    const out = computeAdoptionMetrics(
      [draft(1, '2026-12-30T00:00:00Z')],
      [end(1, 'adopted_edited', ['title'])],
      period,
    );
    expect(out.rewordings).toEqual({});
  });
});
