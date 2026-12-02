/**
 * workflow-file-utils.test
 *
 * DB-backed behavior for read/write/archive: writeWorkflowFile archives any
 * PRIOR row into WorkflowFileVersion before upserting new content (so a
 * regenerated plan never silently destroys the previous version);
 * archiveWorkflowFile moves the current row out and clears it; readWorkflowFile
 * falls back to a legacy on-disk file (write-through) only when the DB has
 * nothing yet — the transient backfill-race safety net.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

interface StoredFile {
  content: string;
  sha256: string;
  sizeBytes: number;
}

let store: Map<string, StoredFile> = new Map();
let versions: Array<{ taskId: number; fileType: string; content: string }> = [];

function key(taskId: number, fileType: string): string {
  return `${taskId}:${fileType}`;
}

const txWorkflowFile = {
  findUnique: mock((args: { where: { taskId_fileType: { taskId: number; fileType: string } } }) =>
    Promise.resolve(
      store.get(key(args.where.taskId_fileType.taskId, args.where.taskId_fileType.fileType)) ??
        null,
    ),
  ),
  upsert: mock(
    (args: {
      where: { taskId_fileType: { taskId: number; fileType: string } };
      create: StoredFile;
    }) => {
      store.set(key(args.where.taskId_fileType.taskId, args.where.taskId_fileType.fileType), {
        content: args.create.content,
        sha256: args.create.sha256,
        sizeBytes: args.create.sizeBytes,
      });
      return Promise.resolve({});
    },
  ),
  // Task 1537: the versioned (compare-and-swap) write path.
  updateMany: mock(
    (args: {
      where: { id: number; sha256: string; updatedAt: Date };
      data: { content: string; sha256: string; sizeBytes: number };
    }) => {
      for (const [k, v] of store) {
        const row = v as StoredFile & { id?: number; updatedAt?: Date };
        if (
          row.id === args.where.id &&
          row.sha256 === args.where.sha256 &&
          row.updatedAt?.getTime() === args.where.updatedAt.getTime()
        ) {
          store.set(k, { ...row, ...args.data });
          return Promise.resolve({ count: 1 });
        }
      }
      return Promise.resolve({ count: 0 });
    },
  ),
  delete: mock((args: { where: { taskId_fileType: { taskId: number; fileType: string } } }) => {
    store.delete(key(args.where.taskId_fileType.taskId, args.where.taskId_fileType.fileType));
    return Promise.resolve({});
  }),
};

const txWorkflowFileVersion = {
  create: mock((args: { data: { taskId: number; fileType: string; content: string } }) => {
    versions.push(args.data);
    return Promise.resolve({});
  }),
};

const findUniqueTopLevel = mock(
  (args: { where: { taskId_fileType: { taskId: number; fileType: string } } }) =>
    Promise.resolve(
      store.get(key(args.where.taskId_fileType.taskId, args.where.taskId_fileType.fileType)) ??
        null,
    ),
);

const taskFindMany = mock<() => Promise<Array<{ id: number; status: string }>>>(() =>
  Promise.resolve([]),
);

mock.module('../../config', () => ({
  prisma: {
    workflowFile: { findUnique: findUniqueTopLevel },
    task: { findMany: taskFindMany },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ workflowFile: txWorkflowFile, workflowFileVersion: txWorkflowFileVersion }),
  },
}));

const recordTransition = mock(() => Promise.resolve());
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../utils/common/mojibake-detector', () => ({
  sanitizeMarkdownContent: (text: string) => ({ content: text, wasFixed: false, issues: [] }),
}));
mock.module('./workflow-paths', () => ({
  getTaskWorkflowDir: () => 'C:/repo/tasks/0/0/1',
}));
mock.module('../task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: mock(() =>
    Promise.resolve({ theme: { categoryId: null }, themeId: null }),
  ),
}));
mock.module('../memory/hypothesis-from-research', () => ({
  fileHypothesesFromResearch: () => Promise.resolve(),
}));
mock.module('../memory/hypothesis-from-verify', () => ({
  applyHypothesisVerdictsFromVerify: () => Promise.resolve(),
}));

let legacyFileContent: string | null = null;
mock.module('fs/promises', () => ({
  readFile: () =>
    legacyFileContent != null
      ? Promise.resolve(legacyFileContent)
      : Promise.reject(new Error('ENOENT')),
}));

const {
  readWorkflowFile,
  writeWorkflowFile,
  archiveWorkflowFile,
  WorkflowFileVersionConflictError,
} = await import('./workflow-file-utils');

beforeEach(() => {
  store = new Map();
  versions = [];
  legacyFileContent = null;
  for (const m of [
    txWorkflowFile.findUnique,
    txWorkflowFile.upsert,
    txWorkflowFile.delete,
    txWorkflowFileVersion.create,
    findUniqueTopLevel,
  ]) {
    m.mockClear();
  }
  taskFindMany.mockReset().mockResolvedValue([]);
  recordTransition.mockClear();
});

describe('writeWorkflowFile', () => {
  test('no prior row: creates content with no version archived', async () => {
    await writeWorkflowFile(1, 'plan', 'new content');

    expect(store.get('1:plan')?.content).toBe('new content');
    expect(versions).toHaveLength(0);
  });

  test('prior row exists: archives it into WorkflowFileVersion before overwriting', async () => {
    store.set('1:plan', { content: 'old content', sha256: 'x', sizeBytes: 11 });

    await writeWorkflowFile(1, 'plan', 'new content');

    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ taskId: 1, fileType: 'plan', content: 'old content' });
    expect(store.get('1:plan')?.content).toBe('new content');
  });

  test('returns the sanitized content actually saved', async () => {
    const saved = await writeWorkflowFile(1, 'research', 'content');
    expect(saved).toBe('content');
  });

  test('親に未終端サブタスクがある verify 書込は choke point で拒否する', async () => {
    taskFindMany.mockResolvedValue([
      { id: 542, status: 'todo' },
      { id: 543, status: 'done' },
    ]);
    await expect(writeWorkflowFile(541, 'verify', '# 検証レポート')).rejects.toThrow(
      /non-terminal subtasks \(#542\)/,
    );
    expect(store.has('541:verify')).toBe(false);
    expect(recordTransition).toHaveBeenCalled();
  });

  test('全サブタスク終端なら verify 書込は通る', async () => {
    taskFindMany.mockResolvedValue([
      { id: 542, status: 'done' },
      { id: 543, status: 'cancelled' },
    ]);
    await writeWorkflowFile(541, 'verify', '# 検証レポート');
    expect(store.get('541:verify')?.content).toBe('# 検証レポート');
  });

  test('verify 以外はサブタスク状態を見ない', async () => {
    taskFindMany.mockResolvedValue([{ id: 542, status: 'todo' }]);
    await writeWorkflowFile(541, 'research', '# 調査結果');
    expect(store.get('541:research')?.content).toBe('# 調査結果');
    expect(taskFindMany).not.toHaveBeenCalled();
  });
});

describe('writeWorkflowFile — expected version (task 1537)', () => {
  const at = new Date(5000);
  const seed = () =>
    store.set('7:question', {
      content: 'q',
      sha256: 'v1',
      sizeBytes: 1,
      ...({ id: 70, updatedAt: at } as object),
    } as StoredFile);

  test('the same version: appended, with one history row', async () => {
    seed();
    await writeWorkflowFile(7, 'question', 'q+note', { id: 70, sha256: 'v1', updatedAt: at });
    expect(store.get('7:question')?.content).toBe('q+note');
    expect(versions).toHaveLength(1);
  });

  test('a replaced question (other sha, other id, newer time, gone): refused, nothing written', async () => {
    for (const expected of [
      { id: 70, sha256: 'v0', updatedAt: at },
      { id: 71, sha256: 'v1', updatedAt: at },
      { id: 70, sha256: 'v1', updatedAt: new Date(6000) },
    ]) {
      seed();
      versions = [];
      await expect(writeWorkflowFile(7, 'question', 'stale', expected)).rejects.toThrow(
        WorkflowFileVersionConflictError,
      );
      expect(store.get('7:question')?.content).toBe('q');
      expect(versions).toHaveLength(0);
    }
    store.delete('7:question');
    await expect(
      writeWorkflowFile(7, 'question', 'stale', { id: 70, sha256: 'v1', updatedAt: at }),
    ).rejects.toThrow(WorkflowFileVersionConflictError);
  });
});

describe('archiveWorkflowFile', () => {
  test('moves the current row into WorkflowFileVersion and clears it', async () => {
    store.set('1:plan', { content: 'to archive', sha256: 'x', sizeBytes: 10 });

    const result = await archiveWorkflowFile(1, 'plan');

    expect(result).toBe(true);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ taskId: 1, fileType: 'plan', content: 'to archive' });
    expect(store.has('1:plan')).toBe(false);
  });

  test('no existing row: returns false, archives nothing', async () => {
    const result = await archiveWorkflowFile(1, 'plan');
    expect(result).toBe(false);
    expect(versions).toHaveLength(0);
  });
});

describe('readWorkflowFile', () => {
  test('returns the DB row content directly when present', async () => {
    store.set('1:research', { content: 'db content', sha256: 'x', sizeBytes: 10 });
    expect(await readWorkflowFile(1, 'research')).toBe('db content');
  });

  test('DB empty + legacy file present: reads it and writes through to the DB', async () => {
    legacyFileContent = 'legacy on-disk content';

    const result = await readWorkflowFile(1, 'research');

    expect(result).toBe('legacy on-disk content');
    expect(store.get('1:research')?.content).toBe('legacy on-disk content');
  });

  test('DB empty and no legacy file either: returns null', async () => {
    expect(await readWorkflowFile(1, 'research')).toBeNull();
  });
});
