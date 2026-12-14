# エージェントトポロジー方針（オーケストレータ／軽量実行）

トークンコスト削減のため、判断は高価なモデル、実作業は軽量モデルに分ける構成の方針と未確認事項をまとめる。
チケット: Unit #82 / Task #83。

## 1. 構成

| 役割 | モデル | 稼働形態 | 主な入力 | チケット操作 |
|---|---|---|---|---|
| タスク分割・作成 | Opus 5.5 | 単発（必要時のみ起動） | タスク分割スキル・方針、親子孫の構成 | 参照・作成（JSON バッチを書き `apply.ts` で適用） |
| オーケストレータ | Sonnet 5.5 | 短い周回の繰り返し（下記 2） | 定型の指示 + Project から読んだ状態の要約 | 参照・状態更新（`ticket.ts` 経由） |
| 実行（機械作業） | Haiku 5.5 | 都度起動 | 依頼票（下記 4） | なし（既存の `pm-sync`・`script-runner` を再利用） |
| 実行（コーディング） | Haiku 5.5 | 都度起動 | 依頼票（下記 4） | なし |

- effort は VS Code ではエージェント定義の `reasoning-effort` で指定できる。指定できない環境では親の呼び出し設定に従う。
- 文脈長（1M／100k など）はエージェント定義では指定できない。上限の大きさは節約にならないため、文脈を小さく保つ設計で対応する。
- コードレビューはオーケストレータでは行わず、AI-DLC のレビューに任せる。

## 2. AI-DLC との境界

- オーケストレータは AI-DLC のステージを動かさない。扱うのは Construction の Bolt にあたるチケット（1 Bolt = 1 チケット）の遂行だけ。
- ステージの進行と承認ゲートは、これまでどおり人と `/aidlc` で行う。AI-DLC のガード・状態・監査ファイルには触れない。

## 3. キャッシュ方針

前提: キャッシュはプロンプトの先頭から一致した部分にだけ効き、TTL は 5 分（実測 300 秒）。キャッシュの読み込みは入力単価の約 0.1 倍、書き込みは約 1.25 倍（Anthropic の料金体系）。

### 3.1 オーケストレータは状態を文脈に持たない

- 作業状況の正本は GitHub Project。文脈に持つと二重管理（SSOT 違反）になり、文脈も膨らむ。
- 毎回 Project から状態の要約（数 KB）を読み、割り当てを決め、周回を終える。要約は `bun tools/gh-project/summary.ts --unit <Unit ID>` が 1 行の JSON で返す（着手可能 = 未割当で依存がすべてクローズ済み、進行中、依存待ち）。
- 先頭（キャッシュされる部分）には変わらないもの（エージェント定義・方針）だけを置く。変わる状態は末尾に置く。
- 文脈が小さければ、TTL 切れによる再書き込みの費用も小さく抑えられる。

### 3.2 実行タスクの長さと並列度

TTL を左右するのは「タスクの長さ」ではなく「オーケストレータのモデル呼び出しの間隔」である。

- 1 本の Haiku が 10 分かかり、その間オーケストレータが呼ばれなければ、キャッシュは必ず切れる。
- N 本の Haiku をばらばらに走らせ、完了のたびにオーケストレータが呼ばれる場合、平均の間隔は約 T/N 分（T はタスク時間）。完了がランダムに届くとみなすと、間隔が 5 分を超える確率は約 exp(−5N/T)。

| タスク時間 T | 並列 N | 間隔が 5 分を超える確率 |
|---|---|---|
| 10 分 | 1 | 約 61% |
| 10 分 | 3 | 約 22% |
| 10 分 | 5 | 約 8% |
| 5 分 | 3 | 約 5% |

- キャッシュに当たると TTL は延長されるため、完了が五月雨式に届けばキャッシュは温かいまま保たれやすい。
- ただし、完了 1 件ごとに文脈全体の読み込み（0.1 倍）が発生する。再書き込み（1.25 倍）1 回分は、呼び出し約 12 回分にあたる。完了の通知は有益な処理を伴うので得になるが、キャッシュを保つためだけの空呼び出しは行わない。
- 方針: 実行タスクの目安は 5〜10 分、上限 10 分。並列にできるときは 3 本以上に分ける。
- 前提の確認が必要: 完了のたびにオーケストレータが呼ばれるか（調査 U2、未判定）。TTL 300 秒は実測で確定（4.5 節）。

## 4. 依頼票と結果票（受け渡し規約）

結果をすべて返すとオーケストレータの文脈が膨らみ、オーケストレータがレビューすることになって分業の意味がなくなる。
関数の引数と戻り値のように、渡す情報と返す情報を固定する。
依頼票と結果票は JSON スキーマとして `tools/` に置き、結果票はオーケストレータが読む前にスクリプトで検証する（規約違反は弾く）。

- スキーマの定義（唯一の置き場）: `tools/handoff/handoff.ts`。
- 検証: `bun tools/handoff/validate.ts <request|result> <file.json> [--request <request.json>]`。1 行の JSON `{ pass, kind, errors }` を出力し、終了コード 0 が合格、1 が不合格。`--request` を付けると、結果票の `files` が依頼票の `scope` の外に出ていないかも確かめる。

### 4.1 依頼票（オーケストレータ → 実行）

| 項目 | 内容 |
|---|---|
| `ticket` | チケット番号 |
| `goal` | チケットのゴール（検証可能な完了条件） |
| `verify` | 完了判定に使うコマンド（例: `dotnet test …`、`bun test tools/...`） |
| `scope` | 変更してよいファイル・ディレクトリ |
| `worktree` | 実行役が作業する worktree の絶対パス |
| `refs` | 読むべき資料のパスと行範囲（本文は渡さない） |
| `limits` | 時間の上限（10 分）、再試行回数（2 回） |

### 4.2 結果票（実行 → オーケストレータ）

| 項目 | 内容 |
|---|---|
| `status` | `done` / `failed` / `blocked` / `escalate` |
| `commit` | コミットの SHA（ブランチ名） |
| `verify` | 実行したコマンドと終了コード |
| `files` | 変更したファイルのパス一覧（差分は返さない） |
| `summary` | 3 行以内の要約 |
| `log` | 詳細ログの保存先（`temp/` 配下のパス）。オーケストレータは必要なときだけ読む |
| `questions` | 人やオーケストレータの判断が要る事項 |
| `attempts`（任意） | 検証に失敗した回数。`escalate` の条件確認に使う |
| `elapsedMinutes`（任意） | 経過時間（分）。`escalate` の条件確認に使う |

- 依頼票と結果票は、worktree ではなく本体チェックアウトの `temp/handoff`（`tools/handoff/handoff.ts` の `handoffDir()`）に置く。
- 依頼票が不正だったときの `blocked` 結果票は、`--request` なしでも（付けても）合格する。

- オーケストレータは `status` と `verify` の終了コードだけで次の手を決める。コードの中身は読まない。
- 品質の担保は ATDD/TDD のテストと CI、レビューは AI-DLC が受け持つ。

### 4.3 格上げ

- Haiku は、検証に 2 回失敗したとき、または 10 分を超えたときに `escalate` を返す。`--request` 付きの検証は、`attempts` が `limits.retries` 以上、または `elapsedMinutes` が `limits.minutes` 超でなければ `escalate` を弾く。
- `escalate` を受けたオーケストレータは、同じ依頼票と失敗した結果票を組み込みの `general-purpose`（セッションのモデルを継承。オーケストレータを Sonnet 5.5 のセッションで動かす）に渡し、`code-executor.agent.md` の手順と同じ結果票の契約で仕上げさせる。オーケストレータ自身はコードを読まず編集もしない。人への確認は行わない。
- 人に上げるのは、結果票の `questions` に人の判断が要る事項があるときだけ。

### 4.4 実装の進め方

- 実装チケット: #86（スキーマと検証）、#87（状態要約）、#88（エージェント定義）、#89（実地検証と効果計測）。
- 実装は Sonnet 5.5（effort high、1M コンテキスト）で行う。

### 4.5 調査結果（2026-11-28、Haiku 5.5 で実施）

| ID | 結果 | 根拠 |
|---|---|---|
| U1 | CLI のエージェント定義には effort の項目がない | docs.github.com のエージェント定義リファレンスに該当キーなし（CLI 未導入のため `--help` は未確認） |
| U2 | 判定不能 | 待機が指定時間どおりに動かず、親の待機と区別できなかった。#89 で再実施 |
| U3 | 未実施 | AGENTS.md の編集と VS Code が必要。#89 で実施 |
| U4 | TTL は 300 秒 | 約 36 秒・約 209 秒の間隔ではキャッシュに当たり、約 376 秒では外れた（読み込み 0、書き込み 123,291）。利用記録の `cacheTtlSeconds=300` |
| U5 | 親とサブエージェントでキャッシュは共有されない。同時に起動した兄弟のサブエージェント同士では共有される | 親の直後の初回呼び出しで読み込み 0・書き込み 18,843。兄弟は読み込み 17,778（n=1） |
| U6 | 未実施 | VS Code の設定変更が必要。#89 で実施 |
| U7 | サブエージェント初回呼び出しの入力は約 18.8k | `task` 型 3 本とも 18,846。種類ごとの差は未測定 |

設計への影響:

- 実行役の Haiku は、同じ種類のエージェントをまとめて（5 分以内に）起動する。依頼票は固定部分を先に、チケット固有の部分を末尾に置き、兄弟間で先頭を一致させてキャッシュを共有させる。
- 親のキャッシュはサブエージェントに引き継がれない。依頼票に親の文脈を詰め込まず、`refs` で必要な資料の場所だけを渡す方針（4.1）を維持する。
- 常時読み込みは約 18.8k なので、Haiku の作業余地は十分にある。依頼票は数 KB に収める。
- TTL は 300 秒で確定した。3.2 の試算はこの値に基づく。U2 の結果次第で並列度の方針を見直す。
- CLI では effort をエージェントごとに指定できないため、CLI で使う場合は親の呼び出し設定に従う（1 節）。

## 5. 未確認事項と調査手順

以下は Haiku に調査させる。調査用の指示（英語）をそのまま渡してよい。結果は 4.5 節に記録した。U2・U3・U6 は #89 で VS Code 上で実施する。

| ID | 未確認事項 | 判定方法 |
|---|---|---|
| U1 | CLI のエージェント定義で effort を指定できるか | 公式ドキュメント・`copilot --help` の確認と、実際の設定でのログ確認 |
| U2 | 並列サブエージェントの完了ごとに親のモデル呼び出しが発生するか（VS Code／CLI） | 実験: モデル呼び出し回数を数える |
| U3 | VS Code でサブエージェントに AGENTS.md などの指示が読み込まれるか | 実験: 目印の文字列を使う |
| U4 | Copilot 経由の Claude で TTL が 5 分か、1 時間に設定できるか | 実験: 間隔を変えてキャッシュ読み込み量を比較 |
| U5 | 同じモデルの親とサブエージェントでキャッシュが共有されるか | 実験: サブエージェントの初回呼び出しのキャッシュ読み込み量を比較 |
| U6 | VS Code の Copilot ハーネスで多段サブエージェントが動くか | 実験: サブエージェントから別のサブエージェントを呼ぶ |
| U7 | サブエージェント 1 回あたりの常時読み込みトークン量 | `tools/token-usage` の集計でサブエージェントの初回呼び出しの入力量を見る（以前の推定は約 21k） |

### 5.1 調査用の指示（Haiku に渡す）

```text
You are investigating GitHub Copilot agent behaviour for the my-game repo. Do not edit any file outside temp/.
For each item below, report: answer (yes/no/value/unknown), evidence (quote or measured numbers), and how you got it.
Put scratch files only under temp/topology-probe/ and delete them when done. Never print message contents from session logs; numbers only.

U1. Copilot CLI: can a custom agent file set reasoning effort? Check docs.github.com (create-custom-agents-for-cli, cli-command-reference) and `copilot --help`.
U2. Create a parent prompt that launches three subagents in parallel, each running `Start-Sleep 60`, `120`, `180`.
    First confirm each subagent's measured duration (durMs) matches its sleep; discard the run if it does not.
    Count the parent's model requests in the usage log (`bun tools/token-usage/report.ts` on the session). One request after all finish = waits; one per completion = per-completion.
U3. VS Code: put a unique marker line in AGENTS.md on a scratch branch, ask a subagent to echo any marker it sees, then revert the file.
U4. In one session, send two short turns 30 s apart, then two turns 6 min apart. Compare cachedTokens / cacheWriteTokens per request from the usage log.
U5. Parent turn, then immediately a subagent with the same model. Compare the subagent's first request cachedTokens with a subagent launched with no prior parent request.
U6. VS Code: give a subagent the `agent` tool and ask it to call another subagent, with chat.subagents.allowInvocationsFromSubagents off and then on.
U7. From the usage log, report the input tokens of each subagent's first request (ambient load) by agent name.
Output a Markdown table: ID, answer, evidence, method.
```
