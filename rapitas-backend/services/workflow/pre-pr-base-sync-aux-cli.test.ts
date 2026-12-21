/**
 * pre-pr-base-sync-aux-cli.test.ts
 *
 * Covers resolveConflictsWithAuxCli directly (task 807). This function is
 * normally injected as a stub in pre-pr-base-sync.test.ts, so the real
 * `merge --continue` git call it issues was never exercised — the ERROR-level
 * runGitCommand log this call emits on failure (before this fix) went
 * uncovered. mock.module is process-global (bun constraint): run this file
 * standalone, not concurrently with other suites mocking the same modules.
 */
import { describe, it, expect, mock } from 'bun:test';

type GitCall = { args: string[]; opts?: { skipLog?: boolean } };
const gitCalls: GitCall[] = [];
let mergeContinueShouldFail = false;

const mockRunGitCommand = mock(
  async (args: string[], _cwd: string, opts?: { skipLog?: boolean }) => {
    gitCalls.push({ args, opts });
    if (args.includes('merge') && args.includes('--continue') && mergeContinueShouldFail) {
      throw new Error('merge --continue failed: fatal: exiting because of unfinished merge');
    }
    return '';
  },
);
mock.module('../github/git-exec', () => ({ runGitCommand: mockRunGitCommand }));

let aiReply = '<<<RAPITAS_FILE: src/x.ts>>>\nresolved content\n<<<RAPITAS_FILE_END>>>';
mock.module('../../utils/ai-client', () => ({
  getAuxAiMode: () => 'cli',
  sendAIMessage: mock(async () => Promise.resolve({ content: aiReply, tokensUsed: 0 })),
}));

const mockWriteFile = mock(async (..._args: unknown[]) => {});

mock.module('fs/promises', () => ({
  readFile: mock(async () => 'conflicted content'),
  writeFile: mockWriteFile,
}));

mock.module('../../config', () => ({
  prisma: { task: { findUnique: mock(async () => ({ title: 'Test task' })) } },
}));

const { resolveConflictsWithAuxCli } = await import('./pre-pr-base-sync');

describe('resolveConflictsWithAuxCli', () => {
  it('issues `merge --continue` with skipLog: true (own warn log covers failures — no duplicate ERROR)', async () => {
    gitCalls.length = 0;
    mergeContinueShouldFail = false;
    const ok = await resolveConflictsWithAuxCli({
      gitCwd: '/wt',
      taskId: 807,
      baseBranch: 'develop',
      conflicts: ['src/x.ts'],
    });
    expect(ok).toBe(true);
    const continueCall = gitCalls.find(
      (c) => c.args.includes('merge') && c.args.includes('--continue'),
    );
    expect(continueCall).toBeDefined();
    expect(continueCall?.opts?.skipLog).toBe(true);
  });

  it('a failing `merge --continue` is caught and returns false without throwing', async () => {
    gitCalls.length = 0;
    mergeContinueShouldFail = true;
    const ok = await resolveConflictsWithAuxCli({
      gitCwd: '/wt',
      taskId: 807,
      baseBranch: 'develop',
      conflicts: ['src/x.ts'],
    });
    expect(ok).toBe(false);
    const continueCall = gitCalls.find(
      (c) => c.args.includes('merge') && c.args.includes('--continue'),
    );
    expect(continueCall?.opts?.skipLog).toBe(true);
  });
});

describe('resolveConflictsWithAuxCli content validation (CodeQL js/http-to-file-access)', () => {
  const run = () =>
    resolveConflictsWithAuxCli({
      gitCwd: '/wt',
      taskId: 2180,
      baseBranch: 'develop',
      conflicts: ['src/x.ts'],
    });

  it('refuses content with NUL', async () => {
    gitCalls.length = 0;
    mockWriteFile.mockClear();
    aiReply = '<<<RAPITAS_FILE: src/x.ts>>>\nab\u0000cd\n<<<RAPITAS_FILE_END>>>';
    expect(await run()).toBe(false);
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(gitCalls).toEqual([]);
  });

  it('refuses oversized content', async () => {
    gitCalls.length = 0;
    mockWriteFile.mockClear();
    aiReply = `<<<RAPITAS_FILE: src/x.ts>>>\n${'a'.repeat(1024 * 1024 + 1)}\n<<<RAPITAS_FILE_END>>>`;
    expect(await run()).toBe(false);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('resolveConflictsWithAuxCli still accepts a normal response after rejections', async () => {
    mergeContinueShouldFail = false;
    mockWriteFile.mockClear();
    aiReply = '<<<RAPITAS_FILE: src/x.ts>>>\nresolved content\n<<<RAPITAS_FILE_END>>>';
    expect(await run()).toBe(true);
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });

  it('accepts content of exactly 1MB', async () => {
    mergeContinueShouldFail = false;
    mockWriteFile.mockClear();
    aiReply = `<<<RAPITAS_FILE: src/x.ts>>>\n${'a'.repeat(1024 * 1024)}<<<RAPITAS_FILE_END>>>`;
    expect(await run()).toBe(true);
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when a later file is rejected', async () => {
    mockWriteFile.mockClear();
    aiReply =
      '<<<RAPITAS_FILE: src/x.ts>>>\nok\n<<<RAPITAS_FILE_END>>>\n<<<RAPITAS_FILE: src/y.ts>>>\na\u0000b\n<<<RAPITAS_FILE_END>>>';
    const ok = await resolveConflictsWithAuxCli({
      gitCwd: '/wt',
      taskId: 2180,
      baseBranch: 'develop',
      conflicts: ['src/x.ts', 'src/y.ts'],
    });
    expect(ok).toBe(false);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  // The cap is in UTF-8 bytes: these are under 1MiB in characters but over it in bytes.
  it.each([
    ['Japanese', 'あ'.repeat(400_000)],
    ['accented', 'é'.repeat(600_000)],
    ['emoji (surrogate pairs)', '😀'.repeat(300_000)],
  ])('refuses %s content over 1MiB in UTF-8 bytes', async (_name, body) => {
    mergeContinueShouldFail = false;
    mockWriteFile.mockClear();
    aiReply = `<<<RAPITAS_FILE: src/x.ts>>>\n${body}<<<RAPITAS_FILE_END>>>`;
    expect(await run()).toBe(false);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it.each([
    ['accented', 'é'.repeat(512 * 1024)],
    ['Japanese', 'あ'.repeat(349_525)],
  ])('accepts %s content of at most 1MiB in UTF-8 bytes', async (_name, body) => {
    mergeContinueShouldFail = false;
    mockWriteFile.mockClear();
    aiReply = `<<<RAPITAS_FILE: src/x.ts>>>\n${body}<<<RAPITAS_FILE_END>>>`;
    expect(await run()).toBe(true);
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });
});
