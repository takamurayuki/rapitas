/**
 * task-fit-measure.test
 *
 * The four measures and every row of the split decision at their boundaries
 * (#1614).
 */
import { describe, it, expect } from 'bun:test';
import type { TaskFit } from '../task-fit';
import {
  decideTaskFitSplit,
  groupPurposes,
  isProductFile,
  measureTaskFit,
  normalizeFitPath,
  parsePurposes,
  subsystemOf,
  type FitPurpose,
} from './task-fit-measure';

const purpose = (id: string, files: string[], over: Partial<FitPurpose> = {}): FitPurpose => ({
  id,
  title: id,
  scope: id,
  files,
  acceptanceCriteria: [`${id} の条件`],
  dependsOn: [],
  ...over,
});
const fitOf = (purposes: FitPurpose[], over: Partial<TaskFit> = {}): TaskFit => ({
  plannedFiles: purposes.flatMap((p) => p.files),
  kinds: [],
  split: [],
  openDecisions: [],
  purposes,
  indivisibleReason: '',
  mechanicalChange: null,
  ...over,
});
const files = (dir: string, n: number) =>
  Array.from({ length: n }, (_, i) => `rapitas-backend/services/${dir}/f${i}.ts`);
const fresh = { isSplitChild: false, alreadySplit: false };

describe('paths', () => {
  it('normalises separators, ./ and spaces', () => {
    expect(normalizeFitPath('.\\rapitas-backend\\a b.ts')).toBe('rapitas-backend/ab.ts');
  });

  it('does not count tests, docs and messages as product code', () => {
    for (const p of [
      'a/b.test.ts',
      'a/b.spec.tsx',
      'x/__tests__/y.ts',
      'rapitas-backend/tests/helpers/h.ts',
      'docs/a.ts',
      'README.md',
      'rapitas-frontend/messages/ja.json',
    ]) {
      expect(isProductFile(p)).toBe(false);
    }
    expect(isProductFile('rapitas-backend/services/a/b.ts')).toBe(true);
  });

  it('keys subsystems by their first level', () => {
    expect(subsystemOf('rapitas-backend/services/workflow/x/y.ts')).toBe(
      'rapitas-backend/services/workflow',
    );
    expect(subsystemOf('rapitas-backend/routes/workflow/h.ts')).toBe(
      'rapitas-backend/routes/workflow',
    );
    expect(subsystemOf('rapitas-backend/utils/a/b.ts')).toBe('rapitas-backend/utils');
    expect(subsystemOf('rapitas-frontend/src/app/x.tsx')).toBe('rapitas-frontend');
    expect(subsystemOf('scripts/a.cjs')).toBe('scripts');
  });
});

describe('purposes', () => {
  it('gives missing and repeated ids, and drops a purpose without files or criteria', () => {
    const parsed = parsePurposes([
      { files: ['a.ts'], acceptanceCriteria: ['c'] },
      { id: 'x', files: ['b.ts'], acceptanceCriteria: ['c'] },
      { id: 'x', files: ['c.ts'], acceptanceCriteria: ['c'] },
      { id: 'y', files: [], acceptanceCriteria: ['c'] },
      { id: 'z', files: ['d.ts'], acceptanceCriteria: [] },
    ]);
    expect(parsed.map((p) => p.id)).toEqual(['p1', 'x', 'x-2']);
  });

  it('groups purposes sharing a product file, not a shared test file', () => {
    const a = purpose('a', ['svc/a.ts', 'shared.test.ts']);
    const b = purpose('b', ['svc/b.ts', 'shared.test.ts']);
    const c = purpose('c', ['svc/b.ts']);
    expect(groupPurposes([a, b]).length).toBe(2);
    expect(groupPurposes([a, b, c]).map((g) => g.map((p) => p.id))).toEqual([['a'], ['b', 'c']]);
  });
});

describe('measures', () => {
  it('counts files once across plannedFiles and purposes, tests included', () => {
    const fit = fitOf([purpose('a', ['x/a.ts', './x/a.test.ts'])], {
      plannedFiles: ['x\\a.ts', 'x/extra.ts'],
    });
    expect(measureTaskFit(fit).fileCount).toBe(3);
  });

  it('counts subsystems from product code only', () => {
    const two = measureTaskFit(
      fitOf([
        purpose('a', [
          'rapitas-backend/services/a/x.ts',
          'rapitas-frontend/a.tsx',
          'docs/a.md',
          'rapitas-frontend/messages/ja.json',
          'scripts/a.test.cjs',
        ]),
      ]),
    );
    expect(two.subsystemCount).toBe(2);
    const three = measureTaskFit(
      fitOf([
        purpose('a', [
          'rapitas-backend/services/a/x.ts',
          'rapitas-frontend/a.tsx',
          'scripts/a.cjs',
        ]),
      ]),
    );
    expect(three.subsystemCount).toBe(3);
  });

  it('counts protected paths', () => {
    const m = measureTaskFit(
      fitOf([purpose('a', ['.github/workflows/x.yml', 'rapitas-backend/services/a/x.ts'])]),
    );
    expect(m.protectedPathCount).toBe(1);
    expect(m.protectedPaths).toEqual(['.github/workflows/x.yml']);
  });

  it('has no purpose count for an older report', () => {
    expect(
      measureTaskFit(fitOf([], { plannedFiles: ['a.ts'] })).independentPurposeCount,
    ).toBeNull();
  });
});

describe('the decision table', () => {
  const two = (n: number) => [purpose('a', files('a', n)), purpose('b', files('b', 1))];

  it('row 1: a task a split filed is kept', () => {
    const d = decideTaskFitSplit(fitOf(two(2)), { isSplitChild: true, alreadySplit: false });
    expect(d).toMatchObject({ action: 'keep', keepReason: 'split_child' });
  });

  it('row 2: a task already split is kept', () => {
    const d = decideTaskFitSplit(fitOf(two(2)), { isSplitChild: false, alreadySplit: true });
    expect(d).toMatchObject({ action: 'keep', keepReason: 'already_split' });
  });

  it('row 3: no purposes goes to the older question', () => {
    expect(decideTaskFitSplit(fitOf([], { plannedFiles: ['a.ts'] }), fresh).action).toBe('legacy');
  });

  it('rows 4 and 5: 25 files keep an indivisible task, 26 split it', () => {
    const reason = { indivisibleReason: '動かない' };
    expect(decideTaskFitSplit(fitOf(two(24), reason), fresh)).toMatchObject({
      action: 'keep',
      keepReason: 'indivisible',
    });
    expect(decideTaskFitSplit(fitOf(two(25), reason), fresh)).toMatchObject({
      action: 'split',
      reasons: ['purposes', 'over_hard_limit'],
    });
  });

  it('row 6: two independent purposes split', () => {
    expect(decideTaskFitSplit(fitOf(two(2)), fresh)).toMatchObject({
      action: 'split',
      reasons: ['purposes'],
    });
  });

  it('row 7: one mechanical purpose is kept over 25 files', () => {
    const fit = fitOf([purpose('m', files('m', 30))], { mechanicalChange: { reason: '同じ条件' } });
    expect(decideTaskFitSplit(fit, fresh)).toMatchObject({
      action: 'keep',
      keepReason: 'mechanical',
      keepReasonText: '同じ条件',
    });
  });

  it('row 8: one purpose over 15 files or 3 subsystems is kept as large', () => {
    expect(decideTaskFitSplit(fitOf([purpose('a', files('a', 16))]), fresh).keepReason).toBe(
      'single_purpose_large',
    );
    const wide = [
      purpose('a', ['rapitas-backend/services/a/x.ts', 'rapitas-frontend/a.tsx', 'scripts/a.cjs']),
    ];
    expect(decideTaskFitSplit(fitOf(wide), fresh).keepReason).toBe('single_purpose_large');
  });

  it('row 9: one purpose of 15 files in 2 subsystems passes', () => {
    expect(decideTaskFitSplit(fitOf([purpose('a', files('a', 15))]), fresh).action).toBe('pass');
  });
});

describe('boundaryRows of a purpose (#1936)', () => {
  it('parsePurposes keeps numeric boundaryRows only', () => {
    const base = { title: 't', files: ['a.ts'], acceptanceCriteria: ['c'] };
    const [a, b, c] = parsePurposes([
      { ...base, id: 'a', boundaryRows: [1, 2.5, 'x', null, 3] },
      { ...base, id: 'b', boundaryRows: 'all' },
      { ...base, id: 'c', boundaryRows: [] },
    ]);
    expect(a.boundaryRows).toEqual([1, 3]);
    expect(b.boundaryRows).toBeUndefined();
    expect(c.boundaryRows).toBeUndefined();
  });
});
