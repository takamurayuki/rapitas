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

  /// 応答の1節を読む。形の崩れた値は空として扱う（例外にしない）
  ///
  /// @param json - 応答の sections の1要素 / one element of `sections`
  /// @returns 節 / the section
  factory RapiStatusSection.fromJson(Map<String, dynamic> json) => RapiStatusSection(
        key: json['key'] is String ? json['key'] as String : '',
        lines: _strings(json['lines']),
        failed: json['failed'] == true,
        notes: _strings(json['notes']),
      );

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
  /// @param json - 応答の本文 / the response body
  /// @returns 回答 / the answer
  factory RapiStatusAnswer.fromJson(Map<String, dynamic> json) => RapiStatusAnswer(
        focus: json['focus'] is String ? json['focus'] as String : 'running',
        taskId: json['taskId'] is num ? (json['taskId'] as num).toInt() : null,
        sections: [
          for (final s in json['sections'] is List ? json['sections'] as List : const [])
            if (s is Map) RapiStatusSection.fromJson(Map<String, dynamic>.from(s)),
        ],
        checkedAt:
            json['checkedAt'] is String ? DateTime.tryParse(json['checkedAt'] as String) : null,
      );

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

List<String> _strings(Object? v) => v is List ? [for (final x in v) if (x is String) x] : const [];
