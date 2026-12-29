#!/usr/bin/env bun
/**
 * import-supervisor-lessons.ts
 *
 * CLI for the supervisor's operating lessons (task 1606, operator decision
 * D1-2): imports a JSON file of lessons into KnowledgeEntry, or revokes one.
 * バックエンドの教訓 API を使う。接続先は RAPITAS_API_URL で指定できる（ループバックのみ）。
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

const MAX_LESSONS = 500;
const MAX_TITLE_CHARS = 500;
const MAX_CONTENT_CHARS = 100_000;
// C0 controls except tab / LF / CR, plus DEL — none belong in lesson text.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function textField(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max)
    throw new Error(`lesson ${name} must be a non-empty string of at most ${max} chars`);
  if (CONTROL_CHARS.test(value)) throw new Error(`lesson ${name} contains a control character`);
  return value;
}

/**
 * Rebuild raw lessons as fresh `{ slug, title, content, date }` objects, so unchecked file
 * content is never forwarded as-is (CodeQL js/file-access-to-http).
 *
 * @param raw - Parsed lessons / 読み込んだ教訓
 * @returns Validated lessons holding only the four known keys / 検証済みの教訓
 * @throws {Error} When empty, too many, or any lesson is malformed / 空・過多・不正な要素
 */
export function validateLessons(raw: unknown[]): SupervisorLesson[] {
  if (raw.length === 0 || raw.length > MAX_LESSONS)
    throw new Error(`lessons must hold 1 to ${MAX_LESSONS} entries`);
  return raw.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new Error('each lesson must be an object');
    const o = item as Record<string, unknown>;
    const slug = textField(o.slug, 'slug', 80);
    const date = textField(o.date, 'date', 10);
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new Error('lesson slug must match [a-z0-9-]{1,80}');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('lesson date must be YYYY-MM-DD');
    return {
      slug,
      title: textField(o.title, 'title', MAX_TITLE_CHARS),
      content: textField(o.content, 'content', MAX_CONTENT_CHARS),
      date,
    };
  });
}

/** One validated supervisor lesson. */
export interface SupervisorLesson {
  slug: string;
  title: string;
  content: string;
  date: string;
}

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

// `URL.hostname` keeps the brackets on IPv6 literals, hence `[::1]`.
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * UTF-8 の教訓を取込または取消の API に送信する。
 *
 * @param args - CLI arguments / CLI の引数
 * @param request - fetch implementation / 送信に使う fetch
 * @param base - API base URL, loopback only / 接続先（ループバックのみ）
 * @param token - API token / API トークン
 * @returns Exit status and response body / 終了コードと応答
 * @throws {Error} When the lessons are invalid or the host is not loopback / 不正な教訓・外部の送信先
 */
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
    body = JSON.stringify({ lessons: validateLessons(readLessonsFile(file)) });
  }
  const url = new URL(path, base);
  // The lessons and the API token must not leave this machine, whatever RAPITAS_API_URL says.
  // Only the hostname goes into the message: a full URL may carry credentials.
  if (!LOOPBACK_HOSTNAMES.has(url.hostname))
    throw new Error(`refusing to send to a non-loopback host: ${url.hostname}`);
  const response = await request(url, {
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
