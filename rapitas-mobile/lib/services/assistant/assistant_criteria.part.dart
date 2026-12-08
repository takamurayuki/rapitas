/// AssistantService の完了条件の変更と伴走系メソッド。
///
/// NOTE: assistant_service.dart から機能ごとに切り出した part（挙動は変えていない）。
part of '../assistant_service.dart';

mixin _AssistantCriteria on _AssistantBase {
  // ---- 完了条件の変更（task.criteria-draft／task.criteria-update）----
  // 形はバックエンド routes/ai/assistant-criteria.routes.ts が正。下書きは読むだけで、
  // 書き込みはカードの「この内容で確定」から confirmed: true と下書きの版を付けて送る。
  // 拒否（409 criteria_changed_since / review_in_progress / task_done）は
  // code と message 付きの [AssistantException]。

  /// 条件を [acceptanceCriteria] に変える下書きを受け取る（何も書き込まない）
  Future<RapiCriteriaDraft> criteriaDraft(String taskId,
      {required List<String> acceptanceCriteria, required String reason}) async {
    final id = int.tryParse(taskId);
    if (id == null) throw const AssistantException('invalid_task');
    final body = _body((await _postOrError('/assistant/criteria-draft', {
      'taskId': id,
      'acceptanceCriteria': acceptanceCriteria,
      'reason': reason,
    }))
        .data);
    if (body['success'] != true || body['draft'] is! Map) {
      throw AssistantException(body['error']?.toString() ?? 'draft_failed');
    }
    return RapiCriteriaDraft.fromJson(Map<String, dynamic>.from(body['draft'] as Map));
  }

  /// ユーザーが確かめた下書き [draft] を確定する（下書きの版で照合される）
  Future<RapiCriteriaChangeResult> criteriaUpdate(RapiCriteriaDraft draft) async {
    final id = int.tryParse(draft.taskId);
    if (id == null) throw const AssistantException('invalid_task');
    final response = await _postOrError('/assistant/task-criteria', {
      'taskId': id,
      'confirmed': true,
      'expectedCriteriaRevision': draft.criteriaRevision,
      'acceptanceCriteria': draft.after,
      'reason': draft.reason,
    });
    return _criteriaResult(response);
  }

  /// 確定した変更 [actionId] を取り消す（その後だれも変えていなければ）
  Future<RapiCriteriaChangeResult> revertCriteria(int actionId) async =>
      _criteriaResult(
          await _postOrError('/assistant/task-criteria/revert', {'actionId': actionId}));

  RapiCriteriaChangeResult _criteriaResult(Response<dynamic> response) {
    final body = _body(response.data);
    if (body['success'] == false) {
      throw AssistantException(body['error']?.toString() ?? 'criteria_failed',
          statusCode: response.statusCode);
    }
    if (body['success'] != true) throw const AssistantException('unexpected_response');
    return RapiCriteriaChangeResult.fromJson(body);
  }

  // ---- 伴走（companion）----
  // 形はバックエンド routes/ai/assistant-companion.routes.ts が正：
  //   POST /assistant/companion/draft {text, taskId?}（何も書き込まない）
  //     → {matched:false} ／ {matched, action, needsTask:true} ／ {matched, action, unavailable?, proposal}
  //   POST /assistant/companion/start|stop {taskId, confirmed:true}（確認カードのボタンからだけ呼ぶ）

  /// 発言が「伴走して」「伴走をやめて」かを聞き、そうなら確認カードの材料を受け取る。
  /// 404（タスクが無い）は code: not_found の [AssistantException]。
  Future<RapiCompanionDraft> companionDraft(String text, {String? taskId}) async {
    final id = taskId == null ? null : int.tryParse(taskId);
    if (taskId != null && id == null) throw const AssistantException('invalid_task');
    final body = _body((await _postOrError('/assistant/companion/draft', {
      'text': text,
      if (id != null) 'taskId': id,
    }))
        .data);
    if (body['success'] == false) {
      throw AssistantException(body['error']?.toString() ?? 'draft_failed');
    }
    return RapiCompanionDraft.fromJson(body);
  }

  /// 確認カードで押された伴走の開始・終了を、confirmed: true で送る。
  /// 断られたら（409 already_active / not_active / task_done、404 など）その code の
  /// [AssistantException]（statusCode 付き）。
  Future<void> companionApply(RapiCompanionAction action, String taskId) async {
    final id = int.tryParse(taskId);
    if (id == null) throw const AssistantException('invalid_task');
    final path = action == RapiCompanionAction.start ? 'start' : 'stop';
    final response =
        await _postOrError('/assistant/companion/$path', {'taskId': id, 'confirmed': true});
    final body = _body(response.data);
    if (body['success'] == false) {
      throw AssistantException(body['error']?.toString() ?? 'companion_failed',
          statusCode: response.statusCode);
    }
    if (body['success'] != true) throw const AssistantException('unexpected_response');
  }

  /// カードで直した完了条件 [criteria] を、サーバーに判定し直してもらう（何も書き込まない）。
  /// POST /assistant/criteria/review {title, description?, criteria}
  ///   → {success: true, items: [{text, verifier, vague?, supplemented?, generic?}], quality, kind}
  /// サーバーの判定が正（確定時も同じ規則で2列に分ける）。
  Future<({List<RapiCriterionItem> items, RapiCriteriaQuality? quality})> reviewCriteria({
    required String title,
    String? description,
    required List<String> criteria,
  }) async {
    final body = _body((await _post('/assistant/criteria/review', {
      'title': title.trim().isEmpty ? 'タスク' : title.trim(),
      if (description != null && description.isNotEmpty) 'description': description,
      'criteria': criteria.take(10).toList(),
    }))
        .data);
    if (body['success'] != true) throw const AssistantException('unexpected_response');
    return (
      items: rapiCriterionItems(body['items']),
      quality: RapiCriteriaQuality.fromJson(body['quality']),
    );
  }
}
