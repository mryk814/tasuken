import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTaskenMcpServer } from "../src/main/mcp/server.mjs";
import { TASKEN_MCP_REQUIRED_CORE_CAPABILITIES } from "../src/main/mcp/taskenCoreClient.mjs";
import { TASKEN_CORE_WRITE_CAPABILITIES } from "../src/shared/contracts/core/public.mjs";

const capabilities = [
  ...new Set([...TASKEN_MCP_REQUIRED_CORE_CAPABILITIES, ...TASKEN_CORE_WRITE_CAPABILITIES]),
];
const coreNames = [
  "search_items",
  "list_open_items",
  "get_roadmap",
  "get_task_context",
  "get_note",
  "search_notes",
  "get_activity",
].map((name) => `tasken.${name}`);

async function connect(t, options = {}) {
  const server = createTaskenMcpServer({
    env: {},
    coreClient: { status: async () => ({ capabilities }) },
    ...options,
  });
  const client = new Client({ name: "lightweight-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  return client;
}

// 書き込みは #703 で change_task・undo_change・decide_proposal・edit_note の4つ増えた（Desktopの直接の
// 書き込み）。本人が設定で無効にしていても一覧には出す（接続し直さずに使えるように）ので、その分だけ予算を広げた。
// 旧名3道具を外した（#755）ので、legacy の組は空。名前は受けるが、一覧は all と同じ。
// AI Readyの一覧・割り当て（読み取り2つ）と開始（書き込み1つ）を外した（#755 束10a）。read 16→14、all 28→25。
// 期限の時刻と知らせ（#785）の 2 欄が create_task・change_task の日程に載り、型だけで約 500 字増えた
// （説明は最短に詰めた後）。その分だけ all を 36000→36500 にした。
// Note提案（propose_note・propose_note_edit）はopt-inのproposals_writeへ移した（#882）。all 26→24。
// 工程表の読み取り（get_roadmap）と一括投入（apply_roadmap_bundle）を足した（#883）。core 6→7、read 14→15、all 24→26。
test("discovery budgets: default read=15, write=26, core=7; proposals_write opts in to 28; legacy adds nothing", async (t) => {
  for (const [label, options, count, budget] of [
    ["read-only", { readOnly: true }, 15, 12000],
    ["all", { readOnly: false }, 26, 40500],
    ["proposals_write", { readOnly: false, toolsets: ["all", "proposals_write"] }, 28, 42000],
    ["core", { readOnly: true, env: { TASKEN_MCP_TOOLSETS: "core" } }, 7, 7000],
    ["legacy", { readOnly: false, toolsets: ["all", "legacy"] }, 26, 40500],
  ]) {
    const client = await connect(t, options);
    const { tools } = await client.listTools();
    const chars = JSON.stringify(tools).length;
    t.diagnostic(
      `${label}: tools=${tools.length}, tools JSON=${chars}, instructions=${client.getInstructions().length}`,
    );
    assert.equal(tools.length, count);
    assert.ok(chars <= budget, `${label}: ${chars} > ${budget}`);
    assert.ok(client.getInstructions().length <= 800);
    for (const tool of tools)
      assert.ok(tool.description.length <= 200, `${tool.name}: ${tool.description.length}`);
    if (label === "core")
      assert.deepEqual(tools.map(({ name }) => name).sort(), coreNames.toSorted());
  }
});

test("toolsets filter without capabilities, report reasons and never override read-only", async (t) => {
  const client = await connect(t, {
    readOnly: true,
    toolsets: ["core", "meta", "write", "legacy"],
  });
  assert.equal((await client.listTools()).tools.length, 8);
  const result = await client.callTool({ name: "tasken.get_capabilities", arguments: {} });
  const excluded = result.structuredContent.tools.find(
    ({ name }) => name === "tasken.get_repository_context",
  );
  assert.equal(excluded.reason, "toolset_not_enabled");
  assert.equal(excluded.listed, false);
  const writer = result.structuredContent.tools.find(({ name }) => name === "tasken.report_work");
  assert.equal(writer.reason, "bridge_read_only");
  assert.equal(writer.listed, false);
  assert.equal(
    (await client.callTool({ name: "tasken.get_repository_context", arguments: {} })).isError,
    true,
  );
  const core = await connect(t, { readOnly: false, toolsets: "core" });
  assert.equal((await core.listTools()).tools.length, 7);
  const capped = await connect(t, { capabilities: [], readOnly: false, toolsets: "all" });
  assert.equal((await capped.listTools()).tools.length, 15);
  const meta = await connect(t, { readOnly: false, toolsets: "core,meta" });
  assert.equal(
    (await meta.callTool({ name: "tasken.get_capabilities", arguments: {} })).structuredContent
      .writes.agent_work_record,
    false,
  );
});

test("toolset parsing rejects invalid input instead of silently publishing all tools", async (t) => {
  const client = await connect(t, { toolsets: "core, meta,core" });
  assert.deepEqual(
    (await client.callTool({ name: "tasken.get_capabilities", arguments: {} })).structuredContent
      .bridge.toolsets,
    ["core", "meta"],
  );
  for (const value of ["", "unknown", [], ["core", "nope"], null, 1, ["core", 1]]) {
    assert.throws(
      () => createTaskenMcpServer({ env: {}, toolsets: value }),
      /MCP_TOOLSETS_INVALID/,
    );
  }
});

// 旧名3道具と比べていた試験。旧名は外した（#755）。task_id を付けても、作業報告の案ではなく
// AI の作業の記録を書く（#755 束10b）。status の写し方と、task_id を task_ids に足すことを見る。
test("report_work maps each status to the record status and links task_id as one of task_ids", async (t) => {
  const requests = [];
  const client = await connect(t, {
    readOnly: false,
    toolsets: "all,legacy",
    coreClient: {
      recordAgentWork: async (args) => {
        requests.push(args);
        return { status: "validated" };
      },
    },
  });
  for (const retired of ["append_work_receipt", "report_task_done", "report_task_blocked"])
    assert.equal(
      (await client.listTools()).tools.some(({ name }) => name === `tasken.${retired}`),
      false,
    );
  const taskId = randomUUID();
  const otherTaskId = randomUUID();
  for (const [status, recorded] of [
    ["progress", "partial"],
    ["done", "done"],
    ["blocked", "blocked"],
  ]) {
    const args = {
      task_id: taskId,
      task_ids: [otherTaskId, taskId],
      idempotency_key: `same-${status}`,
      caller: "test",
      client_kind: "codex",
      dry_run: true,
      ...(status === "blocked" ? { blocker: "Need input" } : { summary: "Verified" }),
    };
    assert.equal(
      (await client.callTool({ name: "tasken.report_work", arguments: { ...args, status } }))
        .isError,
      undefined,
    );
    const sent = requests.at(-1);
    assert.equal(sent.status, recorded);
    assert.equal(sent.summary, status === "blocked" ? "Need input" : "Verified");
    assert.deepEqual(sent.task_ids, [taskId, otherTaskId]);
    assert.equal("task_id" in sent, false);
    assert.equal("action" in sent, false);
  }
});

test("compact schemas retain meaning while SDK validation still returns field paths and messages", async (t) => {
  let writes = 0;
  const client = await connect(t, {
    readOnly: false,
    coreClient: {
      recordAgentWork: async () => {
        writes++;
        return {};
      },
    },
  });
  const { tools } = await client.listTools();
  const report = tools.find(({ name }) => name === "tasken.report_work");
  assert.deepEqual(report.inputSchema.properties.status.enum, ["progress", "done", "blocked"]);
  // 前の版の作業報告の案の欄（委任の作業単位・Taskの版）は、もう受けない。executor_label は client_label へ写すので残る。
  for (const retired of ["work_attempt_id", "expected_version", "executor_kind"])
    assert.equal(report.inputSchema.properties[retired], undefined, retired);
  assert.ok(report.inputSchema.required.includes("status"));
  const base = {
    status: "done",
    task_id: randomUUID(),
    idempotency_key: "key",
    caller: "test",
    client_kind: "codex",
    summary: "ok",
  };
  for (const [patch, field] of [
    [{ idempotency_key: "x".repeat(201) }, "idempotency_key"],
    [{ summary: undefined }, "summary"],
    [{ summary: "x".repeat(401) }, "summary"],
    [{ client_kind: undefined }, "client_kind"],
    [{ status: "blocked", summary: undefined }, "summary"],
    [{ status: "invalid" }, "status"],
  ]) {
    const result = await client.callTool({
      name: "tasken.report_work",
      arguments: { ...base, ...patch },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, new RegExp(field));
    assert.match(result.content[0].text, /Input validation error/);
  }
  assert.equal(writes, 0);
  const feed = tools.find(({ name }) => name === "tasken.propose_feed_post");
  assert.equal(feed.inputSchema.properties.media.anyOf[0].properties.kind.const, "artifact");
  assert.equal(feed.inputSchema.properties.media.anyOf[0].additionalProperties, undefined);
});

test("detailed guides remain available without adding discovery tools, including in core-only mode", async (t) => {
  const client = await connect(t, { readOnly: true, toolsets: "core" });
  const { resources } = await client.listResources();
  for (const topic of ["feed_post", "note_article", "work_report", "proposals"]) {
    const uri = `tasken://guide/${topic}`;
    assert.ok(resources.some((resource) => resource.uri === uri));
    const result = await client.readResource({ uri });
    assert.ok(result.contents[0].text.length > 200);
  }
});

test("source_status があるCoreに繋いだときだけ、tool結果へ呼び出しごとのsourceを添える", async (t) => {
  let calls = 0;
  const sources = [
    { node: "replica", state: "ok", as_of: "2026-11-01T00:00:00.000Z", desktop_seen_at: null },
    { node: "replica", state: "waiting_packet", as_of: null, desktop_seen_at: null },
  ];
  const coreClient = {
    status: async () => ({ capabilities: [...capabilities, "source_status"] }),
    searchItems: async () => ({ items: [] }),
    listOpenItems: async () => ({ error: { code: "NOT_FOUND", message: "none" } }),
    getSourceStatus: async () => ({ source: sources[calls++ % sources.length] }),
  };
  for (const readOnly of [true, false]) {
    calls = 0;
    const client = await connect(t, {
      readOnly,
      coreClient,
      capabilities: [...capabilities, "source_status"],
    });
    assert.match(client.getInstructions(), /`source`/u);
    assert.ok(client.getInstructions().length <= 800);
    const first = await client.callTool({ name: "tasken.search_items", arguments: {} });
    assert.deepEqual(first.structuredContent.source, sources[0]);
    // 呼び出しごとに引く。前の結果の値を持ち回らない。
    const second = await client.callTool({ name: "tasken.search_items", arguments: {} });
    assert.deepEqual(second.structuredContent.source, sources[1]);
    const failed = await client.callTool({ name: "tasken.list_open_items", arguments: {} });
    assert.equal(failed.isError, true);
    assert.ok(failed.structuredContent.error);
  }

  // source を取れなくても結果は失敗にせず、source を付けないだけにする。
  const broken = await connect(t, {
    coreClient: {
      ...coreClient,
      getSourceStatus: async () => {
        throw new Error("down");
      },
    },
    capabilities: [...capabilities, "source_status"],
  });
  const result = await broken.callTool({ name: "tasken.search_items", arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { items: [] });
});

test("source_status が無いCoreでは、tool結果とinstructionsは変わらない", async (t) => {
  const coreClient = {
    status: async () => ({ capabilities }),
    searchItems: async () => ({ items: [] }),
    getSourceStatus: async () => {
      throw new Error("呼ばれないはず");
    },
  };
  const client = await connect(t, { readOnly: true, coreClient, capabilities });
  assert.doesNotMatch(client.getInstructions(), /source/u);
  const result = await client.callTool({ name: "tasken.search_items", arguments: {} });
  assert.deepEqual(result.structuredContent, { items: [] });
  assert.equal(result.content[0].text, JSON.stringify({ items: [] }, null, 2));
});

test("source はデータを読む前に引く。読んでいる間に進んだ as_of を、古いデータに付けない", async (t) => {
  let asOf = "2026-11-01T00:00:00.000Z";
  const coreClient = {
    status: async () => ({ capabilities: [...capabilities, "source_status"] }),
    // 同期が、データを読んでいる最中に進む。
    searchItems: async () => {
      const result = { items: [] };
      asOf = "2026-11-01T00:10:00.000Z";
      return result;
    },
    getSourceStatus: async () => ({
      source: { node: "replica", state: "ok", as_of: asOf, desktop_seen_at: asOf },
    }),
  };
  const client = await connect(t, {
    readOnly: true,
    coreClient,
    capabilities: [...capabilities, "source_status"],
  });
  const result = await client.callTool({ name: "tasken.search_items", arguments: {} });
  assert.equal(result.structuredContent.source.as_of, "2026-11-01T00:00:00.000Z");
});
// 古い手順書のAIが前の版の欄の名前で作業報告を送っても、意味が同じ欄は記録に写す（#755 束10b）。
// 写す先の無い欄（executor_kind・expected_version・work_attempt_id）は Core へ送らない。
test("report_work maps earlier report field names onto the agent work record fields", async (t) => {
  const requests = [];
  const client = await connect(t, {
    readOnly: false,
    coreClient: {
      recordAgentWork: async (args) => {
        requests.push(args);
        return { status: "validated" };
      },
    },
  });
  const result = await client.callTool({
    name: "tasken.report_work",
    arguments: {
      status: "done",
      task_id: randomUUID(),
      idempotency_key: "legacy-fields",
      caller: "test",
      client_kind: "codex",
      summary: "Finished",
      dry_run: true,
      changed: ["src/new.ts"],
      changed_or_created_items: ["src/a.ts", "src/new.ts"],
      completed_items: ["docs/b.md"],
      retained_artifacts: ["out/report.html"],
      external_references: [{ display_label: "PR #1", url: "https://example.test/1" }],
      verification: ["npm test passed"],
      remaining_work: ["Write docs"],
      needed_input: ["Owner decides the name"],
      model: "gpt-x",
      executor_label: "Codex CLI",
      reported_at: "2026-11-29T10:00:00+09:00",
      executor_kind: "ai_agent",
      expected_version: 3,
      work_attempt_id: randomUUID(),
    },
  });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  const sent = requests.at(-1);
  assert.deepEqual(sent.changed, [
    "src/new.ts",
    "src/a.ts",
    "docs/b.md",
    "out/report.html",
    "PR #1",
  ]);
  assert.deepEqual(sent.verified, ["npm test passed"]);
  assert.deepEqual(sent.remaining, ["Write docs", "Owner decides the name"]);
  assert.equal(sent.model_label, "gpt-x");
  assert.equal(sent.client_label, "Codex CLI");
  assert.equal(sent.ended_at, "2026-11-29T01:00:00.000Z");
  for (const dropped of [
    "executor_kind",
    "expected_version",
    "work_attempt_id",
    "verification",
    "remaining_work",
    "model",
  ])
    assert.equal(dropped in sent, false, dropped);
});
