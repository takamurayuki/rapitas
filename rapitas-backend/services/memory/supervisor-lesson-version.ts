/** キュー投入時と保存時に照合する監督の教訓の版。 */
export interface LessonVersion {
  entryVersion: number;
  contentHash: string;
}

export const SUPERVISOR_LESSON_SOURCE = 'supervisor_lesson';

/** 取消後や別の版への更新後に、旧処理の結果を書き込ませない。 */
export function activeLessonVersion(id: number, version: LessonVersion) {
  return {
    id,
    sourceType: SUPERVISOR_LESSON_SOURCE,
    entryVersion: version.entryVersion,
    contentHash: version.contentHash,
    validationStatus: { not: 'rejected' },
  };
}

/** 版を持たない旧ジョブも、取り消した教訓は処理しない。 */
export function isCurrentLesson(
  row: LessonVersion & { validationStatus: string },
  expected?: LessonVersion,
): boolean {
  return (
    row.validationStatus !== 'rejected' &&
    (!expected ||
      (row.entryVersion === expected.entryVersion && row.contentHash === expected.contentHash))
  );
}
