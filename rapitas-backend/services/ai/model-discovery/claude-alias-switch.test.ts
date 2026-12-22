/**
 * claude-alias-switch.test
 *
 * Scenes 1-3 of task 2205: after model-overrides.json marks claude-sonnet-5-5
 * deprecated and moves `sonnet` to claude-sonnet-5-6, neither the learned alias
 * nor a route pin may hand 5.5 to the CLI again. Overrides live in a scratch dir.
 */
import { describe, test, expect, mock, spyOn, beforeEach, afterEach } from 'bun:test';

const logger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

type Row = {
  eventType?: string;
  correlationId?: string;
  payload: Record<string, unknown>;
  createdAt: Date;
};
let rows: Row[] = [];
let readMode: 'ok' | 'throw' | 'hang' = 'ok';
mock.module('../../memory/timeline', () => ({
  appendEvent: async (event: { correlationId?: string; payload: Record<string, unknown> }) => {
    rows.push({ ...event, createdAt: new Date() });
    return { id: rows.length };
  },
  queryEvents: async (options: { correlationId?: string; limit?: number }) => {
    if (readMode === 'throw') throw new Error('timeline unavailable');
    if (readMode === 'hang') return new Promise<never>(() => {});
    const events = rows
      .filter((r) => !options.correlationId || r.correlationId === options.correlationId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, options.limit ?? 50);
    return { events, total: events.length, limit: 50, offset: 0 };
  },
  deleteEvents: async () => 0,
}));
let freshModel = 'claude-sonnet-5-6';
mock.module('../smart-model-router', () => ({
  getSmartRoute: async () => ({
    recommendedModel: freshModel,
    recommendedTier: 'standard',
    reason: 'fresh',
  }),
}));

const { resolveClaudeModelName, lookupClaudeAlias } = await import('./claude-alias-map');
const { getStableSmartRoute, _resetStableRouteCache } = await import('../model-route-stability');
const { useScratchDir } = await import('./new-model-discovery.fixtures');
const { writeModelOverrides } = await import('../model-tier-table/model-overrides-store');
const { MODEL_TIER_TABLE } = await import('../model-tier-table/tier-table');
const { assignSeats } = await import('../../agents/verification/jury-seats');
const { judgeModelForReview } = await import('../../workflow/verifier-model-eligibility');

type Scratch = ReturnType<typeof useScratchDir>;
let scratch: Scratch | null = null;
const DAY = 24 * 60 * 60 * 1000;
const OLD = 'claude-sonnet-5-5';
const NEW = 'claude-sonnet-5-6';

/** Writes the overrides the daily switch writes: 5.5 deprecated, 5.6 owns `sonnet`. */
function switchTo56(): void {
  const old = MODEL_TIER_TABLE.find((e) => e.modelId === OLD)!;
  writeModelOverrides([
    { ...old, status: 'deprecated', aliases: [], cliAlias: null },
    { ...old, modelId: NEW, displayName: 'Claude Sonnet 5.6', status: 'current' },
  ]);
}
const learned = (model: string, ageMs = 0): void => {
  rows.push({
    correlationId: 'claude_alias_sonnet',
    payload: { alias: 'sonnet', model },
    createdAt: new Date(Date.now() - ageMs),
  });
};

beforeEach(() => {
  rows = [];
  readMode = 'ok';
  freshModel = NEW;
  _resetStableRouteCache();
  scratch = useScratchDir();
});
afterEach(() => {
  scratch?.cleanup();
  scratch = null;
});

describe('scene 1: sonnet moved to 5.6', () => {
  test('scene1: moved alias ignores fresh deprecated learned value', async () => {
    switchTo56();
    learned(OLD);
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
  test('scene1: moved alias without learning returns official id', async () => {
    switchTo56();
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
  test('scene1: expired learning on moved alias', async () => {
    switchTo56();
    learned(OLD, 7 * DAY + 60_000);
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
  test('scene1: unavailable lookup on moved alias', async () => {
    switchTo56();
    readMode = 'throw';
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
  test('moved alias keeps a current learned value', async () => {
    switchTo56();
    learned(NEW);
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
  test('a stored official 5.5 is read as 5.6 once 5.5 is deprecated', async () => {
    switchTo56();
    expect(await resolveClaudeModelName(OLD, {})).toBe(NEW);
  });
  test('lookup reports a deprecated learned id as superseded', async () => {
    switchTo56();
    learned(OLD);
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'superseded', model: OLD });
  });
  test('moved alias without current owner keeps alias', async () => {
    const old = MODEL_TIER_TABLE.find((e) => e.modelId === OLD)!;
    writeModelOverrides([{ ...old, status: 'deprecated' }]);
    expect(await resolveClaudeModelName('sonnet', {})).toBe('sonnet');
  });
});

describe('scene 2: no overrides', () => {
  test('scene2: no overrides keeps alias and learned value', async () => {
    expect(await resolveClaudeModelName('sonnet', {})).toBe('sonnet');
    learned(OLD);
    expect(await resolveClaudeModelName('sonnet', {})).toBe(OLD);
    expect(await resolveClaudeModelName(OLD, {})).toBe(OLD);
  });
});

describe('scene 3: pin made before the switch', () => {
  const pin = (model: string): void => {
    rows.push({
      correlationId: 'route_9_verifier',
      eventType: 'model_route_pin',
      payload: {
        role: 'verifier',
        decision: { recommendedModel: model, recommendedTier: 'standard', reason: 'pinned' },
      },
      createdAt: new Date(),
    });
  };

  test('scene3: pin to deprecated model is discarded', async () => {
    switchTo56();
    pin(OLD);
    const got = await getStableSmartRoute(9, 'verifier', {});
    expect(got.recommendedModel).toBe(NEW);
  });
  test('pin to current model is kept', async () => {
    pin(OLD);
    const got = await getStableSmartRoute(9, 'verifier', {});
    expect(got.recommendedModel).toBe(OLD);
  });
  test('pin to unregistered model is kept', async () => {
    pin('some-unlisted-model');
    const got = await getStableSmartRoute(9, 'verifier', {});
    expect(got.recommendedModel).toBe('some-unlisted-model');
  });
});

describe('scene 3 read failure and jury seats', () => {
  test('a failing pin read routes fresh to 5.6', async () => {
    switchTo56();
    readMode = 'throw';
    const got = await getStableSmartRoute(9, 'verifier', {});
    expect(got.recommendedModel).toBe(NEW);
  });
  test('scene1: jury seat model is the current official id', () => {
    const executorModel = NEW;
    const seatModels = () => {
      const { reviewers, verifier } = assignSeats({
        providers: ['claude'],
        auxMode: 'cli',
        executorModel,
      });
      return [...reviewers, verifier].map((s) => s.model);
    };
    // Control: the switch is what puts 5.6 on a seat, not the executor's own id.
    const before = seatModels();
    switchTo56();
    const after = seatModels();
    expect(after).not.toContain(OLD);
    expect(after).toContain(NEW);
    expect(before).not.toContain(NEW);
  });
});

describe('scene 3: pin made before the switch, then judged', () => {
  const executor = { modelId: NEW, vendor: 'anthropic', tier: 'standard', verified: true } as const;

  test('scene3: getStableSmartRoute re-routes after the switch and the review is eligible', async () => {
    freshModel = OLD;
    const first = await getStableSmartRoute(9, 'verifier', {});
    expect(first.recommendedModel).toBe(OLD);
    expect(judgeModelForReview('verifier', OLD, executor).ok).toBe(true);
    switchTo56();
    // The pin now sits in process memory, as it would across a daily switch.
    freshModel = NEW;
    const second = await getStableSmartRoute(9, 'verifier', {});
    expect(second.recommendedModel).toBe(NEW);
    expect(judgeModelForReview('verifier', second.recommendedModel, executor).ok).toBe(true);
    // Control: staying on 5.5 would be the ineligible hold the task describes.
    expect(judgeModelForReview('verifier', OLD, executor)).toMatchObject({
      ok: false,
      kind: 'not_review',
    });
  });
});

describe('TTL boundary and read timeout', () => {
  const T0 = 1_800_000_000_000;
  const at = (offsetMs: number) => spyOn(Date, 'now').mockReturnValue(T0 + offsetMs);

  test('exactly 7 days is still fresh, one ms later is expired', async () => {
    rows.push({
      correlationId: 'claude_alias_sonnet',
      payload: { alias: 'sonnet', model: NEW },
      createdAt: new Date(T0),
    });
    switchTo56();
    const exact = at(7 * DAY);
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'fresh', model: NEW });
    exact.mockRestore();
    const over = at(7 * DAY + 1);
    expect(await lookupClaudeAlias('sonnet')).toEqual({ status: 'expired', model: NEW });
    over.mockRestore();
  });

  test('scene1: a timed-out lookup on a moved alias still resolves to 5.6', async () => {
    switchTo56();
    readMode = 'hang';
    expect(await resolveClaudeModelName('sonnet', {})).toBe(NEW);
  });
});

describe('moved alias: the new official id survives an expired learned value', () => {
  const stale = () => learned(NEW, 7 * DAY + 1);
  const pinTo = (model: string) =>
    rows.push({
      correlationId: 'route_9_verifier',
      eventType: 'model_route_pin',
      payload: {
        role: 'verifier',
        decision: { recommendedModel: model, recommendedTier: 'standard', reason: 'pinned' },
      },
      createdAt: new Date(),
    });

  test('scene1: a jury seat id is kept when its learned value is 7 days + 1 ms old', async () => {
    switchTo56();
    stale();
    const { reviewers, verifier } = assignSeats({
      providers: ['claude'],
      auxMode: 'cli',
      executorModel: NEW,
    });
    for (const seat of [...reviewers, verifier]) {
      if (seat.model === NEW) expect(await resolveClaudeModelName(seat.model, {})).toBe(NEW);
    }
  });
  test('scene1: a current pin to 5.6 is kept and resolved to the official id', async () => {
    switchTo56();
    stale();
    pinTo(NEW);
    const got = await getStableSmartRoute(9, 'verifier', {});
    expect(got.recommendedModel).toBe(NEW);
    expect(await resolveClaudeModelName(got.recommendedModel, {})).toBe(NEW);
  });
  test('scene1: a role config saved as 5.6 stays 5.6 with an expired learned value', async () => {
    switchTo56();
    stale();
    expect(await resolveClaudeModelName(NEW, {})).toBe(NEW);
  });
  test('scene1: a stored 5.6 stays 5.6 when the learned read fails or hangs', async () => {
    switchTo56();
    readMode = 'throw';
    expect(await resolveClaudeModelName(NEW, {})).toBe(NEW);
    readMode = 'hang';
    expect(await resolveClaudeModelName(NEW, {})).toBe(NEW);
  });
  test('scene2: without overrides an expired official id still relearns via the alias', async () => {
    learned(OLD, 7 * DAY + 1);
    expect(await resolveClaudeModelName(OLD, {})).toBe('sonnet');
  });
});
