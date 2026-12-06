/**
 * SettingsRoutes
 *
 * HTTP routes for reading and updating user settings, and for managing
 * per-provider default model configuration.
 *
 * Not responsible for API-key management; see api-key-routes.ts for that.
 */

import { Elysia } from 'elysia';
import { prisma } from '../../../config/database';
import { getApiKeyForProvider } from '../../../utils/ai-client';
import { systemSchemas } from '../../../schemas/system.schema';
import { createLogger } from '../../../config/logger';
import { t } from 'elysia';
import { PROVIDER_MODEL_COLUMNS, isValidProvider, validateOllamaUrl } from './settings-types';
import type { UserSettingsUpdateBody } from './settings-types';
import {
  applyPendingClientColumns,
  applyAutoRestartOnMergedCode,
  applyRetroReviewEnabled,
  applyMergeBarrierEnabled,
  applyRapiProfile,
  applyUiLocale,
} from './settings-extra-fields';
import {
  applyAutoRunConcurrencyEnvInfo,
  applyAutoRunMaxConcurrency,
} from './settings-auto-run-concurrency';
import { readAutoRestartEnabled } from '../../../services/scheduling/auto-restart-merged-code/settings-store';
import { readRetroReviewEnabled } from '../../../services/workflow/process-retro/retro-settings-store';
import { readMergeBarrierEnabled } from '../../../services/scheduling/merge-barrier/merge-barrier';
import { fetchAvailableModels } from './model-fetcher';
import { readPromptLanguage } from '../../../services/system/prompt-language-store';
import { readRapiCharacter, readRapiProfile } from '../../../services/system/rapi-profile-store';
import {
  applyNoteSettings,
  noteSettingsFor,
  saveWithNoteOrganizeSchedule,
} from './settings-note-fields';
import { saveSettingsRow } from './settings-row-save';

const log = createLogger('routes:settings');

export const settingsRoutes = new Elysia({ prefix: '/settings' })
  // Get settings (create if not exists)
  .get('/', async () => {
    let settings = await prisma.userSettings.findFirst();
    if (!settings) {
      settings = await prisma.userSettings.create({ data: {} });
    }
    const claudeApiKey = await getApiKeyForProvider('claude');
    const apiKeyConfigured = !!claudeApiKey;

    const chatgptConfigured = !!settings.chatgptApiKeyEncrypted;
    const geminiConfigured = !!settings.geminiApiKeyEncrypted;
    applyAutoRunConcurrencyEnvInfo(settings as Record<string, unknown>);

    return {
      ...settings,
      ...(await noteSettingsFor(settings as Record<string, unknown>)),
      autoRestartOnMergedCode: readAutoRestartEnabled(),
      retroReviewEnabled: readRetroReviewEnabled(),
      uiLocale: readPromptLanguage(),
      rapiProfile: await readRapiProfile(),
      rapiCharacter: await readRapiCharacter(),
      mergeBarrierEnabled: readMergeBarrierEnabled(),
      claudeApiKeyConfigured: apiKeyConfigured,
      chatgptApiKeyConfigured: chatgptConfigured,
      geminiApiKeyConfigured: geminiConfigured,
      // NOTE: Strip encrypted key fields — never expose raw ciphertext to clients.
      claudeApiKeyEncrypted: undefined,
      chatgptApiKeyEncrypted: undefined,
      geminiApiKeyEncrypted: undefined,
      claudeDefaultModel: settings.claudeDefaultModel,
      chatgptDefaultModel: settings.chatgptDefaultModel,
      geminiDefaultModel: settings.geminiDefaultModel,
      defaultAiProvider: settings.defaultAiProvider,
      defaultCategoryId: settings.defaultCategoryId,
      activeMode: settings.activeMode,
    };
  })

  // Update settings
  .patch(
    '/',
    async ({ body, set }) => {
      const { ollamaUrl } = body as { ollamaUrl?: string };

      // NOTE: ollamaUrl is fetched server-side (see services/local-llm,
      // services/ai/model-discovery/probes/ollama-probe.ts) — without this
      // check a client could point it at an arbitrary internal/public host
      // and use the backend as an SSRF proxy. Ollama only ever runs locally.
      if (ollamaUrl !== undefined) {
        const check = validateOllamaUrl(ollamaUrl);
        if (!check.valid) {
          set.status = 400;
          return { error: check.error };
        }
      }

      try {
        // NOTE: The body save moved to settings-row-save.ts unchanged; a PATCH that
        // carries noteOrganizeScheduledEnabled runs it in one transaction with that
        // write, so a failed write of the setting keeps none of the body (nav78 §1.5).
        const extraBody = body as UserSettingsUpdateBody;
        const settings = await saveWithNoteOrganizeSchedule(extraBody, (db) =>
          saveSettingsRow(db, body),
        );

        // NOTE: Moved to settings-extra-fields.ts — cast-written columns pending
        // client regen (restartOnAutoRunDry / verifyRepairLimit /
        // workflowDisabledGlobally) plus the file-backed autoRestartOnMergedCode
        // toggle, which has no Prisma column at all.
        const settingsRef = settings as Record<string, unknown>;
        await applyPendingClientColumns(settings.id, extraBody, settingsRef);
        await applyNoteSettings(settings.id, extraBody, settingsRef);
        applyAutoRestartOnMergedCode(extraBody, settingsRef);
        applyRetroReviewEnabled(extraBody, settingsRef);
        applyMergeBarrierEnabled(extraBody, settingsRef);
        applyUiLocale(extraBody, settingsRef);
        await applyRapiProfile(extraBody, settingsRef);
        await applyAutoRunMaxConcurrency(settings.id, extraBody, settingsRef);
        applyAutoRunConcurrencyEnvInfo(settingsRef);

        return settings;
      } catch (error: unknown) {
        log.error({ err: error }, 'Settings update error');
        set.status = 500;
        return {
          error: '設定の保存に失敗しました',
          message: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
    {
      body: systemSchemas.userSettings,
    },
  )

  // Get available models for all providers
  .get('/models', async () => {
    return await fetchAvailableModels();
  })

  // Get default model for a specific provider
  .get(
    '/model',
    async ({ query }) => {
      const provider = query.provider || 'claude';

      if (!isValidProvider(provider)) {
        return { provider, model: null };
      }

      const settings = await prisma.userSettings.findFirst();
      if (!settings) {
        return { provider, model: null };
      }

      const column = PROVIDER_MODEL_COLUMNS[provider];
      return { provider, model: settings[column] };
    },
    {
      query: t.Object({
        provider: t.Optional(t.String()),
      }),
    },
  )

  // Save default model for a specific provider
  .post(
    '/model',
    async ({ body, set }) => {
      const { model, provider = 'claude' } = body as { model: string; provider?: string };

      if (!isValidProvider(provider)) {
        set.status = 400;
        return { error: `無効なプロバイダです: ${provider}` };
      }

      const availableModels = await fetchAvailableModels();
      const providerModels = availableModels[provider];
      if (providerModels && model) {
        const validModels = providerModels.map((m) => m.value);
        if (!validModels.includes(model)) {
          set.status = 400;
          return { error: `無効なモデルです: ${model}` };
        }
      }

      const column = PROVIDER_MODEL_COLUMNS[provider];
      const existing = await prisma.userSettings.findFirst();
      if (existing) {
        await prisma.userSettings.update({
          where: { id: existing.id },
          data: { [column]: model || null },
        });
      } else {
        await prisma.userSettings.create({
          data: { [column]: model || null },
        });
      }

      return { provider, model };
    },
    {
      body: systemSchemas.modelConfig,
    },
  );
