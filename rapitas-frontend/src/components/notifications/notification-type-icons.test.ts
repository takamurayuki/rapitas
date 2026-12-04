import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Bell, Play, RotateCw, SquarePause } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import {
  extractNotificationI18n,
  resolveNotificationIcon,
  resolveNotificationText,
} from './notification-type-icons';

describe('resolveNotificationIcon', () => {
  it('returns a mapped icon and color for a known type', () => {
    const { colorClass } = resolveNotificationIcon('task_created');
    expect(colorClass).toContain('indigo');
  });

  it('falls back to a neutral icon for an unknown type', () => {
    const known = resolveNotificationIcon('daily_report');
    const unknown = resolveNotificationIcon('some_future_type');
    expect(unknown.Icon).not.toBe(known.Icon);
    expect(unknown.colorClass).toContain('gray');
  });

  it('maps the usage budget threshold alert to its own glyph (not the fallback)', () => {
    const budget = resolveNotificationIcon('usage_budget_threshold');
    expect(budget.Icon).not.toBe(resolveNotificationIcon('some_future_type').Icon);
    expect(budget.colorClass).toContain('amber');
  });

  it('maps the canary alert to its own red glyph (not the fallback)', () => {
    const canary = resolveNotificationIcon('canary_triggered');
    expect(canary.Icon).not.toBe(resolveNotificationIcon('some_future_type').Icon);
    expect(canary.colorClass).toContain('red');
  });

  // RotateCw already means 「サーバー再起動」 and 「画像の回転」. Resuming an
  // execution is drawn with Play everywhere else (ExecutionItem's resume
  // button, MilestoneCard), so the notification reuses that.
  it('draws a resumed execution as resume (Play), not as restart', () => {
    const { Icon } = resolveNotificationIcon('agent_execution_resumed');
    expect(Icon).toBe(Play);
    expect(Icon).not.toBe(RotateCw);
  });

  it('falls back for null/undefined type', () => {
    expect(resolveNotificationIcon(null).colorClass).toContain('gray');
    expect(resolveNotificationIcon(undefined).colorClass).toContain('gray');
  });
});

describe('extractNotificationI18n', () => {
  it('extracts from a JSON string metadata field', () => {
    const metadata = JSON.stringify({ i18n: { key: 'notification.types.task_completed.title' } });
    expect(extractNotificationI18n(metadata)).toEqual({
      key: 'notification.types.task_completed.title',
      params: undefined,
    });
  });

  it('extracts from an already-parsed object metadata field', () => {
    const metadata = { i18n: { key: 'notification.types.x.title', params: { a: 1 } } };
    expect(extractNotificationI18n(metadata)).toEqual({
      key: 'notification.types.x.title',
      params: { a: 1 },
    });
  });

  it('returns null when metadata is missing/null/unparseable', () => {
    expect(extractNotificationI18n(null)).toBeNull();
    expect(extractNotificationI18n(undefined)).toBeNull();
    expect(extractNotificationI18n('not-json')).toBeNull();
    expect(extractNotificationI18n('{}')).toBeNull();
  });
});

describe('resolveNotificationText', () => {
  it('translates via i18n metadata when present', () => {
    // NOTE: the translator is scoped to the `notification` namespace, so the
    // resolver strips the stored full-path prefix before calling it (the
    // unstripped form rendered raw keys in the bell — fixed 2026-08-30).
    const t = (key: string, params?: Record<string, unknown>) =>
      key === 'types.task_completed.title'
        ? 'Task completed'
        : `"${(params as { taskTitle: string }).taskTitle}" is done`;
    const notification = {
      title: 'legacy title',
      message: 'legacy message',
      metadata: JSON.stringify({
        i18n: { key: 'notification.types.task_completed.title', params: { taskTitle: 'Foo' } },
      }),
    };
    expect(resolveNotificationText(t, notification)).toEqual({
      title: 'Task completed',
      message: '"Foo" is done',
    });
  });

  it('falls back to stored title/message when i18n metadata is absent (legacy row)', () => {
    const t = () => 'should not be called';
    const notification = { title: 'legacy title', message: 'legacy message', metadata: null };
    expect(resolveNotificationText(t, notification)).toEqual({
      title: 'legacy title',
      message: 'legacy message',
    });
  });

  it('falls back to stored title/message when translation throws', () => {
    const t = () => {
      throw new Error('missing message');
    };
    const notification = {
      title: 'legacy title',
      message: 'legacy message',
      metadata: JSON.stringify({ i18n: { key: 'notification.types.unknown.title' } }),
    };
    expect(resolveNotificationText(t, notification)).toEqual({
      title: 'legacy title',
      message: 'legacy message',
    });
  });
});

/** Extract the NotificationType union members from the backend source of truth. */
function readBackendNotificationTypes(): string[] {
  const src = readFileSync(
    resolve(process.cwd(), '../rapitas-backend/services/communication/notification-service.ts'),
    'utf-8',
  );
  const union = src.match(/export type NotificationType =([^;]+);/)?.[1] ?? '';
  return [...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

describe('CI repair preemption notifications', () => {
  it('draws parking as pause and resuming as resume', () => {
    expect(resolveNotificationIcon('auto_run_ci_repair_parked').Icon).toBe(SquarePause);
    expect(resolveNotificationIcon('auto_run_ci_repair_resumed').Icon).toBe(Play);
  });

  it.each(['ja', 'en'])('has %s copy that names the target task', (locale) => {
    const fragment = JSON.parse(
      readFileSync(
        resolve(process.cwd(), `messages/fragments/${locale}/26-notification.json`),
        'utf-8',
      ),
    ) as { notification: { types: Record<string, { title: string; message: string }> } };
    const keys = [
      'auto_run_ci_repair_parked',
      'auto_run_ci_repair_resumed',
      'auto_run_ci_repair_resumed_no_repair',
    ];
    for (const key of keys) {
      const copy = fragment.notification.types[key];
      expect(copy?.title).toBeTruthy();
      expect(copy.message).toContain('{taskId}');
      expect(copy.message).toContain('{taskLabel}');
      expect(copy.message.includes('{repairTaskId}')).toBe(!key.endsWith('_no_repair'));
    }
  });
});

// Types sent via direct prisma.notification.create (not in the NotificationType union).
const DIRECT_TYPES = [
  'pr_approved',
  'pr_changes_requested',
  'github_sync_complete',
  'auto_run_ci_repair_parked',
  'auto_run_ci_repair_resumed',
];
const LEGACY_TYPES = ['approval_request', 'agent_execution_complete'];

describe('resolveNotificationIcon coverage of backend types', () => {
  const backendTypes = readBackendNotificationTypes();
  const fallback = resolveNotificationIcon('some_future_type');

  it('extracts the backend union (guards against an empty, vacuous check)', () => {
    expect(backendTypes.length).toBeGreaterThanOrEqual(17);
    expect(backendTypes).toContain('approval_requested');
  });

  it.each([...new Set([...backendTypes, ...DIRECT_TYPES, ...LEGACY_TYPES])])(
    'gives %s a dedicated icon and color',
    (type) => {
      const { Icon, colorClass } = resolveNotificationIcon(type);
      expect(Icon).not.toBe(Bell);
      expect(colorClass).not.toBe(fallback.colorClass);
      expect(colorClass).toContain('dark:');
    },
  );
});
