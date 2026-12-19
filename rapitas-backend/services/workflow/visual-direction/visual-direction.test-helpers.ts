/**
 * visual-direction.test-helpers
 *
 * In-memory stand-ins for the DB, the project documents, the model and the
 * question file that the visual-direction tests share. Test support only —
 * never imported by product code.
 */
import { mock } from 'bun:test';

export type Row = Record<string, unknown>;

export interface FakeTask extends Row {
  id: number;
  title: string;
  themeId: number | null;
  status: string;
  workflowStatus: string | null;
}

export interface FakeTransition {
  id: number;
  taskId: number;
  fromStatus: string;
  toStatus: string;
  actor: string;
  cause: string;
  metadata: string;
}

export const state = {
  tasks: [] as FakeTask[],
  transitions: [] as FakeTransition[],
  research: [] as number[],
  questions: new Map<number, string>(),
  docs: {} as Record<string, string | null>,
  prompts: [] as string[],
  activity: [] as Row[],
  failRead: false,
  failModel: false,
  styleOverride: null as null | ((variant: number) => Row),
  rapitas: false,
  statError: false,
  hangModel: false,
};

function matches(row: Row, where: Row | undefined): boolean {
  return Object.entries(where ?? {}).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (cond && typeof cond === 'object') {
      const c = cond as { in?: unknown[] };
      return c.in ? c.in.includes(row[key]) : true;
    }
    return (row[key] ?? null) === cond;
  });
}

const guard = () => {
  if (state.failRead) throw new Error('db down');
};
const withTheme = (t: FakeTask) => ({
  ...t,
  theme: { workingDirectory: '/proj', defaultBranch: 'develop' },
});

export const fakePrisma = {
  task: {
    findUnique: async (a: { where: { id: number } }) => {
      guard();
      const t = state.tasks.find((x) => x.id === a.where.id);
      return t ? withTheme(t) : null;
    },
    findMany: async (a: { where: Row }) => {
      guard();
      return state.tasks.filter((t) => matches(t, a.where));
    },
    updateMany: async (a: { where: Row; data: Row }) => {
      const hit = state.tasks.filter((t) => matches(t, a.where));
      for (const t of hit) Object.assign(t, a.data);
      return { count: hit.length };
    },
    update: async () => ({}),
  },
  workflowTransition: {
    findFirst: async (a: { where: Row }) => {
      guard();
      const rows = state.transitions.filter((t) => matches(t as unknown as Row, a.where));
      return rows[rows.length - 1] ?? null;
    },
    create: async (a: { data: Omit<FakeTransition, 'id'> }) => {
      state.transitions.push({ ...a.data, id: state.transitions.length + 1 });
      return {};
    },
  },
  workflowFile: {
    findFirst: async (a: { where: { taskId: { in: number[] } } }) => {
      guard();
      return state.research.some((id) => a.where.taskId.in.includes(id)) ? { id: 1 } : null;
    },
  },
  agentSession: { findFirst: async () => null },
  activityLog: {
    create: async (a: { data: Row }) => void state.activity.push(a.data),
  },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakePrisma),
};

/** The style fields a well-behaved model returns for one variant. */
export function style(variant: number): Row {
  const n = variant - 1;
  return {
    colors: {
      background: '#ffffff',
      surface: '#f5f5f5',
      text: '#111111',
      muted: '#666666',
      primary: ['#0017c1', '#00703c', '#6750a4'][n],
      onPrimary: '#ffffff',
      border: '#cccccc',
      danger: '#b00020',
    },
    fontFamily: '"Noto Sans JP", sans-serif',
    fontSize: [17, 15, 13][n],
    spaceUnit: [12, 8, 4][n],
    radius: [8, 4, 0][n],
    buttons: {
      formSubmit: 'right',
      dialogConfirm: 'right',
      dialogCancel: 'left',
      primaryAction: 'left',
    },
    fitReason: `理由${variant}`,
  };
}

/** A screen with no style of its own and one button for each placement rule. */
export const SCREEN_HTML =
  '<!doctype html><div data-dialog><button data-place="dialogCancel">戻る</button>' +
  '<button data-place="dialogConfirm">確定</button></div>' +
  '<button data-place="formSubmit">送信</button><button data-place="primaryAction">追加</button>';

/** A model answer in the fence the generator reads. */
export function modelAnswer(variant: number, extra: Row = {}): string {
  return (
    '```json screen-mock\n' +
    JSON.stringify({
      summary: `特徴${variant}`,
      html: SCREEN_HTML,
      ...style(variant),
      ...extra,
    }) +
    '\n```'
  );
}

/** Reset every table between tests. */
export function resetState(): void {
  Object.assign(state, {
    tasks: [],
    transitions: [],
    research: [],
    prompts: [],
    activity: [],
    docs: {},
    failRead: false,
    failModel: false,
    styleOverride: null,
    rapitas: false,
    statError: false,
    hangModel: false,
  });
  state.questions.clear();
}

/** A not-yet-started screen task of theme 5. */
export function uiTask(id: number, over: Partial<FakeTask> = {}): FakeTask {
  return {
    id,
    title: `[UI] 画面${id}`,
    themeId: 5,
    status: 'todo',
    workflowStatus: 'draft',
    acceptanceCriteria: JSON.stringify(['元の条件']),
    goals: null,
    constraints: null,
    haltReason: null,
    juryRunId: null,
    workingDirectory: null,
    ...over,
  };
}

/** Install the module mocks. Call before importing the modules under test. */
export function installMocks(): void {
  // NOTE: Captured before the mock below replaces it, so a test can run the real reader.
  const real =
    require('./visual-direction-presence') as typeof import('./visual-direction-presence');
  const projectDocExists = real.projectDocExists;
  mock.module('./visual-direction-presence', () => ({
    projectDocExists: async (dir: string, name: string) => {
      if (!state.statError) return state.docs[name] != null;
      return projectDocExists(dir, name, null, async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
    },
  }));
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  mock.module('../../../config/logger', () => ({
    createLogger: () => logger,
    logger,
    getBackendLogFilePath: () => '/tmp/backend.log',
  }));
  mock.module('../../../config', () => ({ prisma: fakePrisma, createLogger: () => logger }));
  mock.module('../../../config/database', () => ({
    prisma: fakePrisma,
    ensureDatabaseConnection: async () => {},
  }));
  // NOTE: Spread the real module: bun replaces it whole, and the context builders use more.
  const realFiles = require('../workflow-file-utils') as Record<string, unknown>;
  mock.module('../workflow-file-utils', () => ({
    ...realFiles,
    writeWorkflowFile: async (id: number, _t: string, body: string) =>
      void state.questions.set(id, body),
    readWorkflowFile: async (id: number, type: string) =>
      type === 'question' ? (state.questions.get(id) ?? null) : null,
  }));
  mock.module('../../scheduling/requirements-document-reader', () => ({
    readProjectDoc: async (_d: string, name: string) => state.docs[name] ?? null,
    readRequirementsFile: async () => state.docs['requirements.md'] ?? null,
    readDesignFile: async () => null,
    hasProjectRootFile: async () => false,
    MAX_REQUIREMENTS_BYTES: 512 * 1024,
  }));
  mock.module('../../agents/orchestrator/git-operations/core/git-common-dir', () => ({
    gitCommonDir: async (dir: string) => (dir === '/proj' && !state.rapitas ? 'proj' : 'rapitas'),
  }));
  mock.module('../../communication/notification-service', () => ({
    notifyIntakeQuestionPending: async () => undefined,
  }));
  const realAi = require('../../../utils/ai-client') as Record<string, unknown>;
  mock.module('../../../utils/ai-client', () => ({
    ...realAi,
    sendAIMessage: async (o: { messages: { content: string }[] }) => {
      const prompt = o.messages[0].content;
      state.prompts.push(prompt);
      if (state.failModel) throw new Error('model down');
      if (state.hangModel) await new Promise(() => {});
      const variant = Number(/案の番号: (\d)/.exec(prompt)?.[1] ?? 1);
      return { content: modelAnswer(variant, state.styleOverride?.(variant) ?? {}) };
    },
  }));
}
