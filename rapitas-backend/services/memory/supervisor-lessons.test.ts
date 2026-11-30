/**
 * supervisor-lessons テスト（DB とキューの代わりを使う）
 *
 * 受入条件4: 監督の教訓を出どころ（supervisor_lesson と sourceRef「監督の教訓 YYYY-MM-DD」）と日付つきで取り込める。
 * 似た既存行があっても別の行になる、30日の固定、検証キュー、再実行の冪等、本文変更で版を上げる、
 * 不正入力の拒否、キュー投入失敗からの回復、取り消しで rejected になることを確かめる。
 */
import { describe, expect, test } from 'bun:test';
import {
  SUPERVISOR_LESSON_PIN_DAYS,
  importSupervisorLessons,
  revokeSupervisorLesson,
  validateSupervisorLesson,
  type SupervisorLessonDeps,
} from './supervisor-lessons';

type Row = Record<string, unknown> & { id: number };
const NOW = new Date('2026-11-30T00:00:00Z');

function harness(seed: Row[] = [], opts: { failQueue?: boolean } = {}) {
  const rows: Row[] = [...seed];
  const queued: Array<{ type: string; payload: Record<string, unknown>; priority: number }> = [];
  const deleted: number[] = [];
  let invalidated = 0;
  let failQueue = opts.failQueue ?? false;
  const match = (r: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === 'object' && 'not' in v ? r[k] !== v.not : r[k] === v,
    );
  let writeTail = Promise.resolve<unknown>(undefined);
  const deps: SupervisorLessonDeps = {
    db: {
      $transaction(fn, options) {
        expect(options.isolationLevel).toBe('Serializable');
        const result = writeTail.then(() => fn(this));
        writeTail = result.catch(() => undefined);
        return result;
      },
      knowledgeEntry: {
        findFirst: async ({ where }) => rows.find((r) => match(r, where)) ?? null,
        create: async ({ data }) => {
          const row = {
            id: rows.length + 100,
            entryVersion: 1,
            validationStatus: 'pending',
            ...data,
          };
          rows.push(row as Row);
          return { ...row } as Row;
        },
        update: async ({ where, data }) => {
          const row = rows.find((r) => r.id === where.id)!;
          for (const [k, v] of Object.entries(data)) {
            row[k] =
              v && typeof v === 'object' && 'increment' in (v as object)
                ? (row[k] as number) + (v as { increment: number }).increment
                : v;
          }
          return { ...row };
        },
        updateMany: async ({ where, data }) => {
          const row = rows.find((r) => match(r, where));
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
    },
    queue: {
      enqueue: async (type, payload, priority) => {
        if (failQueue) throw new Error('queue down');
        queued.push({ type, payload, priority });
      },
    },
    deleteEmbedding: (id) => {
      deleted.push(id);
    },
    invalidateLexicalIndex: () => {
      invalidated += 1;
    },
    now: () => NOW,
  };
  return {
    rows,
    queued,
    deleted,
    deps,
    invalidated: () => invalidated,
    setFailQueue: (v: boolean) => {
      failQueue = v;
    },
  };
}

const lesson = {
  slug: 'exclusion-does-not-stop-inflight',
  title: '除外は進行中の作業を止めない',
  content:
    'autoRunExcluded だけでは列の作業が自動マージまで進む。session stop と stop-execution まで行う。',
  date: '2026-11-28',
};

describe('importSupervisorLessons', () => {
  test('同じ教訓の同時取り込みは行を一つだけ作る', async () => {
    const h = harness();
    const results = await Promise.all([
      importSupervisorLessons([lesson], h.deps),
      importSupervisorLessons([lesson], h.deps),
    ]);
    expect(h.rows).toHaveLength(1);
    expect(results[0].results[0].id).toBe(results[1].results[0].id);
  });

  test('出どころと日付つきで保存し、30日固定し、検証を積む', async () => {
    const h = harness();
    const r = await importSupervisorLessons([lesson], h.deps);
    expect(r.ok).toBe(true);
    expect(r.results[0].status).toBe('created');
    const row = h.rows[0];
    expect(row.sourceType).toBe('supervisor_lesson');
    expect(row.sourceId).toBe('supervisor_lesson:exclusion-does-not-stop-inflight');
    expect(row.sourceRef).toBe('監督の教訓 2026-11-28');
    expect(row.category).toBe('procedure');
    expect(row.validationStatus).toBe('pending');
    expect((row.pinnedUntil as Date).getTime()).toBe(
      NOW.getTime() + SUPERVISOR_LESSON_PIN_DAYS * 86_400_000,
    );
    expect(h.queued.map((q) => [q.type, q.priority])).toEqual([
      ['embed', 10],
      ['validate', 5],
      ['detect_contradiction', 3],
    ]);
    expect(JSON.parse(row.tags as string)).toEqual(['supervisor_lesson']);
    expect(h.invalidated()).toBeGreaterThan(0);
  });

  test('本文の似た既存の知識があっても別の行になる（吸収されない）', async () => {
    const h = harness([
      {
        id: 1,
        sourceType: 'task_pattern',
        sourceId: null,
        title: lesson.title,
        content: lesson.content,
      },
    ]);
    await importSupervisorLessons([lesson], h.deps);
    expect(h.rows).toHaveLength(2);
    expect(h.rows[1].sourceType).toBe('supervisor_lesson');
  });

  test('同じ slug・同じ本文の再実行では何もしない', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    const before = h.queued.length;
    const r = await importSupervisorLessons([lesson], h.deps);
    expect(r.results[0].status).toBe('unchanged');
    expect(h.rows).toHaveLength(1);
    expect(h.queued.length).toBe(before);
  });

  test('本文を変えて再実行すると版を上げ、30日を設定し直し、検証を積み直す', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    const r = await importSupervisorLessons(
      [{ ...lesson, content: `${lesson.content} 追記`, date: '2026-11-29' }],
      h.deps,
    );
    expect(r.results[0].status).toBe('updated');
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].entryVersion).toBe(2);
    expect(h.rows[0].sourceRef).toBe('監督の教訓 2026-11-29');
    expect(h.queued.filter((q) => q.type === 'validate')).toHaveLength(2);
  });

  test('キューへの投入が失敗しても行は残り、再実行で積まれる', async () => {
    const h = harness([], { failQueue: true });
    const r = await importSupervisorLessons([lesson], h.deps);
    expect(r.results[0].status).toBe('queue_failed');
    expect(h.rows).toHaveLength(1);
    h.setFailQueue(false);
    const again = await importSupervisorLessons([lesson], h.deps);
    expect(again.results[0].status).toBe('requeued');
    expect(h.queued.map((q) => q.type)).toContain('validate');
    expect(JSON.parse(h.rows[0].tags as string)).toEqual(['supervisor_lesson']);
  });

  test('2つ目の投入が落ちた場合、同じ版で再送して回復する', async () => {
    const h = harness();
    const enqueue = h.deps.queue.enqueue;
    h.deps.queue.enqueue = async (type, payload, priority) => {
      if (type === 'validate') throw new Error('queue down');
      return enqueue(type, payload, priority);
    };
    expect((await importSupervisorLessons([lesson], h.deps)).results[0].status).toBe(
      'queue_failed',
    );
    expect(h.queued.map((job) => job.type)).toEqual(['embed']);
    h.deps.queue.enqueue = enqueue;
    expect((await importSupervisorLessons([lesson], h.deps)).results[0].status).toBe('requeued');
    expect(h.rows).toHaveLength(1);
    expect(new Set(h.queued.map((job) => JSON.stringify(job.payload.lessonVersion))).size).toBe(1);
    expect(h.rows[0].tags).toBe('["supervisor_lesson"]');
  });

  test('投入中に取り消したら保留タグも状態も旧処理で書き換えない', async () => {
    const h = harness();
    const enqueue = h.deps.queue.enqueue;
    h.deps.queue.enqueue = async (type, payload, priority) => {
      if (type === 'validate') await revokeSupervisorLesson(lesson.slug, h.deps);
      return enqueue(type, payload, priority);
    };
    await importSupervisorLessons([lesson], h.deps);
    expect(h.rows[0].validationStatus).toBe('rejected');
    expect(h.rows[0].tags).toContain('pending_queue');
  });

  test('1件でも不正なら何も書かない', async () => {
    const h = harness();
    const r = await importSupervisorLessons([lesson, { ...lesson, slug: 'Bad Slug' }], h.deps);
    expect(r.ok).toBe(false);
    expect(h.rows).toHaveLength(0);
  });
});

describe('validateSupervisorLesson', () => {
  test.each([
    ['slug の形式', { slug: 'A_b' }],
    ['日付の形式', { date: '2026/11/28' }],
    ['存在しない日付', { date: '2026-13-40' }],
    ['題名が長すぎる', { title: 'あ'.repeat(201) }],
    ['本文が長すぎる', { content: 'あ'.repeat(4001) }],
    ['空の本文', { content: '  ' }],
    ['秘密らしい文字列', { content: 'token sk-abcdefghijklmnopqrstuvwxyz を使う' }],
    ['ユーザー名を含む Windows の絶対パス', { content: 'C:\\Users\\someone\\notes.md を見る' }],
    ['ユーザー名を含む POSIX の絶対パス', { content: '/home/someone/notes.md を見る' }],
  ])('%s を拒否する', (_name, over) => {
    expect(validateSupervisorLesson({ ...lesson, ...over }).ok).toBe(false);
  });

  test('正しい入力は通る', () => {
    expect(validateSupervisorLesson(lesson).ok).toBe(true);
    expect(validateSupervisorLesson(null).ok).toBe(false);
  });
});

describe('revokeSupervisorLesson', () => {
  test('rejected にし、固定を外し、埋め込みと語の索引から外す', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    const id = h.rows[0].id;
    const r = await revokeSupervisorLesson(lesson.slug, h.deps);
    expect(r).toEqual({ revoked: true, id });
    expect(h.rows[0].validationStatus).toBe('rejected');
    expect(h.rows[0].pinnedUntil).toBeNull();
    expect(h.deleted).toEqual([id]);
  });

  test('存在しない slug は revoked:false', async () => {
    const h = harness();
    expect(await revokeSupervisorLesson('nope', h.deps)).toEqual({ revoked: false });
  });

  test('取り消した教訓を同じ本文で再取り込みすると検証からやり直す', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    await revokeSupervisorLesson(lesson.slug, h.deps);
    const r = await importSupervisorLessons([lesson], h.deps);
    expect(r.results[0].status).toBe('updated');
    expect(h.rows[0].validationStatus).toBe('pending');
  });
});

describe('読み取りの失敗', () => {
  test('既存行の照会が失敗したら取り込みを止め、行もキューも残さない', async () => {
    const h = harness();
    h.deps.db.knowledgeEntry.findFirst = async () => {
      throw new Error('db down');
    };
    await expect(importSupervisorLessons([lesson], h.deps)).rejects.toThrow('db down');
    expect(h.rows).toHaveLength(0);
    expect(h.queued).toHaveLength(0);
  });

  test('取り消しの照会が失敗したら何も書き換えない', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    h.deps.db.knowledgeEntry.findFirst = async () => {
      throw new Error('db down');
    };
    await expect(revokeSupervisorLesson(lesson.slug, h.deps)).rejects.toThrow('db down');
    expect(h.rows[0].validationStatus).toBe('pending');
    expect(h.deleted).toEqual([]);
  });
});

describe('再検証と版の確認（task 1606 C5）', () => {
  test('検証済みの教訓でも本文を変えたら検証待ちに戻す（旧本文の validated を流用しない）', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    h.rows[0].validationStatus = 'validated';
    await importSupervisorLessons([{ ...lesson, content: `${lesson.content} 変更` }], h.deps);
    expect(h.rows[0].validationStatus).toBe('pending');
  });

  test('同じ本文の再取り込みでは検証済みを保つ', async () => {
    const h = harness();
    await importSupervisorLessons([lesson], h.deps);
    h.rows[0].validationStatus = 'validated';
    const r = await importSupervisorLessons([lesson], h.deps);
    expect(r.results[0].status).toBe('unchanged');
    expect(h.rows[0].validationStatus).toBe('validated');
  });

  test('キュー投入中に別の版へ更新されたら、古い処理は新しい版の保留の印を外さない', async () => {
    const h = harness();
    let nested = false;
    const original = h.deps.queue.enqueue;
    h.deps.queue.enqueue = async (type, payload, priority) => {
      if (type === 'detect_contradiction' && !nested) {
        nested = true;
        // a second import with new content runs here and its queueing fails
        h.setFailQueue(true);
        await importSupervisorLessons([{ ...lesson, content: `${lesson.content} 版2` }], h.deps);
        h.setFailQueue(false);
      }
      return original(type, payload, priority);
    };
    await importSupervisorLessons([lesson], h.deps);
    expect(h.rows[0].content).toContain('版2');
    // the version-2 jobs were never queued, so its marker must survive for the next import
    expect(JSON.parse(h.rows[0].tags as string)).toContain('supervisor_lesson:pending_queue');
  });
});
