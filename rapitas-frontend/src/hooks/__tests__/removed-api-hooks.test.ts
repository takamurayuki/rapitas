/**
 * removed-api-hooks test
 *
 * Guards the removal of the uncalled hooks that fetched relative `/api/` paths,
 * which do not exist in the statically exported desktop build. It is not a
 * repository-wide scan for such fetches.
 */
import { describe, expect, it } from 'vitest';
import * as authHooks from '../auth';
import * as featureHooks from '../feature';
import ja from '../../../messages/fragments/ja/01-common.json';
import en from '../../../messages/fragments/en/01-common.json';

describe('removed relative /api/ hooks', () => {
  it('drops useLoginForm from the auth barrel and keeps useAuthSession', () => {
    expect(Object.keys(authHooks)).toEqual(['useAuthSession']);
  });

  it('drops useReportGenerator from the feature barrel and keeps the other hooks', () => {
    expect(Object.keys(featureHooks).sort()).toEqual([
      'useAnalyticsDashboard',
      'useDebugLogAnalyzer',
      'useNotificationPreferences',
      'useScheduleReminders',
    ]);
  });

  it.each([
    ['ja', ja],
    ['en', en],
  ])('drops the unused %s messages and keeps the neighbouring ones', (_locale, messages) => {
    const common: Record<string, unknown> = messages.common;

    expect(common).not.toHaveProperty('loginForm');
    expect(common).not.toHaveProperty('useReportGenerator');
    expect(common).toHaveProperty('authContext');
    expect(common).toHaveProperty('useScheduleReminders');
  });
});
