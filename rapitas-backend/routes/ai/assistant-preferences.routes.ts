/**
 * Assistant Preferences Routes
 *
 * What ラピ learned about the user: list it, and let the user confirm, correct or
 * remove each item. Reads here; every write goes through preference-store.
 * These are the user's own record operations, not ラピ's capabilities, so no
 * AssistantAction is written.
 *
 * Bodies are validated by hand, not with `t.Object`, so a malformed one is a 400.
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config/database';
import { parseId } from '../../middleware/error-handler';
import {
  isLearnedPreference,
  isUserConfirmed,
  PREFERENCE_SOURCE_REF_PREFIX,
} from '../../services/assistant/preferences/preference-guard';
import {
  confirmPreference,
  correctPreference,
  rejectPreference,
  type PreferenceWriteResult,
} from '../../services/assistant/preferences/preference-store';

const STATUS_CODES = { ok: 200, not_found: 404, stale: 409, invalid: 400 } as const;

/** Every preference still shown to the user, newest first. */
async function listPreferences() {
  const rows = await prisma.knowledgeEntry.findMany({
    where: {
      sourceRef: { startsWith: PREFERENCE_SOURCE_REF_PREFIX },
      category: 'preference',
      validationStatus: { not: 'rejected' },
      forgettingStage: { not: 'archived' },
    },
    orderBy: { id: 'desc' },
  });
  // The prefix is checked again here because `_` is a wildcard in a SQL match.
  return rows.filter(isLearnedPreference).map((row) => ({
    id: row.id,
    content: row.content,
    status: isUserConfirmed(row) ? ('confirmed' as const) : ('pending' as const),
    sourceRefs: (row.sourceRef ?? '')
      .slice(PREFERENCE_SOURCE_REF_PREFIX.length)
      .split(',')
      .filter(Boolean),
  }));
}

function textField(body: unknown, key: string): string | null {
  const value = (body as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === 'string' ? value : null;
}

function reply(result: PreferenceWriteResult, set: { status?: number | string }) {
  set.status = STATUS_CODES[result.status];
  if (result.status === 'ok') return { success: true };
  const reason = result.status === 'invalid' ? { reason: result.reason } : {};
  return { success: false, error: result.status, ...reason };
}

const invalidBody = (set: { status?: number | string }) =>
  reply({ status: 'invalid', reason: 'expectedContent and content must be strings' }, set);

export const assistantPreferencesRoutes = new Elysia({ prefix: '/assistant/preferences' })
  .get('/', async () => ({ success: true, preferences: await listPreferences() }))

  .post('/:id/confirm', async ({ params, body, set }) => {
    const id = parseId(params.id);
    const expectedContent = textField(body, 'expectedContent');
    if (expectedContent === null) return invalidBody(set);
    return reply(await confirmPreference(id, { expectedContent }), set);
  })

  .patch('/:id', async ({ params, body, set }) => {
    const id = parseId(params.id);
    const expectedContent = textField(body, 'expectedContent');
    const content = textField(body, 'content');
    if (expectedContent === null || content === null) return invalidBody(set);
    return reply(await correctPreference(id, content, { expectedContent }), set);
  })

  .delete('/:id', async ({ params, set }) =>
    reply(await rejectPreference(parseId(params.id)), set),
  );

export default assistantPreferencesRoutes;
