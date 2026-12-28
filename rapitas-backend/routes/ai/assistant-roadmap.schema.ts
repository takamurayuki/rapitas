/**
 * Assistant Roadmap Schema
 *
 * The placements `POST /assistant/roadmap/commit` accepts, before they are
 * trusted as a plan. The rest of the body is declared with the route.
 */
import { t } from 'elysia';

const existing = t.Object({
  kind: t.Literal('existing'),
  id: t.Number(),
  name: t.Optional(t.String()),
});
const none = t.Object({ kind: t.Literal('none'), reason: t.Optional(t.String()) });
const newFields = {
  kind: t.Literal('new'),
  name: t.String(),
  reason: t.Optional(t.String()),
};

/** A project placement. */
export const placement = t.Union([existing, t.Object(newFields), none]);

// NOTE: Declared, or t.Object would drop it and the theme would be created with
// no category. `icon` is any string so an unlisted one becomes Folder, not a 400.
const category = t.Union([
  t.Object({ kind: t.Literal('existing'), id: t.Number(), name: t.Optional(t.String()) }),
  t.Object({ kind: t.Literal('new'), name: t.String(), icon: t.Optional(t.String()) }),
]);

/** A theme placement: a new theme may also say which category it goes under. */
export const themePlacement = t.Union([
  existing,
  t.Object({ ...newFields, category: t.Optional(category) }),
  none,
]);
