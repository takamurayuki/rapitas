/**
 * workflow.types
 *
 * Type definitions for the agent workflow system: statuses, file types, roles, and role configs.
 * Does not include agent execution types; see agent.types.ts for those.
 */

export type WorkflowStatus =
  | 'draft'
  | 'research_done'
  | 'plan_created'
  | 'plan_approved'
  | 'in_progress'
  // Paused awaiting the user's answer to an intake/clarification question.
  | 'awaiting_question'
  | 'blocked'
  | 'verify_done'
  | 'completed';

export type WorkflowMode = 'lightweight' | 'standard' | 'comprehensive';

export type WorkflowFileType = 'research' | 'question' | 'plan' | 'verify' | 'report';

export type WorkflowFile = {
  type: WorkflowFileType;
  exists: boolean;
  content?: string;
  lastModified?: string;
  size?: number;
};

export type WorkflowPathInfo = {
  taskId: number;
  categoryId: number | null;
  themeId: number | null;
};

// NOTE: 'reviewer' removed 2026-08 — the role was retired (plan-review is
// covered by the backend's phase-critic + adversarial diff-review gates).
export type WorkflowRole = 'researcher' | 'planner' | 'implementer' | 'verifier' | 'auto_verifier';

export type WorkflowRoleConfig = {
  id: number;
  role: WorkflowRole;
  agentConfigId: number | null;
  agentConfig?: {
    id: number;
    agentType: string;
    name: string;
    modelId: string | null;
    isActive: boolean;
  } | null;
  modelId: string | null;
  systemPromptKey: string | null;
  isEnabled: boolean;
  metadata: string;
  /**
   * Auto-select provider preference for this role:
   * - `claude` / `openai` / `gemini` / `ollama`: prefer that provider on tier ties.
   * - `cross-provider`: pick a provider different from the previous phase
   *   (mitigates self-evaluation bias for verifier roles).
   * - `null`: fall back to UserSettings.defaultAiProvider.
   */
  preferredProviderOverride?: 'claude' | 'openai' | 'gemini' | 'ollama' | 'cross-provider' | null;
};
