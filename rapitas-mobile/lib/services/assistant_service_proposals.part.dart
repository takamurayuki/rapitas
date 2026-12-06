part of 'assistant_service.dart';

// 提案の記録ID（draft.proposalId）と採否の通知（task 1806）。
// assistant_service.dart を増やさないための別ファイル。

/// 下書きごとの提案の記録ID。モデル（TaskDraft / RoadmapDraft）の形は変えず、
/// 取り込んだ下書きの実体に対応づけて持つ。
final Expando<int> _proposalIds = Expando<int>('proposalId');

/// 下書きの応答に含まれる記録IDを [draft] に対応づける（整数のときだけ）。
void rememberProposalId(Object draft, Object? raw) {
  if (raw is int && raw > 0) _proposalIds[draft] = raw;
}

/// [draft] の提案の記録ID。サーバーが記録できなかった下書きは null。
int? proposalIdOf(Object? draft) => draft == null ? null : _proposalIds[draft];

/// 採否を待たずに伝える。失敗しても、通知を受け取れない実装でも、操作は止めない。
void notifyProposal(AssistantService service, int id, String outcome,
    {List<int> taskIds = const []}) {
  try {
    service.reportProposal(id, outcome, taskIds: taskIds).catchError((_) {});
  } catch (_) {
    // 記録は付随の機能
  }
}

/// 採否の通知。失敗しても作成や破棄を止めない。
mixin _AssistantProposalOps {
  Future<Response<dynamic>> _post(String path, Object data);

  /// 提案 [id] の結果を伝える。[outcome] は 'adopted'（[taskIds] 付き）か 'declined'。
  /// 書き換えの有無はサーバーが保存済みの提案と作成内容を比べて決める。
  Future<void> reportProposal(int id, String outcome,
      {List<int> taskIds = const []}) async {
    try {
      await _post('/assistant/proposal-outcome', {
        'proposalId': id,
        'outcome': outcome,
        if (taskIds.isNotEmpty) 'taskIds': taskIds,
      });
    } catch (_) {
      // 記録の失敗は利用者の操作に影響させない
    }
  }
}

/// 作成結果の形と辻褄を確かめる（バックエンド services/assistant/roadmap-commit.ts の RoadmapResult）。
/// - taskIds：要素はすべて整数で、送った手順数 [stepCount] を超えない
/// - themeId / projectId：整数か null（キーが無いのも null とみなす）
/// - failedAfter：null か整数。整数なら 0 以上・[stepCount] 未満（どれかの手順で止まった）で、
///   作れた件数 taskIds.length と一致する（サーバーは failedAfter = taskIds.length を入れる）
bool _isValidCommitResult(Map<String, dynamic> body, int stepCount) {
  bool intOrNull(dynamic v) => v == null || v is int;
  final ids = body['taskIds'];
  if (ids is! List || ids.any((id) => id is! int) || ids.length > stepCount) return false;
  if (!intOrNull(body['themeId']) || !intOrNull(body['projectId'])) return false;
  final failedAfter = body['failedAfter'];
  if (failedAfter == null) return true;
  return failedAfter is int &&
      failedAfter >= 0 &&
      failedAfter < stepCount &&
      failedAfter == ids.length;
}
