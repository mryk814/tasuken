import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { WorkspaceDatabase } from "../src/main/repositories/workspaceRepository.mjs";
import {
  TASKEN_VIEW_MAX_WAIT_MS,
  TaskenViewService,
  readTaskenViewIndexMarks,
  readTaskenViewLedger,
  taskenViewWatermarkAhead,
} from "../src/main/services/taskenView.mjs";
import { TASKEN_VIEW_LEDGER_FILE } from "../src/shared/taskenView.mjs";
import {
  formatTaskenViewWatermark,
  parseTaskenViewWatermark,
} from "../src/shared/taskenViewSnapshot.mjs";

// #851 [802U4]：書き手の役割と、作り直しの予定（デバウンス・粗い判定・フェイルセーフ・補い）。
const NOW = new Date("2026-11-20T09:00:00+09:00");

function seed(database) {
  database.save("theme", { id: "theme-aaa", name: "触媒の条件出し", code: "EXP-A" });
  database.save("task", {
    id: "task-a1",
    title: "温度条件",
    state: "todo",
    project_id: "theme-aaa",
  });
}

/** node:fs を包んで、書き込みと読み込みを数え、指定した失敗を起こす。 */
function countingFs({ fail } = {}) {
  const calls = { writes: [], reads: [] };
  const wrapper = {
    ...fs,
    readFileSync: (target, ...rest) => {
      const error = fail?.(String(target), "read");
      if (error) throw error;
      calls.reads.push(String(target));
      return fs.readFileSync(target, ...rest);
    },
    writeFileSync: (target, ...rest) => {
      calls.writes.push(String(target));
      return fs.writeFileSync(target, ...rest);
    },
  };
  return { wrapper, calls };
}

/** 偽の時計とタイマー（tests/tasken-view.test.mjs の「作るタイミング」と同じ形）。 */
function fakeClock() {
  const clock = { now: NOW.getTime() };
  const pending = new Map();
  let sequence = 0;
  const timers = {
    setTimeout: (fn, ms) => {
      const id = ++sequence;
      pending.set(id, { fn, at: clock.now + ms, interval: 0 });
      return id;
    },
    clearTimeout: (id) => pending.delete(id),
    setInterval: (fn, ms) => {
      const id = ++sequence;
      pending.set(id, { fn, at: clock.now + ms, interval: ms });
      return id;
    },
    clearInterval: (id) => pending.delete(id),
  };
  // 書き出しは Promise で進む（#850）。偽の時計を進めた後は、待ちの列が片付くのを待つ。
  const settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  /** ms だけ進める。途中で鳴るタイマーは順に鳴らし、鳴るたびに書き出しを待つ。 */
  const tick = async (ms) => {
    const target = clock.now + ms;
    for (;;) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, entry] of pending) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = pending.get(nextId);
      clock.now = entry.at;
      if (entry.interval) entry.at = clock.now + entry.interval;
      else pending.delete(nextId);
      entry.fn();
      await settle();
    }
    clock.now = target;
    await settle();
  };
  return { clock, timers, tick, settle, pending };
}

const openDatabases = new WeakMap();

function makeDatabase(t, base, name) {
  const database = new WorkspaceDatabase(path.join(base, `${name}.sqlite`));
  openDatabases.get(t)?.push(database);
  return database;
}

function makeBase(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tasken-view-scheduler-"));
  const databases = [];
  openDatabases.set(t, databases);
  // 閉じてから消す（Windows は開いた SQLite を消せない。FAILURES.md 2026-11-16）。
  t.after(() => {
    for (const database of databases) {
      if (database.db.open) database.db.close();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "Tasken");
  fs.mkdirSync(root, { recursive: true });
  return { base, root, viewDirectory: path.join(root, "View") };
}

function makeService(database, { clock, timers, fileSystem } = {}) {
  return new TaskenViewService({
    repository: database,
    now: () => new Date(clock ? clock.now : NOW.getTime()),
    env: {},
    ...(timers ? { timers } : {}),
    ...(fileSystem ? { fileSystem } : {}),
    sleep: async () => {},
  });
}

function setupWriter(t, { fail, writer = true } = {}) {
  const { base, root, viewDirectory } = makeBase(t);
  const database = makeDatabase(t, base, "writer");
  database.setPreference("artifactDirectory", root);
  if (writer) database.setPreference("taskenViewWriter", true);
  seed(database);
  const fake = fakeClock();
  const { wrapper, calls } = countingFs({ fail });
  const service = makeService(database, { ...fake, fileSystem: wrapper });
  t.after(() => service.stop());
  return { base, root, viewDirectory, database, service, calls, ...fake };
}

function indexPath(viewDirectory) {
  return path.join(viewDirectory, "index.md");
}

/** themes/ の下のファイルの中身をつないだもの（Task の題はここに出る）。 */
function themesText(viewDirectory) {
  const directory = path.join(viewDirectory, "themes");
  return fs
    .readdirSync(directory)
    .sort()
    .map((name) => fs.readFileSync(path.join(directory, name), "utf8"))
    .join("\n");
}

function indexWrites(calls, viewDirectory) {
  return calls.writes.filter((target) => target === indexPath(viewDirectory)).length;
}

/** index.md の front matter の publisher_device と source_watermark を差し替える（別の端末が書いた体）。 */
function forgeIndex(viewDirectory, { publisher, watermark }) {
  const target = indexPath(viewDirectory);
  const content = fs
    .readFileSync(target, "utf8")
    .replace(/^publisher_device: .*$/m, `publisher_device: ${publisher}`)
    .replace(/^source_watermark: .*$/m, `source_watermark: ${JSON.stringify(watermark)}`);
  fs.writeFileSync(target, content, "utf8");
}

function ownSequence(database) {
  return database.taskenViewSourceMarks().localSequence;
}

test("#851 index.md の印を読み戻せ、到達点の比べ方は端末ごとの連番で決まる", async (t) => {
  const { database, service, viewDirectory } = setupWriter(t);
  database.setSyncCursor("device-b", 4);
  assert.equal((await service.generateNow("test")).status, "written");
  const marks = readTaskenViewIndexMarks(fs.readFileSync(indexPath(viewDirectory), "utf8"));
  assert.equal(marks.publisherDevice, database.deviceId);
  assert.deepEqual(parseTaskenViewWatermark(marks.sourceWatermark), {
    "device-b": 4,
    [database.deviceId]: ownSequence(database),
  });
  assert.equal(readTaskenViewIndexMarks("# 見出しだけ"), null, "front matter が無い");
  assert.equal(readTaskenViewIndexMarks("---\npublisher_device: x\n"), null, "閉じていない");

  // 相手の連番 > こちらの連番の端末だけを返す。こちらに無い端末は 0。
  assert.deepEqual(taskenViewWatermarkAhead({ a: 3, b: 2 }, { a: 3, b: 5 }), []);
  assert.deepEqual(taskenViewWatermarkAhead({ a: 4 }, { a: 3, b: 9 }), [
    { deviceId: "a", theirs: 4, ours: 3 },
  ]);
  assert.deepEqual(taskenViewWatermarkAhead({ c: 1 }, { a: 3 }), [
    { deviceId: "c", theirs: 1, ours: 0 },
  ]);
  assert.equal(formatTaskenViewWatermark(parseTaskenViewWatermark("b:2,a:1")), "a:1,b:2");
});

test("#851 書き手でない端末は、起動・保存・同期・日付の変わり目のどれでも自動では書かない", async (t) => {
  const { database, service, viewDirectory, calls, tick, pending } = setupWriter(t, {
    writer: false,
  });
  assert.equal(service.writerEnabled(), false);
  service.start();
  await tick(0);
  for (let index = 0; index < 5; index += 1) {
    database.save("task", { ...database.get("task", "task-a1"), title: `温度条件${index}` });
    service.requestGenerate();
    await tick(10 * 1000);
  }
  // 日付の変わり目も越える。
  await tick(24 * 60 * 60 * 1000);
  assert.ok(!fs.existsSync(viewDirectory), "View を作らない");
  assert.deepEqual(calls.writes, []);
  assert.equal(service.lastRun, null, "書き出しを試してもいない");
  // 予定の作り直しを組んでいない（残るのは日付の見張りだけ）。
  assert.equal([...pending.values()].filter((entry) => !entry.interval).length, 0);
});

test("#851 書き手で短い間に続けて編集しても、書き出しは 1 回にまとまる", async (t) => {
  const { database, service, viewDirectory, calls, tick } = setupWriter(t);
  service.start();
  await tick(0);
  assert.equal(service.lastRun.status, "written", "起動時に 1 回作る");
  await tick(10 * 60 * 1000);
  calls.writes.length = 0;

  // 5 秒おきに 6 回の編集（保存のたびに依頼が来る）。
  for (let index = 0; index < 6; index += 1) {
    database.save("task", { ...database.get("task", "task-a1"), title: `温度条件${index}` });
    service.requestGenerate();
    await tick(5 * 1000);
  }
  assert.equal(indexWrites(calls, viewDirectory), 0, "静かになる前は書かない");
  await tick(60 * 1000);
  assert.equal(indexWrites(calls, viewDirectory), 1, "最後の編集から 30 秒で 1 回だけ書く");
  assert.match(themesText(viewDirectory), /温度条件5/, "最後の編集まで入る");
  await tick(10 * 60 * 1000);
  assert.equal(indexWrites(calls, viewDirectory), 1, "その後は依頼が無いので書かない");
});

test("#851 編集が 30 秒より短い間隔で続いても、最初の依頼から 5 分で 1 回は書く", async (t) => {
  const { database, service, viewDirectory, calls, tick } = setupWriter(t);
  service.start();
  await tick(10 * 60 * 1000);
  calls.writes.length = 0;
  let elapsed = 0;
  let index = 0;
  while (elapsed < TASKEN_VIEW_MAX_WAIT_MS + 20 * 1000) {
    database.save("task", { ...database.get("task", "task-a1"), title: `打ち続け${index++}` });
    service.requestGenerate();
    await tick(10 * 1000);
    elapsed += 10 * 1000;
  }
  assert.equal(indexWrites(calls, viewDirectory), 1, "静かにならなくても上限で書く");
});

test("#851 粗い判定: 到達点も更新も日付も同じなら、予定の作り直しは View のファイルを読まない", async (t) => {
  const { database, service, viewDirectory, calls, tick } = setupWriter(t);
  service.start();
  await tick(10 * 60 * 1000);
  calls.reads.length = 0;
  calls.writes.length = 0;
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  assert.equal(service.lastRun.reason, "scheduled");
  assert.equal(service.lastRun.status, "unchanged");
  const ledger = path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE);
  assert.deepEqual(
    calls.reads.filter((target) => target !== ledger),
    [],
    "台帳のほかは読まない",
  );
  assert.deepEqual(calls.writes, []);

  // 外で View のファイルを消されても、粗い判定では気づかない。本人の「作り直す」は全部を比べて直す。
  fs.unlinkSync(indexPath(viewDirectory));
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  assert.ok(!fs.existsSync(indexPath(viewDirectory)));
  assert.equal((await service.rebuild()).status, "written");
  assert.ok(fs.existsSync(indexPath(viewDirectory)));

  // 受信で到達点が進めば、粗い判定を抜けてファイル単位の比較に進む。
  database.setSyncCursor("device-b", 7);
  calls.writes.length = 0;
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  assert.equal(service.lastRun.status, "written");
  assert.match(fs.readFileSync(indexPath(viewDirectory), "utf8"), /device-b:7/);
});

test("#851 フェイルセーフ: 別の端末がより新しい到達点で書いていたら止め、古い・自分の・印の無い index なら書く", async (t) => {
  const { database, service, viewDirectory, calls } = setupWriter(t);
  database.setSyncCursor("device-b", 3);
  assert.equal((await service.generateNow("test")).status, "written");
  const own = ownSequence(database);
  const edit = (title) => database.save("task", { ...database.get("task", "task-a1"), title });

  // 1. 相手（device-b）がこちらの知らない連番 5 まで進んでいる → 止める。
  forgeIndex(viewDirectory, {
    publisher: "device-b",
    watermark: `device-b:5,${database.deviceId}:${own}`,
  });
  const forged = fs.readFileSync(indexPath(viewDirectory), "utf8");
  edit("新しい題");
  calls.writes.length = 0;
  const blocked = await service.generateNow("test");
  assert.equal(blocked.status, "foreign-newer");
  assert.deepEqual(blocked.blockedBy, {
    publisherDevice: "device-b",
    ahead: [{ deviceId: "device-b", theirs: 5, ours: 3 }],
  });
  assert.deepEqual(calls.writes, [], "台帳も含めて何も書かない");
  assert.equal(fs.readFileSync(indexPath(viewDirectory), "utf8"), forged);
  const status = service.status();
  assert.equal(status.lastRun.status, "foreign-newer");
  assert.equal(status.lastRun.blockedBy.publisherDevice, "device-b");
  assert.equal(status.publisherDeviceId, "device-b");

  // 2. 並行（相手はこちらの連番を知らないが、device-b はこちらより先）も止める。
  forgeIndex(viewDirectory, { publisher: "device-b", watermark: "device-b:4" });
  assert.equal((await service.generateNow("test")).status, "foreign-newer");

  // 3. 同期が追いついて、相手の到達点がこちら以下になれば書く。
  database.setSyncCursor("device-b", 5);
  forgeIndex(viewDirectory, {
    publisher: "device-b",
    watermark: `device-b:5,${database.deviceId}:${own}`,
  });
  assert.equal((await service.generateNow("test")).status, "written");
  assert.equal(service.status().publisherDeviceId, database.deviceId);

  // 4. 自分の書いた index は、到達点がこちらより先でも書く（DB を戻した後など）。
  forgeIndex(viewDirectory, {
    publisher: database.deviceId,
    watermark: `device-b:99,${database.deviceId}:999`,
  });
  edit("自分の印");
  assert.equal((await service.generateNow("test")).status, "written");

  // 5. 印の無い index（本人が書き換えた）なら書く。
  fs.writeFileSync(indexPath(viewDirectory), "# 本人が書き換えた\n", "utf8");
  assert.equal((await service.generateNow("test")).status, "written");

  // 6. 本人が「上書きする」を選べば、より新しい相手がいても書く。
  forgeIndex(viewDirectory, { publisher: "device-c", watermark: "device-c:1" });
  edit("上書き");
  assert.equal((await service.generateNow("test")).status, "foreign-newer");
  assert.equal((await service.rebuild({ overrideNewer: true })).status, "written");
  assert.equal(service.status().publisherDeviceId, database.deviceId);
});

test("#851 フェイルセーフ: index.md を読めなければ書かずに止め、読めるようになれば書く", async (t) => {
  let locked = false;
  const busy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  const { database, service, viewDirectory, calls } = setupWriter(t, {
    fail: (target, action) =>
      locked && action === "read" && target.endsWith(`${path.sep}index.md`) ? busy : null,
  });
  assert.equal((await service.generateNow("test")).status, "written");
  database.save("task", { ...database.get("task", "task-a1"), title: "ロック中の編集" });
  locked = true;
  calls.writes.length = 0;
  const result = await service.generateNow("test");
  assert.equal(result.status, "index-unreadable");
  assert.deepEqual(calls.writes, []);
  assert.equal(service.status().lastRun.status, "index-unreadable");
  locked = false;
  assert.equal((await service.generateNow("test")).status, "written");
  assert.match(fs.readFileSync(indexPath(viewDirectory), "utf8"), /publisher_device/);
});

test("#851 フェイルセーフで止めた後、同期が追いついて到達点が動けば自動で試し直す", async (t) => {
  const { database, service, viewDirectory, tick } = setupWriter(t);
  database.setSyncCursor("device-b", 3);
  service.start();
  await tick(10 * 60 * 1000);
  forgeIndex(viewDirectory, { publisher: "device-b", watermark: "device-b:5" });
  database.save("task", { ...database.get("task", "task-a1"), title: "止まる編集" });
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  assert.equal(service.lastRun.status, "foreign-newer");
  await tick(5 * 60 * 1000);
  assert.equal(service.lastRun.status, "foreign-newer", "到達点が動かなければ止まったまま");
  // 受信の連番だけが進む（取り込みの通知が来ない場合も、見張りが拾う）。
  database.setSyncCursor("device-b", 5);
  await tick(5 * 60 * 1000);
  assert.equal(service.lastRun.status, "written");
  assert.match(themesText(viewDirectory), /止まる編集/);
});

test("#851 書き手でない端末の「今すぐ書き出す」は 1 回だけ書き、書き手にならない", async (t) => {
  const { base, root, viewDirectory } = makeBase(t);
  const main = makeDatabase(t, base, "main");
  const spare = makeDatabase(t, base, "spare");
  for (const database of [main, spare]) {
    database.setPreference("artifactDirectory", root);
    seed(database);
  }
  main.setPreference("taskenViewWriter", true);
  const fake = fakeClock();
  const mainService = makeService(main, fake);
  const spareService = makeService(spare, fake);
  t.after(() => {
    mainService.stop();
    spareService.stop();
  });
  assert.equal((await mainService.generateNow("test")).status, "written");
  const packets = {
    main: main.syncPacketHeaders().length,
    spare: spare.syncPacketHeaders().length,
  };

  // 補いの端末は、書き手の連番まで受け取っている（同期できている）。本体は止まっている。
  spare.setSyncCursor(main.deviceId, ownSequence(main));
  spare.save("task", { ...spare.get("task", "task-a1"), title: "補いの端末の編集" });
  const spareStatus = spareService.status();
  assert.equal(spareStatus.writerState, "other");
  const result = await spareService.rebuild();
  assert.equal(result.status, "written");
  assert.equal(spareService.lastRun.standIn, true);
  const ledger = readTaskenViewLedger(viewDirectory);
  assert.equal(ledger.ledger.writerDeviceId, main.deviceId, "台帳の書き手は本体のまま");
  assert.equal(spare.getPreference("taskenViewWriter"), false, "書き手の設定は変えない");
  assert.equal(spareService.writerEnabled(), false);
  assert.equal(spareService.status().publisherDeviceId, spare.deviceId);
  assert.match(themesText(viewDirectory), /補いの端末の編集/);

  // 補いの端末は、その後も自動では書かない。
  const before = fs.readFileSync(indexPath(viewDirectory), "utf8");
  spareService.start();
  spare.save("task", { ...spare.get("task", "task-a1"), title: "補いの後の編集" });
  spareService.requestGenerate();
  await fake.tick(10 * 60 * 1000);
  spareService.stop();
  assert.equal(fs.readFileSync(indexPath(viewDirectory), "utf8"), before);

  // 本体が戻ると、補いの端末の編集を受け取るまでは書かない（View を古くしない）。
  main.save("task", { ...main.get("task", "task-a1"), title: "本体の編集" });
  assert.equal((await mainService.generateNow("test")).status, "foreign-newer");
  main.setSyncCursor(spare.deviceId, ownSequence(spare));
  assert.equal((await mainService.generateNow("test")).status, "written");
  assert.equal(mainService.status().publisherDeviceId, main.deviceId);
  assert.equal(readTaskenViewLedger(viewDirectory).ledger.writerDeviceId, main.deviceId);

  // 補いは、本体がより新しい内容で書いた View を上書きしない。
  main.save("task", { ...main.get("task", "task-a1"), title: "本体のさらに新しい編集" });
  assert.equal((await mainService.generateNow("test")).status, "written");
  assert.equal((await spareService.rebuild()).status, "foreign-newer");

  // 書き出しは、どの道でも同期の差分を作らない（増えたのは本人の編集の分だけ）。
  assert.equal(main.syncPacketHeaders().length, packets.main + 2);
  assert.equal(spare.syncPacketHeaders().length, packets.spare + 2);
});

test("#851 まだ書き手がいなければ、補いは台帳の書き手を空のままにする。読めない台帳は補いで書き直さない", async (t) => {
  const { base, root, viewDirectory } = makeBase(t);
  const spare = makeDatabase(t, base, "spare");
  spare.setPreference("artifactDirectory", root);
  seed(spare);
  const service = makeService(spare);
  assert.equal(service.status().writerState, "disabled");
  assert.equal((await service.rebuild()).status, "written");
  assert.equal(readTaskenViewLedger(viewDirectory).ledger.writerDeviceId, "");
  assert.equal(service.status().writerState, "disabled");

  fs.writeFileSync(path.join(viewDirectory, TASKEN_VIEW_LEDGER_FILE), "{壊れている", "utf8");
  assert.equal((await service.rebuild()).status, "ledger-invalid");
  assert.equal(readTaskenViewLedger(viewDirectory).state, "invalid", "引き継がない");
});

test("#851 予定の作り直し・フェイルセーフ・上書き・補い・引き継ぎは、同期の差分を作らない", async (t) => {
  const { database, service, viewDirectory, tick } = setupWriter(t);
  const before = database.syncPacketHeaders().length;
  service.start();
  await tick(10 * 60 * 1000);
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  forgeIndex(viewDirectory, { publisher: "device-b", watermark: "device-b:5" });
  database.save("task", { ...database.get("task", "task-a1"), title: "編集" });
  const afterEdit = database.syncPacketHeaders().length;
  service.requestGenerate();
  await tick(3 * 60 * 1000);
  assert.equal(service.lastRun.status, "foreign-newer");
  await service.rebuild({ overrideNewer: true });
  await service.takeOver();
  database.setPreference("taskenViewWriter", false);
  await service.rebuild();
  assert.equal(service.lastRun.standIn, true);
  assert.equal(afterEdit, before + 1, "増えたのは本人の編集の 1 件だけ");
  assert.equal(database.syncPacketHeaders().length, afterEdit, "書き出しで差分は増えない");
});
