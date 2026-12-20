/**
 * ConcernTaskSpecFallback
 *
 * The goals / constraints / completion criteria for a machine-filed concern
 * whose origin has no template of its own in concern-task-spec.ts. NOT
 * responsible for concerns a person filed: their spec is theirs to give.
 *
 * NOTE: Without a spec the intake gate asks goals / constraints / criteria. The
 * timeout adopts that answer into goals only, and the required-spec question
 * that follows has no options, so the task waits for a person indefinitely
 * (task 1917, 2026-12-15; tasks 1911 and 1912 the same way). On that day 206
 * of the 269 open concerns came from an origin with no template.
 */
import type { ConcernTaskSpec } from './concern-task-spec';
import { isCoverageTestFile } from '../agents/verification/coverage-test-files';

/** Origins a person files from; the fallback never speaks for them. */
const HUMAN_SOURCES = new Set(['user']);
/** Origins that report a failing test (the CI watch, the verifier's triage). */
const FAILING_TEST_SOURCES = new Set(['ci_watch', 'verification-triage']);

// The backlog holds findings about code that has since changed (tasks 1906,
// 1909, 1910): a task must be able to end without a change.
export const NO_FIX_NEEDED =
  '直す必要がないと分かった場合（現在のコードでは起きない、既に直っている）は、' +
  'verify.md に「## 結論: 修正不要」とその根拠（確かめたファイル・行・実行したコマンド）を書いて完了とする';
export const NARROW_TESTS =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通る' +
  '（ディレクトリ全体やスイート全体は実行しない）';
/** Most test files named in the criteria; a longer list is noise. */
const MAX_LISTED_TESTS = 5;

/**
 * The test files named in a failing-test concern's location.
 *
 * NOTE: location is `path:line(:col)` and may list several; a non-test value
 * (a CI workflow name) is skipped so the criterion is never unsatisfiable.
 */
function testPathsIn(location: string | null | undefined): string[] {
  if (!location) return [];
  const paths: string[] = [];
  for (const token of location.split(/[\s,;]+/)) {
    const path = token.replace(/(:\d+){1,2}$/, '');
    if (path && isCoverageTestFile(path) && !paths.includes(path)) paths.push(path);
  }
  return paths.slice(0, MAX_LISTED_TESTS);
}

export const FILE_SIZE = '製品のコードは1ファイル300行、テストは500行まで。超えるなら分割する';

function failingTestSpec(location?: string | null): ConcernTaskSpec {
  return {
    goals: ['報告された失敗テストを、原因ごとに分けて直す。赤が見えないまま残らないようにする'],
    constraints: [
      '失敗しているテストを消したり skip にしたり、実行から除外したりして緑にしない。' +
        '期待値の削除や、上限時間の延長だけで通すこともしない（テストを弱めて通さない）。' +
        'テスト側が古い場合だけ、その根拠を verify.md に書いてテストを直す',
      '手元で再現しないテストを推測で直さない',
      '既存の挙動・出力を変えない',
      FILE_SIZE,
    ],
    acceptanceCriteria: [
      ...testPathsIn(location).map(
        (p) => `\`${p}\` が通る（単体で実行して通る。ディレクトリ全体やスイート全体は実行しない）`,
      ),
      '報告された失敗テストを、テスト名ごとに「製品の欠陥」「テストが古い」「環境依存」「現在は通る」に分けて verify.md に表で書く',
      '直した各テストファイルを単体で実行して通る（ディレクトリ全体やスイート全体は実行しない）',
      '手元で再現しないテストは、再現しなかったことと実行したコマンドを verify.md に書く',
      // NOTE: Repeated from constraints on purpose — the verifier passes or fails on criteria.
      // The old-test exception must stay, or a correct fix allowed above gets bounced.
      'テストを弱めて通さない（テストを消す・skip にする・実行から除外することで緑にせず、' +
        '期待値の削除や上限時間の延長だけでも通さない。' +
        'テスト側が古い場合だけ、その根拠を verify.md に書いてテストを直してよい）',
      NO_FIX_NEEDED,
    ],
  };
}

/** The generic spec; also handed to an auto-promoted user concern (task 1957). */
export function generalSpec(): ConcernTaskSpec {
  return {
    goals: [
      '指摘された問題が現在のコードでも起きるかを確かめる',
      '起きるなら、指摘された箇所の原因を直し、同じ問題が再発しないようにする',
    ],
    constraints: [
      '指摘された範囲だけを直す（最小の変更）。関係のない整理や作り直しをしない',
      '既存の挙動・出力を変えない。検査やテストを緩めて通さない',
      FILE_SIZE,
    ],
    acceptanceCriteria: [
      'research.md に、指摘された箇所の現在のコード（ファイル:行）と、問題が今も起きるかの判定と根拠が書かれている',
      '起きる場合は、その問題を再現するテストが差分にあり、直す前は落ちて直したあとは通る',
      NARROW_TESTS,
      NO_FIX_NEEDED,
    ],
  };
}

/**
 * The spec for a concern whose origin has no template of its own.
 *
 * @param source - The concern's origin label. / 懸念の出所ラベル
 * @param location - The concern's location; test files in it become criteria. / 懸念の場所
 * @returns The spec, or null for a missing origin or one a person files from. / 仕様、無ければ null
 */
export function fallbackSpecForConcernSource(
  source: string | null | undefined,
  location?: string | null,
): ConcernTaskSpec | null {
  if (!source || HUMAN_SOURCES.has(source)) return null;
  return FAILING_TEST_SOURCES.has(source) ? failingTestSpec(location) : generalSpec();
}
