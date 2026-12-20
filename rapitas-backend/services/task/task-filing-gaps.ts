/**
 * task-filing-gaps
 *
 * What a newly filed task is still missing, and how the filer fills it in
 * (task 2119). Pure; it looks only at whether items exist. Not responsible for
 * deciding who is told (the route does) or for refusing or pausing a task.
 */
import { parseSpecArray } from '../intake/spec-quality-checker';
import { missingRequiredSpec, type RequiredSpecInput } from './task-spec-requirements';

/** The stored task columns this reads. */
export interface FilingReportInput extends RequiredSpecInput {
  id: number;
  constraints: unknown;
}

/** A missing item, named as the PATCH field that fills it. */
export interface FilingGap {
  field: 'goals' | 'constraints' | 'acceptanceCriteria';
  howToFix: string;
}

/** What POST /tasks adds to its response. */
export interface FilingReport {
  filingGaps: FilingGap[];
  filingNotes: string[];
}

/**
 * The missing items of a filed task, plus the reminders that cannot be
 * judged from its columns (dependencies, human decisions, the filing task).
 *
 * @param task - The created task / 作成されたタスク
 * @returns Gaps in the order goals, constraints, criteria; and the notes / 抜けと案内
 */
export function buildFilingReport(task: FilingReportInput): FilingReport {
  const { id } = task;
  const required = missingRequiredSpec(task);
  const filingGaps: FilingGap[] = [];
  if (required.includes('goals')) {
    filingGaps.push({
      field: 'goals',
      howToFix: `PATCH /tasks/${id} の goals に、終わったときに何がどうなっているかを文字列の配列で登録してください。`,
    });
  }
  if (parseSpecArray(task.constraints).length === 0) {
    filingGaps.push({
      field: 'constraints',
      howToFix: `PATCH /tasks/${id} の constraints に、守るべきことを文字列の配列で登録してください。`,
    });
  }
  if (required.includes('completionCriteria')) {
    filingGaps.push({
      field: 'acceptanceCriteria',
      howToFix: `PATCH /tasks/${id} の acceptanceCriteria に、完了を確かめる条件を文字列の配列で登録してください（本人が確かめることは userAcceptanceChecks）。`,
    });
  }
  return {
    filingGaps,
    filingNotes: [
      `ほかのタスクの後に始めるものは PUT /tasks/${id}/dependencies に {"dependsOn":[先に終えるタスクのID]} で登録してください。`,
      `人の判断・契約・費用が要るものは PATCH /tasks/${id} の autoRunExcluded を true にしてください。`,
      `元のタスクの番号は POST /tasks の本文の originTaskId で指定し、この起票の分は PATCH /tasks/${id} に {"originTaskId":元の番号} を送って記録してください。`,
    ],
  };
}
