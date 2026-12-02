/**
 * parallel-safety-rules.workflow-records.test
 *
 * 2026-11-28 (concern #16278): the recheck gate held 1584 with `question.md`
 * in its overlap list. question.md / research.md / plan.md / verify.md are
 * WorkflowFile rows, not files, so a bare mention must not count — from the
 * prose or from the declaration fence. A real file with a folder still counts.
 */
import { describe, expect, test } from 'bun:test';
import { collectPlanFiles, judgePair, type PairSide } from '../parallel-safety-rules';
import { isLikelyFile } from '../plan-file-tokens';

const RECORDS = ['question.md', 'research.md', 'plan.md', 'verify.md'];
const prose = (...files: string[]) =>
  `## 変更予定ファイル\n${files.map((f) => `- \`${f}\``).join('\n')}`;
const fence = (...files: string[]) =>
  '```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```';
const ctx = { requirePlans: true, tableLinked: false, incompleteTaskIds: new Set<number>() };
const side = (taskId: number, plan: string): PairSide => ({ taskId, plan, description: null });

describe('workflow records are not files', () => {
  test('bare record names are not likely files, in any case', () => {
    for (const name of RECORDS) {
      expect(isLikelyFile(name)).toBe(false);
      expect(isLikelyFile(name.toUpperCase())).toBe(false);
    }
  });

  test('a record name under a folder is a real file', () => {
    expect(isLikelyFile('docs/x/plan.md')).toBe(true);
    expect(isLikelyFile('rapitas-backend/a.ts')).toBe(true);
  });

  test('prose: bare records are dropped, path files are kept', () => {
    const set = collectPlanFiles(prose(...RECORDS, 'docs/x/plan.md', 'rapitas-backend/a.ts'));
    for (const name of RECORDS) expect(set.files).not.toContain(name);
    expect(set.files).toContain('docs/x/plan.md');
    expect(set.files).toContain('rapitas-backend/a.ts');
  });

  test('declaration: bare records are dropped, path files are kept', () => {
    const set = collectPlanFiles(fence(...RECORDS, 'docs/x/plan.md', 'rapitas-backend/a.ts'));
    for (const name of RECORDS) expect(set.files).not.toContain(name);
    expect(set.files).toContain('docs/x/plan.md');
    expect(set.files).toContain('rapitas-backend/a.ts');
  });

  test('two plans that both name question.md do not overlap (prose and declaration)', () => {
    const a = side(10, prose('rapitas-backend/services/alpha/a.ts', 'question.md'));
    const b = side(20, prose('rapitas-frontend/src/beta/b.tsx', 'question.md'));
    expect(judgePair(b, a, ctx)).toEqual({ ok: true });
    const c = side(30, fence('rapitas-backend/services/alpha/a.ts', 'verify.md'));
    const d = side(40, fence('rapitas-frontend/src/beta/b.tsx', 'verify.md'));
    expect(judgePair(d, c, ctx)).toEqual({ ok: true });
  });

  test('two plans that both name docs/x/plan.md still overlap', () => {
    const a = side(10, prose('docs/x/plan.md'));
    const b = side(20, prose('docs/x/plan.md'));
    expect(judgePair(b, a, ctx).ok).toBe(false);
  });
});
