/**
 * flutter-capture-guide
 *
 * What the implementer and verifier of a Flutter screen are told about its screenshot (#2346),
 * and the checks that decide who is told. Not responsible for taking the screenshot
 * (flutter-screen-capture.ts).
 */
import { createLogger } from '../../../config/logger';
import { parsePlanDeclaration } from '../plan-deviation/declaration-parser';
import { isFlutterScreenFile } from './screen-file-kinds';

const log = createLogger('flutter-capture-guide');

export const FLUTTER_GUIDE = {
  implementer: {
    ja: `# Flutter の画面の撮影試験（出来上がりの確認に使う）

変えた画面を撮る試験を、今回の差分で \`rapitas-mobile/test/\` の下の \`*_screenshot_test.dart\` として追加または変更すること（パスは英数字、\`_\`、\`-\` だけ）。rapitas が PR を作る前にこの試験を走らせ、画像を人に見せる。

- 出力先は \`Platform.environment['<名前>_SCREENSHOT_DIR']\` から取り、無ければ skip する。
- その出力先に \`result.png\`（暗い表示があれば \`result-dark.png\`）を書き出す。PNG、5MB 以内。
- ダミーデータを使う。
- 日本語が読めるよう、フォントは \`/usr/share/fonts/opentype/noto/\` に加えて \`C:/Windows/Fonts/meiryo.ttc\` なども読む（無いファイルは読み飛ばす）。`,
    en: `# Flutter screenshot test (used for the result check)

In this diff, add or change a test named \`*_screenshot_test.dart\` under \`rapitas-mobile/test/\` that captures the changed screen (letters, digits, \`_\` and \`-\` only in the path). rapitas runs it before making the PR and shows the image to the person.

- Take the output folder from \`Platform.environment['<NAME>_SCREENSHOT_DIR']\` and skip when it is unset.
- Write \`result.png\` there (and \`result-dark.png\` for a dark view): PNG, at most 5MB.
- Use dummy data.
- So that Japanese text is readable, load fonts from \`C:/Windows/Fonts/meiryo.ttc\` or similar as well as \`/usr/share/fonts/opentype/noto/\` (skip files that are not there).`,
  },
  verifier: {
    ja: `# Flutter の画面の画像

画面の画像は、PR を作る前に rapitas が撮影試験（\`*_screenshot_test.dart\`）を走らせて撮る。ここで画面を撮る必要はない。画像が無いことを理由に不合格にしないこと。撮影試験の有無を verify.md に書くこと。`,
    en: `# Flutter screen image

rapitas takes the screen image itself, by running the screenshot test (\`*_screenshot_test.dart\`) before making the PR. You do not need to capture the screen. Do not fail the task because there is no image. Write in verify.md whether there is a screenshot test.`,
  },
  /** Added before `verifier` when a mock was chosen. */
  compare: {
    ja: '実装した画面のコードをこの案と照らし、配置・要素の有無・文言の違いを verify.md に列挙すること。',
    en: 'Check the screen code against this mock and list the differences in layout, missing or extra elements, and wording in verify.md.',
  },
} as const;

/**
 * Whether every screen file of the task's diff is a Flutter one.
 *
 * @param taskId - Task / タスク
 * @returns False when there is none or the diff cannot be read; never throws / 無いか読めなければ false
 */
export async function isFlutterOnlyDiff(taskId: number): Promise<boolean> {
  try {
    const { checkScreenDiff } = await import('./screen-diff-check');
    const diff = await checkScreenDiff(taskId);
    // NOTE: `every` is true for an empty list, which names no Flutter screen.
    return diff.kind === 'screen' && diff.files.length > 0 && diff.files.every(isFlutterScreenFile);
  } catch (err) {
    log.warn({ err, taskId }, '[flutter-guide] the diff could not be judged');
    return false;
  }
}

async function planDeclaresFlutterScreen(taskId: number): Promise<boolean> {
  try {
    const { prisma } = await import('../../../config/database');
    const plan = await prisma.workflowFile.findFirst({
      where: { taskId, fileType: 'plan' },
      orderBy: { updatedAt: 'desc' },
      select: { content: true },
    });
    return parsePlanDeclaration(plan?.content).declaration.files.some(isFlutterScreenFile);
  } catch (err) {
    log.warn({ err, taskId }, '[flutter-guide] the plan could not be read');
    return false;
  }
}

/**
 * Whether the implementer should be told to write a screenshot test.
 *
 * @param taskId - Task / タスク
 * @returns True when the plan declares or the diff changes a Flutter screen; never throws /
 *   計画の宣言か差分に Flutter の画面があれば true
 */
export async function needsFlutterCaptureGuide(taskId: number): Promise<boolean> {
  if (await planDeclaresFlutterScreen(taskId)) return true;
  try {
    const { checkScreenDiff } = await import('./screen-diff-check');
    const diff = await checkScreenDiff(taskId);
    return diff.kind === 'screen' && diff.files.some(isFlutterScreenFile);
  } catch (err) {
    log.warn({ err, taskId }, '[flutter-guide] the diff could not be judged');
    return false;
  }
}
