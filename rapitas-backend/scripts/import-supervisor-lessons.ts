#!/usr/bin/env bun
/**
 * import-supervisor-lessons.ts
 *
 * CLI for the supervisor's operating lessons (task 1606, operator decision
 * D1-2): imports a JSON file of lessons into KnowledgeEntry, or revokes one.
 * Calls the same service as `POST /knowledge/supervisor-lessons`.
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
 * With dev.js the live DB is SQLite — run with its URL, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/import-supervisor-lessons.ts lessons.json
 */
import { readFileSync } from 'fs';
import {
  importSupervisorLessons,
  revokeSupervisorLesson,
} from '../services/memory/supervisor-lessons';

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

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const revokeAt = args.indexOf('--revoke');
  if (revokeAt >= 0) {
    const slug = args[revokeAt + 1];
    if (!slug) {
      console.error('usage: --revoke <slug>');
      return 2;
    }
    const r = await revokeSupervisorLesson(slug);
    console.log(JSON.stringify(r));
    return r.revoked ? 0 : 1;
  }
  const file = args[0];
  if (!file) {
    console.error(
      'usage: bun scripts/import-supervisor-lessons.ts <lessons.json> | --revoke <slug>',
    );
    return 2;
  }
  const result = await importSupervisorLessons(readLessonsFile(file));
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[import-supervisor-lessons] failed:', err);
      process.exit(1);
    });
}
