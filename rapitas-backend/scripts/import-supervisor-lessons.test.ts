import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendLessonRequest } from './import-supervisor-lessons';

test('UTF-8 の教訓を共通の取込 API に送る', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-supervisor-'));
  try {
    const path = join(dir, 'lessons.json');
    const lesson = {
      slug: 'lesson',
      title: '運用の教訓',
      content: '判断の根拠を示す',
      date: '2026-11-28',
    };
    writeFileSync(path, JSON.stringify([lesson]), 'utf8');
    const request = (async (url, init) => {
      expect(String(url)).toBe('http://127.0.0.1:3001/knowledge/supervisor-lessons');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('x-rapitas-source')).toBe('supervisor');
      expect(JSON.parse(String(init?.body))).toEqual({ lessons: [lesson] });
      return Response.json({ results: [{ status: 'created' }] });
    }) as typeof fetch;
    expect((await sendLessonRequest([path], request)).status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('取消には取消 API を使い、HTTP の失敗を終了コードへ返す', async () => {
  const request = (async (url, init) => {
    expect(String(url)).toBe('http://127.0.0.1:3001/knowledge/supervisor-lessons/lesson/revoke');
    expect(init?.method).toBe('POST');
    return Response.json({ error: 'lesson not found' }, { status: 404 });
  }) as typeof fetch;
  expect(await sendLessonRequest(['--revoke', 'lesson'], request)).toEqual({
    status: 1,
    body: { error: 'lesson not found' },
  });
});
