/**
 * Workflow Implementer CodeQL Guidance
 *
 * Owns the list of CodeQL pitfalls and builds the implementer prompt section for
 * tasks that work in rapitas itself. Not responsible for running CodeQL or for
 * repairing a failed CI check.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { isRapitasRepository } from './screen-mock/screen-mock-design-rules';

const log = createLogger('workflow:codeql-guidance');

type Localized = { ja: string; en: string };

/** Rules CI bounced tasks on, most frequent first. One row may cover several rule ids. */
const CODEQL_PITFALLS: ReadonlyArray<{ rules: string[]; avoid: Localized; instead: Localized }> = [
  {
    rules: ['js/incomplete-sanitization', 'js/incomplete-multi-character-sanitization'],
    avoid: {
      ja: '`replace` 1回でタグ・コメント・引用符などを取り除いて安全にしたつもりになる',
      en: 'Treating input as safe after one `replace` pass strips tags, comments or quotes',
    },
    instead: {
      ja: '取り除かず、許可する形だけを通す。取り除くなら1回の走査で読むか、変化しなくなるまで繰り返す',
      en: 'Accept only allowed shapes instead. If you must strip, read in a single scan or repeat until nothing changes',
    },
  },
  {
    rules: ['js/file-system-race'],
    avoid: {
      ja: '存在や種類を確かめてから、同じパスをもう一度開く',
      en: 'Checking existence or type, then opening the same path again',
    },
    instead: {
      ja: '開いてから、開いたものを確かめる（排他の作成、ファイル記述子での確認）',
      en: 'Open first, then check what you opened (exclusive create, checks on the file descriptor)',
    },
  },
  {
    rules: ['js/insecure-temporary-file'],
    avoid: {
      ja: '予測できる名前の一時ファイルを共有の一時ディレクトリに作る',
      en: 'Creating a predictably named file in the shared temp directory',
    },
    instead: {
      ja: '`mkdtemp` で作ったディレクトリの中に置く',
      en: 'Put it inside a directory made by `mkdtemp`',
    },
  },
  {
    rules: ['js/http-to-file-access'],
    avoid: {
      ja: '外から来た内容を、検査なしでファイルに書く',
      en: 'Writing outside content to a file without checking it',
    },
    instead: {
      ja: '大きさと形を確かめてから書く',
      en: 'Check its size and shape before writing',
    },
  },
  {
    rules: ['js/regex/missing-regexp-anchor'],
    avoid: {
      ja: 'ホスト名や URL を、先頭と末尾の固定が無い正規表現で照合する',
      en: 'Matching a host name or URL with a regex that is not anchored at both ends',
    },
    instead: {
      ja: '`^` と `$` で固定するか、URL を解析して比べる',
      en: 'Anchor with `^` and `$`, or parse the URL and compare',
    },
  },
];

const FRAME = {
  ja: {
    title: '## CodeQL で落ちやすい書き方',
    lead: 'CodeQL は手元の自己検証では走らず、CI で初めて落ちます。書く時点で避けてください。',
    header: '| 規則 | 避ける書き方 | 代わりの書き方 |',
    separator: '、',
  },
  en: {
    title: '## Code patterns CodeQL often fails',
    lead: 'CodeQL does not run in local self-verification; it first fails in CI. Avoid these while writing.',
    header: '| Rule | Avoid | Write instead |',
    separator: ', ',
  },
} as const;

function renderSection(language: 'ja' | 'en'): string {
  const frame = FRAME[language];
  const rows = CODEQL_PITFALLS.map(
    (p) => `| ${p.rules.join(frame.separator)} | ${p.avoid[language]} | ${p.instead[language]} |`,
  );
  return [frame.title, '', frame.lead, '', frame.header, '| --- | --- | --- |', ...rows].join('\n');
}

/**
 * Build the CodeQL section of the implementer prompt.
 *
 * The section is omitted when the task cannot be read, so a generated project
 * (which has no CodeQL CI) never receives it by accident.
 *
 * @param taskId - Task whose working directory decides the answer / 作業場所を調べるタスク
 * @param language - Output language / 出力言語
 * @returns The section, or an empty string outside rapitas / 節。rapitas 以外や読めない場合は空文字
 */
export async function buildCodeqlGuidanceSection(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workingDirectory: true, theme: { select: { workingDirectory: true } } },
    });
    if (!task) {
      log.warn({ taskId }, 'CodeQL guidance omitted: task not found');
      return '';
    }
    const dir = task.workingDirectory?.trim() || task.theme?.workingDirectory?.trim();
    // No working directory: the execution side then runs in rapitas itself.
    if (dir && !(await isRapitasRepository(dir))) return '';
    return renderSection(language);
  } catch (err) {
    log.warn({ err, taskId }, 'CodeQL guidance omitted: could not resolve the task repository');
    return '';
  }
}
