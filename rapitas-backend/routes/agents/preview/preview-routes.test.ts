/**
 * preview-routes.test.ts
 *
 * Unit tests for /tasks/:id/preview/{start,stop,status,screenshot} via
 * Elysia handle(). preview-session-manager is stubbed via mock.module
 * (process-global — run this file in isolation) since it does real
 * filesystem/process/browser work.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const mockStartPreview = mock(() =>
  Promise.resolve({ ok: true, url: 'http://localhost:1' }),
) as ReturnType<typeof mock>;
const mockStopPreview = mock(() => Promise.resolve()) as ReturnType<typeof mock>;
const mockGetPreviewStatus = mock(() => ({ active: false })) as ReturnType<typeof mock>;
const mockScreenshotPreview = mock(() =>
  Promise.resolve({ ok: true, buffer: Buffer.from([1, 2, 3]) }),
) as ReturnType<typeof mock>;
const mockInteractWithPreview = mock(() => Promise.resolve({ ok: true })) as ReturnType<
  typeof mock
>;
const mockClickPreview = mock(() =>
  Promise.resolve({ ok: true, isSelect: false, buffer: Buffer.from([5, 6, 7]) }),
) as ReturnType<typeof mock>;
const mockGetTaskThemeRuntimeConfigJson = mock(() =>
  Promise.resolve({ themeId: null }),
) as ReturnType<typeof mock>;
const mockSetTaskThemeRuntimeConfigJson = mock(() => Promise.resolve({ ok: true })) as ReturnType<
  typeof mock
>;

mock.module('../../../services/agents/preview/preview-session-manager', () => ({
  startPreview: mockStartPreview,
  stopPreview: mockStopPreview,
  getPreviewStatus: mockGetPreviewStatus,
  screenshotPreview: mockScreenshotPreview,
}));
mock.module('../../../services/agents/preview/preview-interaction', () => ({
  interactWithPreview: mockInteractWithPreview,
  clickPreview: mockClickPreview,
}));
mock.module('../../../services/agents/verification/runtime-smoke/runtime-config', () => ({
  getTaskThemeRuntimeConfigJson: mockGetTaskThemeRuntimeConfigJson,
  setTaskThemeRuntimeConfigJson: mockSetTaskThemeRuntimeConfigJson,
}));

const { previewRoutes } = await import('./preview-routes');

const BASE = 'http://localhost/tasks';

function resetMocks() {
  mockStartPreview.mockReset();
  mockStopPreview.mockReset();
  mockGetPreviewStatus.mockReset();
  mockScreenshotPreview.mockReset();
  mockInteractWithPreview.mockReset();
  mockClickPreview.mockReset();
  mockGetTaskThemeRuntimeConfigJson.mockReset();
  mockSetTaskThemeRuntimeConfigJson.mockReset();
  mockStartPreview.mockResolvedValue({ ok: true, url: 'http://localhost:1' });
  mockStopPreview.mockResolvedValue(undefined);
  mockGetPreviewStatus.mockReturnValue({ active: false });
  mockScreenshotPreview.mockResolvedValue({ ok: true, buffer: Buffer.from([1, 2, 3]) });
  mockInteractWithPreview.mockResolvedValue({ ok: true });
  mockClickPreview.mockResolvedValue({ ok: true, isSelect: false, buffer: Buffer.from([5, 6, 7]) });
  mockGetTaskThemeRuntimeConfigJson.mockResolvedValue({ themeId: null });
  mockSetTaskThemeRuntimeConfigJson.mockResolvedValue({ ok: true });
}

describe('POST /tasks/:id/preview/start', () => {
  beforeEach(resetMocks);

  it('成功時に success:true と url を返すこと', async () => {
    mockStartPreview.mockResolvedValue({ ok: true, url: 'http://localhost:5173' });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/start`, { method: 'POST' }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.url).toBe('http://localhost:5173');
    expect(mockStartPreview).toHaveBeenCalledWith(42, { headless: undefined, startedBy: 'agent' });
  });

  it('body で headless:false を渡すと startPreview に転送されること', async () => {
    mockStartPreview.mockResolvedValue({ ok: true, url: 'http://localhost:5173' });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headless: false }),
      }),
    );

    expect(res.status).toBe(200);
    expect(mockStartPreview).toHaveBeenCalledWith(42, { headless: false, startedBy: 'agent' });
  });

  it('rapitas.runtime.json 未設定時は 422 + reason を返すこと', async () => {
    mockStartPreview.mockResolvedValue({
      ok: false,
      reason: 'not_configured',
      message: 'このプロジェクトには rapitas.runtime.json が設定されていません。',
    });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/start`, { method: 'POST' }),
    );
    const body = await res.json();

    expect(res.status).toBe(422);
    expect(body.success).toBe(false);
    expect(body.reason).toBe('not_configured');
  });

  it('不正なtask idは 400 を返し startPreview を呼ばないこと', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/abc/preview/start`, { method: 'POST' }),
    );
    expect(res.status).toBe(400);
    expect(mockStartPreview).not.toHaveBeenCalled();
  });
});

describe('POST /tasks/:id/preview/start — who started it', () => {
  beforeEach(resetMocks);

  async function startedBy(headers: Record<string, string>): Promise<unknown> {
    await previewRoutes.handle(
      new Request(`${BASE}/42/preview/start`, { method: 'POST', headers }),
    );
    const call = mockStartPreview.mock.calls[0] as unknown as [number, { startedBy: string }];
    return call[1].startedBy;
  }

  it('Origin なしはエージェントとして起動する', async () => {
    expect(await startedBy({})).toBe('agent');
  });

  it('Origin ありは人の起動', async () => {
    expect(await startedBy({ Origin: 'http://localhost:3000' })).toBe('human');
  });

  it('operator と ui は人の起動', async () => {
    expect(await startedBy({ 'X-Rapitas-Source': 'operator' })).toBe('human');
    mockStartPreview.mockClear();
    expect(await startedBy({ 'X-Rapitas-Source': 'ui' })).toBe('human');
  });

  it('大文字の operator も人扱い', async () => {
    expect(await startedBy({ 'X-Rapitas-Source': 'Operator' })).toBe('human');
  });

  it('未知の発行元はエージェント扱い', async () => {
    for (const value of ['', 'agent', 'constructor']) {
      mockStartPreview.mockClear();
      expect(await startedBy({ 'X-Rapitas-Source': value })).toBe('agent');
    }
  });
});

describe('POST /tasks/:id/preview/stop', () => {
  beforeEach(resetMocks);

  it('stopPreview を呼び success:true を返すこと', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/stop`, { method: 'POST' }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockStopPreview).toHaveBeenCalledWith(42);
  });
});

describe('GET /tasks/:id/preview/status', () => {
  beforeEach(resetMocks);

  it('起動中なら active:true と url を返すこと', async () => {
    mockGetPreviewStatus.mockReturnValue({
      active: true,
      url: 'http://localhost:5173',
      startedAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/status`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.active).toBe(true);
    expect(body.url).toBe('http://localhost:5173');
  });

  it('未起動なら active:false を返すこと', async () => {
    mockGetPreviewStatus.mockReturnValue({ active: false });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/status`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.active).toBe(false);
  });
});

describe('GET /tasks/:id/preview/screenshot', () => {
  beforeEach(resetMocks);

  it('起動中なら image/png で画像を返すこと', async () => {
    mockScreenshotPreview.mockResolvedValue({ ok: true, buffer: Buffer.from([1, 2, 3, 4]) });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/screenshot`));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
  });

  it('未起動なら 404 を返すこと', async () => {
    mockScreenshotPreview.mockResolvedValue({ ok: false, reason: 'not_active' });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/screenshot`));
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.error).toBeDefined();
  });
});

describe('POST /tasks/:id/preview/interact', () => {
  beforeEach(resetMocks);

  it('クリック操作を interactWithPreview に委譲し、直後のスクリーンショットを image/png で返すこと', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'click', x: 100, y: 200 }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(mockInteractWithPreview).toHaveBeenCalledWith(42, { action: 'click', x: 100, y: 200 });
    expect(mockScreenshotPreview).toHaveBeenCalledWith(42);
  });

  it('type操作を委譲すること', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'type', text: 'hello' }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(mockInteractWithPreview).toHaveBeenCalledWith(42, { action: 'type', text: 'hello' });
  });

  it('操作後のスクリーンショット取得に失敗しても success:true の JSON を返すこと(操作自体は成功しているため)', async () => {
    mockScreenshotPreview.mockResolvedValue({ ok: false, reason: 'error', message: 'gone' });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'type', text: 'hello' }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ success: true });
  });

  it('未起動時は 404 を返すこと', async () => {
    mockInteractWithPreview.mockResolvedValue({ ok: false, reason: 'not_active' });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'key', key: 'Enter' }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.success).toBe(false);
    expect(mockScreenshotPreview).not.toHaveBeenCalled();
  });

  it('不正な body は 422 (バリデーションエラー) を返し interactWithPreview を呼ばないこと', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unknown-action' }),
      }),
    );

    expect(res.status).toBe(422);
    expect(mockInteractWithPreview).not.toHaveBeenCalled();
  });

  it('select操作を委譲すること', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/interact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'select', x: 10, y: 20, value: 'opt2' }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mockInteractWithPreview).toHaveBeenCalledWith(42, {
      action: 'select',
      x: 10,
      y: 20,
      value: 'opt2',
    });
  });
});

describe('POST /tasks/:id/preview/click', () => {
  beforeEach(resetMocks);

  it('選択肢を持つselectの場合、クリックを中継せず isSelect:true と rect・options を JSON で返すこと', async () => {
    mockClickPreview.mockResolvedValue({
      ok: true,
      isSelect: true,
      value: 'a',
      rect: { x: 254, y: 101, width: 179, height: 23 },
      options: [
        { value: 'a', label: 'A', selected: true, disabled: false },
        { value: 'b', label: 'B', selected: false, disabled: true },
      ],
    });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 10, y: 20 }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.isSelect).toBe(true);
    expect(body.rect).toEqual({ x: 254, y: 101, width: 179, height: 23 });
    expect(body.options).toHaveLength(2);
    expect(body.options[1].disabled).toBe(true);
    expect(mockClickPreview).toHaveBeenCalledWith(42, 10, 20);
  });

  it('selectではない場合、クリックを中継し image/png でスクリーンショットを返すこと', async () => {
    mockClickPreview.mockResolvedValue({
      ok: true,
      isSelect: false,
      buffer: Buffer.from([5, 6, 7, 8]),
    });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 10, y: 20 }),
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes)).toEqual([5, 6, 7, 8]);
  });

  it('未起動時は 404 を返すこと', async () => {
    mockClickPreview.mockResolvedValue({ ok: false, reason: 'not_active' });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: 10, y: 20 }),
      }),
    );

    expect(res.status).toBe(404);
  });
});

describe('GET /tasks/:id/preview/runtime-config', () => {
  beforeEach(resetMocks);

  it('テーマが無い場合 hasTheme:false を返すこと', async () => {
    mockGetTaskThemeRuntimeConfigJson.mockResolvedValue({ themeId: null });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/runtime-config`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ hasTheme: false, runtimeConfigJson: null });
  });

  it('テーマの現在値を返すこと', async () => {
    mockGetTaskThemeRuntimeConfigJson.mockResolvedValue({
      themeId: 7,
      runtimeConfigJson: '{"start":"npm run dev","url":"http://localhost:{port}"}',
    });

    const res = await previewRoutes.handle(new Request(`${BASE}/42/preview/runtime-config`));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      hasTheme: true,
      runtimeConfigJson: '{"start":"npm run dev","url":"http://localhost:{port}"}',
    });
  });
});

describe('PUT /tasks/:id/preview/runtime-config', () => {
  beforeEach(resetMocks);

  it('有効な設定を保存すること', async () => {
    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/runtime-config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeConfigJson: '{"start":"npm run dev","url":"http://x"}' }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockSetTaskThemeRuntimeConfigJson).toHaveBeenCalledWith(
      42,
      '{"start":"npm run dev","url":"http://x"}',
    );
  });

  it('検証エラー時は 400 を返すこと', async () => {
    mockSetTaskThemeRuntimeConfigJson.mockResolvedValue({
      ok: false,
      error: 'invalid JSON: ...',
    });

    const res = await previewRoutes.handle(
      new Request(`${BASE}/42/preview/runtime-config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtimeConfigJson: 'not json' }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.success).toBe(false);
  });
});
