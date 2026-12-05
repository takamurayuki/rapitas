import { expect, test } from 'bun:test';
import { parseReplanVerdict } from './requirement-replan-verdict';

const snapshot = {
  title: '停止保護',
  description: '停止後の自動再開を防ぐ',
  goals: ['停止状態の維持'],
  constraints: ['停止を解除しない'],
  acceptanceCriteria: ['停止状態を維持する'],
  plan: '状態更新処理は変更しない',
  verify: '停止後にin-progressへ復帰した',
};
const valid = {
  kind: 'mismatch',
  reason: '計画の非対象処理が停止状態を上書きする',
  requirementUnmet: true,
  planPreventsRequirement: true,
  preservesRequirements: true,
  requiresOverridingUserConstraint: false,
  criterionIndex: 0,
  criterion: snapshot.acceptanceCriteria[0],
  planQuote: snapshot.plan,
  failureQuote: snapshot.verify,
  measuredResult: 'failed',
  expected: '停止状態のまま',
  observed: 'in-progressへ復帰',
};

test('mismatch without a concrete failed measurement is a recorded conflict', () => {
  for (const [override, code] of [
    [{ measuredResult: 'passed' }, 'measured_result_not_failed'],
    [{ measuredResult: undefined }, 'measured_result_not_failed'],
    [{ expected: undefined }, 'missing_expected'],
    [{ expected: '' }, 'missing_expected'],
    [{ observed: null }, 'missing_observed'],
    [{ observed: valid.expected }, 'observed_equals_expected'],
  ] as const) {
    expect(parseReplanVerdict(JSON.stringify({ ...valid, ...override }), snapshot)).toEqual({
      kind: 'unknown',
      reason: `verdict_reason_conflict:${code}: ${valid.reason}`,
    });
  }
});

const parseWith = (override: Record<string, unknown>) =>
  parseReplanVerdict(JSON.stringify({ ...valid, ...override }), snapshot);

test.each(['failed', 'Failed', 'FAILED', 'fail', ' failed ', '失敗', 'ＦＡＩＬＥＤ'])(
  'treats measuredResult %p as a failed measurement',
  (measuredResult) => {
    expect(parseWith({ measuredResult })).toMatchObject({ kind: 'mismatch', reason: valid.reason });
  },
);

test.each([['passed'], ['failure'], ['失敗した'], [''], [null], [['failed']]])(
  'does not treat measuredResult %p as failed',
  (measuredResult) => {
    expect(parseWith({ measuredResult })).toEqual({
      kind: 'unknown',
      reason: `verdict_reason_conflict:measured_result_not_failed: ${valid.reason}`,
    });
  },
);

test.each([
  ['ABC', 'ＡＢＣ'],
  ['In-Progress', 'in-progress'],
  ['ｶﾞｲﾄﾞ', 'ガイド'],
  ['A B', 'Ａ　Ｂ'],
  // Full-width kana followed by a half-width voiced / semi-voiced mark.
  ['ガ', 'カﾞ'],
  ['ギ', 'キﾞ'],
  ['パ', 'ハﾟ'],
  ['ヴ', 'ウﾞ'],
  ['ガイド', 'カﾞイド'],
  // Half-width Hangul against compatibility jamo.
  ['ㄱ', 'ﾡ'],
  ['ㄴ', 'ﾤ'],
  // U+00AF MACRON against U+FFE3 FULLWIDTH MACRON.
  ['¯', '￣'],
  ['A¯B', 'A￣B'],
  ['￣', '¯'],
  ['ABC', 'abc'],
  ['ABC', 'ａｂｃ'],
  // 文字列全体の小文字化で語末の Σ は ς になる。
  ['ΟΣ', 'ος'],
  ['ẞ', 'ß'],
  ['İ', 'i̇'],
])('treats %p and %p as the same value', (expected, observed) => {
  expect(parseWith({ expected, observed })).toEqual({
    kind: 'unknown',
    reason: `verdict_reason_conflict:observed_equals_expected: ${valid.reason}`,
  });
});

// Every <wide>/<narrow> decomposition in Unicode 17.0.0 UnicodeData.txt outside U+FF01-U+FF5E
// (that range maps to ASCII by a fixed offset). Fixed here so the test does not trust the code.
// https://www.unicode.org/Public/17.0.0/ucd/UnicodeData.txt
const WIDTH_PAIRS =
  '3000:0020 FF5F:2985 FF60:2986 FF61:3002 FF62:300C FF63:300D FF64:3001 FF65:30FB FF66:30F2 ' +
  'FF67:30A1 FF68:30A3 FF69:30A5 FF6A:30A7 FF6B:30A9 FF6C:30E3 FF6D:30E5 FF6E:30E7 FF6F:30C3 ' +
  'FF70:30FC FF71:30A2 FF72:30A4 FF73:30A6 FF74:30A8 FF75:30AA FF76:30AB FF77:30AD FF78:30AF ' +
  'FF79:30B1 FF7A:30B3 FF7B:30B5 FF7C:30B7 FF7D:30B9 FF7E:30BB FF7F:30BD FF80:30BF FF81:30C1 ' +
  'FF82:30C4 FF83:30C6 FF84:30C8 FF85:30CA FF86:30CB FF87:30CC FF88:30CD FF89:30CE FF8A:30CF ' +
  'FF8B:30D2 FF8C:30D5 FF8D:30D8 FF8E:30DB FF8F:30DE FF90:30DF FF91:30E0 FF92:30E1 FF93:30E2 ' +
  'FF94:30E4 FF95:30E6 FF96:30E8 FF97:30E9 FF98:30EA FF99:30EB FF9A:30EC FF9B:30ED FF9C:30EF ' +
  'FF9D:30F3 FF9E:3099 FF9F:309A FFA0:3164 FFA1:3131 FFA2:3132 FFA3:3133 FFA4:3134 FFA5:3135 ' +
  'FFA6:3136 FFA7:3137 FFA8:3138 FFA9:3139 FFAA:313A FFAB:313B FFAC:313C FFAD:313D FFAE:313E ' +
  'FFAF:313F FFB0:3140 FFB1:3141 FFB2:3142 FFB3:3143 FFB4:3144 FFB5:3145 FFB6:3146 FFB7:3147 ' +
  'FFB8:3148 FFB9:3149 FFBA:314A FFBB:314B FFBC:314C FFBD:314D FFBE:314E FFC2:314F FFC3:3150 ' +
  'FFC4:3151 FFC5:3152 FFC6:3153 FFC7:3154 FFCA:3155 FFCB:3156 FFCC:3157 FFCD:3158 FFCE:3159 ' +
  'FFCF:315A FFD2:315B FFD3:315C FFD4:315D FFD5:315E FFD6:315F FFD7:3160 FFDA:3161 FFDB:3162 ' +
  'FFDC:3163 FFE0:00A2 FFE1:00A3 FFE2:00AC FFE3:00AF FFE4:00A6 FFE5:00A5 FFE6:20A9 FFE8:2502 ' +
  'FFE9:2190 FFEA:2191 FFEB:2192 FFEC:2193 FFED:25A0 FFEE:25CB';

test('every Unicode width pair is the same value in both directions', () => {
  const pairs = WIDTH_PAIRS.split(' ').map((p) => p.split(':').map((h) => parseInt(h, 16)));
  for (let c = 0xff01; c <= 0xff5e; c++) pairs.push([c, c - 0xfee0]);
  expect(pairs).toHaveLength(226);
  const misses: string[] = [];
  for (const [from, to] of pairs) {
    const wide = `A${String.fromCodePoint(from)}B`;
    const narrow = `A${String.fromCodePoint(to)}B`;
    for (const [expected, observed] of [
      [wide, narrow],
      [narrow, wide],
    ]) {
      const verdict = parseWith({ expected, observed });
      if (
        verdict.kind !== 'unknown' ||
        verdict.reason !== `verdict_reason_conflict:observed_equals_expected: ${valid.reason}`
      )
        misses.push(`${from.toString(16)}->${to.toString(16)}`);
    }
  }
  expect(misses).toEqual([]);
});

test.each([
  ['ABC', 'ABD'],
  ['10²', '102'],
  ['①', '1'],
  ['㎏', 'kg'],
  ['A B', 'AB'],
  ['A B', 'A  B'],
  // Macron must not be decomposed further into SPACE + COMBINING MACRON.
  ['A¯B', 'A ̄B'],
  // 小文字化で同じ文字列にならない組。
  ['ı', 'i'],
  ['Σ', 'Ξ'],
  ['Σ', 'ς'],
  ['ΟΣ', 'οσ'],
  ['ΣΣ', 'σσ'],
  ['σ', 'ς'],
  ['STRASSE', 'straße'],
  // U+FB00〜U+FB06 の合字と U+00DF を展開しない。
  ['ﬀ', 'ff'],
  ['ﬁ', 'fi'],
  ['ﬂ', 'fl'],
  ['ﬃ', 'ffi'],
  ['ﬄ', 'ffl'],
  ['ﬅ', 'st'],
  ['ﬆ', 'st'],
  ['ß', 'ss'],
])('keeps %p and %p as different values', (expected, observed) => {
  expect(parseWith({ expected, observed })).toMatchObject({
    kind: 'mismatch',
    reason: valid.reason,
  });
});

test('rejects a non-string number as measuredResult', () => {
  expect(parseWith({ measuredResult: 1 })).toEqual({
    kind: 'unknown',
    reason: `verdict_reason_conflict:measured_result_not_failed: ${valid.reason}`,
  });
});

test('stores the trimmed original values, not the comparison keys', () => {
  const verdict = parseWith({ expected: ' ￣ ', observed: 'ＸＹＺ' });
  expect(verdict.kind).toBe('mismatch');
  if (verdict.kind === 'mismatch') {
    expect(verdict.evidence.expected).toBe('￣');
    expect(verdict.evidence.observed).toBe('ＸＹＺ');
  }
});

test('the reason text does not change the structured decision', () => {
  const a = parseWith({ measuredResult: 'Failed', reason: '失敗していない' });
  const b = parseWith({ measuredResult: 'Failed', reason: 'passed' });
  expect(a.kind).toBe('mismatch');
  expect(b.kind).toBe('mismatch');
  if (a.kind === 'mismatch' && b.kind === 'mismatch') expect(a.evidence).toEqual(b.evidence);
});

test('an earlier evidence rejection wins over a failed spelling', () => {
  expect(parseWith({ measuredResult: 'FAILED', failureQuote: '架空の失敗' })).toEqual({
    kind: 'unknown',
    reason: 'failure_quote_missing',
  });
});

test('earlier rejections keep their own reason even without measurement fields', () => {
  expect(
    parseReplanVerdict(
      JSON.stringify({ ...valid, measuredResult: undefined, failureQuote: '架空の失敗' }),
      snapshot,
    ),
  ).toEqual({ kind: 'unknown', reason: 'failure_quote_missing' });
});

test('resolves source references exactly and rejects invalid ranges', () => {
  const claim = {
    ...valid,
    criterion: undefined,
    planQuote: undefined,
    failureQuote: undefined,
    planLines: [0, 0],
    failureLines: [0, 0],
  };
  const verdict = parseReplanVerdict(JSON.stringify(claim), snapshot);
  expect(verdict.kind).toBe('mismatch');
  if (verdict.kind === 'mismatch') {
    expect(verdict.evidence.criterion).toBe(snapshot.acceptanceCriteria[0]);
    expect(verdict.evidence.planQuote).toBe(snapshot.plan);
    expect(verdict.evidence.failureQuote).toBe(snapshot.verify);
  }
  for (const range of [[-1, 0], [0, 1], [1, 0], [0.5, 0.5], ['0', '0'], [], null]) {
    expect(parseReplanVerdict(JSON.stringify({ ...claim, planLines: range }), snapshot).kind).toBe(
      'unknown',
    );
  }
});

test('requires a grounded complete verdict', () => {
  expect(parseReplanVerdict(JSON.stringify(valid), snapshot).kind).toBe('mismatch');
  expect(
    parseReplanVerdict(JSON.stringify({ ...valid, failureQuote: '架空の失敗' }), snapshot),
  ).toEqual({ kind: 'unknown', reason: 'failure_quote_missing' });
});

test('accepts a single whole JSON fence, but not prose or multiple responses', () => {
  const json = JSON.stringify(valid);
  expect(parseReplanVerdict('```json\n' + json + '\n```', snapshot).kind).toBe('mismatch');
  for (const content of [
    '説明\n```json\n' + json + '\n```',
    '```json\n' + json + '\n```\n追記',
    '```json\n' + json + '\n```\n```json\n{}\n```',
  ]) {
    expect(parseReplanVerdict(content, snapshot).kind).toBe('unknown');
  }
});

test('malformed, partial, and prose-wrapped outputs remain unknown', () => {
  for (const content of [
    '',
    '{}',
    'null',
    '[]',
    '{"pass":true}',
    'text ' + JSON.stringify(valid),
  ]) {
    expect(parseReplanVerdict(content, snapshot).kind).toBe('unknown');
  }
});

test('missing or stringified boolean checks cannot authorize mismatch', () => {
  for (const key of [
    'requirementUnmet',
    'planPreventsRequirement',
    'preservesRequirements',
    'requiresOverridingUserConstraint',
  ]) {
    for (const value of [undefined, 'true', 'false', null]) {
      expect(parseReplanVerdict(JSON.stringify({ ...valid, [key]: value }), snapshot).kind).toBe(
        'unknown',
      );
    }
  }
  expect(
    parseReplanVerdict(
      JSON.stringify({ ...valid, requiresOverridingUserConstraint: true }),
      snapshot,
    ).kind,
  ).toBe('unknown');
});

test('unknown and no mismatch are distinct and need a reason', () => {
  for (const kind of ['unknown', 'no_mismatch'] as const) {
    expect(parseReplanVerdict(JSON.stringify({ kind, reason: '証拠不足' }), snapshot).kind).toBe(
      kind,
    );
    expect(parseReplanVerdict(JSON.stringify({ kind }), snapshot).kind).toBe('unknown');
  }
});
