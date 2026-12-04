/**
 * workflow-cli-executor.resume-prompt.test
 *
 * Task 1779: a resumed CLI session already holds the previous instructions, so
 * executeCLIAgent sends only what changed plus the bounce feedback. The real
 * prompt builder is used; the context parts are registered the way
 * buildExecutionContext registers them.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import {
  wf,
  spies,
  resetWfMockState,
  installWorkflowCliExecutorMocks,
} from '../../tests/helpers/workflow-cli-executor-mock-state';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';

installWorkflowCliExecutorMocks();

let resumeSessionId: string | null = null;
let coldStartReason = 'no_prior_session';
mock.module('./phase-session-resume', () => ({
  resolvePhaseResumeDecision: async () => ({ sessionId: resumeSessionId, coldStartReason }),
}));

const { executeCLIAgent } = await import('./workflow-cli-executor');
const { PromptSections, registerContextSections } = await import('./resume-prompt/prompt-sections');

type Role = 'implementer' | 'verifier';

interface Inputs {
  taskInfo: string;
  goal: string;
  research: string;
  plan: string;
  question: string;
  feedback: string;
  note: string;
}

const SYSTEM_PROMPT = `SYSTEM_PROMPT_HEAD ${'守ること。'.repeat(1500)}`;
const BASE: Inputs = {
  taskInfo: '# タスク情報\nTASK_INFO_V1',
  goal: '## 受け入れ基準\nCRITERIA_V1',
  research: `# 調査結果\n${'調査した事実。'.repeat(1500)}`,
  plan: `# 実装計画\nPLAN_V1 ${'手順を実行する。'.repeat(1500)}`,
  question: '## 回答\nANSWER_V1',
  feedback: '# 検証からの差し戻し\nFEEDBACK: 境界値のテストが無い',
  note: 'UNREGISTERED_NOTE_V1',
};

function buildContext(inputs: Inputs): string {
  const s = new PromptSections();
  let ctx = s.add('taskInfo', inputs.taskInfo);
  ctx += s.add('goalAnchor', `\n\n${inputs.goal}`);
  ctx += s.add('research', `\n\n${inputs.research}`);
  ctx += s.add('plan', `\n\n${inputs.plan}`);
  if (inputs.question) ctx += s.add('question', `\n\n${inputs.question}`);
  ctx += s.add('verifyFeedback', `\n\n${inputs.feedback}`, { policy: 'always' });
  ctx += `\n\n${inputs.note}`;
  registerContextSections(ctx, s.list());
  return ctx;
}

let storedMetadata: string | null = null;

/** Behaves like the metadata column: a record is stored, or cleared only if present. */
async function fakeSessionWrite(args: { data: { metadata?: string | null } }) {
  const { metadata } = args.data;
  if (metadata === undefined) return { count: 1 };
  if (metadata === null && storedMetadata === null) return { count: 0 };
  storedMetadata = metadata;
  return { count: 1 };
}

/** The record-clearing writes the executor issued so far. */
function clearCalls(): { where: unknown; data: { metadata: null } }[] {
  const calls = spies.agentSessionUpdate.mock.calls as unknown as [
    { where: unknown; data: { metadata: null } },
  ][];
  return calls.map((c) => c[0]).filter((a) => a.data.metadata === null);
}

async function run(
  inputs: Inputs = BASE,
  opts: { role?: Role; context?: string; forceFullPrompt?: boolean; agentType?: string } = {},
): Promise<{ description: string; freshSessionPrompt?: string }> {
  const role = opts.role ?? 'implementer';
  const transition: RoleTransition = { role, outputFile: null, nextStatus: 'verify_done' };
  spies.executeTask.mockClear();
  await executeCLIAgent(
    1,
    { title: 'Finish the thing', description: 'desc' },
    { id: 1, agentType: opts.agentType ?? 'claude-code', name: 'Agent', modelId: 'm' },
    SYSTEM_PROMPT,
    opts.context ?? buildContext(inputs),
    transition,
    'ja',
    (): Promise<WorkflowAdvanceResult> =>
      Promise.resolve({ success: true, role, status: 'verify_done' }),
    () => Promise.resolve({ id: 42 }),
    undefined,
    opts.forceFullPrompt,
  );
  const [task, options] = spies.executeTask.mock.calls[0] as unknown as [
    { description: string },
    { freshSessionPrompt?: string },
  ];
  return { description: task.description, freshSessionPrompt: options.freshSessionPrompt };
}

/** The metadata strings the executor wrote to AgentSession so far. */
function recordedMetadata(): string[] {
  return (spies.agentSessionUpdate.mock.calls as unknown as [{ data: { metadata?: string } }][])
    .map((c) => c[0].data.metadata)
    .filter((m): m is string => typeof m === 'string');
}

/** First (cold) run records the hashes; the next run resumes that session. */
async function recordThenResume(first: Inputs = BASE, role: Role = 'implementer') {
  resumeSessionId = null;
  const cold = await run(first, { role });
  storedMetadata = recordedMetadata().at(-1) ?? null;
  resumeSessionId = 'cli-1';
  coldStartReason = 'resumed';
  spies.agentSessionUpdate.mockClear();
  return cold;
}

beforeEach(() => {
  resetWfMockState();
  resumeSessionId = null;
  coldStartReason = 'no_prior_session';
  storedMetadata = null;
  wf.executeTaskImpl = async () => ({ success: true, output: 'ok', claudeSessionId: 'cli-1' });
  spies.agentExecutionFindFirst.mockImplementation((async () =>
    storedMetadata === null
      ? null
      : { id: 1, session: { metadata: storedMetadata } }) as unknown as () => Promise<null>);
  spies.agentSessionUpdate.mockImplementation(fakeSessionWrite as never);
});

describe('resumed session — body case table', () => {
  test.each(['implementer', 'verifier'] as const)(
    '%s: nothing changed → short body with the feedback and without the full instructions',
    async (role) => {
      const cold = await recordThenResume(BASE, role);
      const next = await run(BASE, { role });
      expect(next.description).toContain('前回の指示はそのまま有効です');
      expect(next.description).toContain('FEEDBACK: 境界値のテストが無い');
      expect(next.description).not.toContain('SYSTEM_PROMPT_HEAD');
      expect(next.description).not.toContain('PLAN_V1');
      expect(next.description).not.toContain('CRITERIA_V1');
      expect(next.freshSessionPrompt).toBe(cold.description);
    },
  );

  test('the short body is at most 20% of the full body of the same task', async () => {
    const cold = await recordThenResume();
    const next = await run();
    expect(cold.description.length).toBeGreaterThan(30_000);
    expect(next.description.length).toBeLessThanOrEqual(cold.description.length * 0.2);
  });

  test.each([
    ['plan.md', { plan: '# 実装計画\nPLAN_V2 新しい手順\nPLAN_V2_END' }, 'PLAN_V2_END'],
    ['acceptance criteria', { goal: '## 受け入れ基準\nCRITERIA_V2' }, 'CRITERIA_V2'],
    ['question.md answer', { question: '## 回答\nANSWER_V2' }, 'ANSWER_V2'],
    ['task description', { taskInfo: '# タスク情報\nTASK_INFO_V2' }, 'TASK_INFO_V2'],
    ['unregistered text (scaffold)', { note: 'UNREGISTERED_NOTE_V2' }, 'UNREGISTERED_NOTE_V2'],
  ] as const)('%s changed → the new content is included', async (_name, change, expected) => {
    await recordThenResume();
    const next = await run({ ...BASE, ...change });
    expect(next.description).toContain(expected);
    expect(next.description).toContain('FEEDBACK: 境界値のテストが無い');
    expect(next.description).not.toContain('SYSTEM_PROMPT_HEAD');
  });

  test('a section that disappeared is listed as no longer present', async () => {
    await recordThenResume();
    const next = await run({ ...BASE, question: '' });
    expect(next.description).toContain('今回は存在しない節');
    expect(next.description).toContain('question.md');
  });
});

describe('full body (safe side)', () => {
  test('not resuming → full body, no fresh-session copy', async () => {
    const result = await run();
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(result.description).toContain('PLAN_V1');
    expect(result.freshSessionPrompt).toBeUndefined();
  });

  test.each([
    ['no previous record', null],
    ['broken JSON', '{not json'],
    ['another version', '{"resumePrompt":{"version":99,"parts":{}}}'],
    ['no parts', '{"resumePrompt":{"version":1}}'],
  ])('%s → full body', async (_name, metadata) => {
    resumeSessionId = 'cli-1';
    storedMetadata = metadata;
    const result = await run();
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(result.freshSessionPrompt).toBeUndefined();
  });

  // Nothing matches the record, so the "short" body would carry every part plus
  // its own header: not shorter, hence the full body.
  test('a short body that would not be shorter than the full one → full body', async () => {
    resumeSessionId = 'cli-1';
    storedMetadata = '{"resumePrompt":{"version":1,"parts":{}}}';
    const result = await run();
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(result.description).not.toContain('前回の指示はそのまま有効です');
    expect(result.freshSessionPrompt).toBeUndefined();
  });

  test('reading the record throws → full body and the run continues', async () => {
    await recordThenResume();
    spies.agentExecutionFindFirst.mockImplementation(() => Promise.reject(new Error('db down')));
    const result = await run();
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
  });

  test('a context with no registered parts → full body', async () => {
    await recordThenResume();
    const result = await run(BASE, { context: 'never registered' });
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
  });

  test('forceFullPrompt (workflow-level agent switch) → full body', async () => {
    await recordThenResume();
    const result = await run(BASE, { forceFullPrompt: true });
    expect(result.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(result.description).toContain('PLAN_V1');
    expect(result.freshSessionPrompt).toBeUndefined();
  });
});

describe('recording the part hashes', () => {
  test('CLI success is recorded even when the phase itself fails', async () => {
    spies.agentSessionUpdate.mockClear();
    wf.evaluateCompletionGateImpl = async () => ({ allow: false, reason: 'no diff' });
    await run(BASE, { role: 'verifier' });
    expect(recordedMetadata()).toHaveLength(1);
    const parsed = JSON.parse(recordedMetadata()[0]!);
    expect(parsed.resumePrompt.version).toBe(1);
    expect(typeof parsed.resumePrompt.parts.plan).toBe('string');
    expect(recordedMetadata()[0]).not.toContain('PLAN_V1');
  });

  test.each([
    ['CLI failure', { success: false, output: '', claudeSessionId: 'cli-1' }],
    ['waiting for input', { success: true, waitingForInput: true, claudeSessionId: 'cli-1' }],
    ['no session id', { success: true, output: 'ok' }],
  ])('%s → nothing is recorded', async (_name, result) => {
    wf.executeTaskImpl = async () => result;
    await run();
    expect(recordedMetadata()).toHaveLength(0);
  });

  test('short body answered by a different session id → not recorded', async () => {
    await recordThenResume();
    wf.executeTaskImpl = async () => ({ success: true, output: 'ok', claudeSessionId: 'cli-2' });
    await run();
    expect(recordedMetadata()).toHaveLength(0);
  });

  test('a non claude-code agent records nothing', async () => {
    await run(BASE, { agentType: 'codex' });
    expect(recordedMetadata()).toHaveLength(0);
  });

  test('a failing metadata write does not fail the phase', async () => {
    spies.agentSessionUpdate.mockImplementation(() => Promise.reject(new Error('write failed')));
    const result = await run();
    expect(result.description).toContain('PLAN_V1');
  });
});

// A resumed run that fails leaves its content in the conversation; if the record
// survived, reverting the plan would look unchanged and never be sent.
describe('consuming the record before resuming', () => {
  test.each([
    ['short body', undefined],
    ['full body (parts not found)', 'never registered'],
  ])('failed resume with the %s, then a revert → full body', async (_name, context) => {
    await recordThenResume();
    wf.executeTaskImpl = async () => ({ success: false, output: '', claudeSessionId: 'cli-1' });
    await run({ ...BASE, plan: '# 実装計画\nPLAN_V2' }, { context });
    wf.executeTaskImpl = async () => ({ success: true, output: 'ok', claudeSessionId: 'cli-1' });
    const next = await run(BASE);
    expect(next.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(next.description).toContain('PLAN_V1');
  });

  test('a forced full run also clears the records of this task and role', async () => {
    await recordThenResume();
    await run(BASE, { forceFullPrompt: true });
    expect(clearCalls()).toHaveLength(1);
    expect(clearCalls()[0]!.where).toEqual({
      mode: 'workflow-implementer',
      config: { taskId: 1 },
      metadata: { startsWith: '{"resumePrompt"' },
    });
  });

  test.each([
    ['throws', () => Promise.reject(new Error('db down'))],
    ['matches no row (another run took it)', () => Promise.resolve({ count: 0 })],
  ])('clearing %s → full body and the run continues', async (_name, clear) => {
    await recordThenResume();
    spies.agentSessionUpdate.mockImplementation(((args: { data: { metadata?: string | null } }) =>
      args.data.metadata === null ? clear() : fakeSessionWrite(args)) as never);
    const next = await run();
    expect(next.description).toContain('SYSTEM_PROMPT_HEAD');
    expect(next.freshSessionPrompt).toBeUndefined();
  });

  test('not resuming → nothing is cleared', async () => {
    await run();
    expect(clearCalls()).toHaveLength(0);
  });
});
