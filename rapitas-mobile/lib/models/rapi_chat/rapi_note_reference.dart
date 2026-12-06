// ラピに回答時に渡したノート（出典のチップ。nav78 設計 §2.5）の、端末側の形と保存の形。
//
// POST /copilot/chat の応答の `references`、GET /copilot/chat/:taskId/history の行の `metadata`
// （`{"references":[...]}` の JSON 文字列）、会話スペースの行の payload の3か所から同じ形を読む。
// 表示（チップ）は screens/rapi/rapi_note_refs.dart が受け持つ。
//
// NOTE: 会話スペースの payload の形（§2.5 の未確認事項。nav78 段階1で決定）：
//   本文だけの返答の行は kind を 'text' のまま、payload に次の封筒を入れる。
//     {"v":1,"kind":"text","text":{"references":[{"noteId":"...","title":"...","updatedAt":"..."}]}}
//   - 封筒の規約（{"v":1,"kind":<行の kind>,"<kind>":{...}}）にそのまま従う。
//   - kind を新設しない理由：kind が 'text' なら、旧版の端末は payload を読まずに本文だけを出す
//     （rapi_snapshot_decode.dart は text の行を unsupported にしない）。新しい kind にすると旧版では
//     「表示できません」の枠になる。turns の数え方・自動タイトル（role=user・kind=text）も変わらない。
//   - references が無い返答の行は従来どおり payload を持たない（null）。
//   - サーバー側の検証（snapshot-limits.ts の validateItem）は「text の行は payload が null」を求めて
//     いたため、封筒の kind が 'text' の payload を text の行に許す変更がバックエンドに要る。
//   - カードの行（answer・change など）が references を持つことは無い：references は copilot/chat の
//     返答にだけ付き、カードはそれ以外の API の結果から作る。仮に両方あればカードを優先し、
//     references は保存しない（カードの封筒の形は変えない）。
//   - 1件の payload の上限（rapiSnapshotMaxBytes＝256KiB）に対し、件数を [rapiNoteRefsMax]、
//     タイトルを [rapiNoteRefTitleMax] 文字で切るので、上限には届かない（届いた場合は保存しない）。

import 'dart:convert';

/// 1つの返答に持つ出典の件数の上限（サーバーが渡すのは最大4件。余裕を見た値）
const int rapiNoteRefsMax = 10;

/// 保存・表示するタイトルの文字数の上限（コードポイント単位。サーバーの見出しの切り詰めと同じ 100 字）
const int rapiNoteRefTitleMax = 100;

/// payload の封筒の版（rapi_snapshot_encode.dart の rapiSnapshotVersion と同じ値）
const int rapiNoteRefsPayloadVersion = 1;

/// 回答時にラピへ渡したノート1件
class RapiNoteReference {
  final String noteId;
  final String title;

  /// 渡したときのノートの更新日時。読めなければ null
  final DateTime? updatedAt;

  const RapiNoteReference({required this.noteId, required this.title, this.updatedAt});

  /// 1件を読む。noteId の無い・形の違う値は null
  ///
  /// @param json - 応答・metadata・payload の1件
  /// @returns 出典。読めなければ null
  static RapiNoteReference? tryParse(Object? json) {
    if (json is! Map) return null;
    final id = json['noteId'];
    if (id is! String || id.isEmpty) return null;
    final title = json['title'];
    final updated = json['updatedAt'];
    return RapiNoteReference(
      noteId: id,
      title: _cut(title is String ? title : ''),
      updatedAt: updated is String ? DateTime.tryParse(updated) : null,
    );
  }

  Map<String, dynamic> toJson() => {
        'noteId': noteId,
        'title': title,
        if (updatedAt != null) 'updatedAt': updatedAt!.toUtc().toIso8601String(),
      };

  @override
  bool operator ==(Object other) =>
      other is RapiNoteReference &&
      other.noteId == noteId &&
      other.title == title &&
      other.updatedAt == updatedAt;

  @override
  int get hashCode => Object.hash(noteId, title, updatedAt);
}

// NOTE: コードポイント（rune）単位で数えて切る。UTF-16 の単位で切ると絵文字などのサロゲートペアが
// 分断され、壊れた文字列が保存される。サーバー側の検査（text-references-payload.ts）も同じ数え方。
String _cut(String s) => s.runes.length > rapiNoteRefTitleMax
    ? String.fromCharCodes(s.runes.take(rapiNoteRefTitleMax))
    : s;

/// 出典の一覧を読む。並びは受け取ったまま、読めない項目は飛ばし、[rapiNoteRefsMax] 件で切る。
///
/// @param value - `references` の値（配列でなければ空）
/// @returns 出典の一覧
List<RapiNoteReference> parseNoteReferences(Object? value) {
  if (value is! List) return const [];
  final out = <RapiNoteReference>[];
  for (final item in value) {
    final r = RapiNoteReference.tryParse(item);
    if (r != null) out.add(r);
    if (out.length >= rapiNoteRefsMax) break;
  }
  return out;
}

/// CopilotMessage.metadata（JSON 文字列）から出典を読む。`"{}"`・読めない値は空。
///
/// @param metadata - 履歴の行の metadata（文字列。オブジェクトで来ても読む）
/// @returns 出典の一覧
List<RapiNoteReference> parseNoteReferencesFromMetadata(Object? metadata) {
  Object? decoded = metadata;
  if (metadata is String) {
    try {
      decoded = jsonDecode(metadata);
    } on FormatException {
      return const [];
    }
  }
  return decoded is Map ? parseNoteReferences(decoded['references']) : const [];
}

/// 本文だけの返答の行に入れる payload（形はこのファイルの先頭の NOTE）。出典が無ければ null。
///
/// @param refs - 出典
/// @returns payload の文字列。出典が無ければ null
String? encodeNoteRefsPayload(List<RapiNoteReference> refs) {
  if (refs.isEmpty) return null;
  final kept = refs.take(rapiNoteRefsMax).map((r) => RapiNoteReference(
        noteId: r.noteId,
        title: _cut(r.title),
        updatedAt: r.updatedAt,
      ));
  return jsonEncode({
    'v': rapiNoteRefsPayloadVersion,
    'kind': 'text',
    'text': {
      'references': [for (final r in kept) r.toJson()],
    },
  });
}

/// 本文だけの行の payload から出典を読む。形の違う・新しすぎる版・読めない JSON は空（例外にしない）。
///
/// @param payload - 行の payload
/// @returns 出典の一覧
List<RapiNoteReference> decodeNoteRefsPayload(String? payload) {
  if (payload == null) return const [];
  try {
    final env = jsonDecode(payload);
    if (env is! Map) return const [];
    final v = env['v'];
    final body = env['text'];
    if (v is! int || v > rapiNoteRefsPayloadVersion || env['kind'] != 'text' || body is! Map) {
      return const [];
    }
    return parseNoteReferences(body['references']);
  } on Object {
    return const [];
  }
}
