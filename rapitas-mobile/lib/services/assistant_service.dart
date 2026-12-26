import 'package:dio/dio.dart';
import 'api_client.dart';
import '../models/rapi.dart';
import '../models/rapi_chat/rapi_status_card.dart';

part 'assistant/assistant_base.part.dart';
part 'assistant/assistant_tasks.part.dart';
part 'assistant/assistant_criteria.part.dart';
part 'assistant/assistant_roadmap.part.dart';
part 'assistant/assistant_tidy.part.dart';
part 'assistant/assistant_chat.part.dart';
part 'assistant/assistant_proposals.part.dart';

/// ラピ（/assistant/*）と会話（/copilot/chat）の API。
///
/// ラピは「ユーザーがやること／ラピがやること」の境界を守るエージェントで、
/// その境界は専用 API の側にある（下書きは何も作らない・作成は confirmed 必須・
/// テーマは推測で埋めない）。ここでは汎用化せず API をそのまま写す。
class AssistantService extends _AssistantBase
    with
        _AssistantTasks,
        _AssistantCriteria,
        _AssistantRoadmap,
        _AssistantTidy,
        _AssistantChat,
        _AssistantProposalOps {
  AssistantService(super.client);

  /// assistant 系の受信タイムアウト。/assistant/ask などはデスクトップ側のローカル AI
  /// （Ollama）の生成を待つので、既定の 30 秒では足りないことがある。
  static const Duration receiveTimeout = Duration(seconds: 120);
}

class AssistantException implements Exception {
  final String code;

  /// HTTP の失敗応答だったときの状態コード（それ以外は null）
  final int? statusCode;

  /// task-update/revert の 409 で、その後に編集された項目
  final List<String> conflicts;

  /// サーバーが添えた人向けの文（task-criteria の 409 など。無ければ null）
  final String? message;

  const AssistantException(this.code,
      {this.statusCode, this.conflicts = const [], this.message});

  @override
  String toString() =>
      statusCode == null ? 'AssistantException($code)' : 'AssistantException($code, $statusCode)';
}

/// assistant 系の要求がタイムアウトした（デスクトップ側の生成が間に合わなかった等）
class AssistantTimeoutException implements Exception {
  final DioExceptionType type;

  const AssistantTimeoutException(this.type);

  @override
  String toString() => 'AssistantTimeoutException(${type.name})';
}
