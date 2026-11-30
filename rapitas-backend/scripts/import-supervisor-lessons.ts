#!/usr/bin/env bun
/**
 * import-supervisor-lessons.ts
 *
 * CLI for the supervisor's operating lessons (task 1606, operator decision
 * D1-2): imports a JSON file of lessons into KnowledgeEntry, or revokes one.
 * バックエンドの教訓 API を使う。接続先は RAPITAS_API_URL で指定できる。
 *
 * Usage:
 *   bun scripts/import-supervisor-lessons.ts <lessons.json>
 *   bun scripts/import-supervisor-lessons.ts --revoke <slug>
 *
 * The file is either an array or `{ "lessons": [...] }` of
 * `{ slug, title, content, date: "YYYY-MM-DD" }`. Write it as UTF-8.
 *
 * NOTE: the validate / embed / contradiction jobs are rows in MemoryTaskQueue,
 * processed by the running backend. The backend's lexical index refreshes on
 * its TTL, so a new lesson is lexically searchable a few minutes later.
 */
import { readFileSync } from 'fs';

/**
 * Read lessons from a JSON file (array or `{ lessons }`).
 *
 * @param path - File path. / ファイル
 * @returns Raw lessons. / 教訓
 * @throws {Error} When the file is not a lessons JSON. / 形式違い
 */
export function readLessonsFile(path: string): unknown[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  const lessons = (parsed as { lessons?: unknown } | null)?.lessons;
  if (Array.isArray(lessons)) return lessons;
  throw new Error('expected an array or { "lessons": [...] }');
}

/** UTF-8 の教訓を取込または取消の API に送信する。 */
export async function sendLessonRequest(
  args: string[],
  request: typeof fetch = fetch,
  base = process.env.RAPITAS_API_URL ?? 'http://127.0.0.1:3001',
  token = process.env.RAPITAS_API_TOKEN,
): Promise<{ status: number; body?: unknown }> {
  const revokeAt = args.indexOf('--revoke');
  let path = '/knowledge/supervisor-lessons';
  let body: string | undefined;
  if (revokeAt >= 0) {
    const slug = args[revokeAt + 1];
    if (!slug || !/^[a-z0-9-]{1,80}$/.test(slug)) return { status: 2 };
    path += `/${encodeURIComponent(slug)}/revoke`;
  } else {
    const file = args[0];
    if (!file) return { status: 2 };
    body = JSON.stringify({ lessons: readLessonsFile(file) });
  }
  const response = await request(new URL(path, base), {
    method: 'POST',
    headers: {
      'X-Rapitas-Source': 'supervisor',
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
    redirect: 'error',
  });
  const result = await response.json();
  return { status: response.ok ? 0 : 1, body: result };
}

if (import.meta.main) {
  sendLessonRequest(process.argv.slice(2))
    .then(({ status, body }) => {
      if (status === 2) {
        console.error(
          '使い方: bun scripts/import-supervisor-lessons.ts <lessons.json> | --revoke <slug>',
        );
      } else {
        console.log(JSON.stringify(body, null, 2));
      }
      process.exit(status);
    })
    .catch((err) => {
      console.error('[import-supervisor-lessons] failed:', err);
      process.exit(1);
    });
}
