/**
 * content-prep — unreadable verify-claim is refused before anything is saved
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let written: string[] = [];
let transitions: unknown[] = [];
let beforePersistCalls = 0;
const noop = () => {};
let warnThrows = false;
let detectorThrows = false;
const logger = {
  info: noop,
  warn: () => {
    if (warnThrows) throw new Error('logger down');
  },
  error: noop,
  debug: noop,
};

mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  sliceFromReportHeading: (content: string) => content,
  writeWorkflowFile: async (_taskId: number, _type: string, content: string) => {
    written.push(content);
    return content;
  },
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (t: unknown) => {
    transitions.push(t);
  },
}));
mock.module('../../../../services/workflow/phase-critic/critic-rejection-guard', () => ({
  checkRejectedResave: async () => ({ isResave: false }),
}));

// Captured before mock.module: bun rebinds the namespace, so calling it later would recurse.
const { describeUnreadableClaim: realDescribe, ...otherDetail } =
  await import('../../../../services/workflow/verify-claim.unreadable-detail');
mock.module('../../../../services/workflow/verify-claim.unreadable-detail', () => ({
  ...otherDetail,
  describeUnreadableClaim: (content: string) => {
    if (detectorThrows) throw new Error('detector down');
    return realDescribe(content);
  },
}));

const { prepareAndPersistContent } = await import('./content-prep');

const GOOD =
  '{"version":1,"overall":"success","runId":"r","sha":"s","tests":{"ran":true,"failed":0,"passed":1},"criteria":[]}';
const BROKEN = [
  '# 検証レポート',
  '',
  '```json:verify-claim',
  '{"version":1,"criteria":[{"index":1,"status":"met","evidence":"x ^=======,',
  '```',
  ' を実行。出力0件、exit 1（該当なし）。"},',
].join('\n');

const save = (content: string, fileType: 'verify' | 'report' = 'verify') =>
  prepareAndPersistContent({
    taskId: 1873,
    fileType,
    body: { content },
    currentStatusForGuard: 'in_progress',
    beforePersist: async () => {
      beforePersistCalls++;
    },
  });

beforeEach(() => {
  written = [];
  transitions = [];
  beforePersistCalls = 0;
  warnThrows = false;
  detectorThrows = false;
});

describe('content-prep claim-malformed', () => {
  test('claim-malformed: rejects unreadable claim with 422 and leaves state untouched', async () => {
    const out = await save(BROKEN);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.status).toBe(422);
    const body = out.body as { error: string; claim: Record<string, unknown> };
    expect(typeof body.error).toBe('string');
    expect(body.claim.startLine).toBe(3);
    expect(body.claim.endLine).toBe(5);
    expect(String(body.claim.spill).startsWith('\n を実行')).toBe(true);
    expect(typeof body.claim.reason).toBe('string');
    expect(written).toHaveLength(0);
    expect(transitions).toHaveLength(0);
    expect(beforePersistCalls).toBe(0);
  });

  test('claim-malformed: no claim block is saved as before', async () => {
    const out = await save('# 検証レポート\n\n本文');
    expect(out.ok).toBe(true);
    expect(written).toHaveLength(1);
  });

  test('claim-malformed: readable claim is saved as before', async () => {
    const out = await save(`# r\n\n\`\`\`json:verify-claim\n${GOOD}\n\`\`\`\n`);
    expect(out.ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(beforePersistCalls).toBe(1);
  });

  test('claim-malformed: other malformed kinds are still saved', async () => {
    const unclosed = '```json:verify-claim\n{"a":';
    const multiple = '```json:verify-claim\n{}\n```\n```json:verify-claim\n{}\n```\n';
    const wrongType = '```json:verify-claim\n{"version":2}\n```\n';
    for (const c of [unclosed, multiple, wrongType]) expect((await save(c)).ok).toBe(true);
    expect(written).toHaveLength(3);
  });

  test('claim-malformed: only verify is checked', async () => {
    expect((await save(BROKEN, 'report')).ok).toBe(true);
  });

  test('claim-malformed: a throwing logger does not cancel the refusal', async () => {
    warnThrows = true;
    const out = await save(BROKEN);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.status).toBe(422);
    expect(written).toHaveLength(0);
    expect(beforePersistCalls).toBe(0);
  });

  test('claim-malformed: detector error refuses the save instead of persisting', async () => {
    detectorThrows = true;
    for (const body of [
      BROKEN,
      `# r\n\n\`\`\`json:verify-claim\n${GOOD}\n\`\`\`\n`,
      '# no claim',
    ]) {
      const out = await save(body);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.status).toBe(503);
    }
    expect(written).toHaveLength(0);
    expect(transitions).toHaveLength(0);
    expect(beforePersistCalls).toBe(0);
  });

  test('claim-malformed: a throwing logger on the detector error path still refuses', async () => {
    detectorThrows = true;
    warnThrows = true;
    const out = await save(BROKEN);
    expect(out.ok).toBe(false);
    expect(written).toHaveLength(0);
  });

  test('claim-malformed: refusal body is built from static guide text', async () => {
    const out = await save(BROKEN);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(String((out.body as { error: string }).error)).toContain('書き方:');
  });
});
