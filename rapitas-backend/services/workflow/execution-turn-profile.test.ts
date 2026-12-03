/**
 * execution-turn-profile — per-execution tool-call recording and aggregation
 * (task 1709): category counts, re-reads of the same file, and executions that
 * have no record.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildExecutionTurnProfile,
  createTurnProfileStore,
  summarizeTurnProfiles,
  toToolCallRecord,
  type ExecutionTurnRow,
  type ToolCallLog,
  type ToolCallRecord,
} from './execution-turn-profile';

const AT = new Date('2026-12-02T00:00:00.000Z');
const SINCE = new Date('2026-12-02T00:00:00.000Z');

const row = (over: Partial<ExecutionTurnRow> = {}): ExecutionTurnRow => ({
  id: 1,
  startedAt: new Date('2026-12-02T01:00:00.000Z'),
  llmCallCount: 12,
  inputTokens: 10,
  outputTokens: 20,
  cacheReadInputTokens: 3000,
  cacheCreationInputTokens: 40,
  ...over,
});

const logOf = (calls: Array<[string, unknown]>, over: Partial<ToolCallLog> = {}): ToolCallLog => ({
  records: calls.map(([tool, input]) => toToolCallRecord(tool, input, AT)),
  truncated: false,
  corruptLines: 0,
  ...over,
});

describe('toToolCallRecord', () => {
  test('normalizes the Read path (separators, case) and keeps the range', () => {
    const record = toToolCallRecord(
      'Read',
      { file_path: 'C:\\Repo\\Src\\App.ts', offset: 10, limit: 50 },
      AT,
    );
    expect(record).toEqual({
      tool: 'Read',
      at: AT.toISOString(),
      path: 'c:/repo/src/app.ts',
      range: 'offset=10,limit=50',
    });
  });

  test('takes the NotebookRead path from notebook_path', () => {
    expect(toToolCallRecord('NotebookRead', { notebook_path: 'A.ipynb' }, AT).path).toBe('a.ipynb');
  });

  test('stores neither the command body nor the search pattern', () => {
    const bash = toToolCallRecord('Bash', { command: 'echo hunter2' }, AT);
    const grep = toToolCallRecord('Grep', { pattern: 'hunter2', path: 'src' }, AT);
    expect(bash).toEqual({ tool: 'Bash', at: AT.toISOString() });
    expect(grep).toEqual({ tool: 'Grep', at: AT.toISOString() });
  });

  test('does not throw on a malformed input', () => {
    for (const input of [null, undefined, 'text', 5, [], { file_path: 42 }, { file_path: '  ' }]) {
      expect(toToolCallRecord('Read', input, AT)).toEqual({ tool: 'Read', at: AT.toISOString() });
    }
  });
});

describe('createTurnProfileStore', () => {
  let baseDir: string;
  const fileFor = (id: number) => join(baseDir, 'tool-calls', `${id}.ndjson`);

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), 'turn-profile-'));
  });
  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  test('appends calls and reads them back in order, one file per execution', () => {
    const store = createTurnProfileStore({ baseDir });
    store.recordToolCall(7, 'Read', { file_path: 'a.ts' });
    store.recordToolCall(7, 'Bash', { command: 'ls' });
    store.recordToolCall(8, 'Edit', { file_path: 'b.ts' });
    const log = store.readToolCalls(7)!;
    expect(log.records.map((r) => r.tool)).toEqual(['Read', 'Bash']);
    expect(log.records[0].path).toBe('a.ts');
    expect(log).toMatchObject({ truncated: false, corruptLines: 0 });
    expect(store.readToolCalls(8)!.records).toHaveLength(1);
  });

  test('returns null when the execution has no file', () => {
    expect(createTurnProfileStore({ baseDir }).readToolCalls(999)).toBeNull();
  });

  test('stops at the line cap and writes the truncation marker once', () => {
    const store = createTurnProfileStore({ baseDir, maxLines: 2 });
    for (let i = 0; i < 2; i++) store.recordToolCall(1, 'Bash', {});
    // Exactly at the cap nothing has been dropped yet.
    expect(store.readToolCalls(1)!.truncated).toBe(false);
    store.recordToolCall(1, 'Bash', {});
    store.recordToolCall(1, 'Bash', {});
    const log = store.readToolCalls(1)!;
    expect(log.records).toHaveLength(2);
    expect(log.truncated).toBe(true);
    expect(readFileSync(fileFor(1), 'utf-8').trim().split('\n')).toHaveLength(3);
  });

  test('a recreated store keeps the cap and the single marker', () => {
    const first = createTurnProfileStore({ baseDir, maxLines: 2 });
    first.recordToolCall(1, 'Bash', {});
    const second = createTurnProfileStore({ baseDir, maxLines: 2 });
    second.recordToolCall(1, 'Bash', {});
    second.recordToolCall(1, 'Bash', {});
    const third = createTurnProfileStore({ baseDir, maxLines: 2 });
    third.recordToolCall(1, 'Bash', {});
    expect(third.readToolCalls(1)!.records).toHaveLength(2);
    expect(readFileSync(fileFor(1), 'utf-8').trim().split('\n')).toHaveLength(3);
  });

  test('counts and skips corrupt lines', () => {
    const store = createTurnProfileStore({ baseDir });
    store.recordToolCall(1, 'Bash', {});
    appendFileSync(fileFor(1), 'null\n{}\n{"tool":"Rea', 'utf-8');
    const log = store.readToolCalls(1)!;
    expect(log.records).toHaveLength(1);
    expect(log.corruptLines).toBe(3);
  });

  test.each([
    ['Read', 1, 2],
    ['Read', { file: 'a.ts' }, 2],
    ['NotebookRead', ['a.ipynb'], 2],
    ['Read', 1, 1],
  ])('不正なパスを集計へ渡さない: %s / %j / %i行', (tool, path, count) => {
    const store = createTurnProfileStore({ baseDir });
    mkdirSync(join(baseDir, 'tool-calls'), { recursive: true });
    const line = JSON.stringify({ tool, at: AT.toISOString(), path });
    appendFileSync(fileFor(1), `${line}\n`.repeat(count));
    const log = store.readToolCalls(1)!;
    const profile = buildExecutionTurnProfile(row(), log, { recordingSince: SINCE });
    expect(log.records).toEqual([]);
    expect(profile.corruptLines).toBe(count);
    expect(profile.toolCalls!.total).toBe(0);
    expect(profile.reads).toEqual({
      totalReads: 0,
      distinctFiles: 0,
      repeatReads: 0,
      identicalRepeatReads: 0,
      perFile: [],
    });
  });

  test.each([
    { path: null },
    { path: false },
    { range: 1 },
    { range: {} },
    { range: [] },
    { range: null },
    { range: false },
    { at: undefined },
    { at: 1 },
    { at: null },
    { at: {} },
    { at: [] },
    { tool: undefined },
    { tool: 1 },
    { truncated: 'true' },
  ])('不正な保存フィールドを除外し前後の正常行を集計する: %j', (fields) => {
    const store = createTurnProfileStore({ baseDir });
    store.recordToolCall(1, 'Read', { file_path: 'a.ts', offset: 1, limit: 10 });
    appendFileSync(
      fileFor(1),
      `${JSON.stringify({ tool: 'Read', at: AT.toISOString(), path: 'a.ts', ...fields })}\n`,
    );
    store.recordToolCall(1, 'Read', { file_path: 'a.ts', offset: 1, limit: 10 });
    const log = store.readToolCalls(1)!;
    const profile = buildExecutionTurnProfile(row(), log, { recordingSince: SINCE });
    expect(log.records).toHaveLength(2);
    expect(profile).toMatchObject({ corruptLines: 1, truncated: false });
    expect(profile.toolCalls!.total).toBe(2);
    expect(profile.reads).toEqual({
      totalReads: 2,
      distinctFiles: 1,
      repeatReads: 1,
      identicalRepeatReads: 1,
      perFile: [{ path: 'a.ts', count: 2 }],
    });
  });

  const failure = (code?: string) => Object.assign(new Error(`boom ${code}`), { code });
  const failingStore = (error: Error) =>
    createTurnProfileStore({
      baseDir,
      readFile: () => {
        throw error;
      },
    });

  test.each([
    ['ENOENT', true],
    ['ENOENT', false],
  ])('%s は記録なし(実ファイルあり: %s)', (code, fileExists) => {
    if (fileExists) createTurnProfileStore({ baseDir }).recordToolCall(1, 'Bash', {});
    expect(failingStore(failure(code)).readToolCalls(1)).toBeNull();
  });

  // EACCES without a file guards against an existence pre-check hiding the error.
  test.each([
    ['EACCES', false],
    ['EPERM', true],
    ['EIO', true],
    ['ENOTDIR', false],
    [undefined, true],
  ])('%s は元の例外を投げる(実ファイルあり: %s)', (code, fileExists) => {
    if (fileExists) createTurnProfileStore({ baseDir }).recordToolCall(1, 'Bash', {});
    const error = failure(code);
    let thrown: unknown;
    try {
      failingStore(error).readToolCalls(1);
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBe(error);
  });

  test('the injected reader does not affect recording', () => {
    failingStore(failure('EACCES')).recordToolCall(1, 'Bash', {});
    const log = createTurnProfileStore({ baseDir }).readToolCalls(1)!;
    expect(log.records.map((r) => r.tool)).toEqual(['Bash']);
  });

  test('a read failure throws and leaves no counter behind', () => {
    const store = createTurnProfileStore({ baseDir, maxLines: 1 });
    // A directory where the file should be makes every read fail.
    mkdirSync(fileFor(1), { recursive: true });
    expect(() => store.readToolCalls(1)).toThrow();
    expect(() => store.recordToolCall(1, 'Bash', {})).toThrow();
    rmSync(fileFor(1), { recursive: true, force: true });
    store.recordToolCall(1, 'Bash', {});
    expect(store.readToolCalls(1)!.records).toHaveLength(1);
  });
});

describe('buildExecutionTurnProfile', () => {
  const build = (r: ExecutionTurnRow, log: ToolCallLog | null) =>
    buildExecutionTurnProfile(r, log, { recordingSince: SINCE });

  test('counts calls by category and by tool', () => {
    const profile = build(
      row(),
      logOf([
        ['Read', { file_path: 'a' }],
        ['NotebookRead', { notebook_path: 'n' }],
        ['Grep', {}],
        ['Glob', {}],
        ['LS', {}],
        ['Bash', {}],
        ['PowerShell', {}],
        ['Write', {}],
        ['Edit', {}],
        ['MultiEdit', {}],
        ['NotebookEdit', {}],
        ['WebFetch', {}],
        ['constructor', {}],
      ]),
    );
    expect(profile.executionId).toBe(1);
    expect(profile.turns).toBe(12);
    expect(profile.cacheReadTokens).toBe(3000);
    expect(profile.toolCalls!.total).toBe(13);
    expect(profile.toolCalls!.byCategory).toEqual({
      read: 2,
      search: 3,
      command: 2,
      edit: 4,
      other: 2,
    });
    expect(profile.toolCalls!.byTool.Read).toBe(1);
    expect(profile.toolCalls!.byTool['constructor']).toBe(1);
  });

  test('counts repeat reads of the same file regardless of path spelling', () => {
    const profile = build(
      row(),
      logOf([
        ['Read', { file_path: 'src/b.ts' }],
        ['Read', { file_path: 'SRC\\A.ts' }],
        ['Read', { file_path: 'src/a.ts' }],
        ['Read', { file_path: './src/a.ts' }],
      ]),
    );
    expect(profile.reads).toEqual({
      totalReads: 4,
      distinctFiles: 2,
      repeatReads: 2,
      identicalRepeatReads: 2,
      perFile: [
        { path: 'src/a.ts', count: 3 },
        { path: 'src/b.ts', count: 1 },
      ],
    });
  });

  test('split reads of one file are repeats but not identical repeats', () => {
    const chunked = build(
      row(),
      logOf([
        ['Read', { file_path: 'a', offset: 1, limit: 100 }],
        ['Read', { file_path: 'a', offset: 101, limit: 100 }],
        ['Read', { file_path: 'a', pages: '1-5' }],
      ]),
    );
    expect(chunked.reads).toMatchObject({ repeatReads: 2, identicalRepeatReads: 0 });
    const same = build(
      row(),
      logOf([
        ['Read', { file_path: 'a', offset: 1, limit: 100 }],
        ['Read', { file_path: 'a', offset: 1, limit: 100 }],
      ]),
    );
    expect(same.reads).toMatchObject({ repeatReads: 1, identicalRepeatReads: 1 });
  });

  test('a read without a path counts as a read but not as a repeat', () => {
    const profile = build(
      row(),
      logOf([
        ['Read', {}],
        ['Read', {}],
      ]),
    );
    expect(profile.reads).toMatchObject({ totalReads: 2, distinctFiles: 0, repeatReads: 0 });
  });

  test('an empty log is recorded with zero calls', () => {
    const profile = build(row(), logOf([]));
    expect(profile.toolCalls!.total).toBe(0);
    expect(profile.reads).toMatchObject({ totalReads: 0, perFile: [] });
  });

  test('is unrecorded without a log, before recordingSince, or without a start time', () => {
    const log = logOf([['Read', { file_path: 'a' }]]);
    const cases = [
      build(row(), null),
      build(row({ startedAt: new Date(SINCE.getTime() - 1) }), log),
      build(row({ startedAt: null }), log),
    ];
    for (const profile of cases) {
      expect(profile.toolCalls).toBeNull();
      expect(profile.reads).toBeNull();
    }
    // The boundary instant itself is covered by the recording.
    expect(build(row({ startedAt: SINCE }), log).toolCalls!.total).toBe(1);
  });

  test('reports turns and cache reads as null when they were never saved', () => {
    expect(build(row({ llmCallCount: 0 }), null).turns).toBeNull();
    expect(build(row({ llmCallCount: 1 }), null).turns).toBe(1);
    const noUsage = row({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(build(noUsage, null).cacheReadTokens).toBeNull();
    expect(build({ ...noUsage, outputTokens: 1 }, null).cacheReadTokens).toBe(0);
  });

  test('carries the truncation flag and corrupt line count', () => {
    const profile = build(row(), logOf([], { truncated: true, corruptLines: 2 }));
    expect(profile).toMatchObject({ truncated: true, corruptLines: 2 });
  });
});

describe('summarizeTurnProfiles', () => {
  test('counts recorded and unrecorded executions separately', () => {
    const options = { recordingSince: SINCE };
    const records: ToolCallRecord[] = [{ tool: 'Bash', at: AT.toISOString() }];
    const profiles = [
      buildExecutionTurnProfile(row(), { records, truncated: true, corruptLines: 0 }, options),
      buildExecutionTurnProfile(row({ llmCallCount: 0 }), null, options),
      buildExecutionTurnProfile(
        row({
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        }),
        null,
        options,
      ),
    ];
    expect(summarizeTurnProfiles(profiles)).toEqual({
      total: 3,
      toolRecorded: 1,
      toolUnrecorded: 2,
      turnsUnrecorded: 1,
      usageUnrecorded: 1,
      truncated: 1,
    });
  });

  test('is all zero for no executions', () => {
    expect(summarizeTurnProfiles([])).toEqual({
      total: 0,
      toolRecorded: 0,
      toolUnrecorded: 0,
      turnsUnrecorded: 0,
      usageUnrecorded: 0,
      truncated: 0,
    });
  });
});
