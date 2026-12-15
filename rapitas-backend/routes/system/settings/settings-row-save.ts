/**
 * SettingsRowSave
 *
 * The body save of PATCH /settings: resolves the settings row the way the
 * route always has (unscoped `findFirst()`, created when missing) and writes
 * the plain columns the body carries. Moved out of settings-routes.ts
 * unchanged so it can run inside the transaction that also stores
 * `noteOrganizeScheduledEnabled` (settings-note-organize.ts).
 * Not responsible for the cast-written or file-backed fields — see
 * settings-extra-fields.ts and the route.
 */
import type { PrismaTx } from '../../../services/notes/note-record';

/**
 * Save the body's plain columns on the settings row (creating it if none).
 *
 * @param db - Client or transaction client / クライアント（トランザクション内も可）
 * @param body - PATCH body / PATCHボディ
 * @returns The saved row / 保存後の設定行
 * @throws {Error} When the read or the write fails / 読み取り・書き込みに失敗した場合
 */
export async function saveSettingsRow(db: PrismaTx, body: unknown) {
  const {
    developerModeDefault,
    aiTaskAnalysisDefault,
    autoResumeInterruptedTasks,
    autoExecuteAfterCreate,
    autoGenerateTitle,
    autoGenerateTitleDelay,
    autoCreateAfterTitleGeneration,
    autoApprovePlan,
    autoComplexityAnalysis,
    autoCreateFromBacklogLimit,
    autoCommitDefault,
    autoCreatePRDefault,
    autoMergePRDefault,
    mergeCommitThresholdDefault,
    defaultAiProvider,
    defaultCategoryId,
    activeMode,
    ollamaUrl,
    ollamaDefaultModel,
    titleGenerationProvider,
    skipAgentPermissionPrompts,
  } = body as {
    developerModeDefault?: boolean;
    aiTaskAnalysisDefault?: boolean;
    autoResumeInterruptedTasks?: boolean;
    autoExecuteAfterCreate?: boolean;
    autoGenerateTitle?: boolean;
    autoGenerateTitleDelay?: number;
    autoCreateAfterTitleGeneration?: boolean;
    autoApprovePlan?: boolean;
    autoComplexityAnalysis?: boolean;
    autoCreateFromBacklogLimit?: number;
    autoCommitDefault?: boolean;
    autoCreatePRDefault?: boolean;
    autoMergePRDefault?: boolean;
    mergeCommitThresholdDefault?: number;
    defaultAiProvider?: string;
    defaultCategoryId?: number;
    activeMode?: string;
    ollamaUrl?: string;
    ollamaDefaultModel?: string;
    titleGenerationProvider?: string | null;
    skipAgentPermissionPrompts?: boolean;
  };

  let settings = await db.userSettings.findFirst();
  if (!settings) {
    settings = await db.userSettings.create({
      data: {
        developerModeDefault: developerModeDefault ?? false,
        aiTaskAnalysisDefault: aiTaskAnalysisDefault ?? false,
        autoResumeInterruptedTasks: autoResumeInterruptedTasks ?? false,
        autoExecuteAfterCreate: autoExecuteAfterCreate ?? false,
        autoGenerateTitle: autoGenerateTitle ?? false,
        ...(autoGenerateTitleDelay !== undefined && { autoGenerateTitleDelay }),
        autoCreateAfterTitleGeneration: autoCreateAfterTitleGeneration ?? false,
        autoApprovePlan: autoApprovePlan ?? false,
        ...(autoComplexityAnalysis !== undefined && { autoComplexityAnalysis }),
        ...(autoCreateFromBacklogLimit !== undefined && { autoCreateFromBacklogLimit }),
        ...(autoCommitDefault !== undefined && { autoCommitDefault }),
        ...(autoCreatePRDefault !== undefined && { autoCreatePRDefault }),
        ...(autoMergePRDefault !== undefined && { autoMergePRDefault }),
        ...(mergeCommitThresholdDefault !== undefined && { mergeCommitThresholdDefault }),
        ...(defaultCategoryId !== undefined && { defaultCategoryId }),
        ...(activeMode !== undefined && { activeMode }),
        ...(ollamaUrl !== undefined && { ollamaUrl }),
        ...(ollamaDefaultModel !== undefined && { ollamaDefaultModel }),
        ...(titleGenerationProvider !== undefined && { titleGenerationProvider }),
      },
    });
  } else {
    settings = await db.userSettings.update({
      where: { id: settings.id },
      data: {
        ...(developerModeDefault !== undefined && { developerModeDefault }),
        ...(aiTaskAnalysisDefault !== undefined && { aiTaskAnalysisDefault }),
        ...(autoResumeInterruptedTasks !== undefined && { autoResumeInterruptedTasks }),
        ...(autoExecuteAfterCreate !== undefined && { autoExecuteAfterCreate }),
        ...(autoGenerateTitle !== undefined && { autoGenerateTitle }),
        ...(autoGenerateTitleDelay !== undefined && { autoGenerateTitleDelay }),
        ...(autoCreateAfterTitleGeneration !== undefined && {
          autoCreateAfterTitleGeneration,
        }),
        ...(autoApprovePlan !== undefined && { autoApprovePlan }),
        ...(autoComplexityAnalysis !== undefined && { autoComplexityAnalysis }),
        ...(autoCreateFromBacklogLimit !== undefined && { autoCreateFromBacklogLimit }),
        ...(autoCommitDefault !== undefined && { autoCommitDefault }),
        ...(autoCreatePRDefault !== undefined && { autoCreatePRDefault }),
        ...(autoMergePRDefault !== undefined && { autoMergePRDefault }),
        ...(mergeCommitThresholdDefault !== undefined && { mergeCommitThresholdDefault }),
        ...(defaultAiProvider !== undefined && { defaultAiProvider }),
        ...(defaultCategoryId !== undefined && { defaultCategoryId }),
        ...(activeMode !== undefined && { activeMode }),
        ...(ollamaUrl !== undefined && { ollamaUrl }),
        ...(ollamaDefaultModel !== undefined && { ollamaDefaultModel }),
        ...(titleGenerationProvider !== undefined && { titleGenerationProvider }),
        ...(skipAgentPermissionPrompts !== undefined && { skipAgentPermissionPrompts }),
      },
    });
  }
  return settings;
}
