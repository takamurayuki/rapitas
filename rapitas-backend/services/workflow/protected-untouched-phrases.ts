/**
 * protected-untouched-phrases
 *
 * The path token and the "not changed" phrasings that protected-plan-paths reads.
 * Definitions only — which paths are protected is decided there.
 */

/** Path-like run, with or without backticks around it; Japanese text ends it. */
export const TOKEN = String.raw`(?:[\w.@\-/\\*]|\{[\w.@\-/*,]*\})+(?::\d+(?::\d+)?)?`;
export const ATOM = '`?' + TOKEN + '`?';
const LIST = `${ATOM}(?:\\s*(?:、|，|・|と|および|及び)\\s*${ATOM})*`;
/** "Not changed", in plain and polite forms. */
export const NEG =
  '(?:触れ(?:ない|ません|て(?:い)?(?:ない|ません))' +
  '|触(?:らない|りません|っていない|っていません)' +
  '|(?:変更|編集)(?:は|を)?(?:し(?:ない|ません|ていない|ていません)|行(?:わない|いません)|なし|ない|ありません)' +
  '|非対象|(?:変更)?対象外)';

/** Endings that keep the meaning; anything else (が, わけではない, …) voids it. */
const TAIL = String.raw`(?:\s*(?:です|でした|とする|とします|にします|となります|こと|でください|予定|方針|（保護パス）|。|．))*`;

/** Particle and adverbs allowed between a path and its predicate. */
const LEAD =
  String.raw`(?:[（(](?:保護パス|参照のみ)[）)])?\s*` +
  String.raw`(?:には|については|に関しては|は|も|を|(?:への|の|に)(?=(?:変更|編集)(?:は|を)?(?:し|行|な|あり)))?\s*[、,]?\s*` +
  String.raw`(?:(?:今回|本タスク|このタスク)(?:では|は)[、,]?\s*)?(?:保護パス(?:のため|なので)[、,]?\s*)?(?:一切|いっさい)?\s*`;

/** `<paths> は触れない` / `<paths>（変更しない）` ending the line: only those paths are untouched. */
export const PREDICATE_RES = [
  new RegExp(`(${LIST})\\s*${LEAD}${NEG}${TAIL}\\s*$`),
  new RegExp(`(${LIST})\\s*[（(](?:一切)?${NEG}${TAIL}[）)]${TAIL}\\s*$`),
];

/** A whole line of the form `非対象: <paths>`. */
export const LABEL_RE = new RegExp(
  String.raw`^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:非対象|対象外|変更対象外|非変更|触れない|触れません|触らない|触りません|変更しない|変更しません)(?:ファイル|パス|もの)?(?:\*\*)?\s*[:：](?:\*\*)?\s*` +
    `${LIST}\\s*。?\\s*$`,
);

/** A closing parenthetical note, or a `参照のみ` sentence after a period. */
const NOTE_RE =
  /\s*(?:[（(]([^（）()]*)[）)]|(?<=。)\s*(?:参照|読み取り|読む)(?:のみ|だけ)(?:です)?)\s*。?\s*$/;
/** Notes known to add nothing: a restatement or a reason. Others may reverse the line. */
const HARMLESS_NOTE_RE =
  /^(?:保護パス(?:です)?|参照(?:する)?(?:のみ|だけ)|読み取り(?:のみ|専用)|読むだけ|既存のまま|現状のまま)$|(?:ため|ので|から)(?:です)?。?$/;
/** A note naming any change or exception is never dropped. */
const CHANGE_WORD_RE =
  /ただし|但し|除|以外|例外|追加|修正|削除|新規|作成|移動|改名|分割|置換|置き換|更新|書き換|差し替|直[すし]|一部|入れ|足[すし]|変更|編集/;

/**
 * The line without its harmless closing notes, so the predicate before them ends it.
 *
 * @param line - One plan line or table cell / 計画の1行または表のセル
 * @returns The shortened line / 注記を除いた行
 */
export function trimNotes(line: string): string {
  for (;;) {
    const m = NOTE_RE.exec(line);
    if (!m) return line;
    const note = m[1]?.trim();
    if (note !== undefined) {
      const rest = note.replace(new RegExp(NEG, 'g'), '');
      if (!HARMLESS_NOTE_RE.test(note) || CHANGE_WORD_RE.test(rest)) return line;
    }
    line = line.slice(0, m.index);
  }
}
