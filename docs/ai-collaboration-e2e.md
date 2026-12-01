# AI collaboration E2E contract

AI が Tasken と往復する道は、読み取り（`get_task_context` など）、既定の直接書き込み＋AI印（`create_task`・`create_note`・`create_document`・`change_task`・`edit_note`・`undo_change`、`#882`）、AI の作業の記録（`report_work`）、および opt-in（`proposals_write`）の案（`propose_note` / `propose_note_edit`）と即時表示の Feed 投稿（`propose_feed_post` / `answer_feed_question`）の 4 つ。AI へ委任して開始・報告・受け入れ・差し戻しをする流れ（Issue #364 の Fixed sequence と `tests/ai-collaboration-e2e.test.mjs`）は #755 束10a・10b で外した。前の版で届いて採用待ちのまま残った作業報告の案（`payload_type = task_work`）は、Feed や `decide_proposal` でほかの案と同じく採るか見送るかを決める。採っても見送っても Task・Work Receipt・work_state は変わらない（`ApplyTaskWorkProposal`。試験は `tests/task-work-receipts.test.mjs`・`tests/ai-proposal-decision.test.mjs`）。前の版の Work Receipt は Task の作業履歴として読める。

## AI の作業（report_work）

`tasken.report_work` を呼ぶと、Core の `/v1/commands/record-agent-work` が AI の作業を 1 件（種類 `agent_work_record`）だけ書く。`task_id` を付けると、その Task を `task_ids` に結び付けた同じ記録になる（作業報告の案は作らない。実 stdio MCP と Core を通す試験は `tests/mcp-task-context.test.mjs` の「report_work with task_id writes one AI work record」）。案を通さず、Task・Note・Theme は変えず、来歴を作らず、同期の差分は 1 つ。書き手は Core が固定する（HTTP は認証した client 名）。同じ `idempotency_key` と、同じ client・`source_session` でもう記録した時間までの作業は、既にある 1 件を `duplicate` で返す。本人は消せて戻せ、AI は自分が書いた記録だけを `tasken.undo_change` に記録の ID を渡して取り消せる。Desktop の stdio と NAS の HTTP で同じに動くことと、2 台の同期・空の差分（`retired`）の受け方は `tests/agent-work-record.test.mjs` が確かめる。

AI が書かなかった会話は、本人が保存先を登録していれば、Desktop が静かになった後（最後の動きから 60 分）にログから 1 件として拾う（`basis = log_pickup`）。AI がもう書いた会話は拾わない。会話の ID が合えば確実。ID を書かなかった記録は、同じ AI・同じリポジトリで、終わりどうしが 10 分以内の時だけ同じ作業と見る。なので `source_session` には、分かる時だけ client の会話の ID を（分からなければ書かない。当て推量の値を書くと、ログの会話と結べず 2 件になる）、`cwd` には作業場所を渡す（Claude Code は shell の環境変数 `CLAUDE_CODE_SESSION_ID`。手引き `tasken://guide/work_report`）。決まりは [engineering-contracts](engineering-contracts.md) の「AI のログからの拾い上げ」、試験は同じ `tests/agent-work-record.test.mjs` と `tests/agent-log-sync.test.mjs`。

## Validation

```powershell
rtk node scripts/run-electron-node.mjs --test tests/mcp-task-context.test.mjs tests/agent-work-record.test.mjs
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
npm.cmd run audit:consistency
git diff --check
```

この検証はMCP client SDKから実stdio bridgeとCoreへ接続する。Claude Code／Codex本体のログイン・設定読込・モデル判断、Electron画面での人の操作を検証したものではない。
