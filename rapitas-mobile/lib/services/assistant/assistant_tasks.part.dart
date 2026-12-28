/// AssistantService のタスク作成・問い合わせ・変更系メソッド。
///
/// NOTE: assistant_service.dart から機能ごとに切り出した part（挙動は変えていない）。
part of '../assistant_service.dart';

mixin _AssistantTasks on _AssistantBase {
  /// 文の振り分け先を聞く。振り分けられなければ intent が null。
  ///
  /// NOTE: 規則の行き先は status だけを受け取ると宣言する（nav85 §4）。reply / operate は
  /// モバイルに処理が無いので宣言しない。宣言すると change / create も規則で決まるようになる
  /// （バックエンドの routeByRule の仕様。設計 Q3 で受け入れ済み）。
  Future<RoutedIntent> routeIntent(String text, {bool hasOpenTask = false}) async {
    final response = await _post(
      '/assistant/route',
      {
        'text': text,
        'hasOpenTask': hasOpenTask,
        'acceptsIntents': const ['status'],
      },
    );
    return RoutedIntent.fromJson(_body(response.data));
  }

  /// 文から下書きを作る（何も作成しない）。
  Future<TaskDraft> createDraft(String text) async {
    final body = _body((await _post(
      '/assistant/task-draft',
      {'text': text},
    ))
        .data);
    final draft = body['draft'];
    if (draft is! Map) throw const AssistantException('no_draft');
    final parsed = TaskDraft.fromJson(
      Map<String, dynamic>.from(draft),
      source: body['source'] is String ? body['source'] as String : null,
    );
    rememberProposalId(parsed, draft['proposalId']);
    return parsed;
  }

  /// ユーザーが確認した下書きからタスクを作る。作成されたタスクの ID を返す。
  ///
  /// NOTE: バックエンドは themeId を Number で必須にしている（t.Number()）。
  /// テーマはユーザーが選んだものだけを渡す（推測で埋めない）。
  Future<String?> createTask({
    required String title,
    required String themeId,
    String? description,
    String? priority,
    String? dueDate,
    double? estimatedHours,
    List<String> acceptanceCriteria = const [],
    List<String> userAcceptanceChecks = const [],
  }) async {
    final theme = int.tryParse(themeId);
    if (theme == null) throw const AssistantException('invalid_theme');
    final body = _body((await _post(
      '/assistant/task-create',
      {
        'confirmed': true,
        'task': {
          'title': title,
          'themeId': theme,
          if (description != null && description.isNotEmpty) 'description': description,
          if (priority != null) 'priority': priority,
          if (dueDate != null) 'dueDate': dueDate,
          if (estimatedHours != null) 'estimatedHours': estimatedHours,
          if (acceptanceCriteria.isNotEmpty) 'acceptanceCriteria': acceptanceCriteria,
          // 本人が確かめる条件（サーバーが判定し直して userAcceptanceChecks の列へ）
          if (userAcceptanceChecks.isNotEmpty) 'userAcceptanceChecks': userAcceptanceChecks,
        },
      },
    ))
        .data);
    if (body['success'] == false) {
      throw AssistantException(body['error']?.toString() ?? 'create_failed');
    }
    return body['id']?.toString();
  }

  /// タスクへの問い合わせに答える（件数はデータベースが数えたもの）。
  Future<AskAnswer> ask(String text) async {
    final response = await _post('/assistant/ask', {'text': text});
    return AskAnswer.fromJson(_body(response.data));
  }

  /// 状況の確認（nav85）：送った文の焦点（自動実行・番号つきのタスク・回答待ちの質問・
  /// 差し戻し・CI）を、バックエンドが DB とログから組み立てた節のまま返す（モデルを通らない）。
  ///
  /// @param text - 送った文（バックエンドが焦点を決め直す） / the sentence sent
  /// @returns 節ごとの回答 / the answer, section by section
  /// @throws {AssistantException} 応答が Map でない、または必須の項目が欠けているとき（送信の失敗になる） / when the body is not a valid answer
  Future<RapiStatusAnswer> status(String text) async {
    final response = await _post('/assistant/status', {'text': text});
    try {
      return RapiStatusAnswer.fromJson(_body(response.data));
    } on FormatException {
      // NOTE: 200 でも形の崩れた応答は取得の失敗（空のカードを取得成功として出さない。レビュー fix1）
      throw const AssistantException('unexpected_response');
    }
  }

  /// 見守り：手当てが要るタスクの棚卸し。
  Future<SupervisionSurvey> getSupervision() async {
    final response = await _get('/assistant/supervision');
    return SupervisionSurvey.fromJson(_body(response.data));
  }

  // ---- 変更（change）----
  // update-draft は読むだけ（提案カードを作る）。書き込みは task-update だけで、
  // ユーザーがカードで確認した変更を confirmed: true で送る。

  /// 文からどのタスクの何を変えるかの提案を受け取る（何も書き込まない）。
  Future<ChangeDraft> updateDraft(String text) async {
    final body = _body((await _post('/assistant/update-draft', {'text': text})).data);
    if (body['success'] != true || body['proposal'] is! Map) {
      throw AssistantException(body['error']?.toString() ?? 'no_proposal');
    }
    return ChangeDraft.fromJson(body);
  }

  /// ユーザーが確認した変更を適用する。
  ///
  /// 失敗は [AssistantException] で、code はサーバーの error（not_found / theme_not_found /
  /// no_change / 検証エラー文）、statusCode に HTTP の状態（400/404/409）が入る。
  /// 2xx で明示的に success:false が返ったときも statusCode にその状態（200 など）を入れる
  /// （サーバーが断ったと分かる失敗）。応答の形が読めないときは statusCode なしの
  /// unexpected_response（適用されたか分からない失敗）。
  Future<TaskUpdateResult> taskUpdate(String taskId, TaskChanges changes) async {
    final id = int.tryParse(taskId);
    if (id == null) throw const AssistantException('invalid_task');
    final response = await _postOrError('/assistant/task-update', {
      'taskId': id,
      'changes': changes.toJson(),
      'confirmed': true,
    });
    final body = _body(response.data);
    final success = body['success'];
    if (success == false) {
      throw AssistantException(body['error']?.toString() ?? 'update_failed',
          statusCode: response.statusCode);
    }
    if (success != true) throw const AssistantException('unexpected_response');
    return TaskUpdateResult.fromJson(body);
  }

  /// 適用した変更を取り消す。その後に別の編集が入った項目があれば（409）取り消さず、
  /// その項目名（status / priority / themeId / dueDate）を conflicts で返す。
  Future<TaskUpdateRevert> revertTaskUpdate(int actionId) async {
    try {
      final body =
          _body((await _postOrError('/assistant/task-update/revert', {'actionId': actionId})).data);
      if (body['success'] != true) {
        throw AssistantException(body['error']?.toString() ?? 'revert_failed');
      }
      return const TaskUpdateRevert();
    } on AssistantException catch (e) {
      final conflicts = e.conflicts;
      if (e.statusCode == 409 && conflicts.isNotEmpty) {
        return TaskUpdateRevert(conflicts: conflicts);
      }
      rethrow;
    }
  }
}
