# 失敗の記録

このリポジトリで試して失敗したことと、その直し方・再発防止。ほかのリポジトリでも起きる失敗（PC・シェル・道具の癖）は `~/.codex/FAILURES.md` に書く。

## 2026-11-29 止めた npm run ci の残りの試験が作業ツリーに一時の置き場を作り続け、次の lint が落ちた（#843）

- しようとしたこと: 本体方式のレーン（#838〜#843）で、直しを入れるたびに裏で流していた `npm run ci` を止めて（Claude Code の TaskStop）、直した後に流し直す。
- 起きたこと: 流し直した `npm run ci` の最初の `eslint .` が、作業ツリー直下の `.tasken-muse-media-test-*/headless.mjs`（試験が作る束ねたファイル）を読んで 31 件の error で落ちた。消してもう一度流すと、今度は `ENOENT: scandir ....tasken-core-wave5-integration-*` で eslint が止まった。その前にも、`git add -A` が `.tasken-muse-test-*/headless.mjs` を stage に拾い、lint-staged の prettier が ENOENT で commit を止めた。
- 原因: 止めたのは親のシェルだけで、孫の `electron.exe --test tests/*.test.mjs` が残り、試験を流し続けていた。試験は作業ツリーの直下に `.tasken-*-test-*` などの一時の置き場を作って消すので、lint と `git add -A` がそれを拾った。
- 直し方: 残っていた electron.exe を止め、一時の置き場を消した。
- 再発防止: `eslint.config.mjs` の globalIgnores と `.gitignore` に `.tasken-*` を足した（試験の一時の置き場は lint も git も見ない）。孫の残りは道具の癖なので `~/.codex/FAILURES.md` に書いた。

## 2026-11-29 pre-commit の lint-staged が、並行の worktree の commit どうしで共有の stash を取り違えていた

- しようとしたこと: 複数のエージェントが別々の worktree で並行して commit する。本人の決まりで、並行の worktree があるリポジトリでは `git stash` を使わない（refs/stash は全 worktree で一つ。2026-11-03・11-14 に pop が他人の書きかけを取った）。
- 起きたこと: commit のたびに pre-commit の `npx lint-staged` が「Backing up original state…」と出して stash を積み、消していた。lint-staged 17.3.0 は、積んだバックアップを後で `git stash list` から「何番目か」で数え直し、その番号で `stash drop`（失敗時は `stash apply`）する。使い捨てのリポジトリで worktree 3 つから同時に 15 回ずつ commit すると、手で積んだ stash（他人の書きかけの代わり）が一覧から消え、2 件の commit が `lint-staged automatic backup is missing!` と `Failed to clean up temporary files!` で止まり、バックアップが 3 件残った。本物の refs/stash にも 2026-11-08 の `lint-staged automatic backup`（ceffc5c5）が残っている。検証中にも、別のセッションの commit のバックアップが積まれて消えるのが見えた。
- 原因: 数えてから drop するまでの間に、他の worktree の commit が積んだり消したりすると番号がずれる。lint-staged の設定ファイルでは stash を切れず、hook の引数でしか変えられない。
- 直し方: `.husky/pre-commit` を `npx lint-staged --no-stash` にした。一部だけ stage したファイルの未 stage の変更は、stash でなく worktree ごとの .git の中の patch で隠して戻すので守られる。失うのは、タスクが失敗したときに整形の前へ巻き戻すことだけ（commit は止まり、未 stage の部分は戻り、整形の結果が stage に残る）。同じ使い捨てのリポジトリで 45 件すべて通り、手の stash も残った。tasuken の worktree 2 つで同時に commit しても refs/stash は動かなかった。
- 再発防止: hook の `--no-stash` と、その理由を hook の中に書いた。`--hide-unstaged` / `--hide-all` は `stash push` を使うので足さない。worktree によっては per-worktree の `core.hooksPath` が本体の `.husky/_` を絶対パスで指していて、本体の checkout の `.husky/pre-commit` が走る（自分の `.husky/_` を持つ worktree は自分の枝の版が走る）。この直しは、本体の checkout が main を取り込み、古い枝を載せ直すまで、それぞれに届かない。

## 2026-11-29 `npm run ci` が「落ちた試験を通した」ように見えたのは、並行する二つの実行が同じログ file に書いていたため（ゲートに穴は無かった）

- しようとしたこと: 2026-11-28、#751 と #844 の実装役（どちらも同じ親セッションの subagent）が、それぞれの worktree で `npm run ci > <親の scratchpad>/ci.log 2>&1; echo "exit=$?" >> <同じ ci.log>` を裏で流し、`^exit=` を待って結果を読んだ。
- 起きたこと: #751 側が読んだ ci.log には、`tests/architecture-audit.test.mjs` の 3 件の `✖`（新しい試験が `architecture/compatibility-baseline.json` に無い）がありながら、全体の要約は `ℹ fail 0`、後の段も進んで `CI quality gates passed.`、`exit=0` だった。単独で流すとそのファイルは落ちた。「ゲートが落ちた試験を通す」と疑われた。
- 原因: subagent は親セッションの scratchpad を共有する。#844（`844-root-paths`、17:18:51 開始）と #751（`751-pr4`、17:24:13 開始）が同じ名前の `ci.log` を `>` で開き、それぞれ自分の位置から上書きした。`✖` は #751 の実行、`fail 0`・`CI quality gates passed.`・最初の `exit=0` は #844 の実行のもの。#751 は開始から 5 分半で `exit=0` を読んだが、その要約の `duration_ms` は 470 秒で、自分の実行ではあり得ない。#751 の実行は後で `ℹ fail 3` と `exit=1` を書き足していた（同じファイルの末尾に `exit=0` と `exit=1` が並んで残っている）。
- 確かめて外したこと（どれもゲートは正しく落ちた）: (1) 新しい未登録の試験を未追跡のまま `npm run test:full`: `ℹ fail 3`・exit 1。(2) 同じ試験を commit して `npm run ci`: test:full の段で `ℹ fail 3`、run-ci も 1 で止まった。(3) architecture-audit は git の状態を読まない（`scripts/architecture-audit/core.mjs` は `readdirSync` でディスク上のファイルを数える）ので、staged・未追跡・commit 済みで結果は変わらない。(4) `✖` は入れ子の出力ではなく、外側の runner の結果の行だった。
- 直し方: ゲートは直していない（直す穴が無い）。#751 は baseline に足して 18/18 で通した。
- 再発防止: 記録だけ。ゲートの判定は、自分の実行の終了コード（同じシェルの `$?`）と、自分だけが書くログで行う。並行して流すことがあるログは、worktree 名や時刻を名前に入れて分ける（例: `ci-<worktree>-<時刻>.log`）。親の scratchpad は subagent どうしで共有されるので、決まった名前のファイルは他の実行とぶつかる。仕組みにしていないのは、ぶつかるのが試験やゲートではなく、それを読むエージェントのシェルの書き方だから（リポジトリの中からは止められない）。

## 2026-11-29 View の書き出しを Promise にした枝を main に載せ直したら、main で増えた呼び手の試験が落ちた（#850）

- しようとしたこと: #850 で `TaskenViewService.generateNow` を Promise を返す形にし（試し直しの待ちで main を止めないため）、呼び手の試験に await を付けた。レビューの後、枝を新しい origin/main に載せ直して `npm run ci` を流した。
- 起きたこと: `tests/backups-outside-sync.test.mjs`（#846。載せ直しで入ってきた）の 1 件が `actual: undefined, expected: 'written'` で落ちた。同期の呼び方で `view.generateNow("test").status` を読んでいた。
- 原因: 呼び方を変えたときに呼び手を探したのは、元にした main の時点だけだった。載せ直しで、その後に main に足された呼び手が入ってきた。
- 直し方: その試験に await を付けた。
- 再発防止: 記録だけ（`npm run ci` の全体の試験が機械的に見つける）。関数の同期・非同期や返り値の形を変えた枝は、載せ直した後に `rg "<関数名>\("` で呼び手を探し直す。

## 2026-11-29 作業報告の案の採否を中の Command に任せたら、同じ決定の再送が競合になった（#755 束10b）

- しようとしたこと: ApplyTaskWorkProposal の採否を、案の状態を変える ApplyAiProposal（同じ commandId）を呼ぶだけの形にした。
- 起きたこと: mobile-gateway-phase4a の「同じ決定の再送は 200」が 409 で落ちた。スマホの送信待ちと Desktop の預かった決定は、同じ commandId で送り直す。
- 原因: 保存した答え（change_event の receipt_json と command_fingerprint）が、中の Command の payload（proposal と candidates）の指紋で残り、外から届いた payload（proposalId と decision）の再送と指紋が合わなかった（COMMAND_ID_REUSED）。前の版は mergeCommandReceipts が外側の Command の指紋で書き直していた。
- 直し方: 中の Command の答えを、外側の Command の名前と指紋で書き直して残した（applyTaskWorkProposal の終わり）。同じ envelope の再送が保存済みの答えを返し、Event を増やさないことを task-work-receipts の試験に足した。
- 再発防止: 試験（再送の試験が二つの層で見る）。別の Command に処理を任せる Command を作る時は、答えを外側の指紋で残す（コードの横に書いた）。

## 2026-11-22 画面の文を変えて試験を通してから commit したら、文の照合の試験が落ちた（#810）

- しようとしたこと: 日誌の欄（ActivityLogPanel.tsx）の説明の文を変え、today-ia の文の照合を新しい文に書き換えて、試験を通してから commit した。
- 起きたこと: commit の後に流し直すと today-ia が `did not match /Tasken ルートの Activity に日誌を出力します/` で落ちた。
- 原因: commit の lint-staged の prettier が、JSX の長い文を「Tasken ルートの Activity」の後で折り返した。commit の前に流した試験は、折り返す前のファイルを読んでいた。
- 直し方: 照合を `/Tasken ルートの Activity\s+に日誌を出力します/` にした。
- 再発防止: 記録だけ（照合の試験は commit の後に流し直せば機械的に見つかる）。画面の文を照合する試験を変えたときは、commit の後にもう一度流す。照合は語の切れ目に `\s+` を許す形にしておく。

## 2026-11-21 部品から CSS を読んだら、common.tsx を esbuild で束ねる試験が何本も落ちた

- しようとしたこと: #776 のアマガエルの部品（`components/Kaeru.tsx`）で、自分の見た目の `Kaeru.css` を `import` し、`EmptyState`（`components/common.tsx`）から部品を使った。
- 起きたこと: `npm run ci` の全試験で、`feed-selected-adoption`・`ai-proposal-acceptance-path` などが `Cannot import "...Kaeru.css" into a JavaScript file without an output path configured` で落ちた。型・lint・画面（vite の build）は通っていた。
- 原因: 試験は renderer の module を esbuild の `write: false` で束ねて読む。`common.tsx` は多くの試験の束に入るので、そこから辿れる CSS の `import` が一つでもあると、束ねること自体が失敗する（`AgentWorkTimeline.css` などは試験が束ねない部品からしか読まれていない）。
- 直し方: CSS は `styles/kaeru.css` に置き、`app.css` の `@import` で読んだ（`main.tsx` に足すと architecture-audit の composition の基準が増える）。部品の先頭のコメントに理由を書いた。
- 再発防止: 記録だけ（全試験が機械的に止める）。`common.tsx` のように広く使われる部品から辿れる module では CSS を `import` しない。

## 2026-11-21 #785 の `npm run ci` で、smoke:desktop:focused が core-start のまま 15 分の上限で止まった

- しようとしたこと: #785（期限の時刻）の作業の最後に `npm run ci` を流す。
- 起きたこと: (1) 1 回目は自分で付けた `timeout 3600` が試験の段（この日は 37 分）の途中で切った（exit 124）。(2) 2 回目は試験の段が tasken-core-mcp-wave3 の 2 件（#804 の既知の落ち。別ブランチで直し中）で止まり、後の段を手で流すと `smoke:desktop:focused` だけが `Electron smoke exceeded the overall limit of 900000 ms`（result.json の stage は `core-start`）で落ちた。
- 原因: 不明。#785 の変更の前の commit（e38ab191）と、元にした origin/main（7b15adce）を同じ worktree で build して流しても、同じく core-start で 15 分止まった（#785 の変更によるものではない）。
- 直し方: なし（記録だけ）。ほかの smoke（proposal-live・activity）と監査 3 つ・build は通った。
- 再発防止: 記録だけ。`npm run ci` を外から `timeout` で囲まない（試験の段だけで 40 分近くかかる日がある）。止まった smoke は、元の commit で同じことが起きるかを先に見ると切り分けが早い。lint-staged の `prettier --write` は commit の後に作業ツリーのファイルを LF にする（index は LF のままなので差分は出ない）。CRLF に戻すときは `git show HEAD:` を手本にしない（core.autocrlf=true で LF が返る）。
- 追記（同じ日の夜、#769 の作業で続けて調べた）: この PC の環境の問題で、Tasken のコードではない。
  - 窓を 1 枚開いて `data:` のページを読むだけの空の Electron でも、読み込みに 37〜80 秒かかった時間帯があった（数時間後には 2.7 秒に戻った）。その間、smoke の Electron の main・renderer は CPU をほとんど使わず（3 分で 0.2 秒）、main のスレッドは Wait（UserRequest）で、180 秒の見張りの setTimeout も鳴らなかった。PC 全体の CPU は 20 コア中 7 コア分ほど、ディスクの待ちも小さく、CPU の周波数の絞り込みも無かった。原因はつかめていない（ほかのセッションの全体の試験・smoke が同時に何本も動いていた時間帯）。
  - 同じ時間帯に、GitHub の windows-quality（`npm run ci` の全段）は同じ smoke を通していた（#809・#820〜#823）。
  - 見分け方: smoke が core-start などで止まったら、空の Electron で窓の読み込みの秒数を測る（`app.whenReady` → `BrowserWindow` → `loadURL("data:text/html,x")` → `did-finish-load`）。数十秒かかるなら環境なので、時間を置くか、PR の windows-quality で確かめる。

## 2026-11-21 `npm run ci` が main（v0.1.97）のまま `tasken-core-mcp-wave3` の 2 件で落ちる

- しようとしたこと: #816 の確かめに `npm run ci` を流す。
- 起きたこと: Full test suite で 2,183 件中 2 件（`MCP Wave 3 get_task_context preserves legacy fields…` と `Wave 3 preserves graph/text bounds…`）が、task の射影に `schedule: null`・`reminder_at: null` が多いという差で落ち、後の段は走らなかった。#816 の変更を戻した knowledgeQueryService でも同じく落ちる。
- 原因: #805（MCP の読み射影に日付）で get_task_context の task に `schedule`・`reminder_at` が足されたが、旧来の応答と比べる試験の期待が追いついていないと見ている（確かめていない）。
- 直し方: 直していない（#816 の範囲の外）。残りの段（audit・build）は個別に流して通した。
- 再発防止: 記録だけ。直すなら、`tests/tasken-core-mcp-wave3.test.mjs` の旧来の応答との比較で、後から足した欄を外す（#751 の agent_work と同じ扱い）。

## 2026-11-21 `MobileRoutineOutboxTest` が、流すたびに違う試験で落ちる（main でも同じ）

- しようとしたこと: #816（提案の採る・見送るを送信の列へ）の後、送信の列に触れる androidTest（`MobileRoutineOutboxTest` など）を Pixel_8（API 35、`emulator-5556`）で流す。
- 起きたこと: クラスだけを 9 回流して 4 回、1 件ずつ落ちた。落ちる試験は回ごとに違う（`deliveryAndRereadOverlappingDoNotCountTwice` の `expected:<2> but was:<1>`、`recordsRefusedByAnOldDesktopSayToUpdateThePcAndCanBeSentAgainTogether`）。変更の前の main（7b15adce）を別の worktree で build して同じクラスを 7 回流すと、3 回落ちた（上の 2 件と `aResendAfterALostReceiptKeepsTheSameCommandAndDoesNotRecordTwice`）。
- 原因: 不明。疑っているのは、同じクラスの `TodayViewModel` を使う試験が作った ViewModel が試験の後も止まらず（viewModelScope を閉じていない）、共有の `MobileGatewayConnectionStore`（SharedPreferences）や送り手を、次の試験の最中に触ること。
- 直し方: 直していない（#816 の範囲の外）。#816 の変更とは関係が無いことを、main で同じ落ち方をすることで確かめた。
- 再発防止: 記録だけ。このクラスで落ちたら、前の版で同じ回数だけ流して比べる。直すなら、ViewModel を使う試験の後で viewModelScope を閉じる（か、ViewModel の試験を別のクラスに分ける）。

## 2026-11-21 Android の採否を押した順に送る錠が、同じ頃に押した 2 件の順を入れ替えた（#774）

- しようとしたこと: 採る・見送るを 5 秒持ってから送る Android の列（`ProposalDecisionHold`）で、「kotlinx の `Mutex` は待った順に渡す」ことに頼り、押した順に 1 件ずつ送ろうとした。
- 起きたこと: `ProposalDecisionHoldTest.aRefusedDecisionComesBackWithoutBlockingTheNext` が `expected:<[p1, p2]> but was:<[p2, p1]>` で落ちた。
- 原因: 2 件をほぼ同時に押すと、それぞれの 5 秒の待ちが `Dispatchers.Default` の別のスレッドで明け、錠を取りに行く順が押した順と食い違う。錠は「取りに来た順」は守るが「押した順」は知らない。
- 直し方: 押した時に「前の 1 件が終わった」印（`CompletableDeferred`）を鎖にしてつなぎ、送る前に前の印を待つ。取り消して早く終わった物も、前の印が終わるまでは自分の印を立てない（後ろが追い越さない）。3 回続けて流して通った。
- 再発防止: 上の試験と、`ProposalDecisionHold` の頭のコメント。順を守る列は、錠の順番待ちでなく押した時に決まる鎖で作る。

## 2026-11-21 取り消しで戻したカードの判が、画面の右上の隅へ飛んだ（#774）

- しようとしたこと: 提案を採った後の「取り消す」で、戻ったカードに判を置いてから浮かせて消す（`lib/decisionMotion.ts`）。判は `position: absolute` で、載せるカードに `classList.add("decision-seal-host")` で `position: relative` を付けていた。
- 起きたこと: 撮った絵で、判がカードの上でなく窓の右上の隅に出た。押した時（採る）は正しい所に出ていた。
- 原因: 戻す時は Feed の投稿を開き直すので、React が `<li>` の `className` を書き直し（`is-open` が足される）、外から足した class が消えた。押した時はカードの `className` が変わらないので、たまたま残っていた。
- 直し方: 判を載せたカードの印を data 属性（`data-decision-seal-host`）にした。React は props に無い属性を書き直さない。あわせて、開き直した詳細が描かれてから判を置くよう、戻る動きを 1 回だけ次の描画へ回した。
- 再発防止: `decisionMotion.ts` の `SEAL_HOST_ATTRIBUTE` の横のコメント。React が描く要素に外から付ける目印は、class でなく data 属性にする。
- 同じ作業で分かったこと: (1) `AiProposalPanel.tsx` は試験（`feed-selected-adoption`）が esbuild で node 向けに束ねて読むので、そこから `stores/uiStore` を import すると `location is not defined` で落ちる。帯へ出す口は本体の窓から渡す形にした（`startProposalDecisions(notify)`）。(2) この PC では、何もしていない Tasken の終了（`app.quit()` から閉じるまで）が今の main の build でも 21〜45 秒かかり、`smoke:proposal-live:focused` が確かめの中身を全部通った後の「30 秒以内に閉じる」で 3 回続けて落ちた（2026-11-14 の項の尾と同じ物。この作業の変更とは関係が無い）。

## 2026-11-19 ai-document-creation の後始末の順で、Windows の CI 全体が 45 分止まった

- しようとしたこと: #789 の `tests/ai-document-creation.test.mjs`（create-only headless の実証）で、後始末を `t.after` に分けて登録した（一時フォルダー削除 → Core 停止 → MCP 終了の順）。
- 起きたこと: windows-quality が 2 回とも、一時フォルダー削除の `t.after` が開いたままの SQLite に当たって `EPERM` で落ち、そのまま 45 分の上限まで全体が止まって cancelled。本体の検証は全部通っていたのに、落ちた理由（EPERM）自体も、止まったままでは要約が出ずログに残らなかった。
- 原因: (1) `t.after` は登録順に走るので、DB を閉じる前に消しに行き、Windows では開いたままの SQLite を消せずに throw する（2026-11-16 の項と同じ形）。(2) **throw した `t.after` 以後の `t.after` は走らない**（Node の test runner の仕様。実測で確認）。Core 停止と MCP 終了が両方飛ばされ、プロセス内の Core（HTTP）とブリッジの子プロセスが残り、試験ファイルのプロセスが終了できなくなった。
- 直し方: 後始末は `try/finally` の 1 つにまとめ、MCP → transport → Core の順に閉じてから一時フォルダーを消す（`tests/ai-item-creation.test.mjs` の `disconnect` と同じ形）。途中の片付けが失敗しても残りを必ず試す。あわせて、ブリッジの子の stderr（起動診断 `TASKEN_MCP_DIAGNOSTIC`）を試験の stderr へ流し、起動に失敗した理由がログに残るようにした。
- 再発防止: 記録だけ。新しい試験で headless Core や子プロセスを起こすときは、後始末を `t.after` に分けて登録しない（分けた時点で、最初の throw が残りの後始末を全部止める）。

## 2026-11-16 待ちを Task に写す service が repositories の関数を読み、architecture-audit に止められた

- しようとしたこと: #755 束7 で、写した記録の ID を元の ID から決める関数を `src/main/repositories/derivedRecords.mjs` に置き、repository（同期の版の ID）と service（`src/main/services/waitingRetirement.ts`。写した Task の ID）の両方から読んだ。
- 起きたこと: 変えたモジュールを読む試験を流すと、`tests/architecture-audit.test.mjs` が `module.undeclared_dependency src/main/services/waitingRetirement.ts -> src/main/repositories/derivedRecords.mjs` を新しい指摘として止めた（新しい試験が WorkspaceDatabase を直に使う `compatibility.consumer_added` も一緒に）。
- 原因: `architecture/modules.json` で、services（main.application）は repositories（main.infrastructure）に依存できない。
- 直し方: 同じ形の ID の関数を service の中に持ち、それぞれの層で閉じた。試験は `architecture/compatibility-baseline.json` の利用者に足した。
- 再発防止: 記録だけ（architecture-audit が機械的に止めるので、新しい service を足したら `tests/architecture-audit.test.mjs` を一緒に流す）。
- 同じ作業で分かったこと: Windows では、試験の `t.after` で一時フォルダーを消す処理を DB を閉じる処理より先に登録すると、開いたままの SQLite を消せずに `EPERM` で落ちる（`t.after` は登録した順に走る）。閉じてから消す 1 つの後始末にまとめた（`tests/waiting-retirement.test.mjs` の `tempRoot`）。

## 2026-11-16 コメント1行の直しに `sed -i` を使い、CRLF のファイルを LF に書き直した（3 回目）

- しようとしたこと: #755 束10a で、`src/main/mcp/toolAvailability.mjs` のコメントの例（`missing_capability:task.start_work`）を 1 か所だけ書き換える。
- 起きたこと: `sed -i` で置き換えた後、`file` が「with CRLF line terminators」と言わなくなった（作業ツリー全体が LF）。差分には出ないので、`file` で見るまで気づかなかった。
- 原因: Git Bash の `sed -i` は CRLF を LF に書き直す。同じ失敗は 2026-11-15 の項（`smoke:agent-log-sync`）の「同じ作業で分かったこと」と、2026-11-16 の行番号の項に書いてあったが、短い置き換えでつい使った。
- 直し方: 改行を CRLF に戻す小さな script で戻した。以後の置き換えは、文の全体の一致（1 か所でなければ止める）と改行を保つ script か Edit だけで行った。commit の前に、HEAD で CRLF だった変更ファイルが LF になっていないかを一括で確かめた。
- 再発防止: 記録だけ（3 回目なので、本人の設定の hook で「`sed -i` を CRLF のファイルに使うと止める」を足す価値がある。hook は本人の設定なので、この作業では足さず、呼び出し元へ提案する）。

## 2026-11-16 v0.1.92 の Release が、Release の時だけ流れる日誌の smoke で落ちた

- しようとしたこと: #751 PR 2（AI の作業を同じカードで読む）などを入れた main（`npm run ci` 通過）に v0.1.92 のタグを付けて Release する。
- 起きたこと: Windows release の `smoke:activity:packaged` が `Fixture row must match time/origin/title exactly once: 08:30–11:00 (終了) / Codex / 集中実験と解析` で落ちた。Release は作られず、タグ v0.1.92 だけが残った。
- 原因: PR 2 で日誌のカードの題が「最初の依頼」から「要約」になり、時刻の後ろの「(終了)」も無くなった。日誌の実画面の smoke（`scripts/activity-electron-smoke.mjs`）は Release の時にしか流れず、`npm run ci` では誰も見ていなかった（v0.1.89 の帯の文と同じ型の取りこぼし）。
- 直し方: 期待する行を今の見せ方（題は要約、時刻に「(終了)」なし）に直した。タグは動かさず v0.1.93 を切った。
- 再発防止: `smoke:activity:focused`（開発の build で同じ台本を流す）を足し、`scripts/run-ci.mjs` の段に入れた。画面の言葉や見せ方を変えると `npm run ci` で先に落ちる。

## 2026-11-16 行番号で範囲を消したら、範囲の端を 1 行ずらして、閉じ括弧や次の関数の頭を消した

- しようとしたこと: #755 束8（棚卸し）で、CRLF を保ったまま大きな塊（ドロワーの関数、CSS、Data Health の口）を消すために、行番号の範囲を渡して消す小さな script を使った。
- 起きたこと: 3 回、範囲の端を 1 行ずらした。`drawer.tsx` で `);` を残して `}` を消し、`workspaceRepository.mjs` で次の method の頭（`getMeta() {`）を消した。どれも直後の `npm run typecheck` が構文の誤りで止めたので、その場で戻せた。
- 原因: 範囲の終わりを、`sed -n 'N,Mp'` で見た 2〜3 行から数えて決めた。空行が出力の頭で落ちて見え、行がずれて読めた。
- 直し方: 消した直後に typecheck を流し、`git diff` で端を見て戻した。
- 再発防止: 記録だけ。範囲の端は `sed -n 'Np'` を 1 行ずつ出して確かめ、消した直後に typecheck（CSS は波括弧の数）を流す。文字どおりの置き換えで済む時は、行番号ではなく前後の文を含めた置き換えにする。
- 同じ作業で分かったこと: 作業ツリーが CRLF の時、`npx prettier --check` はどのファイルも「整っていない」と言い、`--write` は名指しのファイルを LF に書き直す（差分には出ないが、作業ツリーが変わる）。整形を確かめる時は、中身の改行を LF にそろえてから prettier の API で比べ、書く時は CRLF に戻す。HEAD の時点で整っていなかったファイルは、丸ごと整形しない（差分が読めなくなる）。

## 2026-11-16 整形だけの commit に、先に `git rm` した削除が混ざった

- しようとしたこと: #755 束4 で、機能の差分の前に「整形だけ」の commit を作る。整形する 5 ファイルを `git add` して、パスを付けずに `git commit` した。
- 起きたこと: その前に `git rm` で消していた 34 ファイルの削除も index に乗っていて、整形の commit に 6,842 行の削除が入った（`git show --stat` で気づいた。push の前）。
- 原因: `git rm` は削除をその場で stage する。パスを付けない `git commit` は index の全部を commit する。
- 直し方: `git reset --soft HEAD~1` と `git reset` で index を空にし、5 ファイルだけを stage して作り直した。
- 再発防止: 記録だけ。途中で commit を分ける作業では、ファイルは `rm` で消して（stage しない）、commit の直前に `git diff --cached --stat` を見る。

## 2026-11-16 使われていない CSS を消す自作の script が、`:is(a, b)` の中のカンマで selector を割った

- しようとしたこと: #755 束4 で、消した画面だけが使っていた class の rule を `app.css` から外す。selector をカンマで分け、死んだ class を含む物だけを消した。
- 起きたこと: `.content-viewer-overlay:is(.is-expanded, .is-video) .video-trim-editor` が `:is(` の中で割れ、`.content-viewer-overlay:is(.is-expanded {` という壊れた rule が 2 つ残った。
- 原因: 括弧の中のカンマを数えずに `split(",")` した。
- 直し方: 壊れた 2 つを手で消した。`git diff` の足された行（`+`）だけを見て、想定の 1 行のほかに無いことを確かめた。
- 再発防止: 記録だけ。消すだけの変更は、`git diff` の `+` の行が想定どおりかを必ず見る（消す変更で `+` が出たら壊している）。

## 2026-11-15 新しい worktree で Electron の画面を起こすと「Process failed to launch!」

- しようとしたこと: #751 の拾い上げ（PR 3）で、新しい worktree に `npm ci` を流した後、Playwright の `_electron.launch` で日誌の画面の絵を撮る。
- 起きたこと: `Error: Process failed to launch!`（`playwright-core` の `Electron.launch`）。`npm ci` も `npm run build` も通っていた。
- 原因: `node_modules/electron/dist/electron.exe` が無かった（Electron の本体の取り込みが、この `npm ci` では走っていなかった。走らなかった理由は調べていない）。試験の入口（`scripts/run-electron-node.mjs`）は本体が無ければ自分で取り込むので、試験だけ流している間は気づかない。smoke の台本と、自分で書いた撮影の script は本体を直に起こすので落ちる。
- 直し方: `node node_modules/electron/install.js` で本体を取り込み、`npm run rebuild:electron` を流した。
- 再発防止: 記録だけ（worktree を作った時の 1 回で済む）。新しい worktree で Electron を直に起こす前に、試験を 1 本流す（入口が本体を取り込む）か、上のコマンドを流す。

## 2026-11-15 行の目印で範囲を消す自作の script が、関係のない行を消した

- しようとしたこと: #751 の拾い上げ（PR 3）で、CRLF を保ったままコードの塊を消すために、「この文字を含む行から、この文字を含む行の手前まで」を消す小さな script を書いて使った。
- 起きたこと: `registerIpc.ts` で、始まりの目印に `import {` を渡して、ファイルの先頭の import 15 行を消した。同じファイルの別の所では、`ipcMain.handle(` を渡して、残すはずの受け口 7 つを消した。どちらも `git diff` で気づいて戻した。
- 原因: 目印が、消したい所より前にも在った（最初に一致した行から消える）。
- 直し方: 消した行を Edit で戻した。その後は、置き換える文を丸ごと渡して「一致がちょうど 1 か所」でなければ止まる script に替えた。
- 再発防止: 記録だけ。範囲の置き換えは、文の全体の一致（1 か所でなければ止める）で行う。行の目印で消した後は、必ず `git diff` でその塊だけが消えたかを見る。

## 2026-11-15 通知のまとめの件数が、続けて更新すると古いまま残った

- しようとしたこと: #753 の通知で、「後で」を押した後の同期で、まとめの通知の件数（「期限 1 件・時刻 1 件」→「期限 1 件」）を書き直す。
- 起きたこと: `TaskNotificationDatabaseTest.snoozingMovesTheReminderAndReArmsTheAlarm` が、まとめの文が古いままで落ちた。同じ試験が前は通っていて、流すたびに結果が変わった。
- 原因: Android は、同じアプリが短い間に続けて出す通知の更新を捨てる（1 秒に 5 回ほどまで）。試験は通知 3 つを出した直後に、まとめを更新していた。
- 直し方: まとめは文が変わった時だけ出し直す（要らない更新を減らす）。試験は、人が押す間合い（1 秒強）を置いてから掛け直す。捨てられても、次の同期で文が違えば出し直すので直る。
- 再発防止: `TaskNotificationScheduler.updateSummary` のコメント。通知を続けて更新する試験は、間合いを置く。

## 2026-11-15 通知の「後で」を押すと、押していない方の通知まで消えた

- しようとしたこと: #753 の時刻と期限の通知で、ロック画面に件数を出すため、通知を 1 つの束（`setGroup`）にして、まとめの通知（`setGroupSummary`）を自分で出した。通知が 1 つ以下になったらまとめを消す形にした。
- 起きたこと: エミュレータで 2 つ出ている通知の片方の「1 時間後」を押すと、もう片方（期限の知らせ）も引き出しから消えた。単体の試験と Room の試験は通っていた（通知の数を「まとめを消した直後」に数えていなかった）。
- 原因: Android は、束のまとめを `cancel` すると、束の中の通知も一緒に消す。
- 直し方: まとめは、束の中の通知が 0 になった時だけ消す（`TaskNotificationScheduler.updateSummary`）。「後で」の後に残った通知とまとめが残ることを `TaskNotificationDatabaseTest` に足した。
- 再発防止: `updateSummary` のコメントと、上の試験。通知の束は実機かエミュレータの引き出しで、押した後の残りまで目で見る。

## 2026-11-15 見た目の確認で置いた Task が残り、ウィジェットの試験が落ちた

- しようとしたこと: #753 の通知を目で確かめるため、`adb install` したアプリの実際の写し（`MobileLocalDatabase.open`）に `am instrument` で Task を置き、そのまま `connectedDebugAndroidTest` を流した。
- 起きたこと: `TaskenWidgetBindingUiTest.seededDatabaseProducesSectionedScrollableRows` が、見出し「期限が近い」が増えて落ちた。
- 原因: connected 系は APK を上書きで入れるので、前に置いた Task が写しに残る。この試験も実際の写しを読む。流し終わるとアプリごと消えるので、2 回目は通る。
- 直し方: 流し直した（通った）。
- 再発防止: 記録だけ。`TaskNotificationLookCaptureTest.seedRealNotifications` を使った後は、試験の前にアプリを消す（`adb -s <serial> uninstall jp.personal.tasken.companion.debug`）。

## 2026-11-15 `smoke:agent-log-sync` が「同期を停止」の所の競争で落ちる（main でも同じ）

- しようとしたこと: #751 の読む側（PR 2）で日誌の画面を変えた後、AI の作業ログの smoke を 2 本流す。
- 起きたこと: `smoke:agent-work-logs` は通った。`smoke:agent-log-sync` は 152 行目の「agent_session は 1 件」で落ちた（`2 !== 1`、`6 !== 1` など、回ごとに数が違う）。変更の前の main（19f517c1）を build して流しても、4 回中 3 回落ちた（`2`・`7`・`3`）。
- 原因: 台本の競争。ログを 80 個置いて「ログ同期」を押し、すぐ「同期を停止」を押して、1 件も取り込まれていないことを後の件数で見ている。停止の押下が届く前に取り込まれた分だけ会話が増える。読む側の変更とは関係が無い。
- 直し方: 直していない（この smoke は `npm run ci` に入っていない。拾い上げは #751 の PR 3 で作り替える）。
- 再発防止: 記録だけ。PR 3 で台本を書き直す時は、「停止の前に入った件数」を数えて、その分を引いて比べる（か、停止できたことだけを見る）。前の版で落ちる smoke を、自分の変更のせいと決めない。前の版を build して同じ回数だけ流して比べる。
- 追記（#751 の PR 3）: 台本を拾い上げの形に書き直した。止める所は、画面のボタンを続けて押す代わりに、同じ入口（`window.api.agentWorkLogs.sync` → `cancel`）を続けて呼び、「止まるまでに入った件数」と「報告された件数」が合うことと、その後にもう一度拾うと残りが入ることを見る（1 件も入っていない事は確かめない）。build し直して 3 回流し、3 回とも通った。
- 同じ作業で分かったこと: Git Bash の `sed -i` は CRLF のファイルを LF に書き直す（差分には出ないが、作業ツリーが変わる）。置き換えは Edit か、改行を保つ script で行う。

## 2026-11-14 `emulator-5554` が試験用の AVD ではなく、Compose の画面の試験が全部 espresso で落ちた

- しようとしたこと: つながらない時の見せ方（割印と日付印）の画面を、`ANDROID_SERIAL=emulator-5554` で androidTest から撮る。
- 起きたこと: どの試験も `NoSuchMethodException: android.hardware.input.InputManager.getInstance []`（`Espresso.onIdle`）で落ちた。5554 で動いていたのは Pixel_8（API 35）ではなく、別の AVD（API 37）だった。Pixel_8 を `-read-only -port 5556` で起こすと、1 回目は snapshot の読み込みで落ちた（`error while loading state for instance 0x0 of device 'kvm-tpr-opt'`、`WHPX: Unexpected VP exit code 4`）。起動後も、試験の途中でアプリが ART の JIT の SIGSEGV（`art::jit::Jit::CompileMethodInternal`）で 1 回落ちた。
- 原因: 今の espresso は API 37 で消えた `InputManager.getInstance` を呼ぶ。5554 は「エミュレータである」ことしか保証しない。snapshot は、別の描画の設定で保存された物を読み取り専用の起動が読めなかった。JIT の落ちは不明（流し直すと通る）。
- 直し方: `emulator -avd Pixel_8 -read-only -port 5556 -no-snapshot` で冷たく起こし、`ANDROID_SERIAL=emulator-5556` で流した。
- 再発防止: 記録だけ。流す前に `adb -s <serial> emu avd name` と `getprop ro.build.version.sdk` で、相手が Pixel_8（API 35）かを確かめる。本人の実機に入れないための決まりは「実機でない serial を必ず付ける」で、番号は 5554 に限らない。
- 同じ作業で分かったこと: `TodayOfflineUiTest.completionKeepsTheTaskInPlaceAndDoesNotSelectTheNextRow` は、この作業の前のコミット（v0.1.91）でも同じ所（完了の丸を押した後の読み上げの語）で落ちる。この作業では直していない。

## 2026-11-14 `npm run ci` の最後の smoke が「10 秒以内に閉じる」だけで 6 回中 5 回落ちた

- しようとしたこと: #755 の束 3・束 9a を main に入れる前に `npm run ci` を流す。PC はほかの作業で CPU 90% 前後。
- 起きたこと: `smoke:proposal-live:focused` が、確かめの中身を全部通った後の `closeElectron` で「Tasken did not close within ten seconds.」。束 9a は src に触れない（Android と試験だけ）のに同じ所で落ち、単独で流し直しても 3 回中 2 回落ちた。
- 原因: 終了の待ちに余裕が無かった。アプリは before-quit で画面の書き出しを最大 10 秒待ち、その後に Core・Android 連携の受け口・動いている自動バックアップを上限なしで止める。smoke は閉じるのを 10 秒しか待たないので、書き出しが少し延びるだけで、その後の片付けが入る余地が無かった。最近の main の変更に終了を遅くする物は見つからなかった（before-quit の本体は 11/7 から変わっていない）。
- 直し方: `live-proposal-electron-smoke.mjs` と `activity-electron-smoke.mjs` の終了の待ちを 30 秒にした。止まったままの終了は 30 秒で捕まえる。
- 再発防止: 待ちの横にコメントで理由を書いた。smoke の終了の待ちは、アプリ側の書き出しの上限（10 秒）より長くする。
- 追記（同じ日、段ごとの時間を測った）: 一時の worktree で before-quit・will-quit の各段に時刻を出し、今の main と #733 の前の版（ff3e3e73）で 5 回ずつ流した（CPU 50〜100%）。アプリの終了処理（書き出し・Core の stop・バックアップの中止・will-quit）は、app.quit() から quit イベントまで、今の main で 64〜96 ms、前の版で 45〜76 ms。#733 で増えたのは `stats.close()` の 30〜50 ms だけ。遅いのは quit イベントの後、Electron のプロセスが消えるまでの尾で、今の main で 0.6〜18.8 秒、前の版でも 1 回は 30 秒を越えて閉じなかった。終了の途中の保存はどの回も 0.1 秒以内に済んでいて、待ちを延ばしても遅い保存は隠していない。尾の中身（GPU・utility・renderer の後始末など）はまだ調べていない。30 秒でも越える回はありうるので、落ち続けるなら尾の中身を調べる。
- 追記（2026-11-21、尾の中身が分かった。#769）: 長い尾は smoke の閉じ方が作っていた。`live-proposal-electron-smoke.mjs` は `electronApp.evaluate(({ app }) => app.quit())` で閉じて Node の inspector の接続を持ったまま待つので、Electron は終了の直後に `Waiting for the debugger to disconnect...` を出し、Playwright が切れるまで残る（実測 0.1〜63 秒）。Playwright の `electronApp.close()` は `app.quit()` の後に接続を切るので、この待ちは出ない（0.25〜2.2 秒）。Playwright を通さずに起動した Tasken は 0.1〜2 秒、窓を 1 枚開くだけの空の Electron も 0.1〜1.3 秒で、残りの尾は Electron 自身の後始末で Tasken 固有ではない。直し方: live-proposal の smoke を `close()` に替えた（activity の smoke は前から `close()`）。再発防止: 閉じる所にコメントで理由を書いた。Playwright で Electron を閉じる時は `evaluate(app.quit)` ではなく `close()` を使う。

## 2026-11-14 Android の未送信の列で、同じ時刻に積んだ子の命令が親を止め、送信が全部止まった

- しようとしたこと: #761 で、再送待ちの命令を飛ばして依存の無い命令を先へ送る。同じ Task への後の命令は、「同じ対象で先に作られた未完了の命令があれば待つ」として、作成順（createdAt、同じなら commandId）で比べた。
- 起きたこと: `MobileTaskEditChainTest` の 3 件と `MobileOutboxDatabaseTest` の 1 件で、何も送られなくなった（`expected:<3> but was:<1>` など）。
- 原因: 試験も実際の連続操作も、一度の時刻で複数の命令を積むので createdAt が同じになる。同じなら commandId（ランダムな UUID）で比べるため、子の命令が親より「先」に見え、親は子に、子は dependsOnCommandId で親に止められていた。
- 直し方: 先後は dependsOnCommandId の連なりの先頭どうしで比べるようにした（`MobileOutboxOrder.kt`）。
- 再発防止: 関数の横にコメントを書き、`MobileOutboxOrderTest` に「同じ時刻の子が親を止めない」試験を足した。命令の先後を比べる時は、createdAt を時刻の順として信じない。

## 2026-11-14 Today Mini を外したら、smoke の付箋の窓が読み込みの 10 秒で2回続けて落ちた（#755 束1）

- しようとしたこと: 束1（Today Mini・Tasken Root などを切る）の後に `smoke:desktop:focused` を流す。PC はほかのセッションで重かった。
- 起きたこと: 2回続けて `sticky memo smoke load timeout`（付箋の窓の `did-finish-load` を 10 秒待つ）で exit 1。同じ PC・同じ時間帯に、切る前の commit を別の worktree で build して流すと通った。上限を 60 秒にして測ると 3.3 秒で読めて、smoke は全部通った。
- 原因: 推測。切る前は smoke の途中で Today Mini の窓を先に開いていたので、付箋は2つ目の切り離し窓だった。今は付箋が最初の切り離し窓になり、renderer の初回の読み込みの重さを付箋が負う。PC が重いと 10 秒を超える。
- 直し方: 付箋の読み込みの待ちを 30 秒にした（`src/main/index.ts` の該当行にコメント）。
- 再発防止: 固定の秒数の待ちが重さに弱い形は、上の記録と同じく #748（読み込みの完了を待つ形に変える）で直す。記録だけ。
- 追記（同じ日、束1 の smoke の守りを戻す作業、CPU 90〜96%、別の worktree が全試験を流し続けていた）: 30 秒にしても `sticky memo smoke load timeout` で3回続けて落ち、4回目は手前の `Notes page が見つかりません` で落ちた。読み込みの出来事を一時的に記録して流した回は、`did-navigate` が 3.4 秒、`dom-ready` が 3.5 秒で `did-finish-load` も届き、全部通った。出来事の取りこぼしではなく、重さで読み込みそのものが遅れていると見ている。同じ source のまま流し直すと通る。直しは引き続き #748。
- 追記（2026-11-18、#748 の実施）: 付箋の待ちを、固定の秒数ではなく `did-finish-load` / `did-fail-load` の完了を待つ形に変えた（失敗の時はコードと説明を持って落ちる）。全体の上限は runner（`scripts/run-electron-smoke.mjs`）の `smokeTimeoutMs`（15分）に一つだけ置いた。検証の結果は下の `markdownImageRendered` の項の追記にまとめた。
- 追記（2026-11-30、git 作業ログの読み取り器の高速化の `npm run ci`、CPU 91%、別の worktree も `npm run ci` を流していた）: 終了の前の付箋の待ち（`src/main/index.ts` の `completeInitialSmokeViaAppQuit`、`sticky memo quit load timeout`、固定の 30 秒）が、ci の中と smoke だけの流し直しで2回続けて落ち、3回目は runner の全体の上限 15 分で止められた。#748 で完了を待つ形にしたのは起動の途中の付箋で、終了の前の待ちは固定の秒数のまま残っている。変更は `tools/git-worklog/` だけで、build した `out/` には入らない（smoke が動かすのは main と同じコード）。記録だけ。終了の前の待ちも完了を待つ形に揃えるのは別の作業。

## 2026-11-14 設定の欄の中に置いた対話が崩れ、preload の新しい名前空間と試験の抑止で監査が落ちた

- しようとしたこと: #752 で、設定の「控えと復元」の欄（`.settings-form`）の中に「控えから戻す」の対話（`<dialog>`）を置き、preload に `api.backups` を足し、戻す訓練の試験で `WorkspaceDatabase` を直に作る。
- 起きたこと: (1) 対話の中の選択肢が、丸印・日時・大きさが縦に割れて並んだ。型と試験は通り、画面を撮って気づいた。(2) `audit:architecture --enforce core-mcp` が `capability.surface_expansion`（`api.backups`）と `compatibility.consumer_added`（試験）で止めた。(3) 抑止を足すと、`tests/architecture-audit.test.mjs` が固定している指摘の数と一覧が合わなくなり、全試験でそれだけ落ちた。
- 原因: (1) `.settings-form label` が 180px と残りの 2 列の grid で、欄の中の label 全部に効く。(2) preload の面は基準に無い名前空間を足すと止まる。抑止の前例は無い。(3) 抑止の数と一覧は試験で固定してある。
- 直し方: (1) 対話を欄の外（ページの根）へ出した。(2) 控えの操作は、自動バックアップと同じ `api.snapshots` に置いた。試験は前例と同じ形の抑止を足し、Task を直に保存するのをやめた（`generic-task-write` に数えられる）。(3) 試験の数と一覧に 1 件足した。
- 再発防止: (1) は置いた所にコメントを書いた。(2)(3) は ci が止めるので記録だけ。新しい試験で `WorkspaceDatabase` を使ったら、`architecture/suppressions.json` と `tests/architecture-audit.test.mjs` の数・一覧を一緒に直す。

## 2026-11-14 v0.1.89 の Windows release が、Release の時だけ流れる smoke の古い文で落ちた

- しようとしたこと: #736（ナビの言葉の日本語化）と #741 を入れた後、v0.1.89 のタグを push して Windows release を流す。
- 起きたこと: 段「Verify tag and create Windows artifacts」の `smoke:activity:packaged` が、帯の文「やったことを保存しました。DebriefのActivityで確認できます。」を 30 秒待って TimeoutError。Release は作られず、タグ v0.1.89 だけが残った。
- 原因: 画面の帯は「日誌のActivity…」に変わったが、`scripts/activity-electron-smoke.mjs` が古い文を完全一致で待っていた。この smoke は `release:check` でだけ流れ、`npm run ci` に入っていないので、CI では気づけなかった（#736 で台本の旧ラベルを直した時も、この文は画面の名前のラベルではなく帯の文なので拾えなかった）。
- 直し方: 帯の前半「やったことを保存しました。」で待つ形にした（確かめたいのは保存できたことで、後半は画面の名前を含み言葉をそろえるたびに変わる）。出したタグは動かさず、v0.1.90 で出し直す（docs/release.md の決まり）。
- 再発防止: `tests/smoke-release-text.test.mjs` を足した。Release の時だけ流れる smoke が完全一致で待つ文字列が、src か台本自身の架空のデータにあることを確かめる（直す前の台本では、この行を名指しして落ちる）。

## 2026-11-14 全体の試験でだけ、子プロセスを起こす試験が ETIMEDOUT で落ちた（#735）

- しようとしたこと: 全体の試験（2,326 件）を続けて3回通す。PC はほかのセッション（python・エミュレータ・試験）で CPU 70〜100%。
- 起きたこと: 1回目は `architecture-audit-profiles` が `spawnSync ... electron.exe ETIMEDOUT`、2回目は全部通ったが `ci-runner` の1件が 54 秒（単独では 0.9 秒）、3回目は `ci-runner` の3件が ETIMEDOUT。同じ日の上の記録の11件も同じ形。
- 原因: 試験は Electron を node として動かすので、試験の中で `process.execPath` で起こす子も electron.exe になる。Electron 45 の node 形は仮想アドレスを約 3.5 TB 予約する（素の node は約 5 GB）。PC が忙しいと、子はスクリプトを終えた後、プロセスが消えるまでに 5〜24 秒かかった（出力までは 0.1〜0.3 秒。`process.kill(SIGKILL)` でも同じなので OS 側の破棄を待っている）。同じ時に素の node は中央値 0.12 秒。落ちた時刻に CPU を使っていたのはほかのセッションで、試験の子はほとんど CPU を使わず待っていた。試験どうしが同じファイルや一時の場所を取り合った跡は無かった。
- 直し方: Electron の ABI（better-sqlite3）も Electron の API も要らない子は、素の node（`TASKEN_NODE_EXEC_PATH`）で起こす。調べた 23 ファイルは全部要らなかった。時間の上限は延ばしていない。
- 再発防止: `tests/helpers/childProcessNode.mjs` の `nodeExecPath` を使う。`tests/test-child-process-node.test.mjs` が、`// electron-abi: <理由>` の印の無い `process.execPath` を `ファイル:行` で名指しして落とす。
- 直した後の3回目で、`agent-session-hook-collector.test.mjs` の「an abandoned lock owner is recovered before the next hook event」が `OBSERVATION_LOCK_TIMEOUT`（10.2 秒）で落ちた。原因: 排他はフォルダー（中に owner.json）で、解放はフォルダーの名前を変えて行う。Windows では書いたばかりの owner.json を誰か（ウイルス対策など）が開いている間、名前の変更が EPERM で断られる（同じ形を一時の場所で再現すると、PC が重い時に 40 回中 11〜18 回）。解放はそこで諦めて例外を握りつぶすので、排他は生きている持ち主（同じプロセス）のまま残り、次の記録は PID でも期限（35 秒）でも回収できず、待ちの上限（10 秒）で落ちる。本番でも、同じプロセスで記録を続ける時に起きる形。直し方: 解放の名前の変更を、EPERM・EACCES・EBUSY の間は最大 3 秒まで短く待ってやり直す（`renameWhenUnlocked`）。再発防止: `fs.rename` を2回だけ EPERM にする試験を足した（直す前は同じ 10 秒の timeout で落ち、直した後は通る）。
- 別に一度だけ: 修正前の3回目で `finish-ia.test.mjs` のファイルのプロセスが、試験を一つも報告せずに 0.5 秒で exit 1 になった。出力は無く、単独では5回とも通った。原因は不明（Electron の子が始まる前に終わった形）。記録だけ。
- 追記（同じ日、#738 の `npm run ci`）: `mcp-runtime.test.mjs` の「配布版のbridgeは…」が、後片付けの `rmSync` で `ENOTEMPTY` になった（このとき同じ PC で Android の build とエミュレータを動かしていた）。MCP の子プロセスを閉じた直後に、子がまだ使っているフォルダーを消していた。子を閉じた直後に消している 5 か所の `rmSync` に `maxRetries: 10, retryDelay: 100` を付け、放されるまでやり直す形にした。
- 追記（2026-11-30、git 作業ログの候補の `npm run ci`）: `mcp-proposal-dry-run-and-list.test.mjs` の「tool results that carry an error are always marked isError」が、同じく後片付けの `rmSync` で `ENOTEMPTY`（単独では 3 件とも通った）。この 1 か所は上の 5 か所に入っていなかったので、同じ `maxRetries`・`retryDelay` を付けた。

## 2026-11-14 題名を span で包んだら、Today の題名が 11px・補足の色になった（#738）

- しようとしたこと: 完了の線のために、Task の題名を `StruckTitle`（`span.pen-strike-host` > `span.pen-strike-text`）で包んだ。
- 起きたこと: Today の題名が、完了かどうかに関係なく 14px → 11px、文字色が補足の色になった。host に `overflow: hidden` も付き、線の抜きが切れた。試験・typecheck は通り、撮った絵でも見落とした（レビューで見つかった）。
- 原因: 既存の `.today-task-title span`（補足の行のための子孫セレクタ）が、題名の中に足した span にも当たり、詳細度で勝った。
- 直し方: `.today-task-title span:where(:not(.pen-strike-host, .pen-strike-text))` に絞った（`:where` で詳細度は元のまま）。
- 再発防止: セレクタの上のコメントに書いた。既存の要素の中に span や div を足したら、絵を見るだけでなく `getComputedStyle` で font-size と color を足す前の要素（親）と比べる。
- 同じレビューで: 一覧に残している行の丸を押すと完了を取り消せ、繰り返しの Task では次の回が残ったまま元が未完了に戻って二件になった。残している間は丸を押せなくし、`tests/pen-strike.test.mjs` で確かめる。

## 2026-11-14 `npm run ci` の最後の Electron smoke が `markdownImageRendered:false` で落ちた

- しようとしたこと: #733（入口ごとの計測）の merge 前に `npm run ci` を流す。同じ時に別のエージェントがコードを読んでいて、PC は重かった。
- 起きたこと: 試験は全部通った（2319 pass・0 fail）。最後の `smoke:desktop:focused` だけが `"markdownImageRendered":false` → `Electron smoke failed before restart check` で exit 1 になった。
- 原因: 推測。smoke はプレビューの画像の読み込みを最大2秒しか待たない（`src/main/index.ts` の `smokePreviewImage`）。重い時にはその間に読み終わらない。変更は添付の protocol と画面に触れていない。
- 直し方: 同じ build で `npm run smoke:desktop:focused` を流し直したら、2回とも通った（exit 0）。
- 再発防止: 記録だけ。一度の失敗なので、待ち時間は延ばしていない。また起きたら、2秒の待ちを読み込みの完了まで待つ形に変える。
- 追記（同じ日、#741 の後追いの `npm run ci`、CPU 100%）: また `markdownImageRendered:false` で落ちた。その前の版の準備の `npm run ci` では、付箋の窓の `sticky memo smoke load timeout`（`did-finish-load` を 10 秒待つ）で2回続けて落ちた。どちらも同じ build で smoke だけ流し直すと通った。固定の秒数の待ちが重さに弱い形なので、読み込みの完了を待つ形に変える直しを #748 に分けた（今回は延ばしていない）。
- 同じ日の次の `npm run ci`: 試験の段で `architecture-audit-profiles.test.mjs` と `ci-runner.test.mjs` の11件が `spawnSync ... electron.exe ETIMEDOUT` で落ち、後の段は走らなかった。ほかのセッションの作業で PC が重かった。2つのファイルだけ流し直すと 15/15 で通り、後の段（監査3つ・build・smoke 2つ）を `run-ci.mjs` と同じ順に手で流すと全部通った。記録だけ（試験の中の子プロセスの待ち時間は延ばしていない）。→ 原因が分かり、#735 で直した（上の記録）。
- 追記（2026-11-18、#748 の実施）: プレビュー画像の待ちも、2秒の固定ではなく `load` / `error` の完了を待つ形に変えた（error の時は理由を持って落ちる）。付箋の窓も同じ形にし、全体の上限は runner の `smokeTimeoutMs`（15分）に一つだけ置いた。検証: 検証機（Linux + xvfb）で typecheck・build が通り、`tests/electron-smoke-runner.test.mjs` は 10/10（#748 の形を固定する試験を追加）、`smoke:desktop:focused` は2回続けて exit 0。全試験（`npm test`）は 2161 件中 2150 件通過で、落ちた2件（Markdown の線形時間の試験と headless replica の試験）はこの変更と無関係で、単独で流し直すと両方とも通った（全試験の実行中は同じ VM で Go の試験も並行していた）。「PC が重い時に `npm run ci` を続けて流しても落ちない」の最終確認は本人の PC 側に残る。

## 2026-11-12 ドロワーに制御した入力欄を足したら、フォームの最初の1文字が消えた

- しようとしたこと: #727 で Task のドロワーに「場所」の欄を足す。名前などを useState で制御した。
- 起きたこと: 実際の画面（Playwright）で、フォームの最初の入力だけが元の値に戻された（"abc" と打つと "bc"）。型検査・単体試験は通っていた。
- 原因: ドロワーはフォームの最初の入力で同期的に描き直す。制御した欄は、React の onChange が読む前に元の値へ戻される。他の欄は defaultValue（制御しない）なので起きない。
- 直し方: 入力欄は defaultValue のままにし、表示用の値だけ onInput で写す。「外す」は部品の key を変えて作り直す。
- 再発防止: PlaceReminderFields.tsx の冒頭のコメントに書いた。ドロワーに欄を足したら、実画面で最初の1文字を打って確かめる。

## 2026-11-12 MCP の説明文を伸ばして discovery budgets の試験が落ちた

- しようとしたこと: #727 で create_task・change_task の説明文に place_reminder の注意を足した。
- 起きたこと: tests/mcp-lightweight.test.mjs が「tasken.create_task: 210」（説明は 200 字以内）で落ちた。同時に新しい試験・部品が architecture の互換基準に無いと architecture-audit が落ちた。
- 直し方: 説明を縮め、基準の consumers に足した。注意の本文は入力欄の describe に置く。
- 再発防止: 記録だけ（試験が落ちた文で直せる）。説明文を足すときは、長い注意は欄の describe に置く。

## 2026-11-11 新しい試験が WorkspaceDatabase を直に使い、アーキテクチャ監査の試験が「24 !== 23」で落ちた

- しようとしたこと: #688 で `tests/core-capability-parity.test.mjs`（Desktop と NAS の Core を本物の DB で組み立てて capability を比べる）を足し、`npm run ci` を流す。
- 起きたこと: `tests/architecture-audit.test.mjs` の 3 件が `24 !== 23`・`1 !== 0` で落ちた。何が増えたかは assert の文に出ず、`artifacts/architecture/report.md` を読んで、新しい試験が互換の面 `workspace-repository` の利用者として基準に無い（`compatibility.consumer_added`）と分かった。#703（同日）でも新しい試験で同じことが起き、同じ読み方をした。
- 原因: 互換の面を直に使う新しいファイルは `architecture/compatibility-baseline.json` の consumers に載せる決まりで、試験の数え方は件数だけだった。
- 直し方: consumers に足した。
- 再発防止: 監査の試験の件数の assert に、基準に無く抑止も無い指摘を名指しし、直し方（consumers に足す／suppressions に issue 付きで足す）を添える文を付けた（`unexplainedFindings`）。次からは落ちた文だけで直せる。

## 2026-11-11 get_note の応答に欄を足したら、旧来の読み取りとの一致の試験が GitHub で落ちた

- しようとしたこと: #714 で `get_note` の応答に本文の署名（`body_signature`）を足し、関係しそうな試験だけを手元で流して push した。
- 起きたこと: windows-quality で `tests/tasken-core-mcp-wave5-content.test.mjs` と `tests/tasken-core-mcp-wave5-integration.test.mjs` が落ちた（Core の get_note と、旧来の読み取りの投影 `tests/fixtures/legacyReadOnlyContext.mjs` が deepEqual で一致しない）。
- 原因: 手元で流す試験を、変えたサービスの名前で選び、読み取りの契約の名前（`getNote`・`toolGetNote`）で選ばなかった。
- 直し方: 旧来に無い欄として比べる対象から外し、全文のときだけ値を持つことを別に確かめた。
- 再発防止: 記録だけ。共有の読み取り・書き込みの応答の形を変えたら、`rg -l "<関数名>|<tool名>" tests` で拾った試験を全部流す。

## 2026-11-11 `npm run ci` の全体実行で agent-session-hook-collector の並行書き込みが timeout した

- しようとしたこと: #703 の PR（#712）の前に、Git Bash から `npm run ci` を流す。
- 起きたこと: 2,272 件中、`tests/agent-session-hook-collector.test.mjs` の「concurrent hook processes merge by observation time without corrupting state」が `OBSERVATION_LOCK_TIMEOUT`（session observationの排他待ちがtimeoutしました）で落ちた。同じファイルだけを流すと通った。
- 原因: 不明。PR は hook collector に触れていない。全体実行で重いときに、並行の子プロセスが排他を待ちきれなかったと見ている（EBUSY の件と同じく負荷の推測）。
- 直し方: 単独で流し直して通ることを確かめた。
- 再発防止: 記録だけ。もう一度起きたら、試験の排他待ちの上限を見直す。
- 追記（2026-11-12）: #724 の GitHub の Windows の CI で、同じファイルの「Stop racing SessionEnd keeps the latest outcome in the terminal observation」が同じ `OBSERVATION_LOCK_TIMEOUT` で落ちた（3.2 秒）。待ちの上限は 10ms×200 回（約 2 秒）で、重いと待ちきれない。本番でも Hook が重なると出来事の記録を落とす形なので、試験ではなく本体の上限を時間で決めて 10 秒にした（`agentSessionHookCollector.mjs` の `LOCK_WAIT_MS`）。
- 追記（2026-11-14）: 10 秒でも落ちた。待ちの長さではなく、解放の名前の変更が一時的な EPERM で失敗して排他が残るのが原因だった（2026-11-14 の #735 の記録）。解放をやり直す形にした。

## 2026-11-09 `smoke:mcp-package` の verify-only 起動が、ときどき access violation で落ちた

- しようとしたこと: v0.1.85 のリリース workflow（run 42494518644）で `npm run smoke:mcp-package` を流す。
- 起きたこと: 最後の `--mcp-package-smoke-verify-only` 起動が `Packaged Desktop Proposal verification failed (exit 3221225477)`（0xC0000005）で落ちた。stdout は空。流し直すと通った。手元で verify-only 起動だけを繰り返すと、30 回に 3〜5 回落ちた。
- 原因: Chromium の子プロセス起動と `app.exit` の競合。crashReporter で取ったミニダンプ 5 件を Electron 45.0.0 の breakpad シンボルで読むと、5 件とも落ちたのは main ではなく process launcher thread で、`ChildProcessLauncherHelper::LaunchOnLauncherThread` → `sandbox::policy::SandboxWin::StartSandboxedProcess` の中だった。verify-only は composition を作るまで起動処理を進めてから `app.exit(0)` していた。その途中の `registerAttachmentProtocol()`（`protocol.handle`）を機に Chromium が子プロセス（network service と見ている）の起動を始め、起動の途中で main が後片付けを始めると落ちる。better-sqlite3 と `db.close()` は関係なかった。DB を閉じなくても落ち、protocol 登録より前で exit すると DB を開いても落ちなかった。protocol 登録の後で DB なしに main を同期で 10〜30ms 塞いでから exit しても落ちた。
- 直し方: verify-only は composition を作らず、`app.whenReady()` の直後（protocol・session・window に触る前）で DB を開いて検証し、閉じて exit する（`runMcpPackageSmokeVerifyOnly`）。composition に verify-only を渡すと例外にした。直した後、package してすぐの `smoke:mcp-package` 10 回と、verify-only 起動だけの 150 回が全部通った。
- 再発防止: `runMcpPackageSmokeVerifyOnly` の横のコメントに、起動処理の前で exit する理由を書いた。通常の終了（`before-quit` から非同期の片付けを経る `app.quit`）は子プロセスの起動が済んだ後なので、同じ競合には当たらない（`app.quit` に替えた実験では 30 回とも通った）。起動直後に `app.exit` する経路を新しく作るなら、子プロセスの起動を呼ぶ処理より前で exit する。ネイティブのクラッシュを調べるときは、`crashReporter.start({ uploadToServer: false })` でダンプを取り、Electron のリリースにある `electron-vX-win32-x64-symbols.zip`（breakpad の .sym）で落ちたスレッドの関数名を読むと速い。
- 追記（2026-11-14）: この直し（#711）が PR のまま main に入っていなかったので、別の PR の GitHub Actions の windows-quality で、同じ `smoke:mcp-package` の verify-only 起動が `exit 3221225477` で落ちた。main に載せ直して入れた。

## 2026-11-08 手順書のツール名を確かめる試験が、何も確かめずに通っていた

- しようとしたこと: `tests/muse-connector.test.mjs` で、`clients/muse/CONNECTOR.md` の「Which tool for which moment」の表に出てくるツール名が実在することを確かめる。
- 起きたこと: 表の切り出しを `doc.slice(doc.indexOf("### Which tool…"), doc.indexOf("```text"))` で取っていた。最初の「```text」が表より前（Connect の節）にあるため範囲が空になり、ループが一度も回らないまま通っていた。表に実在しない名前を書いても落ちなかった。構成の監査で同じ試験を直していたときに、読んで気づいた。
- 原因: 終わりの印を、始まりより後から探していなかった。範囲が空でも assert が一つも走らず、試験は成功になる。
- 直し方: 終わりの印を見出しより後から探し、見つかった名前が 10 件以上あることも assert する。
- 再発防止: 試験の中のコメントに理由を書いた。文書や出力から項目を拾って確かめる試験は、拾えた件数の下限も確かめる（空のループで通らないように）。

## 2026-11-08 GitHub の windows-quality で、replica が作った Note が Desktop に届いていない試験が落ちた

- しようとしたこと: PR #708 の CI。`tests/ai-item-creation.test.mjs` の「creation-only replica joins while empty and publishes personal Task/Note to Desktop」。
- 起きたこと: `host.get("note", …)` が null で `Cannot read properties of null (reading body_markdown)`。Task は届いていた。手元では何度も通っていた。
- 原因: `SharedFolderSyncService#syncNow` は、同期が走っている最中に呼ばれると、その回を待つだけだった。定期の同期が Note の保存より前に始まっていると、`syncNow()` が返っても Note は公開されていない。#704 で同期の一回に status.json の読み書きが増え、隙間が広がった見込み。
- 直し方: 走っている最中に呼ばれたら、終わった後にもう一回だけ回す（重ねて呼ばれても一つにまとめる）。
- 再発防止: `tests/shared-folder-sync.test.mjs` に、取り込みの段で止めた回の途中で保存し `syncNow()` を呼ぶ試験を足した（直す前は必ず落ちる）。

## 2026-11-08 worktree の `npm ci` が ffmpeg-static の取得で落ちた

- しようとしたこと: 新しい worktree（`.claude/worktrees/replica-freshness`）で `npm ci` を流す。
- 起きたこと: `ffmpeg-static` の install が `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-win32-x64.gz` の取得で `statusCode: 504` になり、`npm ci` 全体が exit 1 で止まった。
- 原因: GitHub の releases 側の一時的な 504。同じコマンドをもう一度流すと通った。
- 直し方: `npm ci` を流し直した。
- 再発防止: 記録だけ。一時的な障害で、こちらで防げる仕組みが無いため。続くようなら、本体の checkout の `node_modules/ffmpeg-static/ffmpeg.exe` を写す手を考える。
- 同じ日にもう一度（`.claude/worktrees/drawer-save-external-change`）: 今度は `Error: Request timed out after 30004ms`。流し直す代わりに、写す手で戻した。手順は、`npm ci --ignore-scripts` → 本体の checkout の `node_modules/ffmpeg-static/` から `ffmpeg.exe`・`ffmpeg.exe.LICENSE`・`ffmpeg.exe.README` を写す（版が同じ 5.2.0 であることを確かめる。install.js はファイルがあれば取得を飛ばす）→ `npm rebuild` → `npm run postinstall` → `node node_modules/electron/install.js`（`npm rebuild` は Electron の本体を入れなかった。`%LOCALAPPDATA%\electron\Cache` から入る）。

## 2026-11-08 `npm run ci` の全体実行で agent-interactive-launch の後片付けが EBUSY で落ちた

- しようとしたこと: ドロワー保存の修正（#703 手順0）の後、PowerShell から `npm run ci` を流す。
- 起きたこと: 2,222 件中 1 件だけ、`tests/agent-interactive-launch.test.mjs` の「Windows実プロセスへ日本語・引用符・改行を含むargvをそのまま渡す」が `EBUSY: resource busy or locked, rmdir 'C:\Users\ootan\AppData\Local\Temp\Tasken 日本語 & 空白-5Q1CDh'` で落ちた。同じファイルだけを流すと 6 件とも通った。
- 原因: 不明。テストはその場で csc.exe で作った exe を動かし、1.1 秒待ってから一時フォルダを消す。全体実行で重いときに、作ったばかりの exe をまだ誰か（Defender などの推測）が掴んでいたと見ている。
- 直し方: 単独で流し直して通ることを確かめた。修正の範囲外なのでテストは変えていない。
- 再発防止: 記録だけ。もう一度起きたら、後片付けの `rm` に `maxRetries`・`retryDelay` を付ける。
- 追記（2026-11-14）: #735 の確かめの `npm run ci`（CPU 97%）でまた同じ EBUSY が出た。試験が作った exe はこの一時フォルダーを作業場所にして 1 秒寝るので、重い時は固定の 1.1 秒では終わり切らない。後片付けの `rm` に `maxRetries: 10, retryDelay: 100` を付け、放されるまでやり直す形にした。
- 追記（同じ日、v0.1.89 の `npm run ci`、CPU 100%）: 同じ試験が今度は `ENOENT: received.txt` で落ちた。起動の台本は子が 0.5 秒生きていれば返る作り（対話の CLI は開いたまま）で、試験はその直後に子の書く結果を読んでいた。重い時は子がまだ書いていない。全部の行が書かれるまで（最大 15 秒）待ってから読む形にした。

## 2026-11-07 better-sqlite3 に全体の型宣言を足したら、src/main/index.ts の型検査が落ちた

- しようとしたこと: headless の replica-check（`src/main/headless/replicaCheck.ts`）で better-sqlite3 を TypeScript から直に使うため、`src/main/types/better-sqlite3.d.ts` に `declare module "better-sqlite3"` を足した。
- 起きたこと: `npm run typecheck` が `src/main/index.ts(2711,5): error TS2322: Type 'WorkspaceDatabase' is not assignable to type 'DesktopPersistence'`（`listMobileDevices()` の戻りの型が合わない）で落ちた。宣言を外すと消えた。
- 原因: `tsconfig.node.json` は `allowJs` で、`workspaceRepository.mjs` の型を中身から推論する。better-sqlite3 に型が無いあいだは `prepare().all()` が `any` で、宣言を足すと `unknown[]` になり、推論された戻りの型が変わった。
- 直し方: 全体の宣言はやめ、replica-check の import の行だけ `@ts-expect-error` にして、使う範囲の型をその場で付けた（理由は import の横のコメント）。
- 再発防止: import の横のコメントに書いた。型検査がすぐ見つけるので仕組みは足していない。

## 2026-11-07 性能の計測で、TASKEN_PERF_DIAGNOSTICS が全体読み込みの数字を膨らませた

- しようとしたこと: 実データの写しで Desktop を起動し、`TASKEN_PERF_DIAGNOSTICS=1` の main.log から Main の停止と workspace:load の時間を拾う。
- 起きたこと: 全体再読込が約1.9〜2.5秒と出た。CPU profile を見ると、そのうち約0.35秒は診断自身が workspace:load の結果（約147MB）を毎回 JSON.stringify して大きさを数える処理（measureMainPerformance）だった。
- 原因: 診断が測る対象の結果を丸ごと文字列にする。結果が大きいほど、診断がその分だけ遅くする。
- 直し方: `scripts/perf-desktop-bench.mjs` は診断を使わず、起動直後に Main へ 50ms 間隔のタイマーを入れて停止を集める形にした。
- 再発防止: 計測スクリプトの冒頭のコメントに理由を書いた。

## 2026-11-07 Git Bash から `npm run ci` を流すと、CI ランナーのテストが2件落ちた

- しようとしたこと: Claude Code の Bash ツール（Git Bash）から `npm run ci` を流す。
- 起きたこと: `tests/ci-runner.test.mjs` の「CI runs the full suite once ... (win32/PATH npm)」と「CI propagates each gate failure ... (win32/PATH npm)」が、`command: 'C:\WINDOWS\system32\cmd.exe'` と `'fixture-cmd.exe'` の違いで落ちた。PowerShell から流すと通った。
- 原因: Git Bash の環境では `COMSPEC`（大文字）で渡る。テストは `{ ...process.env, ComSpec: "fixture-cmd.exe" }` で差し替えるが、Windows の子プロセスでは大文字小文字違いの同名が並び、元の `COMSPEC` が勝つ。
- 直し方: 手元の品質ゲートは PowerShell から流した（2,213件中 fail 0）。
- 再発防止: 記録だけ。テストを直すなら、差し替える前に `COMSPEC` と `ComSpec` の両方を env から消す。
- 追記（2026-11-09）: v0.1.85 のリリース作業で同じ2件にまた当たったため、テストを直した。子の env を作る前に、大文字小文字を問わず `comspec` のキーを全部除いてから `ComSpec` を入れる。Git Bash から流しても通る。

## 2026-11-12 足した androidTest を「CI で走る」と思い込み、2 件が準備の段階で落ちるまま PR を出した

- しようとしたこと: #688 で Android の接続先の乗り換えの守りを足し、androidTest（`MobileOutboxDatabaseTest`・`MobileNodeSwitchPairingTest`）を書いた。実装役は手元でコンパイルだけを確かめ、実行は CI の android-quality に任せるとして PR #722 を出した。CI は緑だった。
- 起きたこと: 試験用のエミュレータ（Pixel_8）で `connectedDebugAndroidTest` を走らせると、足した 2 件が `UNIQUE constraint failed: outbox_command.commandId` で落ちた。
- 原因: android-quality は `compileDebugAndroidTestKotlin` で androidTest をコンパイルするだけで、実行していない。試験の側は、`insertOutbox`（上書きしない insert）で既存の行を書き換えようとしていた。
- 直し方: 試験で、消してから入れ直す `replaceOutbox` を使うようにした。エミュレータで 62 件通った。
- 再発防止: android-quality.yml の Gradle の呼び出しの横に、androidTest は走らせないことと手元で走らせる手順を書いた。CI でエミュレータを動かすのは時間がかかるので、まだ入れていない。

## 2026-11-12 NASのMobile Gatewayの写真の試験が、全体実行の一回目だけ validation_failed で落ちた

- しようとしたこと: #688 段階3で `tests/headless-mobile-gateway.test.mjs` を足し、`npm run ci` を流す。
- 起きたこと: 一回目の全体実行で「写真つきのCapture」の CreateCapture が 400 validation_failed（2,314件中1件）。単独で4回、他の重い試験と並べて1回流すと通り、二回目の全体実行も全件通った。
- 原因: 試験の書き方。CreateCapture は `capture.capturedAt` と `issuedAt` が同じ時刻でなければ 400 になる（schema.ts）が、試験は `capturedAt` を `new Date()` で、`command()` が `issuedAt` を別の `new Date()` で作っていた。1ms ずれると 400 validation_failed。写真の保存やI/Oの失敗ではなかった。「壊れた写真」の確認も、1件目の `capturedAt` を使い回して、寸法の検査ではなく時刻の不一致で 400 になっていた。
- 直し方: `command()` が `issuedAt` を受け取れるようにし、Capture の試験は同じ時刻を渡す。壊れた写真も同じ時刻にそろえ、寸法の検査で断られファイルが残らないことを確かめる。
- 再発防止: `command()` の上のコメントに制約を書いた。「不明」「負荷の推測」で済ませず、validation_failed は本文のどの検査かを先に疑う。
- 同じ作業で、新しい試験が WorkspaceDatabase を使い architecture-audit が落ちた（`compatibility.consumer_added`。baseline の consumers に足して直した）。また `prettier --write` を ディレクトリに掛けると CRLF の作業ツリーで無関係なファイルが変わるので、ファイルを名指しして掛ける。

## 2026-11-12 GitHub の Windows の CI で、パッケージ版の起動確認がアクセス違反で一度落ちた

- しようとしたこと: #728（Muse の道具と、NAS の作成で受ける欄）の PR の CI。
- 起きたこと: 試験は全部通り、最後の「Packaged Desktop Proposal verification」が `exit 3221225477`（0xC0000005、アクセス違反）で落ちた。落ちた所だけ流し直すと通った。
- 原因: 不明。変更は Python の道具と Core の作成の欄だけで、パッケージ版の起動には関わらない。Electron の起動時の不安定と見ている。
- 直し方: 流し直した。
- 再発防止: 記録だけ。もう一度起きたら、起動確認の側で落ちた時のログ（Electron の crash dump）を残すようにする。

## 2026-11-12 Android の試験で、権限の取り消しがプロセスごと落とし、実画面の撮影物が消えた

- しようとしたこと: #727 の場所のリマインダーの androidTest で、通知の権限が無い状態を `uiAutomation.revokeRuntimePermission(POST_NOTIFICATIONS)` で作る。画面の確認用の撮影物を `connectedDebugAndroidTest` の中で撮って取り出す。
- 起きたこと: 権限を取り消すとアプリのプロセスが終了し、`Instrumentation run failed due to Process crashed` で以降の試験が走らない。撮影物は、走り終わるとアプリごとアンインストールされ、`getExternalFilesDir` ごと消えて `adb pull` できない。位置の許可の画面が前に出ると、操作する試験が「No compose hierarchies found」で落ちる。
- 原因: Android は実行時の権限を取り消すとそのアプリのプロセスを殺す。Gradle の connected 系は終了時に両 APK を消す。
- 直し方: 権限が無い状態は関数の引数（`canPost`・`readinessOverride`）で作り、許可の画面が出ないよう操作する試験では先に許可しておく。撮影物は `assembleDebug*` の APK を `adb install` し、`am instrument -e class ...#screenshots` で走らせて取り出す。画面の形は `wm size` / `wm density` / `cmd uimode night` / `font_scale` をエミュレータ側で変えて撮る。
- 再発防止: 試験のコメントに書いた。`ANDROID_SERIAL=emulator-5554` を付けないと、無線 adb でつながった本人の実機にも connected 系が入るので、必ず付ける。

## 2026-11-12 Play Services を足したら、リリースのビルドだけが lint で落ちた（PR の CI の署名の確認で発覚）

- しようとしたこと: #727 で `play-services-location` を足し、`testDebugUnitTest`・`compileDebugAndroidTestKotlin`・`assembleDebug` を手元で通して PR（#730）を出した。
- 起きたこと: CI の `verify-release-signing` の「署名なしのリリースは止まる」確認が落ちた。`assembleRelease` は止まったが、理由が署名ではなく `lintVitalRelease` の `InvalidFragmentVersionForActivityResult`（`WidgetVoiceCaptureActivity.kt:29`、既存のコード）だった。
- 原因: Play Services が `androidx.fragment` 1.1.0 を連れてきて、`registerForActivityResult` が要求する 1.3.0 を下回った。リリースの lint は debug のビルドでは走らない。
- 直し方: `androidx.fragment:fragment` の新しい版を明示した。
- 再発防止: 依存を足したときは、手元でも `./gradlew assembleRelease` を流し、「Release signing is not configured」で止まる所まで進むことを確かめる（lint と R8 を通ったことになる）。CI の `verify-release-signing` が同じことを確かめている。

## 2026-11-22 smoke:desktop:focused が stage `core-start` のまま 15 分の上限で落ちる（main でも同じ）

- しようとしたこと: #776（アマガエル）の枝で `npm run ci` の残りの段として `smoke:desktop:focused` を流す。
- 起きたこと: 4 回とも `Electron smoke exceeded the overall limit of 900000 ms`、result.json の stage は `core-start`。userData の `tasken-core.json`（origin と token）は書かれていて、main.log の最後は `ai-direct-write enabled once on upgrade (#755 bundle 10a)`。同じ時間帯に別の worktree（785-schedule-time・809-tasken-root）の smoke も同じ所で止まっていた。
- 原因: 不明。origin/main（7b15adce）を同じ worktree で build して流しても同じ所で止まったので、#776 の変更ではない。Core の起動後、smoke が次の段へ進む合図を受け取れていないように見える。
- 直し方: まだ無い。#776 は、main でも同じく落ちることを確かめた上で、ほかの段（rebuild・lint・typecheck・試験・audit・build・ほかの smoke）を通して入れた。
- 再発防止: 記録だけ。次に smoke に触る時に、core-start の段で何を待っているかをログに出すようにすると切り分けやすい。
