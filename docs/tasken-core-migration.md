# Tasken Core migration

Issue #412 / #413で、Desktop・MCP・Mobileが同じapplication serviceを使うための実行境界を固定する。

## 現在の境界

Desktop Mainが`WorkspaceDatabase`を生成して`TaskenDesktopComposition`へ注入する。compositionは`ApplicationCommandService`、`TaskenCoreRuntime`、単一の`TaskCapabilityService`を所有し、Desktop IPC、Core HTTP、Mobile adapterへ同じinstanceを渡す。Core hostは`127.0.0.1`のephemeral portだけで待ち受け、userData配下のowner-only discovery documentにAPI version、named capabilities、origin、256-bit tokenを原子的に公開する。

Windowsでdiscoveryのrenameが`EPERM`になった場合だけ、50ms間隔で最大3回試行する。既存discoveryを先に削除せず、回復しない場合は元のエラーで起動を失敗させ、待ち受けserverを閉じる。`node --test tests/tasken-core-discovery.test.mjs`で一過性エラーからの回復、恒久失敗時の既存ファイル保全と一時ファイル・serverの後始末を検証する。

stdio MCP bridgeはplain system Nodeで動作し、SQLite、Electron、native addon、filesystem inboxを読み書きしない。read 30 toolsとProposal 16 toolsはすべて認証済みCore clientを通る。

```text
MCP client
  -> plain Node stdio bridge
  -> discovery validation + bearer auth
  -> Tasken Core loopback host
  -> query / proposal command service
  -> injected WorkspaceDatabase repository
```

Core unavailable、API version mismatch、named capability不足、auth failure、invalid responseではfail closedとする。DB direct read、legacy context、filesystem queueへ戻らない。

## Canonical Task composition (#412)

`TaskenDesktopComposition`をDesktop lifecycleとTasken Coreのcomposition rootとする。Taskのread/write経路は次の単一serviceへ収束する。

```text
Desktop IPC ─┐
Core HTTP ───┼─> TaskCapabilityService -> ApplicationCommandService / WorkspaceDatabase
Mobile ──────┘
```

Core discoveryとlive statusは`task.query`、`task.command` capabilityを公開する。Desktop IPCはin-process、Mobile adapterはCoreの外向きadapter、Core HTTPはloopback transportだが、query semantics、expected version、idempotency、Activity/Relation副作用は同じserviceで処理する。

MCP stdio bridgeはCore HTTPを利用するが、正式Taskを直接更新する`task.command`は公開しない。MCPのwrite権限は引き続きProposal作成だけに限定し、利用者のPreview/採用を迂回させない。

## 非交渉の互換条件

1. DB schema、data path、migration、backup形式を変えない。
2. Electron Mainの`WorkspaceDatabase`を唯一のconnection、migration、write ownerとする。
3. MCP tool名、public input/output、limit、並び順、`include_archived`、typed errorを維持する。
4. local path、資格情報を返さない。
5. write toolは`ai_proposal`だけを作り、正式データは利用者のPreview/採用後に既存Application Commandへ到達させる。
6. idempotencyはcaller/source identityとpayloadへ結び、process restart後も同じkeyの重複作成を防ぐ。

## MCP inventory（2026-09 slimming: MCP 21 tools、以後の追加を含め24 tools。Coreのquery/commandは全種別を温存）

### Read 14 / MCP

- Work selection: `search_items`, `list_open_items`（AI Readyの`list_agent_ready_tasks`・`get_task_assignment`は #755 束10a で外した）
- Task detail: `get_task_context`, `get_note`
- Note: `search_notes`
- Repository: `resolve_repository_context`, `get_repository_context`
- Agent session: `get_agent_session_context`
- Theme: `get_theme_context`
- Roadmap: `get_roadmap`
- Feed: `get_feed_context`
- Proposal: `get_proposal_status`, `list_proposals`
- Connection: `get_capabilities`
- Cross-cutting: `get_activity`

`search_items`・`list_open_items`の`id`は他のtoolへそのまま渡せる正本IDで、移行元の旧Item IDは`legacy_item_id`へ分ける。Taskには`canonical_locator`（`tasken://task/...`）を添え、削除済みの結果は`lifecycle: "archived"`で示す。Noteは`search_items`の対象外で、`search_notes`（Coreの`get_recent_notes`に`query`を足したもの）で探す。

`get_task_context`は、Taskの状態から導出した`agent_state`（`lifecycle`・`ai_ready`・`runnable`・`not_runnable_reasons`）を添える。`work_state`は委任の段階だけを表し削除・完了を含まない。AI Readyの開始を外した後も、前の版で委任したTaskを読むために残している（外すのは束10b）。

写真の要約・manifestはCoreのTask Contextが返すが、MCPのPhoto tool（`get_capture_image` / `get_task_image`）は slimmingで廃止した。MCP経由の画像取得は行わない。

`get_feed_context`はFeedの読み出しである。利用者が「AIに聞く」で残した未回答の質問（元の投稿の抜粋と参照IDつき）と、直近の投稿、明示的な反応（ブックマーク・おもしろい・既知だった）だけを返し、正式データを変更しない。Task・Themeの詳細は既存の読み出しtoolで取得する。

`get_proposal_status`は受領IDからProposalの現在地を返す読み出しである。`pending`（人が未判断）かどうかと、採用で生まれたEntityを返すため、AIは同じ内容を再送せずに結果を確認できる。未採用・却下のProposalにはEntityを返さず、既知でない状態は`null`のまま返して確定状態を偽らない。応答は接続中のnodeが持つ正本だけを表し、別端末への配送とそちらでの採否は確認しない。

`list_proposals`は接続中のnodeが受け取ったProposalを新しい順に返す。`source_session`・`source_app`・`caller`・`status`で絞り込め、受領IDを失ったAIが自分のProposalを探し直せる。返すのは識別と状態（Task作業報告は対象`task_id`）だけで、payload本文は返さない。詳細は受領IDで`get_proposal_status`を読む。

Proposal・読み物の書き込みtoolは`dry_run: true`を受け付ける。Coreは本送信と同じ検証（schema・配備の許可範囲・idempotencyの衝突・画像のprepare）を行い、保存・画像のstage・Feedへの表示をせずに`status: "validated"`と、本送信の見積もり`would_status`（`queued`/`duplicate`）、正本との照合`checks`（Taskの`expected_version`、Note編集の`base_version`）を返す。版の不一致は採用時に検査されるため、本送信は拒否せず`checks`で知らせるだけとし、非公開Entityの版番号は文言に含めない。

MCP bridgeは、`error`オブジェクトを持つ応答（見つからない等）にも例外による失敗と同じく`isError: true`を付ける。

`get_capabilities`は接続中のCoreの書き込み範囲（`write_profile`）、受け付ける書き込みの種類（`writes`）、toolごとの可否と機械可読な理由（`missing_capability:create_ai_item`・`bridge_read_only`・`disabled_in_settings`）を返す。判定の正本は`src/main/mcp/toolAvailability.mjs`の要件表で、`proposals`配備の種類は`PROPOSALS_PROFILE_CONTENT_KINDS`（task契約）をCoreの拒否と共有する。MCP bridgeは起動時にCoreのcapabilityを一度読み、使えない書き込みtoolを一覧から外す。起動時にCoreへ接続できなかった場合は全toolを登録し（`bridge.filtered_at_startup: false`）、Core側の拒否が最終の境界になる。

### Proposal 5 / MCP

- Task work: `report_work`（status=progress/done/blocked）。旧名の`append_work_receipt`, `report_task_done`, `report_task_blocked`は外した（#755）。開始の`start_task_work`は #755 束10a で外した。
- Content: `propose_note`, `propose_note_edit`
- Reading: `propose_feed_post`, `answer_feed_question`

Task work proposalはexpected versionとagent identityを必須にする。public compatibility上caller/idempotencyが省略可能なcontent系toolはMCP境界で安全なdefault/UUIDを補い、Core command自体はstrictに要求する。Note/Artifact bodyは実UTF-8 byte数で64 KiBを上限とし、path、credential URL、scriptable SVG、filename/media mismatchを拒否する。

`propose_feed_post`は読み物の投稿（`payload_type: "feed_posts"`）を作る。投稿は採用を待たずにFeedで読め、要対応の判断としては数えない（`docs/feed-surface.md`）。短い本文は段落の配列とし、詳しい説明がある場合だけ`note_id`または`article`で記事を添える。`article`はNote草稿として保存され、利用者が「Noteに保存」を選んだときに既存の`ApplyAiProposal`経由で正式Noteになる。

`answer_feed_question`は`get_feed_context`が返した質問への返答（`payload_type: "feed_replies"`）を作る。返答は元の投稿のスレッドへ並び、質問は回答済みとして既定の読み出しから外れる。返答も正式データを変更せず、要対応の判断には数えない。

## Native runtime cleanup (#413)

次を撤去した。

- Electron-as-Node launcherとruntime/ABI guard
- MCP bridgeの`better-sqlite3` resolution
- `ReadOnlyTaskenContext` production implementation
- filesystem Proposal inbox writer/import service
- Desktop Context Previewのin-memory legacy context
- SettingsのInbox path/開く導線

`doctor:mcp`はCore discovery、auth、health、API version、discovery/live capability一致、MCP必須capabilityを診断する。token、origin、discovery pathはreportへ出さない。

`better-sqlite3`、`rebuild:electron`、`scripts/run-electron-node.mjs`はDesktop repositoryとDesktop test runtimeが使うため残す。MCP package graphには含めない。

## 実証gate

- typecheck、full Electron tests、build、build:mcp、architecture/consistency/script audits
- production Runtime parity: Desktop service、Core HTTP、Mobile adapterが同じTaskを作成・更新・再読込し、同一idempotency keyのretryでeventを増やさない
- contract hardening: unknown request field、unknown response field、Core停止後のqueryをfail closedにする
- plain Node source MCP: Core停止時のstructured fail-closed、native import sentinel
- built `mcp-dist/server.mjs`: native/Electron/inbox symbol sentinel
- Windows packaged Desktop: Desktop Core起動後、system Nodeでbundled MCPへ接続し、43 tools、read、Proposal commandを確認
- actual MCP client config: Settingsからコピーした`node <resources>/mcp/server.mjs`で接続
- architecture audit: `main.composition`をenforced moduleにし、`src/main/index.ts`の#412 suppressionを撤去する。監査結果は65 findings / 3 new candidates / 0 blocking

package/buildだけではWindows packaged E2Eやactual client接続の代わりにならない。未実施の境界はIssueに明記する。

## Mobile境界

Mobile GatewayはCoreの外向きadapterだが、local MCPのdiscovery tokenやloopback exposure policyを流用しない。Gatewayのendpointと要求・応答の契約は`src/shared/contracts/mobile/protocol.mjs`を正本とし、振る舞いは`tests/mobile-gateway-phase4a.test.mjs`が固定する。

## Headless Core (#588 Phase 1)

Electron・renderer・Windows UIを必須とせずCoreを起動するcomposition rootを`src/main/headless/`へ追加した。既存MCP bridgeはdiscovery経由でそのまま接続する。起動・停止・health・含まない境界・Synology運用の前提は[headless-core.md](headless-core.md)を正本とする。

## 本人用の直接新規作成（明示的な追加権限）

create_task / create_note は create_ai_item capabilityのある接続だけに公開する。旧Proposalツールの採否・pendingは維持する。入力と安全境界は [AI item creation](ai-item-creation.md) を参照。

`create_document`（#789）は create_ai_document capabilityのある接続だけに公開する。Task 配下の Document（HTML文書）を、Note と同列のネイティブなコンテンツとして直接作る（提案→採用なし、AI 作成の印つき）。本体は管理ファイルに置き、Entity はメタデータと出所を持つ。同期差分の形は contracts/sync/ai-item-packets.json の Document の印を参照。

`apply_roadmap_bundle`（#883）は apply_roadmap_bundle capability のある接続だけに公開する。工程表のフェーズ（`period`）・マイルストーン（`milestone`）・関連 `task`・`schedule`・`task_dependency` を 1 トランザクションで一括投入し、`ai_creation` と未確認状態（`ai_seen_at: null`）を付けて `undo_change` によるバッチ取消に対応する。

`change_task` / `undo_change` は task.ai_change capability のある接続（Desktop と、明示した私用の NAS）に、`decide_proposal` / `edit_note` は ai_direct_write capability のある接続（Desktop だけ）に公開する。Desktop では本人が設定で直接の書き込みを許したときだけ使える。入力・根拠・取り消しの契約は engineering-contracts の AI 連携の節を参照。
