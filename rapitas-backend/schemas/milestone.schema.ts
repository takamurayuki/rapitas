/**
 * Milestone Validation Schemas
 */
import { t } from 'elysia';

export const milestoneSchema = {
  create: t.Object({
    name: t.String({ minLength: 1 }),
    projectId: t.Number(),
    description: t.Optional(t.String()),
    dueDate: t.Optional(t.String()),
    // NOTE: Validated in the route handler, not here — production Elysia omits the
    // property name from schema errors, so the caller could not tell what was wrong.
    acceptanceCriteria: t.Optional(t.Unknown()),
  }),

  update: t.Object({
    name: t.Optional(t.String()),
    description: t.Optional(t.String()),
    dueDate: t.Optional(t.String()),
  }),
};
