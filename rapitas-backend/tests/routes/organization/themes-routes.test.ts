/**
 * Themes Routes テスト
 * テーマCRUD操作のユニットテスト
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';

const mockPrisma = {
  theme: {
    findMany: mock(() => Promise.resolve([])),
    findUnique: mock(() => Promise.resolve(null)),
    findFirst: mock(() => Promise.resolve(null)),
    create: mock(() => Promise.resolve({ id: 1 })),
    update: mock(() => Promise.resolve({})),
    updateMany: mock(() => Promise.resolve({ count: 0 })),
    delete: mock(() => Promise.resolve({})),
    deleteMany: mock(() => Promise.resolve({ count: 1 })),
  },
  category: {
    findFirst: mock(() => Promise.resolve(null)),
  },
  // Notes stage 1: the delete re-places the theme's notes first.
  note: {
    findMany: mock(() => Promise.resolve([])),
    updateMany: mock(() => Promise.resolve({ count: 0 })),
  },
};

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
  }),
}));

const { themesRoutes } = await import('../../../routes/organization/themes');
const { AppError } = await import('../../../middleware/error-handler');

function resetAllMocks() {
  for (const model of Object.values(mockPrisma)) {
    if (typeof model === 'object' && model !== null) {
      for (const method of Object.values(model)) {
        if (typeof method === 'function' && 'mockReset' in method) {
          (method as ReturnType<typeof mock>).mockReset();
        }
      }
    }
  }
}

function createApp() {
  return new Elysia()
    .onError(({ code, error, set }) => {
      if (error instanceof AppError) {
        set.status = error.statusCode;
        return { error: error.message, code: error.code };
      }
      if (code === 'VALIDATION') {
        set.status = 422;
        return { error: 'Validation error' };
      }
      set.status = 500;
      return {
        error: error instanceof Error ? error.message : 'Server error',
      };
    })
    .use(themesRoutes);
}

describe('GET /themes', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  test('全テーマを返すこと', async () => {
    const themes = [
      { id: 1, name: 'React', category: null, _count: { tasks: 5 } },
      { id: 2, name: 'TypeScript', category: null, _count: { tasks: 3 } },
    ];
    mockPrisma.theme.findMany.mockResolvedValue(themes);

    const res = await app.handle(new Request('http://localhost/themes'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(2);
    expect(body[0].name).toBe('React');
  });

  test('空配列を返すこと', async () => {
    mockPrisma.theme.findMany.mockResolvedValue([]);

    const res = await app.handle(new Request('http://localhost/themes'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual([]);
  });
});

describe('GET /themes/:id', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  test('IDでテーマを取得すること', async () => {
    const theme = {
      id: 1,
      name: 'React',
      category: { id: 1, name: '開発' },
      tasks: [],
    };
    mockPrisma.theme.findUnique.mockResolvedValue(theme);

    const res = await app.handle(new Request('http://localhost/themes/1'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.id).toBe(1);
    expect(body.name).toBe('React');
  });

  test('存在しないIDで404を返すこと', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue(null);

    const res = await app.handle(new Request('http://localhost/themes/999'));

    expect(res.status).toBe(404);
  });

  test('無効なIDで400を返すこと', async () => {
    const res = await app.handle(new Request('http://localhost/themes/abc'));

    expect(res.status).toBe(400);
  });
});

describe('POST /themes', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  test('テーマを作成すること', async () => {
    const created = {
      id: 3,
      name: 'Vue',
      categoryId: 1,
      category: { id: 1, name: '開発' },
    };
    mockPrisma.theme.create.mockResolvedValue(created);

    const res = await app.handle(
      new Request('http://localhost/themes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Vue', categoryId: 1 }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.name).toBe('Vue');
    expect(mockPrisma.theme.create).toHaveBeenCalledTimes(1);
  });

  test('名前なしでバリデーションエラーを返すこと', async () => {
    const res = await app.handle(
      new Request('http://localhost/themes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );

    expect(res.status).toBe(422);
  });
});

describe('PATCH /themes/:id', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  test('テーマを更新すること', async () => {
    const existing = { id: 1, name: '旧名前', categoryId: 1 };
    const updated = {
      id: 1,
      name: '新名前',
      category: { id: 1, name: '開発' },
    };
    mockPrisma.theme.findUnique.mockResolvedValue(existing);
    mockPrisma.theme.update.mockResolvedValue(updated);

    const res = await app.handle(
      new Request('http://localhost/themes/1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '新名前' }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.name).toBe('新名前');
  });

  test('存在しないIDで404を返すこと', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue(null);

    const res = await app.handle(
      new Request('http://localhost/themes/999', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '新名前' }),
      }),
    );

    expect(res.status).toBe(404);
  });

  test('無効なIDで400を返すこと', async () => {
    const res = await app.handle(
      new Request('http://localhost/themes/abc', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '新名前' }),
      }),
    );

    expect(res.status).toBe(400);
  });
});

describe('DELETE /themes/:id', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  test('テーマを削除すること', async () => {
    const theme = { id: 1, name: '削除対象', categoryId: null, workspaceId: null };
    mockPrisma.theme.findFirst.mockResolvedValue(theme as never);
    mockPrisma.theme.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.note.findMany.mockResolvedValue([]);

    const res = await app.handle(new Request('http://localhost/themes/1', { method: 'DELETE' }));

    expect(res.status).toBe(200);
    // NOTE: notes stage 1 deletes through deleteThemeWithNotes (notes re-placed first).
    // nav78 stage 2 fix 1: the delete also re-checks that no note is left in the theme.
    expect(mockPrisma.theme.deleteMany).toHaveBeenCalledWith({
      where: { id: 1, workspaceId: null, notes: { none: { workspaceId: null } } },
    });
    expect(await res.json()).toMatchObject({ id: 1, name: '削除対象' });
  });

  test('存在しないテーマの削除は404を返すこと', async () => {
    mockPrisma.theme.findFirst.mockResolvedValue(null);
    const res = await app.handle(new Request('http://localhost/themes/9', { method: 'DELETE' }));
    expect(res.status).toBe(404);
    expect(mockPrisma.theme.deleteMany).not.toHaveBeenCalled();
  });

  test('無効なIDで400を返すこと', async () => {
    const res = await app.handle(new Request('http://localhost/themes/abc', { method: 'DELETE' }));

    expect(res.status).toBe(400);
  });
});

describe('autoRunPriority (task 1543)', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetAllMocks();
    app = createApp();
  });

  /** Data objects of the update calls that wrote autoRunPriority. */
  function priorityWrites(): unknown[] {
    return (mockPrisma.theme.update.mock.calls as unknown as Array<[{ data: object }]>)
      .map((c) => c[0].data as Record<string, unknown>)
      .filter((d) => 'autoRunPriority' in d)
      .map((d) => d.autoRunPriority);
  }

  function send(method: 'PATCH' | 'POST', url: string, body: Record<string, unknown>) {
    return app.handle(
      new Request(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }

  test('PATCH: 250 は 100 に丸めて保存し、応答にも反映する', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue({ id: 1, name: 'A', categoryId: 1 });
    mockPrisma.theme.update.mockResolvedValue({ id: 1, name: 'A', autoRunPriority: 0 });

    const res = await send('PATCH', 'http://localhost/themes/1', { autoRunPriority: 250 });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(priorityWrites()).toEqual([100]);
    expect(body.autoRunPriority).toBe(100);
    // The main update must not carry the new column (client may predate it).
    const mainData = (
      mockPrisma.theme.update.mock.calls as unknown as Array<[{ data: object }]>
    )[0][0].data;
    expect('autoRunPriority' in mainData).toBe(false);
  });

  test('PATCH: -250 は -100 に丸める', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue({ id: 1, name: 'A', categoryId: 1 });
    mockPrisma.theme.update.mockResolvedValue({ id: 1, name: 'A' });

    await send('PATCH', 'http://localhost/themes/1', { autoRunPriority: -250 });

    expect(priorityWrites()).toEqual([-100]);
  });

  test('PATCH: 省略したときは追加の update を呼ばない', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue({ id: 1, name: 'A', categoryId: 1 });
    mockPrisma.theme.update.mockResolvedValue({ id: 1, name: 'B' });

    await send('PATCH', 'http://localhost/themes/1', { name: 'B' });

    expect(mockPrisma.theme.update).toHaveBeenCalledTimes(1);
    expect(priorityWrites()).toEqual([]);
  });

  test('POST: 作成したテーマに優先度を保存する', async () => {
    mockPrisma.theme.create.mockResolvedValue({ id: 9, name: 'Vue', categoryId: 1 });
    mockPrisma.theme.update.mockResolvedValue({ id: 9 });

    const res = await send('POST', 'http://localhost/themes', {
      name: 'Vue',
      categoryId: 1,
      autoRunPriority: 5,
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(priorityWrites()).toEqual([5]);
    expect(body.autoRunPriority).toBe(5);
  });

  test('保存が失敗しても本体の更新結果は返し、優先度は応答に反映しない', async () => {
    mockPrisma.theme.findUnique.mockResolvedValue({ id: 1, name: 'A', categoryId: 1 });
    mockPrisma.theme.update
      .mockResolvedValueOnce({ id: 1, name: 'A', autoRunPriority: 0 })
      .mockRejectedValueOnce(new Error('Unknown argument autoRunPriority'));

    const res = await send('PATCH', 'http://localhost/themes/1', { autoRunPriority: 7 });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.autoRunPriority).toBe(0);
  });
});
