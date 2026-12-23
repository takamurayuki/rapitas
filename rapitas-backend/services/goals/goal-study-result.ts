/**
 * goal-study-result
 *
 * Records one solved attempt (kind, score, mistakes per field, day) on a
 * person's task that belongs to a goal. Every value is a typed item; nothing is
 * read out of free text. Not responsible for aggregation.
 */
import { NotFoundError, ValidationError } from '../../middleware/error-handler';
import { inheritWorkspace } from '../tenancy/parent-workspace';
import {
  isRecord,
  isStudyInt,
  loadStoredConfig,
  requireGoal,
  type StudyConfigDb,
  type StudyField,
} from './goal-study-config';
import { isHumanTask } from './goal-task-notice';

export interface StudyMistake {
  fieldId: string;
  count: number;
}

interface ResultData {
  workspaceId?: number;
  projectId: number;
  taskId: number;
  kindId: string;
  score: number;
  mistakesJson: string;
  solvedOn: string;
}

/** The slice of Prisma saving a result uses. */
export interface StudyResultDb extends StudyConfigDb {
  task: {
    findUnique(args: {
      where: { id: number };
      select: {
        projectId: true;
        agentExecutable: true;
        theme: { select: { isDevelopment: true; workingDirectory: true } };
      };
    }): Promise<{
      projectId: number | null;
      agentExecutable: boolean;
      theme: { isDevelopment: boolean; workingDirectory: string | null } | null;
    } | null>;
  };
  goalStudyResult: {
    create(args: { data: ResultData }): Promise<{ id: number }>;
  };
}

/** Offset of Asia/Tokyo from UTC; Japan has no daylight saving time. */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** True for a real calendar day, YYYY-MM-DD, not after today in Japan. */
function isSolvedOn(value: unknown, now: Date): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  // The round trip rejects days such as 02-30 that Date would roll over.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return false;
  return value <= new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** One count per configured field; a missing or blank count is 0. */
function checkMistakes(raw: unknown, fields: StudyField[]): StudyMistake[] {
  const list = raw === undefined || raw === null ? [] : raw;
  if (!Array.isArray(list)) throw new ValidationError('間違えた数は一覧で指定してください');
  const counts = new Map<string, number>();
  for (const item of list as unknown[]) {
    if (!isRecord(item) || !fields.some((f) => f.id === item.fieldId)) {
      throw new ValidationError('一覧に無い分野です');
    }
    const fieldId = item.fieldId as string;
    if (counts.has(fieldId)) throw new ValidationError('同じ分野が重複しています');
    const count =
      item.count === undefined || item.count === null || item.count === '' ? 0 : item.count;
    if (!isStudyInt(count, 0)) throw new ValidationError('間違えた数は0以上の整数にしてください');
    counts.set(fieldId, count);
  }
  return fields.map((f) => ({ fieldId: f.id, count: counts.get(f.id) ?? 0 }));
}

/**
 * Save one attempt. Nothing is stored unless every check passes.
 *
 * @param db - Prisma slice / DB
 * @param taskId - The person's task / タスクID
 * @param body - Raw request body / リクエスト本文
 * @param now - Current time / 現在時刻
 * @returns The stored result / 保存した結果
 * @throws {NotFoundError} When the task or goal does not exist / タスクやゴールが無い場合
 * @throws {ValidationError} When the task or a value is not accepted / 受け付けない場合
 */
export async function saveStudyResult(db: StudyResultDb, taskId: number, body: unknown, now: Date) {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: {
      projectId: true,
      agentExecutable: true,
      theme: { select: { isDevelopment: true, workingDirectory: true } },
    },
  });
  if (!task) throw new NotFoundError('タスクが見つかりません');
  const { projectId } = task;
  if (projectId === null) throw new ValidationError('ゴールにつながらないタスクです');
  if (!isHumanTask(task)) throw new ValidationError('結果を残せるのは自分で進めるタスクだけです');

  const project = await requireGoal(db, projectId);
  const config = await loadStoredConfig(db, projectId);
  if (!isRecord(body)) throw new ValidationError('結果の項目を指定してください');
  const kind = config.kinds.find((k) => k.id === body.kindId);
  if (!kind) throw new ValidationError('一覧に無い種類です');
  const { score, solvedOn } = body;
  if (!isStudyInt(score, 0) || score > kind.maxScore) {
    throw new ValidationError(`点数は0〜${kind.maxScore}の整数で入力してください`);
  }
  if (!isSolvedOn(solvedOn, now)) {
    throw new ValidationError('解いた日は今日までの実在する日を YYYY-MM-DD で指定してください');
  }
  const mistakes = checkMistakes(body.mistakes, config.fields);

  const row = await db.goalStudyResult.create({
    data: {
      ...inheritWorkspace(project),
      projectId,
      taskId,
      kindId: kind.id,
      score,
      mistakesJson: JSON.stringify(mistakes),
      solvedOn,
    },
  });
  return { id: row.id, projectId, taskId, kindId: kind.id, score, mistakes, solvedOn };
}
