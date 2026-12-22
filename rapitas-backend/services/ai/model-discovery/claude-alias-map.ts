/**
 * model-discovery/claude-alias-map
 *
 * Remembers which official model id each Claude Code CLI alias (sonnet / opus /
 * haiku) reached, and turns names into the one to pass to `--model`.
 * Not responsible for reading the CLI output (init-model-capture.ts) or for
 * choosing a model; it never calls the CLI.
 *
 * Without an API key `claude --help` only names aliases, so the CLI's own
 * `system/init` report is the free source of official ids (task 1748).
 */
import { createLogger } from '../../../config/logger';
import {
  findModelEntry,
  getEffectiveTable,
  MODEL_TIER_TABLE,
} from '../model-tier-table/tier-table';

const log = createLogger('model-discovery:claude-alias');

const ALIASES = ['sonnet', 'opus', 'haiku'] as const;
export type ClaudeAlias = (typeof ALIASES)[number];

const EVENT_TYPE = 'claude_alias_resolution';

/**
 * A mapping older than this is relearned from an alias run. Passing the official
 * id forever would only make the CLI echo it back, pinning an old release.
 */
const MAPPING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Longest a lookup may delay routing before the alias is passed unchanged. */
const READ_TIMEOUT_MS = 1_500;

/** What is currently known about one alias. */
export type ClaudeAliasLookup =
  | { status: 'fresh' | 'expired' | 'unlisted' | 'superseded'; model: string }
  | { status: 'none' | 'unavailable' };

/**
 * Whether a model name is a CLI alias rather than an official id.
 *
 * @param name - Model name / モデル名
 * @returns true for sonnet / opus / haiku / 別名なら true
 */
export function isClaudeAlias(name: string | null | undefined): name is ClaudeAlias {
  return (ALIASES as readonly string[]).includes(name ?? '');
}

const correlation = (alias: ClaudeAlias) => `claude_alias_${alias}`;

/** Only a tier-table row of the same family may be passed: others cannot be placed. */
function isListed(alias: ClaudeAlias, model: string): boolean {
  return findModelEntry(model)?.modelId === model && model.startsWith(`claude-${alias}-`);
}

/**
 * The official id that now owns an alias, when the row that shipped with it is
 * no longer current (the daily switch deprecated it and moved the alias).
 * Null while the alias has not moved or no current row holds it.
 */
function movedAliasOwner(alias: ClaudeAlias): string | null {
  const shipped = MODEL_TIER_TABLE.find((e) => e.cliAlias === alias);
  if (!shipped || findModelEntry(shipped.modelId)?.status === 'current') return null;
  const owner = getEffectiveTable().rows.find(
    (e) => e.status === 'current' && e.cliAlias === alias,
  );
  return owner?.modelId ?? null;
}

/**
 * Store what the CLI said an alias resolved to. Never throws.
 *
 * @param alias - Alias that was passed to `--model` / 指定した別名
 * @param model - `model` of the CLI's init event / CLI が報告した id
 */
export async function recordClaudeAlias(alias: ClaudeAlias, model: string): Promise<void> {
  // Ids the table does not list are stored too: acceptance is judged on read.
  if (!model.startsWith('claude-')) {
    log.warn({ alias, model }, 'CLI reported no Claude id for the alias — not recorded');
    return;
  }
  try {
    // NOTE: Dynamic so that importing this module does not drag in the database.
    const { appendEvent } = await import('../../memory/timeline');
    await appendEvent({
      eventType: EVENT_TYPE,
      actorType: 'system',
      payload: { alias, model },
      correlationId: correlation(alias),
    });
  } catch (err) {
    log.warn({ err, alias, model }, 'failed to record the alias resolution');
  }
}

/**
 * Read the latest resolution of an alias. Never throws.
 *
 * @param alias - CLI alias / 別名
 * @returns State of the mapping / 対応の状態
 */
export async function lookupClaudeAlias(alias: ClaudeAlias): Promise<ClaudeAliasLookup> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { queryEvents } = await import('../../memory/timeline');
    const { events } = await Promise.race([
      queryEvents({ eventType: EVENT_TYPE, correlationId: correlation(alias), limit: 1 }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('alias read timed out')), READ_TIMEOUT_MS);
      }),
    ]);
    const latest = events[0];
    const model = (latest?.payload as { model?: unknown } | null | undefined)?.model;
    if (!latest || typeof model !== 'string') return { status: 'none' };
    if (!isListed(alias, model)) return { status: 'unlisted', model };
    // NOTE: A deprecated id is not a usable mapping however recent: the daily
    // switch (task 2201) left 5.5 learned for 7 days and kept routing to it.
    if (findModelEntry(model)?.status !== 'current') return { status: 'superseded', model };
    const age = Date.now() - new Date(latest.createdAt).getTime();
    return { status: age <= MAPPING_TTL_MS ? 'fresh' : 'expired', model };
  } catch (err) {
    log.warn({ err, alias }, 'failed to read the alias resolution');
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The name to pass to `--model` for a routed model id.
 *
 * An alias becomes the official id while its mapping is fresh; otherwise the
 * alias is kept and the reason logged. When the alias has moved to another row
 * (the shipped owner is no longer current) the current owner's official id is
 * returned instead, and a deprecated official id reads as that owner. An official id whose mapping has expired
 * goes back to the alias so the next run relearns it — pins and the discovery
 * cache would otherwise keep serving the old id. Non-Claude ids pass through.
 *
 * @param modelId - Routed model id or alias / 選定されたモデル
 * @param context - Fields added to the log lines / ログに添える情報
 * @returns Name to pass to the CLI / CLI に渡す名前
 */
export async function resolveClaudeModelName(
  modelId: string,
  context: Record<string, unknown>,
): Promise<string> {
  if (isClaudeAlias(modelId)) {
    const found = await lookupClaudeAlias(modelId);
    if (found.status === 'fresh') return found.model;
    // NOTE: Passing the bare alias would let the CLI resolve it to the old id.
    const moved = movedAliasOwner(modelId);
    if (moved) return moved;
    log.warn(
      {
        ...context,
        alias: modelId,
        reason: found.status === 'none' ? 'no-mapping' : found.status,
        learnedModel: 'model' in found ? found.model : null,
      },
      'passing the Claude alias — no usable official id',
    );
    return modelId;
  }
  const family = /^claude-(sonnet|opus|haiku)-/.exec(modelId)?.[1];
  if (!isClaudeAlias(family)) return modelId;
  // A stored official id (pin, role config) whose row was deprecated reads as its successor.
  const moved = movedAliasOwner(family);
  if (moved && moved !== modelId && findModelEntry(modelId)?.status === 'deprecated') return moved;
  // NOTE: Once the alias has moved, an expired learned id must not hand the bare alias back —
  // the CLI could resolve it to the old release; the official id is passed as is.
  if (moved) return modelId;
  const found = await lookupClaudeAlias(family);
  if (found.status !== 'expired' || found.model !== modelId) return modelId;
  log.warn(
    { ...context, alias: family, reason: 'relearn', learnedModel: modelId },
    'passing the Claude alias to relearn its official id',
  );
  return family;
}
