/**
 * intent-router.test
 *
 * One sentence in, one destination out.
 *
 * The property that keeps this safe is that routing writes nothing — every
 * destination is a read, and the two that can change anything (filing a task,
 * deleting tasks) ask for confirmation of their own afterwards. So a wrong
 * route costs a wasted read and nothing else, which is why the model is
 * allowed to decide at all.
 *
 * What it must never do is guess when it does not know. "Unknown" leaves the
 * tabs doing what they already did; a confident wrong answer sends the user
 * somewhere they did not ask for and hides that it happened.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

let reply: string | Error = '{}';
let sent: { systemPrompt?: string; content: string }[] = [];

mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { systemPrompt?: string; messages: { content: string }[] }) => {
    sent.push({
      systemPrompt: o.systemPrompt,
      content: o.messages.map((m) => m.content).join('\n'),
    });
    if (reply instanceof Error) throw reply;
    return { content: reply, tokensUsed: 0 };
  },
}));

const { routeIntent, ROUTABLE_INTENTS } = await import('./intent-router');

const says = (intent: string, reason = 'なんとなく') => JSON.stringify({ intent, reason });

beforeEach(() => {
  // Bun loads .env: a developer's opt-in must not make this file call a real local model.
  delete process.env.RAPITAS_AUX_SHADOW_LOCAL;
  sent = [];
  reply = says('create');
});

describe('choosing a destination', () => {
  test.each([...ROUTABLE_INTENTS])('accepts %s', async (intent) => {
    reply = says(intent);
    const out = await routeIntent('なにか', true);
    expect(out?.intent).toBe(intent);
  });

  // Anything outside the declared set is a destination that does not exist.
  test('refuses an intent it does not have', async () => {
    reply = says('launchRockets');
    expect(await routeIntent('なにか', true)).toBeNull();
  });

  test('carries the reason, so a wrong turn is readable', async () => {
    reply = says('ask', '件数を尋ねているため');
    const out = await routeIntent('ブロックは何件？', true);
    expect(out?.reason).toBe('件数を尋ねているため');
  });

  // Without this the user cannot tell a misroute from a feature that simply
  // does something else.
  test('always has a reason, even when the model omits one', async () => {
    reply = JSON.stringify({ intent: 'ask' });
    const out = await routeIntent('なにか', true);
    expect(out?.reason.length).toBeGreaterThan(0);
  });
});

describe('what it refuses to do', () => {
  // The whole point. The tabs still work; a shrug costs nothing, a confident
  // wrong answer costs trust.
  test('gives up rather than guessing when the answer is prose', async () => {
    reply = 'うーん、たぶん作りたいのだと思います';
    expect(await routeIntent('なにか', true)).toBeNull();
  });

  test('gives up when the model is unavailable', async () => {
    reply = new Error('補助AI機能は無効化されています (RAPITAS_AUX_AI=off)。');
    expect(await routeIntent('なにか', true)).toBeNull();
  });

  test('does not ask the model about an empty sentence', async () => {
    expect(await routeIntent('   ', true)).toBeNull();
    expect(sent).toEqual([]);
  });

  // "This task" is only a place to go when a task is open. Routing there
  // from the dashboard lands on a tab that is not in the bar.
  test('never sends you to the open task when none is open', async () => {
    reply = says('consult');
    expect(await routeIntent('このタスクを分析して', false)).toBeNull();
  });

  test('sends you there when one is open', async () => {
    reply = says('consult');
    const out = await routeIntent('このタスクを分析して', true);
    expect(out?.intent).toBe('consult');
  });
});

describe('what the model is told', () => {
  // It picks a destination. It does not answer, file, or delete anything —
  // the destination does that, with its own confirmation.
  test('is asked to route and nothing else', async () => {
    await routeIntent('なにか', true);
    expect(sent[0].systemPrompt).toContain('行き先');
    expect(sent[0].systemPrompt).not.toContain('削除してください');
  });

  test('is told whether the open-task destination exists', async () => {
    await routeIntent('なにか', false);
    expect(sent[0].content).toContain('タスクは開かれていません');
    sent = [];
    await routeIntent('なにか', true);
    expect(sent[0].content).toContain('タスクが開かれています');
  });

  // #1119 stage 6: changing an existing task's state has its own destination,
  // distinct from create (new work) and tidy (removing work).
  test('offers "change" for changing an existing task, with its boundary spelled out', async () => {
    expect([...ROUTABLE_INTENTS]).toContain('change');
    await routeIntent('ログインのバグを完了にして', false);
    expect(sent[0].systemPrompt).toContain('- change:');
  });

  test('is shown every destination it may choose', async () => {
    await routeIntent('なにか', true);
    for (const intent of ROUTABLE_INTENTS) {
      expect(sent[0].systemPrompt).toContain(intent);
    }
  });
});

// 「アイデアボックスのアイデアを整理して」 went to the task tidy (2026-11-17):
// the only tidy destination was for tasks, and 整理 matched it. Tidying ideas
// has its own destination, decided by rule so the model cannot send it to
// the task tidy.
describe('tidying the idea box', () => {
  test.each([
    'アイデアボックスのアイデアを整理して',
    '今起票されているアイデアを整理して',
    'アイデアの重複をまとめて',
    '不要なアイデアを片付けて',
  ])('%s → ideaTidy, without asking the model', async (sentence) => {
    reply = says('tidy');
    const out = await routeIntent(sentence, false);
    expect(out?.intent).toBe('ideaTidy');
    expect(sent).toHaveLength(0);
  });

  test('tidying tasks still goes to tidy', async () => {
    reply = says('tidy');
    expect((await routeIntent('古いタスクを整理して', false))?.intent).toBe('tidy');
  });

  test('a new idea is not a tidy', async () => {
    reply = says('create');
    expect((await routeIntent('アイデアを思いついた: 検索を速くする', false))?.intent).toBe(
      'create',
    );
  });

  test('the model is told tidy is for tasks and ideaTidy for ideas', async () => {
    await routeIntent('なにか', false);
    expect(sent[0].systemPrompt).toContain('ideaTidy');
  });
});

// Task 1537: 「判断が必要なものは？」 reaches the watch card (the decision inbox) by rule.
describe('the decision inbox question', () => {
  test.each([
    '判断が必要なものは？',
    '判断が必要なものは?',
    ' 判断が 必要なものは ',
    '判断が必要なものは。',
  ])('%s goes to watch without asking the model', async (text) => {
    reply = says('create');
    const out = await routeIntent(text, false);
    expect(out?.intent).toBe('watch');
    expect(sent).toHaveLength(0);
  });

  test('other sentences still go through the model', async () => {
    reply = says('ask');
    const out = await routeIntent('判断が必要なものは何件？', false);
    expect(out?.intent).toBe('ask');
    expect(sent).toHaveLength(1);
  });
});

// Task 1604: status, reply and operate are decided by rule, before the model,
// and only for a client that can draw them.
describe('the supervisor sentences', () => {
  const WEB = ['status', 'reply', 'operate'];

  test.each([
    ['いま何が動いている？', 'status'],
    ['1600 はなぜ止まっている？', 'status'],
    ['回答待ちの質問は？', 'status'],
    ['差し戻しは減っている？', 'status'],
    ['1588 の質問に A で答えて', 'reply'],
    ['推奨で答えて', 'reply'],
    ['1600 を止めて', 'operate'],
    ['1600 の枠を空けて', 'operate'],
    ['1600 の優先度を上げて', 'change'],
    ['差し戻しを減らすタスクを起票して', 'create'],
  ])('%s → %s, without asking the model', async (sentence, intent) => {
    reply = says('consult');
    const out = await routeIntent(sentence, true, WEB);
    expect(out?.intent).toBe(intent);
    expect(out?.reason).toBeTruthy();
    expect(sent).toHaveLength(0);
  });

  test('without acceptsIntents the old routing is kept and the model decides', async () => {
    reply = says('watch');
    const out = await routeIntent('いま何が動いている？', false);
    expect(out?.intent).toBe('watch');
    expect(sent).toHaveLength(1);
  });

  test('a client that accepts only status does not get the reply card', async () => {
    reply = says('consult');
    const out = await routeIntent('1588 の質問に A で答えて', true, ['status']);
    expect(out?.intent).toBe('consult');
  });

  test('the model may not return a rule-only destination', async () => {
    reply = says('status');
    expect(await routeIntent('なにか', true, WEB)).toBeNull();
  });

  test('an ordinary sentence still goes to the model', async () => {
    reply = says('roadmap');
    const out = await routeIntent('英語を続けられるようにしたい', false, WEB);
    expect(out?.intent).toBe('roadmap');
    expect(sent).toHaveLength(1);
  });
});

// Verify R1 (task 1604): the plan's order puts reply, operate, change, create
// and status before the idea tidy, so a request to FILE a task about ideas is
// not taken for tidying them.
describe('rule order against the idea tidy', () => {
  const WEB = ['status', 'reply', 'operate'];

  test.each([
    ['アイデアを整理するタスクを起票して', 'create'],
    ['アイデアの重複をまとめる仕組みを起票して', 'create'],
    ['1600 のアイデア整理の優先度を上げて', 'change'],
  ])('%s → %s', async (sentence, intent) => {
    reply = says('consult');
    expect((await routeIntent(sentence, false, WEB))?.intent).toBe(intent);
    expect(sent).toHaveLength(0);
  });

  test('a plain idea tidy still goes to ideaTidy for the web', async () => {
    expect((await routeIntent('アイデアを整理して', false, WEB))?.intent).toBe('ideaTidy');
  });

  test('without acceptsIntents the idea tidy rule still comes first', async () => {
    expect((await routeIntent('アイデアを整理するタスクを起票して', false))?.intent).toBe(
      'ideaTidy',
    );
  });
});

describe('sentences with a URL', () => {
  test('a link is not read as a status question', async () => {
    reply = says('unknown');
    const out = await routeIntent('https://example.com/ci/guide を読んで', false, ['status']);
    expect(out).toBeNull();
  });

  test('the model sees a placeholder instead of the URL', async () => {
    reply = says('create');
    await routeIntent('https://example.com/page を直したい', false);
    expect(sent[0].content).toContain('(リンク)');
    expect(sent[0].content).not.toContain('example.com');
    expect(sent[0].systemPrompt).toContain('リンク先を読む');
  });

  test('a bare URL is not sent to the model', async () => {
    expect(await routeIntent('https://example.com/a', false, ['status'])).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('ノートの依頼', () => {
  const WEB = ['status', 'reply', 'operate', 'note'];

  // 場面1 is checked over HTTP in routes/ai/assistant-note.routes.test.ts.
  test('モデルには note を受け取るクライアントのときだけ note を選ばせる', async () => {
    reply = says('note');
    expect((await routeIntent('ノートに残したいんだけど', false, WEB))?.intent as string).toBe(
      'note',
    );
    expect(await routeIntent('ノートに残したいんだけど', false, ['status'])).toBeNull();
    expect(await routeIntent('ノートに残したいんだけど', false)).toBeNull();
  });

  test('場面1: 否定の文はモデルに渡る', async () => {
    reply = says('ask');
    const out = await routeIntent('ノートにまとめてほしいわけではない', false, WEB);
    expect(out?.intent).toBe('ask');
    expect(sent).toHaveLength(1);
  });

  const DIAGRAM = 'パイプライン処理を図で解説してノートにまとめて';

  test('場面2: 依頼の文はモデルが note を返せば note', async () => {
    reply = says('note');
    expect((await routeIntent(DIAGRAM, false, WEB))?.intent as string).toBe('note');
    expect(sent).toHaveLength(1);
  });

  test('場面2: モデルが unknown なら null', async () => {
    reply = says('unknown');
    expect(await routeIntent(DIAGRAM, false, WEB)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  // No fallback to the rules: a failed model call leaves the sentence to the conversation.
  test('場面2: モデルが失敗したら規則に戻さず null', async () => {
    reply = new Error('timeout');
    expect(await routeIntent(DIAGRAM, false, WEB)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  test('状況の規則に一致する語があってもノートの依頼はノートにする', async () => {
    reply = says('note');
    expect((await routeIntent('CI の仕組みをノートにまとめて', false, WEB))?.intent as string).toBe(
      'note',
    );
    expect(sent).toHaveLength(1);
  });

  test('アイデアの語を含むノートの依頼もモデルに渡る', async () => {
    reply = says('note');
    const out = await routeIntent('アイデアをノートにまとめて', false, WEB);
    expect(out?.intent as string).toBe('note');
    expect(sent).toHaveLength(1);
  });

  test.each(['このタスクを作って', 'ノートにまとめる機能を作るタスクを起票して'])(
    '場面4: 起票はタスク作成のまま (%s)',
    async (text) => {
      reply = says('consult');
      expect((await routeIntent(text, false, WEB))?.intent).toBe('create');
      expect(sent).toHaveLength(0);
    },
  );

  test('note を受け取らないクライアントは変化しない', async () => {
    reply = says('create');
    const text = 'パイプライン処理を図で解説してノートにして';
    expect((await routeIntent(text, false, ['status', 'reply', 'operate']))?.intent).toBe('create');
    expect((await routeIntent(text, false))?.intent).toBe('create');
    expect(sent).toHaveLength(2);
    expect((await routeIntent('CI の状況をノートにして', false, ['status']))?.intent).toBe(
      'status',
    );
  });
});
