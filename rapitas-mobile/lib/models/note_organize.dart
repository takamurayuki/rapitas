// ノートの自動フォルダ整理（nav78 §3.5）の結果と、前回の実行の記録。
// POST /notes/organize と GET /notes/organize/runs の応答を読む、手書きの部分集合。

int _int(Object? v) => v is num ? v.toInt() : 0;

Map<String, int> _reasons(Object? v) => {
      if (v is Map)
        for (final e in v.entries)
          if (e.key is String && e.value is num) e.key as String: (e.value as num).toInt(),
    };

/// 整理で移動した1件
class OrganizeMovedNote {
  final String noteId;
  final String title;
  final String folderName;

  const OrganizeMovedNote({required this.noteId, required this.title, required this.folderName});

  factory OrganizeMovedNote.fromJson(Map<String, dynamic> json) => OrganizeMovedNote(
        noteId: json['noteId']?.toString() ?? '',
        title: json['title'] is String ? json['title'] as String : '',
        folderName: json['folderName'] is String ? json['folderName'] as String : '',
      );
}

/// 見送り・失敗・持ち越しの件数（「残りは次回の整理で扱う」を出すかの判定に使う）
mixin OrganizeLeftovers {
  int get skippedCount;
  int get failedCount;
  int get deferredCount;

  /// 次回に回したものがあるか
  bool get hasLeftovers => skippedCount + failedCount + deferredCount > 0;
}

/// POST /notes/organize の結果
class OrganizeResult with OrganizeLeftovers {
  final int runId;

  /// succeeded / partial / failed
  final String status;
  final List<OrganizeMovedNote> moved;

  /// 作ったフォルダの名前
  final List<String> createdFolders;
  @override
  final int skippedCount;
  @override
  final int failedCount;
  @override
  final int deferredCount;
  final Map<String, int> deferredReasons;

  /// 実行記録の errorSummary（失敗の種類と件数。問題が無ければ null）
  final String? errorSummary;

  const OrganizeResult({
    required this.runId,
    required this.status,
    required this.moved,
    required this.createdFolders,
    this.skippedCount = 0,
    this.failedCount = 0,
    this.deferredCount = 0,
    this.deferredReasons = const {},
    this.errorSummary,
  });

  /// 書き込みの連続失敗で打ち切った実行か（§3.5）。サーバーはこのときだけ errorSummary の先頭に
  /// `aborted_after_consecutive_failures` を書く。予期しない例外での打ち切りや、errorSummary を
  /// 返さない古いサーバーでは false（画面は原因を言わずに「途中で打ち切りました」とだけ出す）。
  bool get stoppedByWriteFailures =>
      (errorSummary ?? '').split('; ').first == 'aborted_after_consecutive_failures';

  factory OrganizeResult.fromJson(Map<String, dynamic> json) => OrganizeResult(
        runId: _int(json['runId']),
        status: json['status']?.toString() ?? 'failed',
        moved: [
          for (final m in (json['moved'] is List ? json['moved'] as List : const []))
            if (m is Map) OrganizeMovedNote.fromJson(Map<String, dynamic>.from(m)),
        ],
        createdFolders: [
          for (final f in (json['createdFolders'] is List ? json['createdFolders'] as List : const []))
            if (f is Map && f['name'] is String) f['name'] as String,
        ],
        skippedCount: _int(json['skippedCount']),
        failedCount: _int(json['failedCount']),
        deferredCount: _int(json['deferredCount']),
        deferredReasons: _reasons(json['deferredReasons']),
        errorSummary: json['errorSummary'] is String ? json['errorSummary'] as String : null,
      );
}

/// GET /notes/organize/runs の1件（前回の自動整理）
class OrganizeRun with OrganizeLeftovers {
  final int id;

  /// running / succeeded / partial / failed（1時間を超えた running はサーバーが failed として返す）
  final String status;
  final int movedCount;
  final int createdFolders;
  @override
  final int skippedCount;
  @override
  final int failedCount;
  @override
  final int deferredCount;
  final DateTime? startedAt;

  const OrganizeRun({
    required this.id,
    required this.status,
    this.movedCount = 0,
    this.createdFolders = 0,
    this.skippedCount = 0,
    this.failedCount = 0,
    this.deferredCount = 0,
    this.startedAt,
  });

  factory OrganizeRun.fromJson(Map<String, dynamic> json) => OrganizeRun(
        id: _int(json['id']),
        status: json['status']?.toString() ?? 'failed',
        movedCount: _int(json['movedCount']),
        createdFolders: _int(json['createdFolders']),
        skippedCount: _int(json['skippedCount']),
        failedCount: _int(json['failedCount']),
        deferredCount: _int(json['deferredCount']),
        startedAt: json['startedAt'] is String ? DateTime.tryParse(json['startedAt'] as String)?.toLocal() : null,
      );
}

/// 同じワークスペースの整理が実行中（409 organize_running）
class OrganizeRunningException implements Exception {
  @override
  String toString() => '自動整理を実行中です。終わってからもう一度お試しください。';
}
