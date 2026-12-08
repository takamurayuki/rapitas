/**
 * sqlite-schema-skew
 *
 * Compares the branch's SQLite init SQL with the SQL of the shared Prisma Client
 * and adds the columns develop introduced after the branch point. Pure: reading
 * the client and base SQL is the caller's job (sqlite-client-sql). Not
 * responsible for tables, indexes or constraints that are missing.
 */

/** Fixed prefix so an agent can tell version skew from a failure of its own diff. */
export const SKEW_PREFIX = '[sqlite-schema-skew]';

/** SQL read from the client or the base commit, or the reason it could not be. */
export type SqlRead = { ok: true; sql: string } | { ok: false; reason: string };

/** Composed SQL plus the lines to print about the skew. */
export interface SkewResult {
  sql: string;
  lines: string[];
}

type Tables = Map<string, Map<string, string>>;

const TABLE_BLOCK = /CREATE TABLE "([^"]+)" \(\n([\s\S]*?)\n\);/g;
const TABLE_CONSTRAINT = /^\s*(CONSTRAINT|PRIMARY KEY|UNIQUE|FOREIGN KEY|CHECK)\b/;
const COLUMN_LINE = /^\s*"([^"]+)"\s/;

const toLf = (sql: string): string => sql.replace(/\r\n/g, '\n');

/**
 * Read the SQL out of the generated `sqlite-init-sql.ts` source.
 *
 * @param source - Module source text / モジュールのソース
 * @returns The runtime string value, or null when the shape differs / SQL（形が違えば null）
 */
export function extractInitSql(source: string): string | null {
  const match = /String\.raw`([\s\S]*?)(?<!\\)`/.exec(toLf(source));
  return match ? match[1] : null;
}

// Relies on Prisma's output shape: one column definition per line.
function parseTables(sql: string): Tables {
  const tables: Tables = new Map();
  for (const [, name, body] of toLf(sql).matchAll(TABLE_BLOCK)) {
    const columns = new Map<string, string>();
    for (const line of body.split('\n')) {
      const column = COLUMN_LINE.exec(line);
      if (column) columns.set(column[1], line.replace(/,\s*$/, ''));
    }
    tables.set(name, columns);
  }
  return tables;
}

function insertColumns(sql: string, additions: Map<string, string[]>): string {
  return toLf(sql).replace(TABLE_BLOCK, (block: string, name: string, body: string) => {
    const added = additions.get(name);
    if (!added) return block;
    const lines = body.split('\n');
    const constraintAt = lines.findIndex((line) => TABLE_CONSTRAINT.test(line));
    if (constraintAt >= 0) {
      lines.splice(constraintAt, 0, ...added.map((line) => `${line},`));
    } else {
      lines[lines.length - 1] += ',';
      lines.push(added.join(',\n'));
    }
    return `CREATE TABLE "${name}" (\n${lines.join('\n')}\n);`;
  });
}

function clientLacks(branch: Tables, client: Tables): string[] {
  const names: string[] = [];
  for (const [table, columns] of branch) {
    const known = client.get(table);
    if (!known) continue;
    for (const column of columns.keys()) {
      if (!known.has(column)) names.push(`${table}.${column}`);
    }
  }
  return names;
}

/**
 * Decide what to add to the branch's init SQL and what to say about it.
 *
 * Only columns (and tables, for reporting) absent from BOTH the branch and its
 * base commit count: anything the base had was removed or renamed by the branch
 * itself and must stay removed.
 *
 * @param branchSql - Init SQL of the branch / ブランチの初期化 SQL
 * @param readClient - SQL matching the shared client / 共有クライアント側の SQL
 * @param readBase - Init SQL at the branch point; only called when needed / 基点の SQL
 * @returns SQL (identical to the input when nothing is added) and output lines / 合成後の SQL と出力行
 */
export function resolveSkew(
  branchSql: string,
  readClient: () => SqlRead,
  readBase: () => SqlRead,
): SkewResult {
  const unchecked = (reason: string): SkewResult => ({
    sql: branchSql,
    lines: [`${SKEW_PREFIX} 版のずれを確認できません。理由: ${reason}`],
  });

  const clientRead = readClient();
  if (!clientRead.ok) return unchecked(clientRead.reason);
  const client = parseTables(clientRead.sql);
  const branch = parseTables(branchSql);
  if (client.size === 0) return unchecked('クライアント側の SQL に表が無い');
  if (branch.size === 0) return unchecked('ブランチの初期化 SQL に表が無い');

  const lines: string[] = [];
  const unknownToClient = clientLacks(branch, client);
  if (unknownToClient.length > 0) {
    lines.push(
      `${SKEW_PREFIX} 版のずれ: 共有クライアントに無い列 ${unknownToClient.join(', ')} （Prisma 経由の読み書きは失敗しうる）`,
    );
  }

  const missingTables = [...client.keys()].filter((table) => !branch.has(table));
  const missingColumns: { table: string; column: string; line: string }[] = [];
  for (const [table, columns] of client) {
    const own = branch.get(table);
    if (!own) continue;
    for (const [column, line] of columns) {
      if (!own.has(column)) missingColumns.push({ table, column, line });
    }
  }
  if (missingTables.length === 0 && missingColumns.length === 0) return { sql: branchSql, lines };

  const baseRead = readBase();
  const base = baseRead.ok ? parseTables(baseRead.sql) : null;
  if (!base || base.size === 0) {
    const reason = baseRead.ok ? '基点の SQL に表が無い' : baseRead.reason;
    const targets = [
      ...missingColumns.map(({ table, column }) => `${table}.${column}`),
      ...missingTables.map((table) => `表 ${table}`),
    ];
    lines.push(
      `${SKEW_PREFIX} 版のずれを補えません: ${targets.join(', ')} 理由: 基点の初期化 SQL を読めない (${reason})`,
    );
    return { sql: branchSql, lines };
  }

  const newTables = missingTables.filter((table) => !base.has(table));
  if (newTables.length > 0) {
    lines.push(
      `${SKEW_PREFIX} 版のずれを補えません: ${newTables.map((t) => `表 ${t}`).join(', ')} 理由: 表の追加は対象外`,
    );
  }

  const fills = missingColumns.filter(({ table, column }) => !base.get(table)?.has(column));
  if (fills.length === 0) return { sql: branchSql, lines };
  const additions = new Map<string, string[]>();
  for (const { table, line } of fills) {
    additions.set(table, [...(additions.get(table) ?? []), line]);
  }
  lines.push(
    `${SKEW_PREFIX} 版のずれを補いました: ${fills.map((f) => `${f.table}.${f.column}`).join(', ')} （タスクの差分が原因ではありません）`,
  );
  return { sql: insertColumns(branchSql, additions), lines };
}
