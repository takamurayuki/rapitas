/// AssistantService の共有ヘルパー（HTTP 呼び出しと応答の包み方）。
///
/// NOTE: assistant_service.dart から切り出した part（挙動は変えていない）。
part of '../assistant_service.dart';

abstract class _AssistantBase {
  final ApiClient _client;

  _AssistantBase(this._client);

  Future<Response<dynamic>> _post(String path, Object data) =>
      _guard(() => _client.post(path, data: data, receiveTimeout: AssistantService.receiveTimeout));

  Future<Response<dynamic>> _get(String path) =>
      _guard(() => _client.get(path, receiveTimeout: AssistantService.receiveTimeout));

  /// 4xx/5xx を本文の error 付きの [AssistantException] にして投げる（タイムアウトは従来どおり）
  Future<Response<dynamic>> _postOrError(String path, Object data) async {
    try {
      return await _post(path, data);
    } on DioException catch (e) {
      final response = e.response;
      if (e.type != DioExceptionType.badResponse || response == null) rethrow;
      final body = response.data is Map
          ? Map<String, dynamic>.from(response.data as Map)
          : const <String, dynamic>{};
      throw AssistantException(
        body['error']?.toString() ?? 'http_${response.statusCode}',
        statusCode: response.statusCode,
        conflicts: body['conflicts'] is List
            ? (body['conflicts'] as List).whereType<String>().toList()
            : const [],
        message: body['message'] is String ? body['message'] as String : null,
      );
    }
  }
}

  /// タイムアウト系の DioException を [AssistantTimeoutException] に包む
  /// （画面で一般の送信失敗と言い分けるため）。それ以外はそのまま投げる。
Future<Response<dynamic>> _guard(
    Future<Response<dynamic>> Function() request) async {
  try {
    return await request();
  } on DioException catch (e) {
    switch (e.type) {
      case DioExceptionType.receiveTimeout:
      case DioExceptionType.sendTimeout:
      case DioExceptionType.connectionTimeout:
        throw AssistantTimeoutException(e.type);
      default:
        rethrow;
    }
  }
}

Map<String, dynamic> _body(dynamic data) {
  if (data is Map) return Map<String, dynamic>.from(data);
  throw const AssistantException('unexpected_response');
}
