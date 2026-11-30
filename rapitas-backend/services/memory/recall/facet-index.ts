/**
 * facet-index
 *
 * Structural index of the knowledge base (task 1606): per entry, the theme,
 * task, files / directories, question kinds and gates it relates to, kept in a
 * separate bun:sqlite file (no Prisma schema change; delete the file to undo).
 * Used to narrow ラピ's recall BEFORE semantic / lexical ranking. Unindexed
 * rows always stay candidates so consolidated / old entries are never hidden.
 * NOT responsible for ranking (evidence-relevance.ts) or for the KB rows.
 */
import { Database } from 'bun:sqlite';
import { join, posix } from 'path';
import { mkdirSync, existsSync } from 'fs';
import { parsePlanDeclaration } from '../../workflow/plan-deviation/declaration-parser';
import { readQuestionMetadata } from '../../workflow/question-kind-resolver';
import {
  deriveFacets,
  gateOfCause,
  taskOfRow,
  type Facet,
  type FacetSourceRow,
  type TaskFacetContext,
} from './facet-derive';

export * from './facet-derive';

/** Read-only DB slice {@link indexPendingFacets} needs (prisma-compatible). */
export interface FacetReadDb {
  knowledgeEntry: { findMany(args: unknown): Promise<FacetSourceRow[]> };
  workflowFile: { findMany(args: unknown): Promise<{ taskId: number; content: string }[]> };
  workflowTransition: {
    findMany(args: unknown): Promise<{ taskId: number; cause: string; metadata: unknown }[]>;
  };
}

/**
 * Open (or create) the facet DB.
 *
 * @param path - DB file path (tests pass a temp dir). / DB ファイル
 * @returns Open database. / DB
 */
const FACET_PATH = join(__dirname, '../../../data/knowledge-facets.db');

export function openFacetDb(path = FACET_PATH): Database {
  const dir = posix.dirname(path.replace(/\\/g, '/'));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(path);
  db.run('PRAGMA journal_mode=WAL');
  db.run(
    'CREATE TABLE IF NOT EXISTS knowledge_facets (knowledge_entry_id INTEGER NOT NULL, facet_type TEXT NOT NULL, facet_value TEXT NOT NULL)',
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_facets_value ON knowledge_facets(facet_type, facet_value)',
  );
  db.run('CREATE INDEX IF NOT EXISTS idx_facets_entry ON knowledge_facets(knowledge_entry_id)');
  db.run(
    'CREATE TABLE IF NOT EXISTS knowledge_facet_state (knowledge_entry_id INTEGER PRIMARY KEY, indexed_at TEXT NOT NULL)',
  );
  return db;
}

let shared: Database | null = null;

/** 評価では稼働中の索引を読み取り専用で開く。索引がない環境では絞り込まない。 */
export function openReadOnlyFacetDb(path = FACET_PATH): Database | null {
  return existsSync(path) ? new Database(path, { readonly: true }) : null;
}

/**
 * Process-wide facet DB (opened lazily).
 *
 * @returns Shared database. / 共有DB
 */
export function getFacetDb(): Database {
  shared ??= openFacetDb();
  return shared;
}

/**
 * Replace one entry's facets and mark it indexed in one transaction, so a
 * concurrent or repeated run converges on the same rows (idempotent).
 *
 * @param db - Facet DB. / 索引DB
 * @param entryId - KB id. / 知識ID
 * @param facets - Its facets. / ファセット
 */
export function writeFacets(db: Database, entryId: number, facets: Facet[]): void {
  db.transaction(() => {
    db.run('DELETE FROM knowledge_facets WHERE knowledge_entry_id = ?', [entryId]);
    const ins = db.prepare(
      'INSERT INTO knowledge_facets (knowledge_entry_id, facet_type, facet_value) VALUES (?, ?, ?)',
    );
    for (const f of facets) ins.run(entryId, f.type, f.value);
    db.run(
      "INSERT OR REPLACE INTO knowledge_facet_state (knowledge_entry_id, indexed_at) VALUES (?, datetime('now'))",
      [entryId],
    );
  })();
}

/**
 * Ids that already have a facet-state row.
 *
 * @param db - Facet DB. / 索引DB
 * @returns Indexed ids. / 索引済みID
 */
export function indexedIdSet(db: Database): Set<number> {
  const rows = db.query('SELECT knowledge_entry_id AS id FROM knowledge_facet_state').all() as {
    id: number;
  }[];
  return new Set(rows.map((r) => r.id));
}

/** Resolve plan files, question kinds and gates for a set of tasks. */
async function loadTaskContexts(
  db: FacetReadDb,
  taskIds: number[],
): Promise<Map<number, TaskFacetContext>> {
  const out = new Map<number, TaskFacetContext>();
  if (taskIds.length === 0) return out;
  for (const id of taskIds) out.set(id, { files: [], questionKinds: [], gates: [] });
  const plans = await db.workflowFile.findMany({
    where: { taskId: { in: taskIds }, fileType: 'plan' },
    select: { taskId: true, content: true },
  });
  for (const p of plans) {
    out.get(p.taskId)?.files.push(...parsePlanDeclaration(p.content).declaration.files);
  }
  const transitions = await db.workflowTransition.findMany({
    where: { taskId: { in: taskIds } },
    select: { taskId: true, cause: true, metadata: true },
  });
  for (const t of transitions) {
    const ctx = out.get(t.taskId);
    if (!ctx) continue;
    const gate = gateOfCause(t.cause);
    if (gate && !ctx.gates.includes(gate)) ctx.gates.push(gate);
    const kind = readQuestionMetadata(t.metadata).kind;
    if (
      t.cause.includes('question') &&
      typeof kind === 'string' &&
      !ctx.questionKinds.includes(kind)
    ) {
      ctx.questionKinds.push(kind);
    }
  }
  return out;
}

/**
 * Index KB rows that have no facet-state row yet, in id order.
 *
 * @param opts - db (read-only), store (facet DB), allIds (eligible KB ids), limit (max rows). / 対象と上限
 * @returns Number of rows indexed. / 索引した件数
 */
export async function indexPendingFacets(opts: {
  db: FacetReadDb;
  store: Database;
  allIds: number[];
  limit: number;
}): Promise<number> {
  const done = indexedIdSet(opts.store);
  const pending = [...opts.allIds]
    .filter((id) => !done.has(id))
    .sort((a, b) => a - b)
    .slice(0, opts.limit);
  if (pending.length === 0) return 0;
  const rows = await opts.db.knowledgeEntry.findMany({
    where: { id: { in: pending } },
    select: {
      id: true,
      sourceType: true,
      sourceId: true,
      themeId: true,
      taskId: true,
      tags: true,
      sourceRef: true,
    },
  });
  const taskIds = [...new Set(rows.map(taskOfRow).filter((t): t is number => t != null))];
  const ctx = await loadTaskContexts(opts.db, taskIds);
  for (const r of rows) {
    const t = taskOfRow(r);
    writeFacets(opts.store, r.id, deriveFacets(r, t != null ? ctx.get(t) : undefined));
  }
  return rows.length;
}

/** Result of {@link resolveCandidates}. */
export interface CandidateResolution {
  /** null = do not narrow (nothing matched). */
  candidateIds: Set<number> | null;
  /** entryId → number of distinct facet TYPES that matched. */
  matchedTypes: Map<number, number>;
}

/**
 * Candidate set = rows matching any query facet ∪ rows not indexed yet.
 * When nothing matches, narrowing is skipped (null) so recall never empties.
 *
 * @param store - Facet DB. / 索引DB
 * @param query - Facets of the decision target. / 判断対象のファセット
 * @param allIds - Every eligible KB id. / 対象の全ID
 * @returns Candidate ids (or null) and per-entry matched facet types. / 候補と一致数
 */
export function resolveCandidates(
  store: Database,
  query: Facet[],
  allIds: number[],
): CandidateResolution {
  // NOTE: the facet DB can hold ids that have since been rejected or cut by
  // asOf; only currently eligible ids may become candidates (R3).
  const eligible = new Set(allIds);
  const types = new Map<number, Set<string>>();
  const stmt = store.query(
    'SELECT knowledge_entry_id AS id FROM knowledge_facets WHERE facet_type = ? AND facet_value = ?',
  );
  for (const f of query) {
    for (const r of stmt.all(f.type, f.value) as { id: number }[]) {
      if (!eligible.has(r.id)) continue;
      const s = types.get(r.id) ?? new Set<string>();
      s.add(f.type);
      types.set(r.id, s);
    }
  }
  const matchedTypes = new Map([...types].map(([id, s]) => [id, s.size]));
  if (matchedTypes.size === 0) return { candidateIds: null, matchedTypes };
  const done = indexedIdSet(store);
  const candidateIds = new Set<number>(matchedTypes.keys());
  for (const id of allIds) if (!done.has(id)) candidateIds.add(id);
  return { candidateIds, matchedTypes };
}
