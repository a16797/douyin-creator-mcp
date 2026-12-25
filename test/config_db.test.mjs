import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import {
  DEFAULT_CONFIG,
  PUBLISH_RUNS_DIR,
  SUBMIT_SENTINEL_NAME,
  atomicWriteJson,
  createKeyedMutex,
  createSerialBatchRunner,
  ensureCredentials,
  ensureWorkDir,
  expandHome,
  formatIsoInTimezone,
  formatLocalIso,
  getAccountsFilePath,
  getConfigPath,
  getCredentialPath,
  getDayBounds,
  getDbPath,
  getDefaultWorkDir,
  getServerLogPath,
  getServerPidPath,
  loadConfig,
  parseTimestampMs,
  readJsonSafe,
  readPublishPause,
  safeJson,
  safeSlug,
  saveConfig,
  toDate,
  writePublishPause,
  clearPublishPause,
} from "../src/config.mjs";
import { DouyinHubDb, openDb } from "../src/db.mjs";
import { checkEgoCli, runEgoModuleSubprocess } from "../src/ego/subprocess.mjs";
import { acquireWorkerLock, readWorkerLockHolder } from "../src/worker_lock.mjs";

function makeTempDir(prefix = "douyin-mcp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(vars, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("config.mjs: defaults, home expansion, layering, credentials & time helpers", () => {
  test("DEFAULT_CONFIG is deep-frozen and matches config.example.json", () => {
    assert.ok(Object.isFrozen(DEFAULT_CONFIG));
    assert.ok(Object.isFrozen(DEFAULT_CONFIG.browser));
    assert.ok(Object.isFrozen(DEFAULT_CONFIG.server));
    assert.ok(Object.isFrozen(DEFAULT_CONFIG.publish));

    const examplePath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "config.example.json");
    const example = readJsonSafe(examplePath, null);
    assert.deepEqual(example, DEFAULT_CONFIG);
  });

  test("expandHome handles ~ across platforms and path helpers resolve inside workDir", () => {
    const home = os.homedir();
    assert.equal(expandHome("~"), home);
    assert.equal(expandHome("~/.douyin-creator-mcp"), path.join(home, ".douyin-creator-mcp"));
    assert.equal(expandHome("~\\.douyin-creator-mcp\\sub"), path.join(home, ".douyin-creator-mcp\\sub"));
    assert.equal(expandHome(""), "");
    assert.equal(expandHome("/tmp/plain"), "/tmp/plain");

    assert.equal(getDefaultWorkDir(), path.resolve(home, ".douyin-creator-mcp"));

    const customWorkDir = path.join(os.tmpdir(), "douyin-path-check");
    assert.equal(getConfigPath(customWorkDir), path.join(path.resolve(customWorkDir), "config.json"));
    assert.equal(getDbPath(customWorkDir), path.join(path.resolve(customWorkDir), "douyin_hub.sqlite"));
    assert.equal(getCredentialPath(customWorkDir), path.join(path.resolve(customWorkDir), "credential.json"));
    assert.equal(getAccountsFilePath(customWorkDir), path.join(path.resolve(customWorkDir), "accounts.json"));
    assert.equal(getServerPidPath(customWorkDir), path.join(path.resolve(customWorkDir), "server.pid"));
    assert.equal(getServerLogPath(customWorkDir), path.join(path.resolve(customWorkDir), "server.log"));
  });

  test("loadConfig layers DEFAULT_CONFIG -> config.json -> env overrides -> overrides cleanly", () => {
    const tmpDir = makeTempDir("douyin-cfg-layer-");
    try {
      const cfgFile = path.join(tmpDir, "config.json");
      saveConfig(
        {
          workDir: tmpDir,
          timezone: "Asia/Tokyo",
          browser: { egoBin: "ego-from-file", requestTimeoutMs: 22000 },
          server: { host: "127.0.0.1", port: 3456, vcatCompat: false },
          publish: { minIntervalSec: 45, intervalJitterSec: 10, warmChunkSize: 3 },
        },
        cfgFile
      );

      // Saved file must not leak transient configPath field.
      const diskJson = readJsonSafe(cfgFile, null);
      assert.equal("configPath" in diskJson, false);

      // File overrides defaults while preserving unspecified nested defaults.
      const fromFile = withEnv(
        {
          DOUYIN_MCP_CONFIG: undefined,
          DOUYIN_MCP_WORK_DIR: undefined,
          DOUYIN_MCP_PORT: undefined,
          DOUYIN_MCP_HOST: undefined,
          DOUYIN_MCP_EGO_BIN: undefined,
          DOUYIN_MCP_TIMEZONE: undefined,
          DOUYIN_MCP_MIN_INTERVAL_SEC: undefined,
          DOUYIN_MCP_JITTER_SEC: undefined,
          DOUYIN_MCP_VCAT_COMPAT: undefined,
        },
        () => loadConfig({ configPath: cfgFile })
      );
      assert.equal(fromFile.workDir, path.resolve(tmpDir));
      assert.equal(fromFile.configPath, path.resolve(cfgFile));
      assert.equal(fromFile.timezone, "Asia/Tokyo");
      assert.equal(fromFile.browser.egoBin, "ego-from-file");
      assert.equal(fromFile.browser.requestTimeoutMs, 22000);
      assert.equal(fromFile.browser.budgetMs, 50000);
      assert.equal(fromFile.server.port, 3456);
      assert.equal(fromFile.publish.warmChunkSize, 3);
      assert.equal(fromFile.publish.minIntervalSec, 45);
      assert.equal(fromFile.publish.cartDailyMaxDefault, 10);

      // Env overrides config.json, and explicit overrides beat env.
      const envWorkDir = path.join(tmpDir, "env-work");
      const layered = withEnv(
        {
          DOUYIN_MCP_CONFIG: cfgFile,
          DOUYIN_MCP_WORK_DIR: envWorkDir,
          DOUYIN_MCP_PORT: "4100",
          DOUYIN_MCP_HOST: "127.0.0.2",
          DOUYIN_MCP_EGO_BIN: "ego-from-env",
          DOUYIN_MCP_TIMEZONE: "Asia/Shanghai",
          DOUYIN_MCP_MIN_INTERVAL_SEC: "90",
          DOUYIN_MCP_JITTER_SEC: "25",
          DOUYIN_MCP_VCAT_COMPAT: "true",
        },
        () =>
          loadConfig({
            overrides: {
              server: { port: 4200, host: undefined },
              publish: { intervalJitterSec: 5 },
            },
          })
      );

      assert.equal(layered.workDir, path.resolve(envWorkDir));
      assert.equal(layered.timezone, "Asia/Shanghai");
      assert.equal(layered.browser.egoBin, "ego-from-env");
      assert.equal(layered.server.host, "127.0.0.2");
      assert.equal(layered.server.port, 4200);
      assert.equal(layered.server.vcatCompat, true);
      assert.equal(layered.publish.minIntervalSec, 90);
      assert.equal(layered.publish.intervalJitterSec, 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("ensureCredentials, safeJson, readJsonSafe & atomicWriteJson work reliably", () => {
    const tmpDir = makeTempDir("douyin-cred-");
    try {
      const workDir = ensureWorkDir(tmpDir);
      assert.ok(fs.existsSync(workDir));

      const first = ensureCredentials({ workDir, host: "127.0.0.1", port: 3311 });
      assert.equal(first.url, "http://127.0.0.1:3311/mcp");
      assert.equal(first.port, 3311);
      assert.match(first.token, /^[0-9a-f]{32}$/);

      // Second call reuses existing persisted token & port.
      const second = ensureCredentials({ workDir });
      assert.equal(second.token, first.token);
      assert.equal(second.port, 3311);

      const jsonFile = path.join(tmpDir, "nested", "sample.json");
      atomicWriteJson(jsonFile, { ok: true, count: 3 });
      assert.deepEqual(readJsonSafe(jsonFile), { ok: true, count: 3 });
      assert.equal(readJsonSafe(path.join(tmpDir, "missing.json"), "fallback"), "fallback");
      assert.deepEqual(safeJson('{"a":1}'), { a: 1 });
      assert.equal(safeJson("{broken", null), null);
      assert.deepEqual(safeJson({ already: true }), { already: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("timezone helpers handle Asia/Shanghai, DST transitions & day bounds accurately", () => {
    assert.equal(formatIsoInTimezone(new Date("2026-12-24T04:00:00Z"), "Asia/Shanghai"), "2026-12-24T12:00:00+08:00");
    assert.equal(formatLocalIso(new Date("2026-12-24T04:00:00Z"), "Asia/Shanghai"), "2026-12-24T12:00:00+08:00");

    // DST transition verification in America/Los_Angeles
    assert.equal(formatIsoInTimezone("2026-03-08T09:59:59Z", "America/Los_Angeles"), "2026-03-08T01:59:59-08:00");
    assert.equal(formatIsoInTimezone("2026-03-08T10:00:00Z", "America/Los_Angeles"), "2026-03-08T03:00:00-07:00");

    // Unix seconds and Unix ms
    const sec = Math.floor(Date.parse("2026-12-24T00:30:00Z") / 1000);
    assert.equal(formatIsoInTimezone(sec, "Asia/Shanghai"), "2026-12-24T08:30:00+08:00");
    assert.equal(formatIsoInTimezone(sec * 1000, "Asia/Shanghai"), "2026-12-24T08:30:00+08:00");

    // parseTimestampMs & toDate
    assert.equal(parseTimestampMs("2026-12-24T08:30:00+08:00"), sec * 1000);
    assert.equal(parseTimestampMs("not-a-date"), null);
    assert.equal(toDate("2026-12-24 08:30:00", "Asia/Shanghai").getTime(), sec * 1000);

    // getDayBounds in Asia/Shanghai
    const bounds = getDayBounds(new Date("2026-12-24T04:00:00Z"), "Asia/Shanghai");
    assert.equal(bounds.dateStr, "2026-12-24");
    assert.equal(bounds.startIso, "2026-12-24T00:00:00+08:00");
    assert.equal(bounds.endIso, "2026-12-25T00:00:00+08:00");
    assert.equal(bounds.endMs - bounds.startMs, 86400000);

    // Spring-forward 23-hour day in America/Los_Angeles
    const dstDay = getDayBounds(new Date("2026-03-08T18:00:00Z"), "America/Los_Angeles");
    assert.equal(dstDay.dateStr, "2026-03-08");
    assert.equal(dstDay.startIso, "2026-03-08T00:00:00-08:00");
    assert.equal(dstDay.endIso, "2026-03-09T00:00:00-07:00");
    assert.equal(dstDay.endMs - dstDay.startMs, 23 * 3600 * 1000);
  });

  test("createKeyedMutex serializes identical keys while running distinct keys concurrently", async () => {
    const mutex = createKeyedMutex();
    const events = [];
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const p1 = mutex.withLock("Profile 1", async () => {
      events.push("p1-a-start");
      await sleep(25);
      events.push("p1-a-end");
      return "a";
    });
    const p2 = mutex
      .withLock("Profile 1", async () => {
        events.push("p1-b-start");
        throw new Error("expected");
      })
      .catch((err) => err.message);
    const p3 = mutex.withLock("Profile 1", async () => {
      events.push("p1-c-start");
      return "c";
    });
    const pOther = mutex.withLock("Profile 2", async () => {
      events.push("p2-start");
      await sleep(5);
      events.push("p2-end");
      return "other";
    });

    const results = await Promise.all([p1, p2, p3, pOther]);
    assert.deepEqual(results, ["a", "expected", "c", "other"]);
    assert.ok(events.indexOf("p1-a-end") < events.indexOf("p1-b-start"));
    assert.ok(events.indexOf("p1-b-start") < events.indexOf("p1-c-start"));
    assert.ok(events.indexOf("p2-end") < events.indexOf("p1-a-end"));
    assert.deepEqual(mutex.activeKeys(), []);
  });
});

describe("ego/subprocess.mjs: CLI check & error handling", () => {
  test("checkEgoCli detects available executable version and handles missing binary cleanly", async () => {
    const nodeCheck = await checkEgoCli(process.execPath);
    assert.equal(nodeCheck.available, true);
    assert.match(nodeCheck.version || "", /^v\d+\.\d+\.\d+/);
    assert.equal(nodeCheck.error, null);

    const missingCheck = await checkEgoCli("nonexistent-ego-binary-for-test-99999");
    assert.equal(missingCheck.available, false);
    assert.equal(missingCheck.version, null);
    assert.ok(missingCheck.error);
  });

  test("runEgoModuleSubprocess reports spawn failure cleanly without throwing", async () => {
    const tmpDir = makeTempDir("douyin-subproc-");
    try {
      const dummyModule = path.join(tmpDir, "dummy.mjs");
      fs.writeFileSync(dummyModule, "export async function run() { return { ok: true }; }\n", "utf8");
      const res = await runEgoModuleSubprocess({
        modulePath: dummyModule,
        exportName: "run",
        payload: { ping: 1 },
        egoBin: "nonexistent-ego-binary-for-test-99999",
        timeoutMs: 5000,
      });
      assert.equal(res.parsed, false);
      assert.equal(res.timedOut, false);
      assert.ok(res.spawnErr);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("db.mjs: accounts, posts, comments, publish tasks, batch tasks & cart slots", () => {
  let tmpDir;
  let db;

  before(() => {
    tmpDir = makeTempDir("douyin-db-");
    db = openDb(path.join(tmpDir, "douyin_hub.sqlite"));
  });

  after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("accounts CRUD supports ego_profile_name, cart_daily_max, alias lookup & deleteAccount", () => {
    assert.ok(db instanceof DouyinHubDb);

    const saved = db.upsertAccount({
      uid: "100000000001",
      accountKey: "demo-main",
      displayName: "DemoAccount",
      nickname: "DemoAccount",
      douyinId: "demo_dy_001",
      egoProfile: "Profile 1",
      egoProfileName: "Main Creator Profile",
      cartDailyMax: 12,
      followerCount: 8400,
      loginStatus: "登录有效",
    });

    assert.equal(saved.uid, "100000000001");
    assert.equal(saved.egoProfile, "Profile 1");
    assert.equal(saved.egoProfileName, "Main Creator Profile");
    assert.equal(saved.cartDailyMax, 12);
    assert.equal(saved.followerCount, 8400);

    // Partial update preserves ego_profile_name and cart_daily_max.
    const updated = db.upsertAccount({
      uid: "100000000001",
      followerCount: 8550,
    });
    assert.equal(updated.followerCount, 8550);
    assert.equal(updated.egoProfileName, "Main Creator Profile");
    assert.equal(updated.cartDailyMax, 12);

    // Alias lookup works across uid, accountKey, douyinId, egoProfile, egoProfileName.
    assert.equal(db.getAccount("demo-main")?.uid, "100000000001");
    assert.equal(db.getAccount("demo_dy_001")?.uid, "100000000001");
    assert.equal(db.getAccount("profile 1")?.uid, "100000000001");
    assert.equal(db.getAccount("Main Creator Profile")?.uid, "100000000001");

    // Add and delete a second account.
    db.upsertAccount({
      uid: "100000000002",
      accountKey: "demo-temp",
      displayName: "TempAccount",
      egoProfile: "Profile 2",
      egoProfileName: "Temp Profile",
    });
    assert.equal(db.listAccounts().list.length, 2);

    db.freezeAccountQueue("100000000002", { reason: "MANUAL_HOLD" });
    const removed = db.deleteAccount("100000000002");
    assert.equal(removed.ok, true);
    assert.equal(removed.deleted, true);
    assert.equal(removed.account.egoProfileName, "Temp Profile");
    assert.equal(db.getAccount("100000000002"), null);
    assert.equal(db.getAccountQueueState("100000000002").frozen, false);

    // Deleting missing account returns structured error.
    const missing = db.deleteAccount("999999999999");
    assert.equal(missing.ok, false);
    assert.equal(missing.deleted, false);
  });

  test("posts upsert preserves 19-digit IDs, sanitizes status 140->102, and preserves metadata on partial updates", () => {
    const postId = "7000000000000000001";
    const count = db.upsertPosts("100000000001", [
      {
        postId,
        title: "示例作品开箱评测",
        desc: "示例作品开箱评测 #日常",
        postTs: Math.floor(Date.parse("2026-12-24T04:30:00Z") / 1000),
        durationMs: 45000,
        status: "140",
        visible: "1",
        view: 3200,
        like: 88,
        comment: 12,
        forward: 19,
        favorite: 27,
        fansAdd: 6,
        fullView: 9.5,
        view2s: 15.2,
        view5s: 68.4,
        viewTime: 13.8,
        hasGoods: true,
        withFusionGoods: false,
      },
      {
        post_id: "7000000000000000002",
        title: "限流示例作品",
        post_time: "2026-12-23T18:00:00+08:00",
        view_count: 120,
        has_goods: 0,
        punish: 1,
        punish_reason: "内容提示",
      },
    ]);
    assert.equal(count, 2);

    const p0 = db.getPost("100000000001", postId);
    assert.equal(p0.postId, postId);
    assert.equal(p0.postTime, "2026-12-24T12:30:00+08:00");
    assert.equal(p0.status, "102");
    assert.equal(p0.forward, 19);
    assert.equal(p0.hasGoods, true);
    assert.equal(p0.withGoods, true);

    // Partial visibility update must not erase existing title, postTime, view, or hasGoods.
    db.upsertPosts("100000000001", [
      {
        postId,
        title: "",
        desc: "",
        postTime: "",
        postTs: 0,
        visible: "3",
        statusText: "仅自己可见",
        isPrivate: true,
        privateStatus: 1,
      },
    ]);

    const afterPartial = db.getPost("100000000001", postId);
    assert.equal(afterPartial.visible, "3");
    assert.equal(afterPartial.statusText, "仅自己可见");
    assert.equal(afterPartial.title, "示例作品开箱评测");
    assert.equal(afterPartial.view, 3200);
    assert.equal(afterPartial.hasGoods, true);

    const punish = db.listPunishFeeds({ uid: "100000000001" });
    assert.equal(punish.total, 1);
    assert.equal(punish.list[0].postId, "7000000000000000002");
  });

  test("comments upsert strips ip_label / ipLabel recursively and supports query & summary", () => {
    const uid = "100000000001";
    const postId = "7000000000000000001";

    const inserted = db.upsertComments(uid, [
      {
        commentId: "7800000000000000001",
        postId,
        text: "请问这个怎么用？",
        authorUid: "200000000099",
        authorNickname: "热心观众",
        createTs: Math.floor(Date.parse("2026-12-24T05:00:00Z") / 1000),
        diggCount: 4,
        raw: {
          cid: "7800000000000000001",
          ip_label: "北京",
          ipLabel: "北京",
          user: {
            nickname: "热心观众",
            ip_label: "上海",
          },
          text: "请问这个怎么用？",
        },
      },
      {
        commentId: "7800000000000000002",
        postId,
        text: "感谢支持！",
        authorUid: uid,
        authorNickname: "DemoAccount",
        isAuthor: true,
        createTs: Math.floor(Date.parse("2026-12-24T05:05:00Z") / 1000),
        isTop: true,
      },
    ]);
    assert.equal(inserted, 2);

    // Inspect raw SQLite storage directly to guarantee ip_label never touched disk.
    const rawRow = db.sqlite
      .prepare("SELECT raw_json FROM comments WHERE uid = ? AND comment_id = ?")
      .get(uid, "7800000000000000001");
    assert.equal(rawRow.raw_json.includes("ip_label"), false);
    assert.equal(rawRow.raw_json.includes("ipLabel"), false);
    assert.equal(rawRow.raw_json.includes("北京"), false);
    assert.equal(rawRow.raw_json.includes("上海"), false);

    // Default list excludes author comments.
    const listed = db.listComments({ uid, replyState: "unreply" });
    assert.equal(listed.total, 1);
    assert.equal(listed.list[0].commentId, "7800000000000000001");
    assert.equal(listed.list[0].postTitle, "示例作品开箱评测");

    // Patch replied & digg state.
    const patched = db.patchComment(uid, "7800000000000000001", {
      repliedByAuthor: true,
      replyCount: 1,
      diggCount: 5,
      userDigged: true,
    });
    assert.equal(patched.replied, true);
    assert.equal(patched.diggCount, 5);
    assert.equal(patched.userDigged, true);

    const summary = db.getCommentSummary({ uids: [uid], refDate: new Date("2026-12-24T06:00:00Z") });
    assert.equal(summary.dateStr, "2026-12-24");
    assert.equal(summary.todayNewCount, 1);
    assert.equal(summary.todayUnrepliedCount, 0);
  });

  test("publish_tasks dedup, three-state anchorVerified, claimNextPublishBatch interleaving & orphan recovery", () => {
    db.upsertAccount({
      uid: "100000000003",
      accountKey: "demo-a",
      displayName: "AccountA",
      egoProfile: "Profile 3",
      egoProfileName: "Creator A",
      douyinId: "demo_a",
    });
    db.upsertAccount({
      uid: "100000000004",
      accountKey: "demo-b",
      displayName: "AccountB",
      egoProfile: "Profile 4",
      egoProfileName: "Creator B",
      douyinId: "demo_b",
    });

    const first = db.createPublishTask({
      uid: "100000000003",
      batchName: "batch-a-01",
      videoPath: path.join(tmpDir, "a1.mp4"),
      title: "账号A第1条",
      createdAt: "2026-12-24T09:00:00+08:00",
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.task.anchorVerified, null);

    // Dedup while waiting returns same task.
    const dup = db.createPublishTask({
      uid: "100000000003",
      batchName: "batch-a-01",
      videoPath: path.join(tmpDir, "a1.mp4"),
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.localId, first.localId);

    // Add second task for A and one task for B.
    const secondA = db.createPublishTask({
      uid: "100000000003",
      batchName: "batch-a-02",
      videoPath: path.join(tmpDir, "a2.mp4"),
      title: "账号A第2条",
      createdAt: "2026-12-24T09:01:00+08:00",
    });
    const firstB = db.createPublishTask({
      uid: "100000000004",
      batchName: "batch-b-01",
      videoPath: path.join(tmpDir, "b1.mp4"),
      title: "账号B第1条",
      createdAt: "2026-12-24T09:02:00+08:00",
    });

    // Exclude A -> claims B first (interleaving support!).
    const claimedB = db.claimNextPublishBatch({
      maxPerAccount: 2,
      excludeUids: ["100000000003"],
    });
    assert.ok(claimedB);
    assert.equal(claimedB.uid, "100000000004");
    assert.equal(claimedB.account.egoProfileName, "Creator B");
    assert.equal(claimedB.tasks.length, 1);
    assert.equal(claimedB.tasks[0].localId, firstB.localId);
    assert.equal(claimedB.tasks[0].statusCode, "1");

    // Claiming with excludeUids containing the only remaining waiting account returns null.
    assert.equal(db.claimNextPublishBatch({ excludeUids: ["100000000003"] }), null);

    // Claiming with interleaveAccounts + lastUid falls back to A when only A remains.
    const claimedA = db.claimNextPublishBatch({
      maxPerAccount: 1,
      interleaveAccounts: true,
      lastUid: "100000000003",
      sentinelPathOf: (task) => path.join(tmpDir, PUBLISH_RUNS_DIR, "run-1", safeSlug(task.localId), SUBMIT_SENTINEL_NAME),
    });
    assert.ok(claimedA);
    assert.equal(claimedA.uid, "100000000003");
    assert.equal(claimedA.tasks.length, 1);
    assert.equal(claimedA.tasks[0].localId, first.localId);

    // Three-state anchorVerified guard: true -> null -> false.
    assert.equal(db.updatePublishTask(secondA.localId, { anchorVerified: true }).anchorVerified, true);
    assert.equal(db.updatePublishTask(secondA.localId, { anchorVerified: null }).anchorVerified, null);
    assert.equal(db.updatePublishTask(secondA.localId, { anchorVerified: false }).anchorVerified, false);

    // Write sentinel file for claimedA task to verify crash recovery freezes its account!
    const sentinelFile = path.join(tmpDir, PUBLISH_RUNS_DIR, "run-1", safeSlug(first.localId), SUBMIT_SENTINEL_NAME);
    fs.mkdirSync(path.dirname(sentinelFile), { recursive: true });
    fs.writeFileSync(sentinelFile, JSON.stringify({ submitting: true }), "utf8");

    const recovered = db.recoverOrphanPublishingTasks({ workDir: tmpDir });
    assert.equal(recovered.recoveredCount, 2);
    assert.ok(recovered.submitUnknownIds.includes(first.localId));
    assert.ok(recovered.frozenUids.includes("100000000003"));
    assert.equal(db.getAccountQueueState("100000000003").frozen, true);
    assert.equal(db.getPublishTask(first.localId).errorCategory, "EGO_SUBMIT_STATE_UNKNOWN");
    assert.equal(db.getPublishTask(firstB.localId).failReason, "DAEMON_RESTART_ORPHAN_DO_NOT_DUP");

    // Orphaned / submit-unknown task must still block duplicate re-creation until canceled!
    const blockedDup = db.createPublishTask({
      uid: "100000000003",
      batchName: "batch-a-01",
      videoPath: path.join(tmpDir, "a1.mp4"),
    });
    assert.equal(blockedDup.deduplicated, true);
    assert.equal(blockedDup.localId, first.localId);

    // Cancel old task -> still blocked while account is frozen (ACCOUNT_FROZEN guard)
    assert.equal(db.cancelPublishTask(first.localId).ok, true);
    assert.throws(
      () =>
        db.createPublishTask({
          uid: "100000000003",
          batchName: "batch-a-01",
          videoPath: path.join(tmpDir, "a1.mp4"),
        }),
      /ACCOUNT_FROZEN/,
    );

    // Unfreeze account -> allows re-creation cleanly.
    db.resumeAccountQueue("100000000003");
    const recreated = db.createPublishTask({
      uid: "100000000003",
      batchName: "batch-a-01",
      videoPath: path.join(tmpDir, "a1.mp4"),
    });
    assert.equal(recreated.deduplicated, false);
  });

  test("batch_tasks, createSerialBatchRunner, sync_state & countDailyCartSlots", async () => {
    const uid = "100000000005";
    db.upsertAccount({
      uid,
      accountKey: "demo-cart",
      displayName: "CartDemo",
      egoProfile: "Profile 5",
      cartDailyMax: 8,
    });

    // Serial batch runner test
    const runner = createSerialBatchRunner(db);
    const batchRes = await runner.enqueue({
      kind: "update_visible",
      uid,
      name: "批量测试任务",
      postIds: ["7700000000000000001", "7700000000000000002"],
      wait: true,
      run: async (taskId) => {
        db.upsertBatchTaskRecord({ taskId, uid, postId: "7700000000000000001", result: "成功", statusCode: 1 });
        db.upsertBatchTaskRecord({
          taskId,
          uid,
          postId: "7700000000000000002",
          result: "失败",
          statusCode: 0,
          errorMsg: "模拟失败",
        });
        return { totalCount: 2, successCount: 1, failCount: 1 };
      },
    });
    assert.equal(batchRes.status, "已完成");
    assert.equal(batchRes.successCount, 1);
    assert.equal(batchRes.failCount, 1);

    const storedBatch = db.getBatchTask(batchRes.taskId);
    assert.equal(storedBatch.errors.length, 1);
    assert.equal(storedBatch.errors[0].error, "模拟失败");
    assert.equal(db.listBatchTaskRecords({ taskId: batchRes.taskId }).total, 2);

    // sync_state runId superseding guard
    db.setSyncRunning([uid], { runId: "run-old" });
    db.setSyncRunning([uid], { runId: "run-new" });
    const superseded = db.setSyncFinished([uid], { ok: true, runId: "run-old" });
    assert.equal(superseded.superseded, true);
    assert.equal(db.getSyncState().looping, 1);

    const finished = db.setSyncFinished([uid], { ok: true, runId: "run-new" });
    assert.equal(finished.looping, 0);
    assert.match(finished.task.lastSuccess, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);

    // countDailyCartSlots respects Asia/Shanghai midnight boundary and per-account cart_daily_max
    const refDate = new Date("2026-12-24T04:00:00Z"); // 2026-12-24 12:00:00+08:00
    const cartOptions = {
      CAT_linkType: "shop",
      CAT_shop: {
        type: "link",
        promotions: [{ link: "https://example.com/item?id=1001", shortTitle: "示例好物" }],
      },
    };

    // 1 second before midnight -> excluded
    const prevDayTask = db.createPublishTask({
      uid,
      batchName: "cart-prev-day",
      videoPath: path.join(tmpDir, "prev.mp4"),
      platformOptions: cartOptions,
      createdAt: "2026-12-23T23:59:59+08:00",
    });
    db.updatePublishTask(prevDayTask.localId, {
      status: "发布成功",
      postEndTime: "2026-12-23T23:59:59+08:00",
      updatedAt: "2026-12-23T23:59:59+08:00",
    });

    // At midnight -> counted
    const todaySuccess = db.createPublishTask({
      uid,
      batchName: "cart-today-1",
      videoPath: path.join(tmpDir, "today-1.mp4"),
      platformOptions: cartOptions,
      createdAt: "2026-12-24T00:00:00+08:00",
    });
    db.updatePublishTask(todaySuccess.localId, {
      status: "发布成功",
      postEndTime: "2026-12-24T00:00:00+08:00",
      updatedAt: "2026-12-24T00:00:00+08:00",
    });

    // Active waiting cart task today -> counted
    db.createPublishTask({
      uid,
      batchName: "cart-today-2",
      videoPath: path.join(tmpDir, "today-2.mp4"),
      platformOptions: cartOptions,
      createdAt: "2026-12-24T10:00:00+08:00",
    });

    // Non-cart task today -> excluded when cartOnly=true
    db.createPublishTask({
      uid,
      batchName: "non-cart-today",
      videoPath: path.join(tmpDir, "non-cart.mp4"),
      platformOptions: {},
      createdAt: "2026-12-24T10:05:00+08:00",
    });

    const slots = db.countDailyCartSlots(uid, { refDate });
    assert.equal(slots.dateStr, "2026-12-24");
    assert.equal(slots.used, 2);
    assert.equal(slots.successCount, 1);
    assert.equal(slots.activeCount, 1);
    assert.equal(slots.dailyMax, 8);
    assert.equal(slots.remaining, 6);

    const stats = db.getStats();
    assert.ok(stats.accountsCount >= 3);
    assert.equal(stats.cartSlotsToday[uid].dailyMax, 8);
  });

  test("worker_lock, publish_pause fail-closed, cache_size, atomic cancel/writeback, retry cooldown, requeueFailedTasks & sync liveness", () => {
    // 1. OS-level worker lock mutual exclusion
    const lockDir = makeTempDir("douyin-wlock-");
    try {
      const lock1 = acquireWorkerLock(lockDir);
      assert.ok(lock1);
      assert.equal(readWorkerLockHolder(lockDir)?.pid, process.pid);
      const lock2 = acquireWorkerLock(lockDir);
      assert.equal(lock2, null);
      lock1.release();
      const lock3 = acquireWorkerLock(lockDir);
      assert.ok(lock3);
      lock3.release();
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    // 2. publish_pause.json read/write/clear + fail-closed on corrupt file
    const pauseDir = makeTempDir("douyin-pause-");
    try {
      assert.equal(readPublishPause(pauseDir), null);
      const paused = writePublishPause(pauseDir, { paused: true, by: "test", reason: "maintenance" });
      assert.equal(paused.paused, true);
      assert.equal(readPublishPause(pauseDir)?.reason, "maintenance");
      const resumed = clearPublishPause(pauseDir);
      assert.equal(resumed.paused, false);
      assert.equal(readPublishPause(pauseDir)?.paused, false);

      fs.writeFileSync(path.join(pauseDir, "publish_pause.json"), "{broken json", "utf8");
      const corrupt = readPublishPause(pauseDir);
      assert.equal(corrupt.paused, true);
      assert.equal(corrupt.by, "corrupt_file");
    } finally {
      fs.rmSync(pauseDir, { recursive: true, force: true });
    }

    // 3. PRAGMA cache_size & listPosts excludes raw_json
    const cacheRow = db.sqlite.prepare("PRAGMA cache_size").get();
    assert.equal(cacheRow.cache_size, -32768);
    const listedPosts = db.listPosts({ uid: "100000000001" });
    assert.ok(listedPosts.list.length > 0);
    assert.equal("raw_json" in listedPosts.list[0], false);

    // 4. Atomic cancel rejects publishing_in_progress & onlyPublishing guards stale write-back
    const uid = "100000000006";
    db.upsertAccount({ uid, accountKey: "demo-lock", displayName: "LockDemo", egoProfile: "Profile 6" });
    const inFlight = db.createPublishTask({
      uid,
      batchName: "atomic-cancel-1",
      videoPath: path.join(tmpDir, "atomic1.mp4"),
    });
    const claimed = db.claimNextPublishBatch({ uid, maxPerAccount: 1 });
    assert.equal(claimed.tasks[0].localId, inFlight.localId);

    const cancelBlocked = db.cancelPublishTask(inFlight.localId);
    assert.equal(cancelBlocked.ok, false);
    assert.equal(cancelBlocked.error, "publishing_in_progress");

    const wroteOk = db.updatePublishTask(
      inFlight.localId,
      { status: "发布失败", statusCode: "4", failReason: "temp", rawResult: { sentinelPresent: false } },
      { onlyPublishing: true },
    );
    assert.ok(wroteOk);
    const staleWrite = db.updatePublishTask(
      inFlight.localId,
      { status: "发布成功", statusCode: "2", postId: "7000000000000099999" },
      { onlyPublishing: true },
    );
    assert.equal(staleWrite, false);

    // 5. Retry cooldown & priority (fresh tasks ahead of retried tasks)
    const nowMs = Date.parse("2026-12-25T10:00:00+08:00");
    const retriedTask = db.createPublishTask({
      uid,
      batchName: "retry-prio-old",
      videoPath: path.join(tmpDir, "old.mp4"),
      retryCount: 1,
      nextRetryAt: "2026-12-25T10:02:00+08:00",
      createdAt: "2026-12-25T09:50:00+08:00",
    });
    const freshTask = db.createPublishTask({
      uid,
      batchName: "retry-prio-fresh",
      videoPath: path.join(tmpDir, "fresh.mp4"),
      retryCount: 0,
      createdAt: "2026-12-25T09:59:00+08:00",
    });

    assert.equal(db.getNextRetryDueMs({ nowMs }), Date.parse("2026-12-25T10:02:00+08:00"));
    // Even after cooldown expires, freshTask (retry_count=0) claims ahead of retriedTask (retry_count=1)
    const afterCooldownMs = Date.parse("2026-12-25T10:03:00+08:00");
    const prioBatch = db.claimNextPublishBatch({ uid, maxPerAccount: 1, nowMs: afterCooldownMs });
    assert.equal(prioBatch.tasks[0].localId, freshTask.localId);
    const retryBatch = db.claimNextPublishBatch({ uid, maxPerAccount: 1, nowMs: afterCooldownMs });
    assert.equal(retryBatch.tasks[0].localId, retriedTask.localId);

    // 6. requeueFailedTasks only requeues sentinelPresent === false by default
    const failUnknown = db.createPublishTask({
      uid,
      batchName: "fail-unknown-sentinel",
      videoPath: path.join(tmpDir, "u.mp4"),
      status: "发布失败",
      statusCode: "4",
      rawResult: { sentinelPresent: null },
    });
    const requeued = db.requeueFailedTasks({ uid });
    assert.equal(requeued.requeuedCount, 1);
    assert.deepEqual(requeued.requeuedIds, [inFlight.localId]);
    assert.ok(requeued.skipped.some((s) => s.localId === failUnknown.localId && s.reason === "sentinel_unknown"));
    assert.equal(db.getPublishTask(inFlight.localId).statusCode, "0");

    // 7. sync_state dead PID & markSyncUnsettled detection
    db.setSyncRunning([uid], { runId: "run-unsettled" });
    db.touchSync("run-unsettled");
    assert.equal(db.getSyncState().looping, 1);
    db.markSyncUnsettled("run-unsettled", "SYNC_SETTLE_FAILED: disk full");
    const unsettled = db.getSyncState();
    assert.equal(unsettled.looping, 0);
    assert.match(unsettled.lastError, /SYNC_SETTLE_FAILED/);

    // Simulate dead owner PID in sync_state
    db.sqlite
      .prepare("UPDATE sync_state SET looping = 1, sync_run_id = 'external-dead', sync_owner_pid = 9999999 WHERE key = 'default'")
      .run();
    const deadState = db.getSyncState();
    assert.equal(deadState.looping, 0);
    assert.match(deadState.lastError, /SYNC_INTERRUPTED/);
  });
});
