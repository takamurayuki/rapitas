/**
 * jury-seats-light.test
 *
 * Who sits on the light jury (`assignSeats` with `profile: 'light'`): reviewers
 * fixed at standard whatever the executor, the verifier unchanged. The route
 * that uses it is covered by light-seat-run.test.ts.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { assignSeats } from '../../services/agents/verification/jury-seats';
import { executorRefOf } from '../../services/ai/model-tier-table/seat-planner';
import { __resetCooldowns } from '../../services/ai/provider-cooldown';

const HEAVY = ['gpt-6-astra', 'claude-opus-5-5'];
const LIGHT = ['gpt-6.1-sol', 'claude-sonnet-5-5'];

beforeEach(() => {
  __resetCooldowns();
  delete process.env.RAPITAS_JURY_MODELS;
});

describe('assignSeats の light', () => {
  const reviewers = (executor: string, providers: Array<'claude' | 'chatgpt'>, light = true) =>
    assignSeats({
      auxMode: 'cli',
      providers,
      executor: executorRefOf(executor),
      ...(light ? { profile: 'light' as const } : {}),
    }).reviewers.map((s) => s.model);

  it.each(['claude-opus-5-5', 'claude-sonnet-5-5'])('実行役 %s でも sol と sonnet', (executor) => {
    expect(reviewers(executor, ['claude', 'chatgpt'])).toEqual(LIGHT);
  });

  it('単一ベンダーは別の2モデル', () => {
    expect(reviewers('claude-opus-5-5', ['claude'])).toEqual([
      'claude-sonnet-5-5',
      'claude-opus-5-5',
    ]);
  });

  it('検証席は今のまま premium', () => {
    const seating = assignSeats({
      auxMode: 'cli',
      providers: ['claude', 'chatgpt'],
      executor: executorRefOf('claude-sonnet-5-5'),
      profile: 'light',
    });
    expect(seating.plan.seats.map((s) => s.requiredTier)).toEqual([
      'standard',
      'standard',
      'premium',
    ]);
  });

  it('profile なしの割り当ては変わらない', () => {
    expect(reviewers('claude-opus-5-5', ['claude', 'chatgpt'], false)).toEqual(HEAVY);
  });
});
