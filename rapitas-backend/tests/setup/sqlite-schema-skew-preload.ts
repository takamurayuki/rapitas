/**
 * sqlite-schema-skew-preload
 *
 * Entry point for `bun test` (bunfig.toml) and probe subprocesses: registers the
 * skew plugin for this checkout. Must load after tests/setup.ts so the SQL cache
 * lands in the test scratch folder.
 */
import { join } from 'node:path';
import { registerSqliteSchemaSkew } from './sqlite-schema-skew-plugin';

registerSqliteSchemaSkew({ backendDir: join(import.meta.dir, '..', '..') });
