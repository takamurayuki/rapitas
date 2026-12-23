/**
 * goal-study-config
 *
 * The result kinds (with pass line and maximum) and fields a person defines for
 * one goal: validation, save and read. Items are referenced by server-issued ids
 * so a rename keeps past results. Not responsible for results or aggregation.
 */
import { randomUUID } from 'crypto';
import { NotFoundError, ValidationError } from '../../middleware/error-handler';
import { inheritWorkspace } from '../tenancy/parent-workspace';

/** Longest kind or field name accepted, counted in code points. */
export const STUDY_NAME_MAX = 50;

/** Largest value an Int column holds. */
export const STUDY_INT_MAX = 2147483647;

export interface StudyKind {
  id: string;
  name: string;
  passingScore: number;
  maxScore: number;
}

export interface StudyField {
  id: string;
  name: string;
}

export interface StudyConfig {
  kinds: StudyKind[];
  fields: StudyField[];
}

interface ConfigRow {
  kindsJson: string;
  fieldsJson: string;
}

/** The slice of Prisma the config rules use, so tests need no database. */
export interface StudyConfigDb {
  project: {
    findUnique(args: {
      where: { id: number };
    }): Promise<{ id: number; workspaceId?: number | null } | null>;
  };
  goalStudyConfig: {
    findUnique(args: { where: { projectId: number } }): Promise<ConfigRow | null>;
    upsert(args: {
      where: { projectId: number };
      create: ConfigRow & { projectId: number; workspaceId?: number };
      update: ConfigRow;
    }): Promise<ConfigRow>;
  };
}

/** True for a plain JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for an integer between `min` and the largest storable value. */
export function isStudyInt(value: unknown, min: number): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= STUDY_INT_MAX
  );
}

/**
 * Parse a stored JSON list.
 *
 * NOTE: A corrupt value throws instead of reading as empty: an empty config
 * would make the next save issue new ids and orphan every past result.
 *
 * @param json - Stored column value / 保存値
 * @returns The list / 一覧
 * @throws {Error} When the value is not a JSON list / 一覧として読めない場合
 */
export function parseStoredList<T>(json: string): T[] {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) throw new Error('Stored study data is not a list');
  return value as T[];
}

/**
 * The goal, or a 404.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @returns The goal row / ゴール
 * @throws {NotFoundError} When the goal does not exist / ゴールが無い場合
 */
export async function requireGoal(db: Pick<StudyConfigDb, 'project'>, projectId: number) {
  const project = await db.project.findUnique({ where: { id: projectId } });
  if (!project) throw new NotFoundError('ゴールが見つかりません');
  return project;
}

/**
 * The stored config, or empty lists when the goal has none yet.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @returns Kinds and fields in display order / 種類と分野
 */
export async function loadStoredConfig(
  db: Pick<StudyConfigDb, 'goalStudyConfig'>,
  projectId: number,
): Promise<StudyConfig> {
  const row = await db.goalStudyConfig.findUnique({ where: { projectId } });
  if (!row) return { kinds: [], fields: [] };
  return {
    kinds: parseStoredList<StudyKind>(row.kindsJson),
    fields: parseStoredList<StudyField>(row.fieldsJson),
  };
}

/**
 * A goal's config for the API.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @returns The config with its goal id / 設定
 * @throws {NotFoundError} When the goal does not exist / ゴールが無い場合
 */
export async function readStudyConfig(db: StudyConfigDb, projectId: number) {
  await requireGoal(db, projectId);
  return { projectId, ...(await loadStoredConfig(db, projectId)) };
}

/**
 * Check one list: names unique after width folding, ids kept or newly issued.
 */
function checkItems(
  raw: unknown,
  current: { id: string }[],
): { id: string; name: string; source: Record<string, unknown> }[] {
  if (!Array.isArray(raw)) throw new ValidationError('種類と分野は一覧で指定してください');
  const knownIds = new Set(current.map((item) => item.id));
  const usedIds = new Set<string>();
  const usedNames = new Set<string>();
  return raw.map((item: unknown) => {
    if (!isRecord(item) || typeof item.name !== 'string') {
      throw new ValidationError('名前を指定してください');
    }
    const name = item.name.trim();
    if (name === '' || Array.from(name).length > STUDY_NAME_MAX) {
      throw new ValidationError(`名前は1〜${STUDY_NAME_MAX}文字で入力してください`);
    }
    const key = name.normalize('NFKC').trim();
    if (usedNames.has(key)) throw new ValidationError('同じ名前が重複しています');
    usedNames.add(key);
    let id: string;
    if (item.id === undefined || item.id === null) {
      id = randomUUID();
    } else {
      // An id dropped by an earlier save must not come back from a stale screen.
      if (typeof item.id !== 'string' || !knownIds.has(item.id) || usedIds.has(item.id)) {
        throw new ValidationError('現在の設定に無い項目です。読み込み直してください');
      }
      id = item.id;
    }
    usedIds.add(id);
    return { id, name, source: item };
  });
}

/**
 * Replace a goal's kinds and fields.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @param body - Raw request body / リクエスト本文
 * @returns The stored config / 保存後の設定
 * @throws {NotFoundError} When the goal does not exist / ゴールが無い場合
 * @throws {ValidationError} When any item is invalid; nothing is stored / 不正な項目がある場合
 */
export async function saveStudyConfig(db: StudyConfigDb, projectId: number, body: unknown) {
  const project = await requireGoal(db, projectId);
  if (!isRecord(body)) throw new ValidationError('種類と分野を指定してください');
  const current = await loadStoredConfig(db, projectId);
  const kinds: StudyKind[] = checkItems(body.kinds, current.kinds).map(({ id, name, source }) => {
    const { passingScore, maxScore } = source;
    if (!isStudyInt(maxScore, 1)) throw new ValidationError('満点は1以上の整数で指定してください');
    if (!isStudyInt(passingScore, 0) || passingScore > maxScore) {
      throw new ValidationError('合格ラインは0以上、満点以下の整数で指定してください');
    }
    return { id, name, passingScore, maxScore };
  });
  const fields: StudyField[] = checkItems(body.fields, current.fields).map(({ id, name }) => ({
    id,
    name,
  }));
  const data = { kindsJson: JSON.stringify(kinds), fieldsJson: JSON.stringify(fields) };
  await db.goalStudyConfig.upsert({
    where: { projectId },
    create: { projectId, ...inheritWorkspace(project), ...data },
    update: data,
  });
  return { projectId, kinds, fields };
}
