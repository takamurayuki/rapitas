/**
 * SettingsQuestionTimeout
 *
 * Applies the question auto-answer settings (task 1654) from PATCH /settings
 * and reports them, with the RAPITAS_QUESTION_AUTO_ANSWER_MS override, on the
 * settings response. File-backed (no Prisma column). Not responsible for the
 * auto-answer pass itself.
 */
import { createLogger } from '../../../config/logger';
import {
  normalizeQuestionAutoAnswerMinutes,
  parseEnvQuestionAutoAnswerMinutes,
  readQuestionTimeoutSettings,
  writeQuestionTimeoutSettings,
} from '../../../services/workflow/question-timeout/question-timeout-settings-store';
import type { UserSettingsUpdateBody } from './settings-types';

const log = createLogger('routes:settings');

/**
 * Save questionAutoAnswerEnabled / questionAutoAnswerMinutes when the request
 * carries them. Minutes outside 5..240 are not saved (no 400: the other
 * fields of the request are still saved) and the response keeps the old value.
 *
 * @param body - PATCH body / 更新リクエスト本文
 * @param settingsRef - Response object to update in place / その場で更新する応答オブジェクト
 */
export function applyQuestionTimeoutSettings(
  body: UserSettingsUpdateBody,
  settingsRef: Record<string, unknown>,
): void {
  const patch: { enabled?: boolean; minutes?: number } = {};
  if (typeof body.questionAutoAnswerEnabled === 'boolean') {
    patch.enabled = body.questionAutoAnswerEnabled;
  }
  if (body.questionAutoAnswerMinutes !== undefined) {
    const minutes = normalizeQuestionAutoAnswerMinutes(body.questionAutoAnswerMinutes);
    if (minutes === null) {
      log.warn(
        { value: body.questionAutoAnswerMinutes },
        'questionAutoAnswerMinutes outside 5..240 — not saved',
      );
    } else {
      patch.minutes = minutes;
    }
  }
  if (Object.keys(patch).length === 0) return;
  if (!writeQuestionTimeoutSettings(patch)) {
    log.warn('question auto-answer settings persist failed');
    return;
  }
  if (patch.enabled !== undefined) settingsRef.questionAutoAnswerEnabled = patch.enabled;
  if (patch.minutes !== undefined) settingsRef.questionAutoAnswerMinutes = patch.minutes;
}

/**
 * Put the saved settings and the env override on the settings response, so
 * the screen can disable the field while the env var is in effect.
 *
 * @param settingsRef - Response object to update in place / その場で更新する応答オブジェクト
 * @param env - Environment (injectable for tests) / 環境変数
 */
export function applyQuestionTimeoutEnvInfo(
  settingsRef: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): void {
  const saved = readQuestionTimeoutSettings();
  settingsRef.questionAutoAnswerEnabled = saved.enabled;
  settingsRef.questionAutoAnswerMinutes = saved.minutes;
  settingsRef.questionAutoAnswerMinutesEnvOverride = parseEnvQuestionAutoAnswerMinutes(env);
}
