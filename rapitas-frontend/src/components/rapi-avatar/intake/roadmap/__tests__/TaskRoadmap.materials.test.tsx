/**
 * TaskRoadmap.materials.test
 *
 * A certification plan shows the materials it uses with their sources, the
 * description written back after creating still carries them, and a question
 * added after planning keeps the answers already given (task 2327).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));
const noteState = {
  upsertNote: () => {},
  setCurrentNote: () => {},
  createNote: () => {},
  updateNote: () => {},
  currentNoteId: 'note-1',
};
vi.mock('@/stores/note-store', () => ({
  useNoteStore: Object.assign((selector: (s: typeof noteState) => unknown) => selector(noteState), {
    getState: () => noteState,
  }),
}));

import { TaskRoadmap } from '../TaskRoadmap';

const M = 'rapiAvatar.roadmap.materials';
const BOOK = {
  name: 'キタミ式応用情報',
  kind: 'book',
  url: 'https://example.com/kitami',
  reason: '図が多い',
  scope: '全20章',
};
const SITE = {
  name: '過去問道場',
  kind: 'site',
  url: 'https://example.com/dojo',
  reason: '無料で解ける',
  scope: '',
};
const DRAFT = {
  goal: '応用情報に合格する',
  themeChoice: { kind: 'new', name: '学習', reason: 'なし' },
  projectChoice: { kind: 'existing', id: 7, name: '資格' },
  questions: [] as { question: string; options: string[]; recommended?: string }[],
  milestones: [{ name: '基礎固め', acceptanceCriteria: ['章末で7割'], dueDate: '2027-01-31' }],
  deadline: '2027-03-15',
  deadlineFromExam: true,
  studyMaterials: [BOOK, SITE],
  steps: [
    {
      title: 'テクノロジ系を読む',
      description: '下書きの本文',
      acceptanceCriteria: ['第1章から第5章を読み終える'],
      materialNames: [BOOK.name],
      dueDate: '2027-01-10',
      milestoneIndex: 0,
    },
  ],
};
const STORED = `保存した本文\n\n## 使う教材\n- ${BOOK.name}（本）: ${BOOK.url}`;

let requests: { url: string; method?: string; body: Record<string, unknown> }[] = [];
/** Draft replies in call order; the last one repeats. */
let drafts: (typeof DRAFT)[] = [];

const reply = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);

beforeEach(() => {
  requests = [];
  drafts = [DRAFT];
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    requests.push({ url: String(url), method: init?.method, body });
    if (/\/notes\//.test(String(url))) {
      const now = new Date().toISOString();
      return reply({
        success: true,
        note: {
          id: 'n',
          title: '',
          content: '',
          isPinned: false,
          tags: [],
          createdAt: now,
          updatedAt: now,
          linkedTaskIds: [],
          linkedTaskMeta: {},
        },
      });
    }
    if (String(url).includes('/roadmap/commit')) {
      return reply({
        themeId: 1,
        projectId: 7,
        taskIds: [11],
        milestoneIds: [9],
        failedAfter: null,
        descriptions: [STORED],
      });
    }
    if (String(url).includes('/roadmap/draft')) {
      return reply({
        available: true,
        draft: drafts.length > 1 ? drafts.shift() : drafts[0],
      });
    }
    return reply({ success: true });
  });
});

afterEach(() => vi.unstubAllGlobals());

const show = () => render(<TaskRoadmap handedOver="応用情報に合格したい" />);
const sent = (path: string) => requests.filter((r) => r.url.includes(path));

describe('a certification plan with study materials', () => {
  it('場面7: 教材の一覧が名前と種類と出典リンクで出る', async () => {
    show();

    const book = await screen.findByRole('link', { name: BOOK.name });
    expect(book.getAttribute('href')).toBe(BOOK.url);
    expect(book.getAttribute('target')).toBe('_blank');
    expect(book.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByRole('link', { name: SITE.name }).getAttribute('href')).toBe(SITE.url);
    expect(screen.getByText(`${M}.book`)).toBeTruthy();
    expect(screen.getByText(`${M}.site`)).toBeTruthy();
    expect(screen.getByText(`${M}.heading:2`)).toBeTruthy();
    expect(screen.getByText(`${M}.title`)).toBeTruthy();
    expect(screen.getByText(`${M}.note`)).toBeTruthy();
    expect(screen.getByText(`${M}.deadlineFromExam:2027-03-15`)).toBeTruthy();
    expect(screen.getByText(`${M}.uses:${BOOK.name}`)).toBeTruthy();
    expect(screen.getByText(`${M}.done:第1章から第5章を読み終える`)).toBeTruthy();
    expect(screen.getByText(`${M}.due:2027-01-10`)).toBeTruthy();
    expect(screen.getByText(/基礎固め/)).toBeTruthy();
    expect(screen.getByText(`${M}.create:1`)).toBeTruthy();
  });

  // docs/design/ui-design-language.md §4: body 14px or more, captions 12px.
  it('教材と手順の文字は本文14px・補足12px以上', async () => {
    show();

    const book = await screen.findByRole('link', { name: BOOK.name });
    expect(book.className).toContain('text-sm');
    expect(screen.getByText(/テクノロジ系を読む/).className).toContain('text-sm');
    const panel = screen.getByText(`${M}.title`).closest('section')!;
    expect(panel.outerHTML).not.toMatch(/text-\[1[01]px\]/);
  });

  it('範囲が空の教材は範囲の行を出さない', async () => {
    show();

    await screen.findByRole('link', { name: BOOK.name });
    expect(screen.getAllByText(new RegExp(`${M}\\.scope:`))).toHaveLength(1);
  });

  it('場面6: PATCHの説明文に教材と出典が残る', async () => {
    show();

    fireEvent.click(await screen.findByText(`${M}.create:1`));

    await waitFor(() => expect(sent('/tasks/11')).toHaveLength(1));
    expect(sent('/roadmap/commit')[0].body.studyMaterials).toEqual([BOOK, SITE]);
    const description = String(sent('/tasks/11')[0].body.description);
    expect(description).toContain(BOOK.name);
    expect(description).toContain(BOOK.url);
    expect(description).not.toContain('下書きの本文');
  });

  it('足された質問が開き、次の送信に過去の回答が残る', async () => {
    const first = { question: '使える時間は', options: ['1時間', '2時間'], recommended: '1時間' };
    const added = { question: 'どの参考書を使いますか', options: ['手元の本', 'これから選ぶ'] };
    drafts = [{ ...DRAFT, questions: [first] }, { ...DRAFT, questions: [added] }, DRAFT];
    show();

    fireEvent.click(await screen.findByText('rapiAvatar.roadmap.refine'));
    fireEvent.click(await screen.findByText('これから選ぶ'));
    // The answer already sent stays as one reopenable line.
    expect(screen.getByText(first.question)).toBeTruthy();
    fireEvent.click(screen.getByText('rapiAvatar.roadmap.refine'));

    await waitFor(() => expect(sent('/roadmap/draft')).toHaveLength(3));
    expect(sent('/roadmap/draft')[2].body.answers).toEqual([
      { question: first.question, answer: '1時間' },
      { question: added.question, answer: 'これから選ぶ' },
    ]);
  });
});
