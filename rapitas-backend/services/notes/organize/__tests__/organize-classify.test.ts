/**
 * organize-classify.test
 *
 * The folder organizer's pure classification (nav78 §3.3) and the premises of
 * the §4.2 fixed data: same-line notes have sim 1.0, different lines 0; fit is
 * the top-3 mean plus the tag / docType bonuses; θ / δ decide an assignment;
 * grouping gathers around the seed only (no chaining) and drops groups under
 * the floor of two.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock } from 'bun:test';

mock.module('../../../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: async () => {},
}));

const {
  SimilarityCache,
  buildSimilarityModel,
  folderFit,
  groupLeftovers,
  noteFeatures,
  pickFolder,
  reorganizeTarget,
} = await import('../classify');
const { ORGANIZE_THRESHOLD, ORGANIZE_MARGIN } = await import('../organize-config');
const { lineNote, lineTitle, lineBody } =
  await import('../../../../tests/helpers/notes-organize-fixture');

type Row = Record<string, unknown>;
const asSource = (r: Row) => ({
  id: r.id as string,
  title: r.title as string,
  content: r.content as string,
  tags: (r.tags as string | undefined) ?? '[]',
  docType: (r.docType as string | null | undefined) ?? null,
});

function world(rows: Row[]) {
  const features = rows.map((r) => noteFeatures(asSource(r)));
  const cache = new SimilarityCache(buildSimilarityModel(features));
  const f = (id: string) => features.find((x) => x.id === id)!;
  return { features, cache, f };
}

describe('the §4.2 fixed data premises', () => {
  const rows = [
    lineNote('A1', 'A', 0),
    lineNote('A2', 'A', 1),
    lineNote('B1', 'B', 2),
    lineNote('G1', 'G', 3),
    lineNote('X1', 'X', 4),
  ];
  const { cache, f } = world(rows);

  it('gives two notes of one line sim = 1.0', () => {
    expect(cache.sim(f('A1'), f('A2'))).toBe(1);
  });

  it.each([
    ['A1', 'B1'],
    ['A1', 'G1'],
    ['B1', 'X1'],
    ['G1', 'X1'],
  ])('gives %s and %s (different lines) sim = 0', (a, b) => {
    expect(cache.sim(f(a), f(b))).toBe(0);
  });

  it('keeps the per-note number past the 600th character out of the query', () => {
    expect(lineBody('A')).toHaveLength(600);
    expect(lineTitle('A')).not.toBe(lineTitle('B'));
  });
});

describe('5(a) premises: G2/G3 also carry X past 600 characters', () => {
  const tail = lineTitle('X') + lineBody('X');
  const rows = [
    lineNote('G1', 'G', 0),
    lineNote('G2', 'G', 1, {}, tail),
    lineNote('G3', 'G', 2, {}, tail),
    lineNote('X1', 'X', 3, {}, lineTitle('G') + lineBody('G')),
  ];
  const { cache, f } = world(rows);

  it('has the sims the design states', () => {
    expect(cache.sim(f('G1'), f('G2'))).toBe(1);
    expect(cache.sim(f('G1'), f('G3'))).toBe(1);
    expect(cache.sim(f('G2'), f('G3'))).toBe(1);
    expect(cache.sim(f('X1'), f('G2'))).toBe(1);
    expect(cache.sim(f('X1'), f('G3'))).toBe(1);
    expect(cache.sim(f('G1'), f('X1'))).toBe(0);
  });

  it('gives X1 a fit of 2/3 to a folder of G1..G3, at or above θ', () => {
    const fit = folderFit(f('X1'), [f('G1'), f('G2'), f('G3')], cache)!;
    expect(fit).toBeCloseTo(2 / 3, 10);
    expect(fit).toBeGreaterThanOrEqual(ORGANIZE_THRESHOLD);
  });

  it('groups G1..G3 around G1 and leaves X1 out (seed only, no chaining)', () => {
    const notes = rows.map((r, i) => ({
      features: f(r.id as string),
      createdAt: i,
      hasHistory: false,
    }));
    const groups = groupLeftovers(notes, cache);
    expect(groups).toHaveLength(1);
    expect(groups[0].notes.map((n) => n.features.id)).toEqual(['G1', 'G2', 'G3']);
  });
});

describe('folder fit', () => {
  it('averages the top three similarities, not every member', () => {
    const rows = [
      lineNote('n', 'A', 0),
      lineNote('a1', 'A', 1),
      lineNote('a2', 'A', 2),
      lineNote('a3', 'A', 3),
      lineNote('b1', 'B', 4),
      lineNote('b2', 'B', 5),
    ];
    const { cache, f } = world(rows);
    const members = ['a1', 'a2', 'a3', 'b1', 'b2'].map(f);
    expect(folderFit(f('n'), members, cache)).toBe(1);
    expect(folderFit(f('n'), [f('a1'), f('b1')], cache)).toBe(0.5);
    expect(folderFit(f('n'), [], cache)).toBeNull();
  });

  it('adds +0.05 for a tag shared with half the folder and +0.03 for its dominant docType', () => {
    const rows = [
      lineNote('n', 'A', 0, { tags: '["旅行"]', docType: 'メモ' }),
      lineNote('b1', 'B', 1, { tags: '["旅行"]', docType: 'メモ' }),
      lineNote('b2', 'B', 2, { tags: '[]', docType: 'メモ' }),
      lineNote('b3', 'B', 3, { tags: '[]', docType: '議事録' }),
    ];
    const { cache, f } = world(rows);
    // b1 shares the tag: 1 of 3 is under half — no tag bonus; メモ dominates — +0.03.
    expect(folderFit(f('n'), [f('b1'), f('b2'), f('b3')], cache)).toBeCloseTo(0.03, 10);
    // 1 of 2 is half — tag bonus too.
    expect(folderFit(f('n'), [f('b1'), f('b3')], cache)).toBeCloseTo(0.05, 10);
  });

  it('counts the half per tag: different tags of the note do not add up', () => {
    const rows = [
      lineNote('n', 'A', 0, { tags: '["旅行","家計"]' }),
      lineNote('b1', 'B', 1, { tags: '["旅行"]' }),
      lineNote('b2', 'B', 2, { tags: '["家計"]' }),
      lineNote('b3', 'B', 3, { tags: '[]' }),
      lineNote('b4', 'B', 4, { tags: '[]' }),
      lineNote('b5', 'B', 5, { tags: '["旅行"]' }),
    ];
    const { cache, f } = world(rows);
    // 旅行 1 of 4 and 家計 1 of 4: two notes share *a* tag, but no one tag reaches half.
    expect(folderFit(f('n'), ['b1', 'b2', 'b3', 'b4'].map(f), cache)).toBe(0);
    // 旅行 2 of 4 reaches half on its own.
    expect(folderFit(f('n'), ['b1', 'b5', 'b3', 'b4'].map(f), cache)).toBeCloseTo(0.05, 10);
  });
});

describe('assignment under θ and δ', () => {
  const rows = [
    lineNote('n', 'A', 0),
    lineNote('a1', 'A', 1),
    lineNote('a2', 'A', 2),
    lineNote('b1', 'B', 3),
  ];
  const { cache, f } = world(rows);

  it('takes the best folder when it reaches θ and the runner-up trails by more than δ', () => {
    const folders = [
      { id: 1, members: [f('a1'), f('a2')] },
      { id: 2, members: [f('b1')] },
    ];
    expect(pickFolder(f('n'), folders, cache)).toEqual({ folderId: 1, fit: 1 });
  });

  it('refuses a close call (runner-up within δ)', () => {
    const folders = [
      { id: 1, members: [f('a1')] },
      { id: 2, members: [f('a2')] },
    ];
    expect(ORGANIZE_MARGIN).toBe(0.05);
    expect(pickFolder(f('n'), folders, cache)).toBeNull();
  });

  it('refuses a best fit under θ and never uses an empty folder', () => {
    expect(pickFolder(f('n'), [{ id: 2, members: [f('b1')] }], cache)).toBeNull();
    expect(pickFolder(f('n'), [{ id: 3, members: [] }], cache)).toBeNull();
  });

  it('keeps an organizer-placed note where its folder still fits, even if another fits better', () => {
    const folders = [
      { id: 1, members: [f('n'), f('a1'), f('b1'), f('b1')] },
      { id: 2, members: [f('a1'), f('a2')] },
    ];
    // fit in folder 1 = mean(1, 0, 0) = 1/3 < θ → folder 2 wins.
    expect(reorganizeTarget(f('n'), 1, folders, cache)).toEqual({ folderId: 2, fit: 1 });
    const stays = [
      { id: 1, members: [f('n'), f('a1'), f('b1')] },
      { id: 2, members: [f('a1'), f('a2')] },
    ];
    // fit in folder 1 = mean(1, 0) = 0.5 ≥ θ → stays although folder 2 is 1.0.
    expect(reorganizeTarget(f('n'), 1, stays, cache)).toBeNull();
  });
});

describe('grouping', () => {
  it('orders a group seed first, then by sim, and drops a single note', () => {
    const rows = [lineNote('a1', 'A', 0), lineNote('b1', 'B', 1), lineNote('a2', 'A', 2)];
    const { cache, f } = world(rows);
    const notes = rows.map((r, i) => ({
      features: f(r.id as string),
      createdAt: i,
      hasHistory: false,
    }));
    const groups = groupLeftovers(notes, cache);
    expect(groups.map((g) => g.notes.map((n) => n.features.id))).toEqual([['a1', 'a2']]);
  });

  it('puts notes with a failure history last, as seeds and within a group', () => {
    const rows = [lineNote('a1', 'A', 0), lineNote('a2', 'A', 1), lineNote('a3', 'A', 2)];
    const { cache, f } = world(rows);
    const notes = rows.map((r, i) => ({
      features: f(r.id as string),
      createdAt: i,
      hasHistory: r.id === 'a1',
    }));
    const [group] = groupLeftovers(notes, cache);
    expect(group.notes.map((n) => n.features.id)).toEqual(['a2', 'a3', 'a1']);
  });
});
