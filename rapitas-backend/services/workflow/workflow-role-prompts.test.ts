import { describe, expect, test } from 'bun:test';
import { buildRoleTexts } from './workflow-role-prompts';
import { buildWorkflowDisabledSection } from '../../routes/agents/execution/shared/instruction-workflow-disabled';

describe('verification result lookup instructions', () => {
  test.each(['ja', 'en'] as const)(
    'expands the recovery URL for %s without an unresolved task placeholder',
    (language) => {
      const texts = buildRoleTexts(915, { title: 'Probe', description: null }, language);
      expect(texts.implementer.constraints).toContain(
        '/workflow/tasks/915/run-verification/latest',
      );
      expect(texts.implementer.constraints).not.toContain('${taskId}');
      expect(texts.implementer.constraints).toContain('runId');
      expect(texts.implementer.constraints).toContain('checks[].ran');
      expect(texts.verifier.instruction).toContain('checks[].ran');
    },
  );
});

describe('shell exit-code safety rule (task 916)', () => {
  test.each(['ja', 'en'] as const)(
    'is included in implementer and verifier prompts for %s',
    (language) => {
      const texts = buildRoleTexts(916, { title: 'Probe', description: null }, language);
      expect(texts.implementer.constraints).toContain('run-checked.cjs');
      expect(texts.verifier.instruction).toContain('run-checked.cjs');
      const pipeKeyword = language === 'ja' ? 'パイプ' : 'pipe';
      expect(texts.implementer.constraints).toContain(pipeKeyword);
      expect(texts.verifier.instruction).toContain(pipeKeyword);
    },
  );
});

describe('plan-phase question-firing criteria + kind guidance (task 965)', () => {
  test.each(['ja', 'en'] as const)(
    'planner instruction includes the firing criteria and kind guidance for %s',
    (language) => {
      const texts = buildRoleTexts(965, { title: 'Probe', description: null }, language);
      const roundKeyword = language === 'ja' ? '1ラウンド' : 'ONE round';
      const incompatibleKeyword = language === 'ja' ? '互換不能' : 'incompatible';
      expect(texts.planner.instruction).toContain(roundKeyword);
      expect(texts.planner.instruction).toContain(incompatibleKeyword);
      expect(texts.planner.instruction).toContain('execution_continuation');
      expect(texts.planner.instruction).toContain('completion_confirmation');
    },
  );
});

describe('planner completion-criteria verifiability guidance (task 933)', () => {
  test('is included in the ja planner instruction', () => {
    const texts = buildRoleTexts(933, { title: 'Probe', description: null }, 'ja');
    expect(texts.planner.instruction).toContain('許可されたツール操作');
    expect(texts.planner.instruction).toContain('本番相当環境での実測');
  });

  test('is included in the en planner instruction', () => {
    const texts = buildRoleTexts(933, { title: 'Probe', description: null }, 'en');
    expect(texts.planner.instruction).toContain('permitted to run');
    expect(texts.planner.instruction).toContain('production-equivalent environment');
  });
});

describe('ad-hoc verification script prohibition (task 1111)', () => {
  test.each(['ja', 'en'] as const)(
    'implementer constraints steer pure-function checks toward *.test.ts for %s',
    (language) => {
      const texts = buildRoleTexts(1111, { title: 'Probe', description: null }, language);
      const adHocKeyword =
        language === 'ja' ? 'アドホックな検証スクリプト' : 'ad-hoc verification scripts';
      const existingTestKeyword =
        language === 'ja' ? '既存の `*.test.ts`' : 'existing or new `*.test.ts`';
      expect(texts.implementer.constraints).toContain(adHocKeyword);
      expect(texts.implementer.constraints).toContain(existingTestKeyword);
      expect(texts.implementer.constraints).toContain('bun test --isolate');
    },
  );
});

describe('primary checkout guidance wiring (task 1116)', () => {
  test.each(['ja', 'en'] as const)('is appended to implementer and verifier for %s', (language) => {
    const texts = buildRoleTexts(1116, { title: 'Probe', description: null }, language);
    expect(texts.implementer.constraints).toContain('git -C <primary>');
    expect(texts.implementer.constraints).toContain('git branch --show-current');
    expect(texts.verifier.instruction).toContain('git -C <primary>');
    expect(texts.implementer.constraints).toContain('PID');
  });
});

// Task 1582: run 7975 started Monitor, wrote "waiting for runId 94d7787b…" and
// ended its turn; under `--print` nothing wakes it, so the run counted as done
// before the verdict. The implementer must wait in the foreground instead.
describe('self-verification is awaited in the foreground (task 1582)', () => {
  const expectations = {
    ja: [
      'Monitor',
      'ScheduleWakeup',
      'run_in_background',
      'Start-Process',
      '--print',
      'waitSeconds=90',
      '--max-time 110',
      '900秒',
      '`status` が `running` の間は番を終えない',
      '未確定',
    ],
    en: [
      'Monitor',
      'ScheduleWakeup',
      'run_in_background',
      'Start-Process',
      '--print',
      'waitSeconds=90',
      '--max-time 110',
      '900 seconds',
      'do not end your turn while `status` is `running`',
      'unconfirmed',
    ],
  } as const;

  test.each(['ja', 'en'] as const)(
    'the %s implementer constraints carry the procedure',
    (language) => {
      const texts = buildRoleTexts(1582, { title: 'Probe', description: null }, language);
      for (const phrase of expectations[language]) {
        expect(texts.implementer.constraints).toContain(phrase);
      }
      expect(texts.implementer.constraints).toContain(
        'http://127.0.0.1:3001/workflow/tasks/1582/run-verification',
      );
    },
  );

  test.each(['ja', 'en'] as const)(
    'the %s constraints no longer tell the agent to poll every 20 seconds',
    (language) => {
      const texts = buildRoleTexts(1582, { title: 'Probe', description: null }, language);
      expect(texts.implementer.constraints).not.toContain(
        language === 'ja' ? '20秒間隔' : 'every 20 seconds',
      );
    },
  );

  test('the prompt types stay importable from workflow-role-prompts', async () => {
    const mod = await import('./workflow-role-prompt-types');
    expect(typeof mod).toBe('object');
  });
});

// Task 2153: the verifier's own text never told it to poll; the only
// self-verification wait outside the implementer is the workflow-disabled
// single-run section, which now uses the same waitSeconds GET.
describe('verifier and workflow-disabled wait wording (task 2153)', () => {
  test('workflow-disabled section uses waitSeconds', () => {
    const text = buildWorkflowDisabledSection(2153);
    expect(text).not.toContain('10秒おき');
    expect(text).not.toMatch(/sleep/i);
    expect(text).toContain('waitSeconds=90');
    expect(text).toContain('--max-time 110');
    expect(text).toContain('900秒');
    expect(text).toContain('POST は繰り返さないでください');
    expect(text).toContain('http://127.0.0.1:3001/workflow/tasks/2153/run-verification');
  });

  test.each(['ja', 'en'] as const)('verifier role text has no polling instruction (%s)', (l) => {
    const texts = buildRoleTexts(2153, { title: 'Probe', description: null }, l);
    const text = texts.verifier.instruction;
    expect(text).not.toMatch(/sleep|10秒おき|every 10 seconds/i);
    // NOTE: The verifier may read the result with the one held GET (`waitSeconds=90`, the wait
    // task 2153 settled on) since the ready-made read command landed. Every waitSeconds must be
    // that held form, never a shorter poll interval.
    const waits = text.match(/waitSeconds=\d+/g) ?? [];
    expect(waits.every((w) => w === 'waitSeconds=90')).toBe(true);
    if (waits.length > 0) expect(text).toContain('--max-time 110');
  });
});

describe('implementer role prompt result retrieval (task 2195)', () => {
  test('implementer role prompt includes the stdout-first result retrieval text', () => {
    const texts = buildRoleTexts(2195, { title: 'Probe', description: null }, 'ja');
    expect(texts.implementer.constraints).toContain('標準出力');
    expect(texts.implementer.constraints).toContain('.wf-verify-<runId>.json');
  });
});
