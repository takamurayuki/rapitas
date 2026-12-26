/// WorkflowFile
///
/// ワークフロー成果物（調査／Q&A／計画／報告／検証）の種別と、単一ファイル GET の応答
/// （GET /workflow/tasks/:taskId/files/:fileType）。本文の加工や取得はここでは扱わない。
library;

/// 実行フローの記録の種別。並びと名前はデスクトップの WorkflowViewer のタブと同じ
/// （「実装」タブはファイルではないので含めない）
enum WorkflowFileType {
  research('research', '調査'),
  question('question', 'Q&A'),
  plan('plan', '計画'),
  report('report', '報告'),
  verify('verify', '検証');

  /// API の fileType（バックエンドの WORKFLOW_FILE_TYPES）
  final String apiName;

  /// タブの名前
  final String label;

  const WorkflowFileType(this.apiName, this.label);

  /// 記録が無いときの文言。
  ///
  /// NOTE: デスクトップの ja 文言（生成を前提とした言い方）は流用しない。軽量モードでは計画が
  /// 作られないなど、「まだ作られていない」が当てはまらない場合があるため、中立な形にする。
  String get emptyText => '$labelの記録はまだありません';
}

/// 単一ファイル GET の中身。exists:false（200）もここで表し、失敗とは分ける
class WorkflowFileSnapshot {
  /// 記録が DB にあるか
  final bool exists;

  /// 保存されている本文（無いときは空）
  final String content;

  /// 最後に保存された日時（UTC のまま持つ。表示時に端末の時刻へ直す）
  final DateTime? lastModified;

  /// 保存されている大きさ（バイト）
  final int? size;

  const WorkflowFileSnapshot({
    required this.exists,
    required this.content,
    this.lastModified,
    this.size,
  });

  /// 記録が無い（exists:false）
  const WorkflowFileSnapshot.missing()
      : exists = false,
        content = '',
        lastModified = null,
        size = null;

  /// 応答の本文を読む。形が想定と違えば null（呼び出し側が失敗として扱う）
  ///
  /// @param data - 応答の JSON / レスポンス本文
  /// @returns 読めた中身。形が崩れていれば null / 読めなければ null
  static WorkflowFileSnapshot? tryParse(Object? data) {
    if (data is! Map) return null;
    final exists = data['exists'];
    if (exists == false) return const WorkflowFileSnapshot.missing();
    if (exists != true) return null;
    final content = data['content'];
    if (content is! String) return null;
    final modified = data['lastModified'];
    final size = data['size'];
    return WorkflowFileSnapshot(
      exists: true,
      content: content,
      lastModified: modified is String ? DateTime.tryParse(modified) : null,
      size: size is num ? size.toInt() : null,
    );
  }
}
