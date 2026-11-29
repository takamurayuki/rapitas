/**
 * verify-round.test
 *
 * Acceptance criterion 5 (task 1583): later rounds are judged against what
 * earlier rounds left open and what changed since, and a new finding on
 * unchanged code is told apart as late. Matching is by scenario id, so a
 * reworded row is the same finding.
 */
import { describe, expect, test } from 'bun:test';
import {
  changedSince,
  classifyRoundFindings,
  contentHash,
  countByClass,
  criteriaHash,
  normalizePath,
  parseScenarioTable,
  type ScenarioVerdictRow,
} from './verify-round';

const TABLE = `# 検証
## 場面の表
| 場面ID | 対象ファイル | 判定 | 根拠 |
| --- | --- | --- | --- |
| AC1-main | services/a.ts | ✅ | a.test.ts |
| \`AC1-read_failure\` | services/a.ts, services/b.ts | ❌ | 照会失敗で撤退しない |
| AC2-boundary | - | ⚠️ 一部 | 0件が未確認 |
| AC2-duplicate | services/c.ts | ➖ | 一度しか呼ばれない |
| not-an-id | x.ts | ❌ | ignored |
## 次の節
| AC3-main | z.ts | ❌ | outside the section |
`;

describe('parseScenarioTable', () => {
  test('reads id, files and verdict, only inside the section', () => {
    const rows = parseScenarioTable(TABLE)!;
    expect(rows.map((r) => [r.id, r.verdict])).toEqual([
      ['AC1-main', 'pass'],
      ['AC1-read_failure', 'fail'],
      ['AC2-boundary', 'fail'],
      ['AC2-duplicate', 'na'],
    ]);
    expect(rows[1]!.files).toEqual(['services/a.ts', 'services/b.ts']);
    expect(rows[2]!.files).toEqual([]);
  });

  test('missing section → null; empty section → []', () => {
    expect(parseScenarioTable('# 検証\nなし')).toBeNull();
    expect(parseScenarioTable('## 場面の表\n\n## 次')).toEqual([]);
  });
});

const row = (id: string, files: string[], verdict: ScenarioVerdictRow['verdict'] = 'fail') => ({
  id,
  files,
  verdict,
  evidence: '',
});

describe('classifyRoundFindings', () => {
  const prev = { 'rapitas-backend/services/a.ts': 'h1', 'rapitas-backend/services/b.ts': 'h2' };

  test('round 1: every unmet scenario is initial', () => {
    const f = classifyRoundFindings({
      round: 1,
      rows: [row('AC1-main', ['services/a.ts']), row('AC1-ordering', [], 'pass')],
      priorOpenIds: new Set(),
      previousFileHashes: {},
      fileHashes: prev,
    });
    expect(f).toEqual([{ id: 'AC1-main', files: ['services/a.ts'], class: 'initial' }]);
  });

  test('round 2: repeat, late, new on changed code and unattributed are told apart', () => {
    const f = classifyRoundFindings({
      round: 2,
      rows: [
        row('AC1-read_failure', ['services/a.ts']),
        row('AC1-boundary', ['services/a.ts']),
        row('AC1-duplicate', ['services/b.ts']),
        row('AC1-ordering', []),
      ],
      priorOpenIds: new Set(['AC1-read_failure']),
      previousFileHashes: prev,
      fileHashes: { ...prev, 'rapitas-backend/services/b.ts': 'h2-changed' },
    });
    expect(Object.fromEntries(f.map((x) => [x.id, x.class]))).toEqual({
      'AC1-read_failure': 'repeat',
      'AC1-boundary': 'late',
      'AC1-duplicate': 'new_on_changed_code',
      'AC1-ordering': 'unattributed',
    });
    expect(countByClass(f).late).toBe(1);
  });

  test('an id unmet two rounds ago (not last round) is a repeat, not late', () => {
    const f = classifyRoundFindings({
      round: 3,
      rows: [row('AC2-main', ['services/a.ts'])],
      priorOpenIds: new Set(['AC2-main']),
      previousFileHashes: prev,
      fileHashes: prev,
    });
    expect(f[0]!.class).toBe('repeat');
  });

  test('one changed file among several makes it new on changed code', () => {
    const f = classifyRoundFindings({
      round: 2,
      rows: [row('AC1-main', ['services/a.ts', 'services/new.ts'])],
      priorOpenIds: new Set(),
      previousFileHashes: prev,
      fileHashes: { ...prev, 'rapitas-backend/services/new.ts': 'n1' },
    });
    expect(f[0]!.class).toBe('new_on_changed_code');
  });

  test('a deleted file counts as changed', () => {
    expect(changedSince({ 'a.ts': 'h' }, { 'a.ts': 'deleted' })).toEqual(['a.ts']);
    expect(changedSince({ 'a.ts': 'h' }, {})).toEqual(['a.ts']);
  });

  test('the same id twice in one report counts once', () => {
    const f = classifyRoundFindings({
      round: 1,
      rows: [row('AC1-main', []), row('AC1-main', [])],
      priorOpenIds: new Set(),
      previousFileHashes: {},
      fileHashes: {},
    });
    expect(f).toHaveLength(1);
  });
});

describe('hashes and paths', () => {
  test('criteria hash ignores surrounding whitespace, changes with content', () => {
    expect(criteriaHash([' a '])).toBe(criteriaHash(['a']));
    expect(criteriaHash(['a'])).not.toBe(criteriaHash(['b']));
  });
  test('content hash is stable', () => {
    expect(contentHash('x')).toBe(contentHash('x'));
  });
  test('normalizePath drops ./, line numbers and backslashes', () => {
    expect(normalizePath('.\\services\\a.ts:42')).toBe('services/a.ts');
  });
});

// Task 1583 F4: when either round's hashes are unknown, nothing is counted as late.
describe('unknown hashes (F4)', () => {
  test.each([
    ['previous unknown', null, { 'a.ts': 'h' }],
    ['current unknown', { 'a.ts': 'h' }, null],
  ] as const)('%s → unmet rows are unattributed, never late', (_l, previous, now) => {
    const f = classifyRoundFindings({
      round: 2,
      rows: [row('AC1-main', ['a.ts']), row('AC1-boundary', [])],
      priorOpenIds: new Set(),
      previousFileHashes: previous,
      fileHashes: now,
    });
    expect(f.map((x) => x.class)).toEqual(['unattributed', 'unattributed']);
    expect(countByClass(f).late).toBe(0);
  });

  test('round 1 stays initial even with unknown hashes', () => {
    const f = classifyRoundFindings({
      round: 1,
      rows: [row('AC1-main', ['a.ts'])],
      priorOpenIds: new Set(),
      previousFileHashes: null,
      fileHashes: null,
    });
    expect(f[0]!.class).toBe('initial');
  });
});
