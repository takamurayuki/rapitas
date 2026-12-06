/**
 * note-organize-api
 *
 * The desktop's calls to the automatic folder organizer (nav78 §3.4, §3.5):
 * `POST /notes/organize` (run now) and `GET /notes/organize/runs` (the
 * latest run). Not responsible for state or display — see useNoteOrganize
 * and NoteOrganizeBar.
 */
import { API_BASE_URL } from '@/utils/api';

/** One note the run moved. */
export interface OrganizeMovedNote {
  noteId: string;
  title: string;
  folderName: string;
}

/** Carry-over reason → note count (only reasons that occurred). */
export type OrganizeDeferredReasons = Record<string, number>;

/** What `POST /notes/organize` answers. */
export interface OrganizeResult {
  runId: number;
  status: 'succeeded' | 'partial' | 'failed';
  moved: OrganizeMovedNote[];
  createdFolders: { id: number; name: string }[];
  skippedCount: number;
  failedCount: number;
  deferredCount: number;
  deferredReasons: OrganizeDeferredReasons;
}

/** A run as `GET /notes/organize/runs` answers it. */
export interface OrganizeRun {
  id: number;
  trigger: 'manual' | 'scheduled';
  status: 'running' | 'succeeded' | 'partial' | 'failed';
  movedCount: number;
  createdFolders: number;
  skippedCount: number;
  failedCount: number;
  deferredCount: number;
  deferredReasons: OrganizeDeferredReasons;
  startedAt: string;
  finishedAt: string | null;
}

/** A refused or failed organizer request, with the server's error code. */
export class NoteOrganizeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`note organize request failed: HTTP ${status}${code ? ` (${code})` : ''}`);
    this.name = 'NoteOrganizeError';
  }
}

/** The calls, injectable for tests. */
export interface NoteOrganizeApi {
  run: () => Promise<OrganizeResult>;
  latest: () => Promise<OrganizeRun | null>;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, init);
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON; the status is the whole story.
  }
  if (!res.ok) {
    const code = (body as { error?: unknown } | null)?.error;
    throw new NoteOrganizeError(res.status, typeof code === 'string' ? code : null);
  }
  return body as T;
}

/**
 * Run the organizer now for this workspace.
 *
 * @returns The run's result / 実行結果
 * @throws {NoteOrganizeError} 409 `organize_running` while a run is in progress, 500 `organize_failed` / 実行中は 409
 */
export async function runNoteOrganize(): Promise<OrganizeResult> {
  return request<OrganizeResult>('/notes/organize', { method: 'POST' });
}

/**
 * The workspace's latest organizer run.
 *
 * @returns The run, or null when none ran yet / 前回の実行（無ければ null）
 * @throws {NoteOrganizeError} when the server refuses / サーバーが拒否したとき
 */
export async function fetchLatestOrganizeRun(): Promise<OrganizeRun | null> {
  const body = await request<{ run: OrganizeRun | null }>('/notes/organize/runs');
  return body.run ?? null;
}

/** The real calls. */
export const noteOrganizeApi: NoteOrganizeApi = {
  run: runNoteOrganize,
  latest: fetchLatestOrganizeRun,
};

/**
 * Whether a run left anything for next time (§3.5: skipped, failed or carried over).
 *
 * @param counts - The run's counts / 件数
 * @returns true when 「残りは次回の整理で扱う」 applies / 残りがあれば true
 */
export function hasLeftovers(counts: {
  skippedCount: number;
  failedCount: number;
  deferredCount: number;
}): boolean {
  return counts.skippedCount + counts.failedCount + counts.deferredCount > 0;
}
