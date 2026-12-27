import 'package:flutter/material.dart';
import '../../models/rapi_chat/rapi_status_card.dart';

// 状況カード（nav85）：「自動実行の状況は？」などへの、POST /assistant/status の回答。
//
// デスクトップの StatusAnswerCard（rapitas-frontend/src/components/rapi-avatar/intake/status/）と
// 同じく、節ごとに見出し・行・注記を出す。行と注記の文面はバックエンドのまま出し、言い換えない。
// 読み取りに失敗した節は、失敗の色と印で「ありません」と見分けられるようにする。注記（notes）には
// 部分的な読み取り失敗も入るので、必ず出す（設計 nav85 §5・§6）。
// 確認時刻（checkedAt）も出す（デスクトップは出していない。いつの時点の状況かを示すため）。
// 読むだけのカードで、操作のボタンは無い。取得もしない（送信処理が1回だけ取得する）。

/// 節の見出し（デスクトップの rapiSupervisor.status.section と同じ文言）
const Map<String, String> rapiStatusSectionTitles = {
  'slots': '枠のタスク',
  'awaitingCi': 'CI 待ち',
  'awaitingApproval': '承認待ち',
  'task': 'タスク',
  'agent': '担当の状況',
  'hold': '止まっている理由',
  'questions': '回答待ちの質問',
  'ci': 'CI の結果',
  'bounces': '最近の差し戻し',
  'bounceRate': '段階1つあたりの差し戻し',
  'unreadNotices': '未読の知らせ',
  'dailyReport': '今日の日報',
};

/// カードの題（デスクトップと同じ）
const String rapiStatusTitle = 'いまの状況';

/// 取得中の文（デスクトップと同じ）
const String rapiStatusLoadingText = 'DB とログを読んでいます…';

/// 全体の取得に失敗したときの文（デスクトップと同じ）
const String rapiStatusErrorText = '状況を取得できませんでした';

const _bubbleGray = Color(0xFFF4F4F5);
const _bodyColor = Color(0xFF18181B);
const _mutedColor = Color(0xFF6B7280);
const _noteColor = Color(0xFF9CA3AF);
const _ruleColor = Color(0xFFE4E4E7);
const _failColor = Color(0xFFB45309);
const _errorColor = Color(0xFFDC2626);

/// 確認時刻の表示（端末の時刻で「確認 12/26 14:03」）。
///
/// @param at - バックエンドが読んだ時刻 / when the backend read the data
/// @returns 表示の文 / the label
String rapiStatusCheckedLabel(DateTime at) {
  final d = at.toLocal();
  String two(int n) => n.toString().padLeft(2, '0');
  return '確認 ${d.month}/${d.day} ${two(d.hour)}:${two(d.minute)}';
}

class RapiStatusCardView extends StatelessWidget {
  final RapiStatusCard card;

  const RapiStatusCardView({super.key, required this.card});

  @override
  Widget build(BuildContext context) {
    final answer = card.answer;
    final checkedAt = answer?.checkedAt;
    return Container(
      key: const ValueKey('rapi-status-card'),
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
      decoration: BoxDecoration(color: _bubbleGray, borderRadius: BorderRadius.circular(12)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.insights_outlined, size: 16, color: _mutedColor),
              const SizedBox(width: 6),
              const Expanded(
                child: Text(rapiStatusTitle,
                    style: TextStyle(
                        fontSize: 14, fontWeight: FontWeight.w600, color: _bodyColor)),
              ),
              if (checkedAt != null)
                Text(rapiStatusCheckedLabel(checkedAt),
                    key: const ValueKey('rapi-status-checked-at'),
                    style: const TextStyle(fontSize: 11, color: _mutedColor)),
            ],
          ),
          const SizedBox(height: 6),
          ...switch (card.phase) {
            RapiStatusPhase.loading => [const _Loading()],
            RapiStatusPhase.failed => [
                const Text(rapiStatusErrorText,
                    key: ValueKey('rapi-status-error'),
                    style: TextStyle(fontSize: 13, color: _errorColor)),
              ],
            RapiStatusPhase.loaded => [
                for (final (i, s) in (answer?.sections ?? const <RapiStatusSection>[]).indexed)
                  _Section(section: s, first: i == 0),
              ],
          },
        ],
      ),
    );
  }
}

class _Loading extends StatelessWidget {
  const _Loading();

  @override
  Widget build(BuildContext context) => const Row(
        key: ValueKey('rapi-status-loading'),
        children: [
          SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 1.6)),
          SizedBox(width: 8),
          Text(rapiStatusLoadingText, style: TextStyle(fontSize: 12, color: _mutedColor)),
        ],
      );
}

class _Section extends StatelessWidget {
  final RapiStatusSection section;
  final bool first;

  const _Section({required this.section, required this.first});

  @override
  Widget build(BuildContext context) {
    final s = section;
    // 上の「仕事の状況」と下の「知らせ」を線で分ける（デスクトップと同じ位置）
    final ruled = s.key == 'unreadNotices' && !first;
    return Container(
      key: ValueKey('rapi-status-section-${s.key}'),
      width: double.infinity,
      margin: EdgeInsets.only(top: first ? 0 : 8),
      padding: EdgeInsets.only(top: ruled ? 8 : 0),
      decoration: ruled
          ? const BoxDecoration(border: Border(top: BorderSide(color: _ruleColor)))
          : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(rapiStatusSectionTitles[s.key] ?? s.key,
              style: const TextStyle(
                  fontSize: 11, fontWeight: FontWeight.w600, color: _mutedColor)),
          const SizedBox(height: 2),
          for (final line in s.lines)
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: s.failed
                  ? Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Padding(
                          padding: EdgeInsets.only(top: 2, right: 4),
                          child: Icon(Icons.error_outline, size: 13, color: _failColor),
                        ),
                        Expanded(
                          child: Text(line,
                              style: const TextStyle(
                                  fontSize: 13, color: _failColor, height: 1.4)),
                        ),
                      ],
                    )
                  : Text(line,
                      style: const TextStyle(fontSize: 13, color: _bodyColor, height: 1.4)),
            ),
          for (final note in s.notes)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Text(note,
                  style: const TextStyle(fontSize: 11, color: _noteColor, height: 1.35)),
            ),
        ],
      ),
    );
  }
}
