/**
 * execution-capability
 *
 * Decides whether a task can run an agent right now, for the capability guide.
 */
import type { Task } from '@/types';
import type {
  ExecutionCapability,
  CliAvailability,
} from '@/feature/developer-mode/components/ai-accordion-panel/ExecutionCapabilityGuide';

/** Provider ids that map to user-runnable CLIs (claude-code, codex, gemini). */
const RUNNABLE_CLI_PROVIDERS = new Set(['claude', 'openai', 'gemini']);

/**
 * Computes whether the task can actually run an agent right now.
 *
 * Capability priority: theme > working directory > usable CLI. When the CLI
 * probe hasn't returned (cliAvailability=null) we stay optimistic and
 * surface `ready` — execution itself will throw a clear error if no CLI is
 * actually installed.
 *
 * @param task - The task being viewed.
 * @param cli - Probe result from `/agent-availability?cliOnly=1`.
 * @returns The capability state consumed by ExecutionCapabilityGuide.
 */
export function deriveExecutionCapability(
  task: Task,
  cli: CliAvailability | null,
): ExecutionCapability {
  if (!task.themeId || !task.theme) return 'no-theme';
  if (!task.theme.workingDirectory) return 'no-working-directory';
  if (cli === null) return 'ready';
  const hasUsableCli = cli.providers.some(
    (p) => RUNNABLE_CLI_PROVIDERS.has(p.provider) && p.available,
  );
  return hasUsableCli ? 'ready' : 'no-cli-available';
}
