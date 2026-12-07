# Runbook: Windows Defender の負荷

Microsoft Defender（Antimalware Service Executable）の CPU 負荷が高いときに、原因を測って、最小限の除外を入れる手順です。
[Runbook](../RUNBOOK.md) の一部です。

---

## 測り方

管理者の PowerShell で記録を2〜3分取り、検査に時間を使った対象を一覧にします。

```powershell
New-MpPerformanceRecording -RecordTo $HOME\mp.etl
# 2〜3分、普段どおり使ってから Enter で止める
Get-MpPerformanceReport -Path $HOME\mp.etl -TopFiles 20 -TopExtensions 10 -TopProcesses 10 -TopScans 10 |
  Out-File $HOME\mp-report.txt
```

2026-12-07 の記録で、検査時間を多く使っていた順は次のとおりです。

| 検査させたプロセス | 割合 | 対象 | 対応 |
| --- | --- | --- | --- |
| codex.exe | 約34% | `~\.codex\sessions\…\rollout-*.jsonl` | 手で除外（下の「Codex」） |
| bun.exe | 約27% | テストが作る SQLite の `test.db-journal`、`.ts` | 作り先をまとめて除外（下の「rapitas のテスト」） |
| PowerShell | 約15% | 起動ごとのスクリプト検査 | 起動回数をコードで減らす |
| Visual Studio の BackgroundDownload | 約10% | 更新ファイル | VS Installer の「更新プログラムを自動的にダウンロードする」をオフ |
| svchost（AppCompat Inventory） | 約7% | `C:\WINDOWS\AppCompat\Programs\Inventory*.db` | 起動回数を減らす（下の「インベントリと互換性の評価サービス」） |
| msrdc.exe（WSL） | 約4% | `Temp\DiagOutputDir\RdClientAutoTrace\*.etl` | 使っていなければ `wsl --shutdown` |

## rapitas のテスト

Windows では、`bun test` の事前読み込み（`rapitas-backend/tests/setup/test-tmpdir-core.ts`）が `TEMP`・`TMP`・`TMPDIR` を `~\.rapitas\tmp` に向けます。
`mkdtemp(tmpdir())` で作る使い捨ての DB はすべてこのフォルダに入り、24時間より古いものは次の実行で消えます。
元の Temp に戻すには `RAPITAS_TEST_TMPDIR=off` を、別の場所にするにはそのパスを設定します。

除外は、管理者の PowerShell で次のスクリプトを本人が実行して入れます。rapitas が自動で実行することはありません。

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1 -List    # 対象と現状を表示
powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1          # 追加
powershell -ExecutionPolicy Bypass -File scripts\windows\defender-exclusions.ps1 -Remove  # 元に戻す
```

rapitas が自動で除外を入れない理由は次のとおりです。

- 除外の追加には管理者権限が要ります。自動にするには、常に管理者で動かすか、毎回 UAC の確認を出すことになります。
- アプリが Defender の除外を書き換えるのは、マルウェアがよく使う手口です。改ざん防止に止められたり、rapitas 自体が検出されたりするおそれがあります。
- 何が除外されているのかを、本人が把握できなくなります。

## Codex

Codex CLI は、セッションのログ（`~\.codex\sessions\<年>\<月>\<日>\rollout-*.jsonl`）を書くたびに開き直します。
Defender はそのたびに、大きくなったファイル全体を検査し直します（1回約60ms、1ファイルで最大320回）。
rapitas の自動実行では検証役として Codex を何本も起動するので、これが Defender の負荷の最大の要因になりました。

`.codex` は Codex のフォルダなので、rapitas のスクリプトには入れていません。管理者の PowerShell で1回だけ手で除外します。

```powershell
Add-MpPreference -ExclusionPath "$HOME\.codex\sessions"
```

中身は会話のログで、実行ファイルではありません。`.codex` 全体ではなく、`sessions` だけを除外します。`plugins` などには、実行されるスクリプトが入ります。

## インベントリと互換性の評価サービス

タスクマネージャーで「サービス ホスト: インベントリと互換性の評価サービス」が重く見えることがあります。
これは Windows がプログラムの起動を記録するサービスで、新しいプロセスが起動するたびに `Inventory*.db` を更新します。
除外の対象ではありません。PowerShell・git・bun の短命なプロセスの起動回数を減らすと、一緒に下がります。

## 除外しないもの

- プロセス単位の除外（`bun.exe`・`node.exe`・`git.exe`・`codex.exe`）。そのプロセスが読み書きするものが、どこにあっても検査されなくなります。
- 拡張子単位の除外（`.ts`・`.db-journal` など）。PC 全体に効いてしまいます。
- `C:\Projects\rapitas` 全体。`node_modules` と `.worktrees` も含まれるため、依存パッケージに悪意のあるコードが紛れ込んでも検査されなくなります。ソースの検査を減らしたいときは、Dev Drive に移すことを検討します。Dev Drive では検査が非同期になります。
