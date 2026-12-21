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

const okLesson = { slug: 'lesson', title: 't', content: 'c', date: '2026-11-28' };
const withFile = async (data: string, run: (path: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-supervisor-'));
  try {
    const path = join(dir, 'lessons.json');
    writeFileSync(path, data, 'utf8');
    await run(path);
  } finally {
    rmSync(dir, { recursive: true });
  }
};
let sendCalls = 0;
const neverSend = (async () => {
  sendCalls += 1;
  throw new Error('must not be sent');
}) as unknown as typeof fetch;
const expectRefused = async (path: string) => {
  sendCalls = 0;
  await expect(sendLessonRequest([path], neverSend)).rejects.toThrow(/lesson|lessons|expected/);
  expect(sendCalls).toBe(0);
};

test('does not send empty or non-array lessons', async () => {
  for (const data of ['[]', '{"lessons":[]}', '"str"', '{"lessons":5}', 'null']) {
    await withFile(data, async (path) => {
      await expectRefused(path);
    });
  }
});

test('main sends only validated lessons and drops unknown keys', async () => {
  let sent: unknown;
  const request = (async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({});
  }) as typeof fetch;
  await withFile(JSON.stringify([{ ...okLesson, evil: 'x' }]), async (path) => {
    expect((await sendLessonRequest([path], request)).status).toBe(0);
  });
  expect(sent).toEqual({ lessons: [okLesson] });
});

test('rejects malformed, oversized and control-character lessons without sending', async () => {
  const bad = [
    [{ ...okLesson, slug: 'Bad Slug' }],
    [{ ...okLesson, title: 5 }],
    [{ ...okLesson, date: '2026/11/28' }],
    [{ ...okLesson, content: 'a\u0000b' }],
    [{ ...okLesson, content: 'a'.repeat(100_001) }],
    ['not-an-object'],
    Array.from({ length: 501 }, () => okLesson),
  ];
  for (const lessons of bad) {
    await withFile(JSON.stringify(lessons), async (path) => {
      await expectRefused(path);
    });
  }
});

test('keeps tabs and newlines in lesson content', async () => {
  let sent: { lessons: Array<{ content: string }> } | undefined;
  const request = (async (_u, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({});
  }) as typeof fetch;
  await withFile(JSON.stringify([{ ...okLesson, content: 'a\n\tb' }]), async (path) => {
    await sendLessonRequest([path], request);
  });
  expect(sent?.lessons[0].content).toBe('a\n\tb');
});

test('the bun run entry sends only validated lessons to the API', async () => {
  const bodies: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push(await req.json());
      return Response.json({ ok: true });
    },
  });
  const run = async (data: string) => {
    let code = -1;
    await withFile(data, async (path) => {
      const proc = Bun.spawn(['bun', join(import.meta.dir, 'import-supervisor-lessons.ts'), path], {
        env: { ...process.env, RAPITAS_API_URL: `http://127.0.0.1:${server.port}` },
        stdout: 'ignore',
        stderr: 'ignore',
      });
      code = await proc.exited;
    });
    return code;
  };
  try {
    expect(await run(JSON.stringify([{ ...okLesson, evil: 1 }]))).toBe(0);
    expect(bodies).toEqual([{ lessons: [okLesson] }]);
    expect(await run(JSON.stringify([{ ...okLesson, content: 'a\u0000b' }]))).toBe(1);
    expect(bodies).toHaveLength(1);
  } finally {
    await server.stop(true);
  }
});
