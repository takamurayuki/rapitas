import { describe, expect, it } from 'vitest';
import { commandSummary, filePathOf, groupDeviations } from './deviation-groups';
import type { DeviationEntry } from './deviation-timeline.types';

const e = (over: Partial<DeviationEntry>): DeviationEntry => ({
  category: 'out_of_plan',
  kind: 'file_change',
  display: '',
  ...over,
});

describe('filePathOf', () => {
  it('strips the tool and the worktree prefix', () => {
    expect(
      filePathOf(
        'Edit: C:\\Projects\\rapitas\\.worktrees\\task-1615-7e628ea7\\rapitas-backend\\services\\a.test.ts',
      ),
    ).toBe('rapitas-backend/services/a.test.ts');
  });

  it('keeps an already relative path', () => {
    expect(filePathOf('Write: src/a.ts')).toBe('src/a.ts');
  });
});

describe('commandSummary', () => {
  it('keeps only the first line, without the tool prefix', () => {
    expect(commandSummary("Bash: python - <<'PY'\np='x'\nPY")).toBe("python - <<'PY'");
  });

  it('shortens a long line', () => {
    expect(commandSummary(`Bash: ${'a'.repeat(200)}`, 10)).toHaveLength(10);
  });
});

describe('groupDeviations', () => {
  it('puts one row per out-of-plan file and counts its edits', () => {
    const g = groupDeviations([
      e({ display: 'Edit: C:\\r\\.worktrees\\task-1-x\\rapitas-backend\\a.ts', seq: 1 }),
      e({ display: 'Edit: C:\\r\\.worktrees\\task-1-x\\rapitas-backend\\a.ts', seq: 2 }),
      e({ display: 'Write: C:\\r\\.worktrees\\task-1-x\\rapitas-backend\\b.ts', seq: 3 }),
    ]);
    expect(g.outFiles.map((f) => [f.path, f.name, f.dir, f.entries.length])).toEqual([
      ['rapitas-backend/a.ts', 'a.ts', 'rapitas-backend', 2],
      ['rapitas-backend/b.ts', 'b.ts', 'rapitas-backend', 1],
    ]);
  });

  it('separates planned-but-unchanged files and out-of-plan commands, and drops in-plan rows', () => {
    const g = groupDeviations([
      e({ category: 'in_plan', display: 'Write: src/ok.ts' }),
      e({ category: 'planned_not_executed', display: 'docs/**', declaredItem: 'docs/**' }),
      e({ kind: 'command', display: 'Bash: rm -rf x' }),
      e({ kind: 'http', display: 'GET https://example.test' }),
    ]);
    expect(g.outFiles).toEqual([]);
    expect(g.missing.map((m) => m.path)).toEqual(['docs/**']);
    expect(g.outOps.map((o) => o.kind)).toEqual(['command', 'http']);
  });
});
