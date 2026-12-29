/**
 * AUTO-GENERATED — DO NOT EDIT.
 *
 * Run `bun run generate:route-barrels` to regenerate from
 * routes/route-barrel-legacy-manifest.json + *.routes.ts auto-discovery
 * (see scripts/generate-route-barrels.cjs).
 */
import { Elysia } from 'elysia';
import { aiChatRoutes } from './ai-chat';
import { copilotChatRoutes } from './copilot-chat';
import { promptsRoutes } from './prompts';
import { systemPromptsRoutes } from './system-prompts';
import assistantCleanupRoute from './assistant-cleanup.routes';
import assistantCompanionRoute from './assistant-companion.routes';
import assistantCriteriaRoute from './assistant-criteria.routes';
import assistantIntakeRoute from './assistant-intake.routes';
import assistantNoteRoute from './assistant-note.routes';
import assistantPreferencesRoute from './assistant-preferences.routes';
import assistantProfileRoute from './assistant-profile.routes';
import assistantQueryRoute from './assistant-query.routes';
import assistantResearchRoute from './assistant-research.routes';
import assistantRoadmapRoute from './assistant-roadmap.routes';
import assistantStatusRoute from './assistant-status.routes';
import assistantUpdateRoute from './assistant-update.routes';
import claudeMdReviewSpecRoute from './claude-md/review-spec.routes';
import claudeMdSetupThemeRoute from './claude-md/setup-theme.routes';
import claudeMdSpecGeneratorRoute from './claude-md/spec-generator.routes';
import rapiChatSpacesRoute from './rapi-chat-spaces.routes';
import specGeneratorGenerateClaudeMdRoute from './spec-generator/generate-claude-md.routes';

export { aiChatRoutes } from './ai-chat';
export { copilotChatRoutes } from './copilot-chat';
export { promptsRoutes } from './prompts';
export { systemPromptsRoutes } from './system-prompts';

export const aiDomainRoutes = new Elysia()
  .use(aiChatRoutes)
  .use(copilotChatRoutes)
  .use(promptsRoutes)
  .use(systemPromptsRoutes)
  .use(assistantCleanupRoute)
  .use(assistantCompanionRoute)
  .use(assistantCriteriaRoute)
  .use(assistantIntakeRoute)
  .use(assistantNoteRoute)
  .use(assistantPreferencesRoute)
  .use(assistantProfileRoute)
  .use(assistantQueryRoute)
  .use(assistantResearchRoute)
  .use(assistantRoadmapRoute)
  .use(assistantStatusRoute)
  .use(assistantUpdateRoute)
  .use(claudeMdReviewSpecRoute)
  .use(claudeMdSetupThemeRoute)
  .use(claudeMdSpecGeneratorRoute)
  .use(rapiChatSpacesRoute)
  .use(specGeneratorGenerateClaudeMdRoute);
