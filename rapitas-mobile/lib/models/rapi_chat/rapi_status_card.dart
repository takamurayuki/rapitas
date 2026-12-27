// ラピの状況カード（nav85）：POST /assistant/status の応答と、カード1枚の状態。
//
// 応答の文面はバックエンドが DB とサイクルログから組み立てたもので、ここでは形を写すだけ
// （言い換え・要約をしない。設計 nav85 §6）。カードは問い合わせの回答（answer）と同じく
// RapiMessage のペイロードとして持ち、会話スペースに保存・復元する（rapi_snapshot_*.dart）。
// 取得は送信処理が1回だけ行い（rapi_chat_ask.part.dart）、カードの描画は取得しない。

/// 状況の回答の1節（バックエンドの StatusSection と同じ形）
class RapiStatusSection {
  /// 節の種類（slots・awaitingCi・awaitingApproval・task・agent・hold・questions・ci・
  /// bounces・bounceRate・unreadNotices・dailyReport。知らない値もそのまま持つ）
  final String key;

  /// 行の文面（バックエンドのまま）
  final List<String> lines;

  /// この節の読み取りに失敗した（「ありません」とは別。行には失敗の文が入っている）
  final bool failed;

  /// 注記（確かめられなかったこと・定義）。部分的な読み取り失敗もここに入るので必ず出す
  final List<String> notes;

  const RapiStatusSection({
    required this.key,
    this.lines = const [],
    this.failed = false,
    this.notes = const [],
  });

  /// 応答の1節を読む。必須の項目（key・lines）が欠けた、または型の違う節は形の不一致として投げる
  /// （空の節にしない。レビュー fix1）。failed・notes は省略できるが、あれば型を確かめる
  ///
  /// @param json - 応答の sections の1要素 / one element of `sections`
  /// @returns 節 / the section
  /// @throws {FormatException} 形が崩れているとき / when the section is malformed
  factory RapiStatusSection.fromJson(Map<String, dynamic> json) {
    final key = json['key'];
    final failed = json['failed'];
    if (key is! String || (failed != null && failed is! bool)) {
      throw const FormatException('status section');
    }
    return RapiStatusSection(
      key: key,
      lines: _strictStrings(json['lines'], required: true),
      failed: failed == true,
      notes: _strictStrings(json['notes'], required: false),
    );
  }

  Map<String, dynamic> toJson() => {
        'key': key,
        'lines': lines,
        if (failed) 'failed': true,
        if (notes.isNotEmpty) 'notes': notes,
      };
}

/// POST /assistant/status の応答
class RapiStatusAnswer {
  /// 問いの焦点（running・task・questions・bounces・ci）
  final String focus;

  /// 番号つきの問いのタスク番号（無ければ null）
  final int? taskId;
  final List<RapiStatusSection> sections;

  /// バックエンドが読んだ時刻（いつの時点の状況か）。読めなければ null
  final DateTime? checkedAt;

  const RapiStatusAnswer({
    required this.focus,
    this.taskId,
    this.sections = const [],
    this.checkedAt,
  });

  /// 応答（または保存したカードの answer）を読む。
  ///
  /// HTTP 200 でも必須の項目（focus・空でない sections・読める checkedAt）が欠けた、または型の違う
  /// 本文は形の不一致として投げる。空の取得成功のカードにしない（レビュー fix1）。バックエンドは
  /// どの焦点でも1節以上と確認時刻を必ず返す（status-answer.ts の answerStatus）
  ///
  /// @param json - 応答の本文 / the response body
  /// @returns 回答 / the answer
  /// @throws {FormatException} 形が崩れているとき / when the body is malformed
  factory RapiStatusAnswer.fromJson(Map<String, dynamic> json) {
    final focus = json['focus'];
    final taskId = json['taskId'];
    final sections = json['sections'];
    final rawCheckedAt = json['checkedAt'];
    final checkedAt = rawCheckedAt is String ? DateTime.tryParse(rawCheckedAt) : null;
    if (focus is! String ||
        (taskId != null && taskId is! num) ||
        sections is! List ||
        sections.isEmpty ||
        checkedAt == null) {
      throw const FormatException('status answer');
    }
    return RapiStatusAnswer(
      focus: focus,
      taskId: (taskId as num?)?.toInt(),
      sections: [
        for (final s in sections)
          s is Map
              ? RapiStatusSection.fromJson(Map<String, dynamic>.from(s))
              : throw const FormatException('status section'),
      ],
      checkedAt: checkedAt,
    );
  }

  Map<String, dynamic> toJson() => {
        'focus': focus,
        'taskId': taskId,
        'sections': [for (final s in sections) s.toJson()],
        'checkedAt': checkedAt?.toUtc().toIso8601String(),
      };
}

/// 状況カードの段階。loading（取得中）→ loaded（取得できた）／failed（全体の取得に失敗）
enum RapiStatusPhase { loading, loaded, failed }

/// 状況カード1枚の状態。送った文 [text] ごとに1枚（同じ文を送り直したら新しいカード）
class RapiStatusCard {
  /// 送った文（/assistant/status に渡した文）
  final String text;
  final RapiStatusPhase phase;

  /// 取得できた回答（loaded のときだけ）
  final RapiStatusAnswer? answer;

  const RapiStatusCard({required this.text, this.phase = RapiStatusPhase.loading, this.answer});

  /// 取得できたカード
  RapiStatusCard loaded(RapiStatusAnswer answer) =>
      RapiStatusCard(text: text, phase: RapiStatusPhase.loaded, answer: answer);

  /// 全体の取得に失敗したカード
  RapiStatusCard failed() => RapiStatusCard(text: text, phase: RapiStatusPhase.failed);
}

/// 文字列の一覧を読む。一覧でない・文字列でない要素があれば投げる（黙って落とさない）。
/// [required] が false なら、無い（null）ときは空として扱う
List<String> _strictStrings(Object? v, {required bool required}) {
  if (v == null && !required) return const [];
  if (v is! List || v.any((x) => x is! String)) throw const FormatException('status strings');
  return List<String>.from(v);
}
