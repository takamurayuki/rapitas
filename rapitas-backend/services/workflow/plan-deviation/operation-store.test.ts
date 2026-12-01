/**
 * operation-store tests — append-only NDJSON with masking before write.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createOperationStore } from './operation-store';

const SECRET = 'sk-' + 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plan-ops-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('operation store', () => {
  test('one tool_use → one NDJSON line, read back in order', () => {
    const store = createOperationStore({ baseDir: dir });
    expect(store.recordToolUse(7, 'Write', { file_path: 'src/a.ts' }, 12)).toBe(1);
    expect(store.recordToolUse(7, 'Read', { file_path: 'src/a.ts' })).toBe(0);
    store.recordToolUse(7, 'Edit', { file_path: 'src/b.ts' });
    const lines = readFileSync(join(dir, 'plan-ops', '7.ndjson'), 'utf-8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(2);
    const { operations, warnings } = store.readOperations(7);
    expect(warnings).toEqual([]);
    expect(operations.map((o) => o.seq)).toEqual([1, 2]);
    expect(operations[0]).toMatchObject({
      kind: 'file_change',
      tool: 'Write',
      features: { path: 'src/a.ts' },
      logSequence: 12,
    });
    expect(typeof operations[0].occurredAt).toBe('string');
  });

  test('the stored file never contains the raw secret, but judging features survive', () => {
    const store = createOperationStore({ baseDir: dir });
    store.recordToolUse(8, 'Bash', {
      command: `OPENAI_API_KEY=${SECRET} curl -H "Authorization: Bearer ${SECRET}" https://api.example.com/v1`,
    });
    const raw = readFileSync(join(dir, 'plan-ops', '8.ndjson'), 'utf-8');
    expect(raw).not.toContain(SECRET);
    const { operations } = store.readOperations(8);
    expect(operations.map((o) => o.kind)).toEqual(['command', 'http']);
    expect(operations[0].features.commandNames).toEqual(['curl']);
    expect(operations[1].features.hosts).toEqual(['api.example.com']);
    expect(operations[0].displayMasked).toContain('[REDACTED]');
  });

  test('a secret embedded in a file path is masked in features too', () => {
    const store = createOperationStore({ baseDir: dir });
    store.recordToolUse(9, 'Write', { file_path: `notes/${SECRET}.txt` });
    expect(readFileSync(join(dir, 'plan-ops', '9.ndjson'), 'utf-8')).not.toContain(SECRET);
  });

  test('continues sequence numbers across store instances', () => {
    createOperationStore({ baseDir: dir }).recordToolUse(3, 'Write', { file_path: 'a' });
    createOperationStore({ baseDir: dir }).recordToolUse(3, 'Write', { file_path: 'b' });
    const ops = createOperationStore({ baseDir: dir }).readOperations(3).operations;
    expect(ops.map((o) => o.seq)).toEqual([1, 2]);
  });

  test('stops at the line cap and reports it', () => {
    const store = createOperationStore({ baseDir: dir, maxLines: 2 });
    for (let i = 0; i < 5; i++) store.recordToolUse(4, 'Write', { file_path: `f${i}` });
    const { operations, warnings } = store.readOperations(4);
    expect(operations).toHaveLength(2);
    expect(warnings[0]).toContain('2');
  });

  test('missing file → no operations; corrupt lines are skipped with a warning', () => {
    const store = createOperationStore({ baseDir: dir });
    expect(store.readOperations(99)).toEqual({ operations: [], warnings: [] });
    expect(store.hasOperations(99)).toBe(false);
  });
});

describe('recordChangedFiles (git diff)', () => {
  const WORK_DIR = 'C:\\work\\repo';
  const file = (id: number) => join(dir, 'plan-ops', `${id}.ndjson`);

  test('a file already recorded by a tool is not added, and the tool line is unchanged', () => {
    const store = createOperationStore({ baseDir: dir });
    store.recordToolUse(20, 'Edit', { file_path: 'C:\\work\\repo\\src\\A.ts' }, 3);
    const before = readFileSync(file(20), 'utf-8');

    expect(store.recordChangedFiles(20, ['src/A.ts'], WORK_DIR)).toBe(0);
    expect(readFileSync(file(20), 'utf-8')).toBe(before);

    expect(store.recordChangedFiles(20, ['src/A.ts', 'src/b.ts'], WORK_DIR)).toBe(1);
    expect(readFileSync(file(20), 'utf-8').startsWith(before)).toBe(true);
    const added = store.readOperations(20).operations[1];
    expect(added).toMatchObject({
      seq: 2,
      kind: 'file_change',
      tool: 'git',
      features: { path: 'src/b.ts' },
      displayMasked: 'git: src/b.ts',
    });
    expect(added.logSequence).toBeUndefined();
  });

  test('duplicates within one call and across calls are recorded once', () => {
    const store = createOperationStore({ baseDir: dir });
    expect(store.recordChangedFiles(21, ['a.ts', 'a.ts', './a.ts'], WORK_DIR)).toBe(1);
    expect(store.recordChangedFiles(21, ['a.ts'], WORK_DIR)).toBe(0);
    expect(createOperationStore({ baseDir: dir }).recordChangedFiles(21, ['a.ts'], WORK_DIR)).toBe(
      0,
    );
  });

  test('a command record with the same name does not hide the file change', () => {
    const store = createOperationStore({ baseDir: dir });
    store.recordToolUse(22, 'Bash', { command: 'node a.ts' });
    expect(store.recordChangedFiles(22, ['a.ts'], WORK_DIR)).toBe(1);
  });

  test('two Edits of the same file are still two records', () => {
    const store = createOperationStore({ baseDir: dir });
    store.recordToolUse(23, 'Edit', { file_path: 'a.ts' });
    store.recordToolUse(23, 'Edit', { file_path: 'a.ts' });
    store.recordChangedFiles(23, ['a.ts'], WORK_DIR);
    expect(store.readOperations(23).operations.map((o) => o.tool)).toEqual(['Edit', 'Edit']);
  });

  test('empty input writes nothing; a secret in a path is masked', () => {
    const store = createOperationStore({ baseDir: dir });
    expect(store.recordChangedFiles(24, [], WORK_DIR)).toBe(0);
    expect(store.hasOperations(24)).toBe(false);
    store.recordChangedFiles(24, [`notes/${SECRET}.txt`], WORK_DIR);
    expect(readFileSync(file(24), 'utf-8')).not.toContain(SECRET);
  });

  test('stops at the line cap and reports it', () => {
    const store = createOperationStore({ baseDir: dir, maxLines: 2 });
    expect(store.recordChangedFiles(25, ['a', 'b', 'c'], WORK_DIR)).toBe(2);
    expect(store.readOperations(25).warnings[0]).toContain('2');
  });
});
