/**
 * goal-study-api
 *
 * Types and backend calls for learning results (kinds, fields, one attempt, the
 * goal's summary), shared by the goal page and the task page. Not responsible
 * for state.
 */
import { apiFetch } from '@/lib/api-client';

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
  projectId: number;
  kinds: StudyKind[];
  fields: StudyField[];
}

/** A config to store; an item without an id is new and gets one from the server. */
export interface StudyConfigInput {
  kinds: Array<Omit<StudyKind, 'id'> & { id?: string }>;
  fields: Array<{ id?: string; name: string }>;
}

export interface StudyResultInput {
  kindId: string;
  score: number;
  mistakes: Array<{ fieldId: string; count: number }>;
  solvedOn: string;
}

export interface StudyKindSummary extends StudyKind {
  recent: Array<{ id: number; taskId: number | null; score: number; solvedOn: string }>;
  status: 'none' | 'pass' | 'below';
  weakestField: { id: string; name: string; count: number } | null;
}

export interface StudySummary {
  projectId: number;
  kinds: StudyKindSummary[];
  /** Minutes of completed work pomodoros. Absent from an older backend's response. */
  studyTime?: { last7DaysMinutes: number; totalMinutes: number };
}

/** What a write answers when the browser was offline and the request was stored for later. */
export interface QueuedWrite {
  queued: true;
}

/**
 * Whether a write was only queued, so its response is not the stored data.
 *
 * @param value - A write response / 書き込みの応答
 * @returns True when the request waits to be sent / 送信待ちなら true
 */
export function isQueued(value: unknown): value is QueuedWrite {
  return typeof value === 'object' && value !== null && (value as QueuedWrite).queued === true;
}

/**
 * Whether results can be kept on this task. Mirrors the backend's isHumanTask
 * plus its goal check (goal-study-result.ts); the server still has the last word.
 *
 * @param task - The task as the task page holds it / タスク
 * @returns True for a person's task that belongs to a goal / ゴールの人のタスクなら true
 */
export function isHumanStudyTask(task: {
  projectId?: number | null;
  agentExecutable?: boolean;
  theme?: { isDevelopment?: boolean; workingDirectory?: string | null } | null;
}): boolean {
  if (task.projectId === null || task.projectId === undefined) return false;
  return !task.agentExecutable && !(task.theme?.isDevelopment && !!task.theme.workingDirectory);
}

const fresh = { skipCache: true } as const;
const send = (method: string, body: unknown) => ({
  method,
  skipCache: true,
  body: JSON.stringify(body),
});

export const goalStudyApi = {
  config: (goalId: number) => apiFetch<StudyConfig>(`/goals/${goalId}/study-config`, fresh),
  saveConfig: (goalId: number, config: StudyConfigInput) =>
    apiFetch<StudyConfig | QueuedWrite>(`/goals/${goalId}/study-config`, send('PUT', config)),
  saveResult: (taskId: number, result: StudyResultInput) =>
    apiFetch<{ id: number } | QueuedWrite>(`/tasks/${taskId}/study-results`, send('POST', result)),
  summary: (goalId: number) => apiFetch<StudySummary>(`/goals/${goalId}/study-summary`, fresh),
};
