/**
 * Unit tests for account_service, sync_service, visibility_service, and comment_service.
 *
 * Strictly offline (in-memory / temp SQLite + mocked EGO runners).
 * Uses only neutral synthetic accounts and post IDs.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, createKeyedMutex, formatIsoInTimezone } from "../src/config.mjs";
import { openDb } from "../src/db.mjs";
import { createAccountService } from "../src/services/account_service.mjs";
import { createCommentService } from "../src/services/comment_service.mjs";
import {
  createSyncService,
  isCartPublishTask,
  mergePostWithCachedMetadata,
} from "../src/services/sync_service.mjs";
import {
  createVisibilityService,
  isCartProtectedPost,
} from "../src/services/visibility_service.mjs";

const UID_A = "100000000001";
const UID_B = "100000000002";
const POST_1 = "7000000000000000001";
const POST_2 = "7000000000000000002";
const POST_3 = "7000000000000000003";
const POST_4 = "7000000000000000004";
const POST_5 = "7000000000000000005";
const CMT_1 = "7100000000000000001";
const CMT_2 = "7100000000000000002";
const CMT_3 = "7100000000000000003";

function withTempWorkspace(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-mcp-svc-test-"));
  const db = openDb(path.join(tmpDir, "test.sqlite"));
  const config = {
    ...DEFAULT_CONFIG,
    workDir: tmpDir,
    timezone: "Asia/Shanghai",
  };
  return Promise.resolve()
    .then(() => fn({ tmpDir, db, config }))
    .finally(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
}

// ================================================================ 1. account_service.mjs

test("account_service: scanEgoProfiles discovers logged-in profiles, writes cookie-free snapshot, handles save=false", async () => {
  await withTempWorkspace(async ({ tmpDir, db, config }) => {
    const fixedNow = new Date("2026-06-15T04:00:00Z"); // 12:00:00+08:00
    const discoveryCalls = [];

    const accountService = createAccountService({
      db,
      config,
      egoLock: createKeyedMutex(),
      nowFn: () => fixedNow,
      runEgoDiscovery: async (payload) => {
        discoveryCalls.push(payload);
        if (payload.action === "list_profiles") {
          return {
            ok: true,
            profiles: [
              { id: "Profile 1", name: "Work Profile 1", isDefault: true },
              { id: "Profile 2", name: "Work Profile 2", isDefault: false },
            ],
          };
        }
        if (payload.action === "scan_profiles") {
          return {
            ok: true,
            scannedCount: 2,
            loggedInCount: 1,
            profiles: [
              {
                profileId: "Profile 1",
                profileName: "Work Profile 1",
                isDefault: true,
                loggedIn: true,
                status: "OK",
                account: {
                  uid: UID_A,
                  nickname: "DemoCreatorA",
                  douyinId: "demo_dy_001",
                  followerCount: 1200,
                  followingCount: 15,
                  totalFavorited: 5600,
                  awemeCount: 42,
                  loginStatus: "登录有效",
                  cookies: "SHOULD_NEVER_BE_EXPORTED",
                },
                error: null,
              },
              {
                profileId: "Profile 2",
                profileName: "Work Profile 2",
                isDefault: false,
                loggedIn: false,
                status: "NOT_LOGGED_IN",
                account: null,
                error: "redirected to login",
              },
            ],
          };
        }
        if (payload.action === "open_login") {
          return {
            ok: true,
            handedOff: true,
            profileId: payload.profileId || "Profile 2",
            spaceName: "douyin-login-profile2",
            url: "https://creator.douyin.com/",
          };
        }
        return { ok: false, error: "unknown action" };
      },
    });

    // 1. listEgoProfiles
    const listedProfiles = await accountService.listEgoProfiles();
    assert.equal(listedProfiles.ok, true);
    assert.equal(listedProfiles.profiles.length, 2);

    // 2. scanEgoProfiles with save: false must NOT touch DB or write accounts.json
    const dryScan = await accountService.scanEgoProfiles({ save: false });
    assert.equal(dryScan.ok, true);
    assert.equal(dryScan.scannedCount, 2);
    assert.equal(dryScan.loggedInCount, 1);
    assert.equal(dryScan.savedCount, 0);
    assert.equal(dryScan.unauthenticated.length, 1);
    assert.equal(db.listAccounts().list.length, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, "accounts.json")), false);

    // 3. scanEgoProfiles with save: true persists to SQLite + writes cookie-free accounts.json
    const liveScan = await accountService.scanEgoProfiles({ save: true });
    assert.equal(liveScan.ok, true);
    assert.equal(liveScan.savedCount, 1);
    assert.equal(liveScan.loggedIn.length, 1);
    assert.equal(liveScan.loggedIn[0].account.uid, UID_A);
    assert.equal(liveScan.loggedIn[0].account.egoProfile, "Profile 1");
    assert.equal(liveScan.loggedIn[0].account.egoProfileName, "Work Profile 1");

    const snapshotPath = path.join(tmpDir, "accounts.json");
    assert.equal(fs.existsSync(snapshotPath), true);
    const snapshotText = fs.readFileSync(snapshotPath, "utf8");
    assert.ok(!snapshotText.includes("SHOULD_NEVER_BE_EXPORTED"));
    const snapshot = JSON.parse(snapshotText);
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(snapshot.accounts[0].uid, UID_A);

    // 4. openAccountLogin hands off browser window
    const loginRes = await accountService.openAccountLogin({ profileId: "Profile 2" });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.handedOff, true);
    assert.equal(loginRes.profileId, "Profile 2");
    assert.equal(loginRes.url, "https://creator.douyin.com/");
  });
});

test("account_service: addAccount, resolveAccount, listAccounts, import/export, removeAccount, verifyAccounts", async () => {
  await withTempWorkspace(async ({ tmpDir, db, config }) => {
    const accountService = createAccountService({
      db,
      config,
      runCreatorApi: async (payload) => {
        if (payload.expectedUid === UID_A) {
          return {
            ok: true,
            loginStatus: "登录有效",
            account: {
              uid: UID_A,
              nickname: "DemoCreatorA",
              douyinId: "demo_dy_001",
              followerCount: 2500,
              awemeCount: 88,
              loginStatus: "登录有效",
            },
          };
        }
        return {
          ok: false,
          status: "AUTH_REQUIRED",
          loginStatus: "登录失效",
          error: "session expired",
        };
      },
    });

    // Add two accounts
    const addedA = accountService.addAccount({
      uid: UID_A,
      accountKey: "creator-a",
      displayName: "Demo Creator A",
      douyinId: "demo_dy_001",
      egoProfile: "Profile 1",
      egoProfileName: "Alpha",
      cartDailyMax: 8,
    });
    assert.equal(addedA.ok, true);
    assert.equal(addedA.created, true);

    const addedB = accountService.addAccount({
      uid: UID_B,
      accountKey: "creator-b",
      displayName: "Demo Creator B",
      douyinId: "demo_dy_002",
      egoProfile: "Profile 2",
      egoProfileName: "Beta",
      cartDailyMax: 12,
    });
    assert.equal(addedB.ok, true);

    // Resolve by uid, accountKey, displayName, douyinId, egoProfile (and case-insensitive)
    assert.equal(accountService.resolveAccount(UID_A)?.uid, UID_A);
    assert.equal(accountService.resolveAccount("creator-a")?.uid, UID_A);
    assert.equal(accountService.resolveAccount("DEMO CREATOR A")?.uid, UID_A);
    assert.equal(accountService.resolveAccount("demo_dy_001")?.uid, UID_A);
    assert.equal(accountService.resolveAccount("Profile 1")?.uid, UID_A);
    assert.equal(accountService.getAccount("non-existent"), null);

    // listAccounts enriches with queue freeze state + cartSlotsToday
    db.freezeAccountQueue(UID_B, { reason: "manual_pause", handoffSpaceName: "space-b" });
    const listed = accountService.listAccounts();
    assert.equal(listed.list.length, 2);
    const rowB = listed.list.find((a) => a.uid === UID_B);
    assert.equal(rowB.frozen, true);
    assert.equal(rowB.freezeReason, "manual_pause");
    assert.ok(Array.isArray(listed.queueStates));
    assert.equal(typeof listed.cartSlotsToday, "object");

    // verifyAccounts updates DB loginStatus
    const verifyRes = await accountService.verifyAccounts(["creator-a", "creator-b"]);
    assert.equal(verifyRes.ok, false);
    assert.equal(verifyRes.accounts.length, 2);
    assert.equal(verifyRes.accounts[0].loginStatus, "登录有效");
    assert.equal(verifyRes.accounts[0].followerCount, 2500);
    assert.equal(verifyRes.accounts[1].loginStatus, "登录失效");
    assert.equal(accountService.getAccount(UID_B).loginStatus, "登录失效");

    // exportAccountsJson + removeAccount + importAccountsJson (never imports cookies)
    const exportPath = path.join(tmpDir, "team-accounts.json");
    const exported = accountService.exportAccountsJson(exportPath);
    assert.equal(exported.ok, true);
    assert.equal(exported.count, 2);

    const removed = accountService.removeAccount("creator-b");
    assert.equal(removed.ok, true);
    assert.equal(removed.uid, UID_B);
    assert.equal(accountService.getAccount(UID_B), null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, "accounts.json"), "utf8")).accounts.length, 1);

    // Inject fake cookie field into exported file and re-import -> must ignore cookie field
    const exportedJson = JSON.parse(fs.readFileSync(exportPath, "utf8"));
    exportedJson.accounts[1].cookies = "secret-cookie-value";
    fs.writeFileSync(exportPath, JSON.stringify(exportedJson, null, 2), "utf8");

    const imported = accountService.importAccountsJson(exportPath);
    assert.equal(imported.ok, true);
    assert.equal(imported.importedCount, 2);
    assert.equal(accountService.getAccount(UID_B)?.egoProfile, "Profile 2");
    assert.ok(!fs.readFileSync(path.join(tmpDir, "accounts.json"), "utf8").includes("secret-cookie-value"));
  });
});

// ================================================================ 2. sync_service.mjs

test("sync_service: startPostSync concurrency guard, serial sync, partial failure preserves lastSuccess", async () => {
  await withTempWorkspace(async ({ db, config }) => {
    const accountService = createAccountService({ db, config });
    accountService.addAccount({
      uid: UID_A,
      accountKey: "acct-a",
      displayName: "Creator A",
      douyinId: "dy_a",
      egoProfile: "Profile 1",
    });
    accountService.addAccount({
      uid: UID_B,
      accountKey: "acct-b",
      displayName: "Creator B",
      douyinId: "dy_b",
      egoProfile: "Profile 2",
    });

    const fixedNow = new Date("2026-06-15T04:00:00Z");
    const runOrder = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let failB = false;

    const syncService = createSyncService({
      db,
      config,
      accountService,
      nowFn: () => fixedNow,
      runCreatorApi: async (payload) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        runOrder.push(payload.expectedUid);
        if (runOrder.length === 1) await firstGate;
        inFlight -= 1;

        if (failB && payload.expectedUid === UID_B) {
          return {
            ok: false,
            status: "AUTH_REQUIRED",
            loginStatus: "登录失效",
            error: "account B expired",
          };
        }

        return {
          ok: true,
          loginStatus: "登录有效",
          account: {
            uid: payload.expectedUid,
            nickname: payload.accountKey,
            douyinId: payload.douyinId,
            followerCount: 100,
            loginStatus: "登录有效",
          },
          posts: [
            {
              uid: payload.expectedUid,
              postId: payload.expectedUid === UID_A ? POST_1 : POST_2,
              title: `Post for ${payload.accountKey}`,
              desc: `Desc for ${payload.accountKey}`,
              postTs: Math.floor(fixedNow.getTime() / 1000) - 3600,
              postTime: formatIsoInTimezone(fixedNow.getTime() - 3600000, config.timezone),
              statusText: "已发布",
              visible: "1",
              status: "102",
              hasGoods: true,
              withGoods: true,
            },
          ],
          total: 1,
        };
      },
    });

    // Trigger background sync
    const start1 = await syncService.startPostSync({ uids: ["acct-a", "acct-b"] });
    assert.equal(start1.started, true);
    assert.deepEqual(start1.uids, [UID_A, UID_B]);
    assert.equal(syncService.getPostSync().looping, 1);

    // Concurrent re-entry blocked
    const start2 = await syncService.startPostSync({ uids: ["acct-a"] });
    assert.equal(start2.started, false);
    assert.equal(start2.alreadyRunning, true);

    releaseFirst();
    const res1 = await syncService.waitForCurrentSync();
    assert.equal(res1.ok, true);
    assert.equal(res1.totalPosts, 2);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(runOrder, [UID_A, UID_B]);

    const afterOk = syncService.getPostSync();
    assert.equal(afterOk.looping, 0);
    assert.equal(afterOk.localCount.posts, 2);
    assert.ok(afterOk.task.lastSuccess.endsWith("+08:00"));

    // Partial failure must preserve previous lastSuccess and record only succeededUids
    const prevSuccess = afterOk.task.lastSuccess;
    failB = true;
    const res2 = await syncService.syncAccountsNow([UID_A, UID_B]);
    assert.equal(res2.ok, false);
    assert.deepEqual(res2.succeededUids, [UID_A]);
    assert.deepEqual(res2.failedUids, [UID_B]);

    const afterPartial = syncService.getPostSync();
    assert.equal(afterPartial.task.lastSuccess, prevSuccess);
    assert.deepEqual(afterPartial.task.uids, [UID_A]);
    assert.match(afterPartial.lastError, /account B expired/);
  });
});

test("sync_service: mergePostWithCachedMetadata, getPostLive, and checkCartGoods classification", async () => {
  await withTempWorkspace(async ({ db, config }) => {
    const now = new Date("2026-06-15T10:00:00Z");
    const settledTs = Math.floor((now.getTime() - 30 * 60 * 1000) / 1000);
    const freshTs = Math.floor((now.getTime() - 3 * 60 * 1000) / 1000);

    const accountService = createAccountService({ db, config });
    accountService.addAccount({
      uid: UID_A,
      accountKey: "acct-a",
      displayName: "Creator A",
      egoProfile: "Profile 1",
    });

    db.upsertPosts(UID_A, [
      {
        uid: UID_A,
        postId: POST_1,
        title: "Cart OK Post",
        desc: "Cart OK Desc",
        postTs: settledTs,
        postTime: formatIsoInTimezone(settledTs, config.timezone),
        durationMs: 25000,
        hasGoods: true,
        withGoods: true,
        withFusionGoods: false,
        inReviewing: false,
      },
      {
        uid: UID_A,
        postId: POST_2,
        title: "Fusion Only Post",
        postTs: settledTs,
        postTime: formatIsoInTimezone(settledTs, config.timezone),
        hasGoods: true,
        withGoods: false,
        withFusionGoods: true,
        inReviewing: false,
      },
      {
        uid: UID_A,
        postId: POST_3,
        title: "Missing Cart Post",
        postTs: settledTs,
        postTime: formatIsoInTimezone(settledTs, config.timezone),
        hasGoods: false,
        withGoods: false,
        withFusionGoods: false,
        inReviewing: false,
      },
      {
        uid: UID_A,
        postId: POST_4,
        title: "Fresh Cart Post",
        postTs: freshTs,
        postTime: formatIsoInTimezone(freshTs, config.timezone),
        hasGoods: false,
        withGoods: false,
        withFusionGoods: false,
        inReviewing: false,
      },
      {
        uid: UID_A,
        postId: POST_5,
        title: "Non-Cart Organic Post",
        postTs: settledTs,
        postTime: formatIsoInTimezone(settledTs, config.timezone),
        hasGoods: false,
        withGoods: false,
        withFusionGoods: false,
        inReviewing: false,
      },
    ]);

    // Attribute POST_3 and POST_4 to cart publish tasks; POST_5 is organic non-cart
    db.createPublishTask({
      uid: UID_A,
      batchName: "batch-cart-3",
      videoPath: "/tmp/v3.mp4",
      title: "Missing Cart Post",
      status: "发布成功",
      statusCode: "2",
      postId: POST_3,
      platformOptions: {
        CAT_linkType: "shop",
        CAT_shop: { type: "link", promotions: [{ link: "https://example.com/item?id=9001" }] },
      },
    });
    db.createPublishTask({
      uid: UID_A,
      batchName: "batch-cart-4",
      videoPath: "/tmp/v4.mp4",
      title: "Fresh Cart Post",
      status: "发布成功",
      statusCode: "2",
      postId: POST_4,
      dyHubMeta: { productId: "9002" },
    });

    assert.equal(isCartPublishTask({ dyHubMeta: { productUrl: "https://example.com/p" } }), true);
    assert.equal(isCartPublishTask({ platformOptions: { visibility_type: 1 } }), false);

    // Sparse live readback without hasAwemeMetadata preserves cached metadata
    const merged = mergePostWithCachedMetadata(
      { uid: UID_A, postId: POST_1, title: "", postTs: 0, hasAwemeMetadata: false, view: 888 },
      db.getPost(UID_A, POST_1),
      UID_A,
      POST_1
    );
    assert.equal(merged.title, "Cart OK Post");
    assert.equal(merged.durationMs, 25000);
    assert.equal(merged.withGoods, true);
    assert.equal(merged.view, 888);

    const syncService = createSyncService({
      db,
      config,
      accountService,
      nowFn: () => now,
      runCreatorApi: async (payload) => {
        if (payload.action === "get_post") {
          return {
            ok: true,
            post: {
              uid: UID_A,
              postId: payload.ids[0],
              title: "",
              postTs: 0,
              view: 999,
              hasAwemeMetadata: false,
            },
          };
        }
        return { ok: true };
      },
    });

    const live = await syncService.getPostLive("acct-a", POST_1);
    assert.equal(live.ok, true);
    assert.equal(live.live, true);
    assert.equal(live.title, "Cart OK Post");
    assert.equal(live.view, 999);

    const cartCheck = await syncService.checkCartGoods({ uids: ["acct-a"], hours: 24 });
    assert.equal(cartCheck.ok, false);
    assert.equal(cartCheck.summary.ok, 1);
    assert.equal(cartCheck.okPosts[0].postId, POST_1);
    assert.equal(cartCheck.summary.missing, 1);
    assert.equal(cartCheck.missing[0].postId, POST_3);
    assert.equal(cartCheck.summary.unknown, 2);
    assert.ok(cartCheck.unknown.some((u) => u.postId === POST_2 && u.reason === "fusion_goods_only"));
    assert.ok(cartCheck.unknown.some((u) => u.postId === POST_4 && u.reason === "not_settled_yet"));
    assert.equal(cartCheck.summary.nonCartSkipped, 1);
    assert.equal(cartCheck.nonCartSkipped[0].postId, POST_5);
  });
});

// ================================================================ 3. visibility_service.mjs

test("visibility_service: enforces cart-hide protection lock, cold-cache lock, shared egoLock, and batch task updates", async () => {
  await withTempWorkspace(async ({ db, config }) => {
    const egoLock = createKeyedMutex();
    const accountService = createAccountService({ db, config, egoLock });
    accountService.addAccount({
      uid: UID_A,
      accountKey: "acct-a",
      displayName: "Creator A",
      egoProfile: "Profile 1",
    });

    db.upsertPosts(UID_A, [
      {
        uid: UID_A,
        postId: POST_1,
        title: "Cart Video",
        hasGoods: true,
        withGoods: true,
        visible: "1",
        statusText: "已发布",
      },
      {
        uid: UID_A,
        postId: POST_2,
        title: "Non-Cart Video",
        hasGoods: false,
        withGoods: false,
        visible: "1",
        statusText: "已发布",
      },
    ]);

    // Cold-cache cart post: absent from posts table, present in publish_tasks
    db.createPublishTask({
      uid: UID_A,
      batchName: "cold-cart",
      videoPath: "/tmp/cold.mp4",
      title: "Cold Cart",
      status: "发布成功",
      statusCode: "2",
      postId: POST_3,
      platformOptions: {
        CAT_linkType: "shop",
        CAT_shop: { type: "link", promotions: [{ shortTitle: "Demo Snack" }] },
      },
    });

    assert.equal(isCartProtectedPost({ hasGoods: true }), true);
    assert.equal(isCartProtectedPost({ hasGoods: false }), false);

    const apiCalls = [];
    const visService = createVisibilityService({
      db,
      config,
      accountService,
      egoLock,
      runCreatorApi: async (payload) => {
        apiCalls.push(payload);
        return {
          ok: true,
          verified: true,
          readbackSource: "work_list+item_mget",
          visible: payload.visible,
          visibilityType: payload.visibilityType,
        };
      },
    });

    // 1. Cart post blocked by default
    const blocked1 = await visService.setPostVisibility({
      uid: "acct-a",
      postId: POST_1,
      visible: 3,
    });
    assert.equal(blocked1.ok, false);
    assert.equal(blocked1.blocked, true);
    assert.equal(blocked1.code, "CART_HIDE_BLOCKED");
    assert.equal(apiCalls.length, 0);

    // 2. Cold-cache cart post also blocked
    const blockedCold = await visService.setPostVisibility({
      uid: UID_A,
      postId: POST_3,
      visible: 3,
    });
    assert.equal(blockedCold.ok, false);
    assert.equal(blockedCold.code, "CART_HIDE_BLOCKED");
    assert.equal(apiCalls.length, 0);

    // 3. Making cart post public (visible=1) is allowed
    const pubAllowed = await visService.setPostVisibility({
      uid: UID_A,
      postId: POST_1,
      visible: 1,
    });
    assert.equal(pubAllowed.ok, true);
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].visibilityType, 0);

    // 4. Explicit allowCartHide: true bypasses protection
    const forced = await visService.setPostVisibility({
      uid: UID_A,
      postId: POST_1,
      visible: 3,
      allowCartHide: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[1].visibilityType, 1);

    // 5. Batch task on non-cart post succeeds and updates local DB
    const batch = await visService.createUpdateVisibleSingleTask({
      uid: "acct-a",
      postIds: [POST_2],
      visible: 3,
      interval: 0,
      wait: true,
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.successCount, 1);
    const stored = db.getPost(UID_A, POST_2);
    assert.equal(stored.visible, "3");
    assert.equal(stored.isPrivate, true);
    assert.equal(stored.statusText, "仅自己可见");

    const taskRow = visService.getBatchTask({ taskId: batch.taskId });
    assert.equal(taskRow.status, "已完成");
    const records = visService.listBatchTaskRecords({ taskId: batch.taskId, uid: UID_A });
    assert.equal(records.list.length, 1);
    assert.equal(records.list[0].result, "成功");
  });
});

// ================================================================ 4. comment_service.mjs

test("comment_service: sync, CRUD, DOUYIN_WEB_TOP_UNSUPPORTED, skipHasTop, and interval throttling", async () => {
  await withTempWorkspace(async ({ db, config }) => {
    const accountService = createAccountService({ db, config });
    accountService.addAccount({
      uid: UID_A,
      accountKey: "acct-a",
      displayName: "Creator A",
      egoProfile: "Profile 1",
    });

    const now = new Date("2026-06-15T06:00:00Z");
    const postTs = Math.floor(now.getTime() / 1000) - 7200;

    db.upsertPosts(UID_A, [
      {
        uid: UID_A,
        postId: POST_1,
        title: "Post With Pinned Comment",
        postTs,
        postTime: formatIsoInTimezone(postTs, config.timezone),
        comment: 2,
      },
      {
        uid: UID_A,
        postId: POST_2,
        title: "Post Without Pinned Comment",
        postTs: postTs - 60,
        postTime: formatIsoInTimezone(postTs - 60, config.timezone),
        comment: 1,
      },
      {
        uid: UID_A,
        postId: POST_3,
        title: "Third Post",
        postTs: postTs - 120,
        postTime: formatIsoInTimezone(postTs - 120, config.timezone),
        comment: 0,
      },
    ]);

    const sleeps = [];
    const actions = [];

    const commentService = createCommentService({
      db,
      config: {
        ...config,
        comments: {
          defaultLimitPerPost: 15,
          maxPostsPerAccount: 10,
          batchIntervalSec: 12,
        },
      },
      accountService,
      nowFn: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      randFn: () => 0,
      runCreatorApi: async (payload) => {
        actions.push(payload);
        if (payload.action === "sync_comments") {
          return {
            ok: true,
            comments: [
              {
                uid: UID_A,
                commentId: CMT_1,
                postId: POST_1,
                text: "Pinned author comment",
                authorUid: UID_A,
                authorNickname: "Creator A",
                isAuthor: true,
                isTop: true,
                createTs: postTs + 10,
                diggCount: 5,
                replyCount: 0,
                parentId: "0",
              },
              {
                uid: UID_A,
                commentId: CMT_2,
                postId: POST_2,
                text: "How much is this?",
                authorUid: "200000000001",
                authorNickname: "Viewer One",
                isAuthor: false,
                isTop: false,
                createTs: postTs + 20,
                diggCount: 1,
                replyCount: 0,
                repliedByAuthor: false,
                parentId: "0",
              },
            ],
            postSummaries: [],
          };
        }
        if (payload.action === "post_comment") {
          return {
            ok: true,
            commentId: "7100000000000000901",
            comment: {
              uid: UID_A,
              commentId: "7100000000000000901",
              postId: payload.postId,
              text: payload.content,
              authorUid: UID_A,
              authorNickname: "Creator A",
              isAuthor: true,
              createTs: Math.floor(now.getTime() / 1000),
              parentId: "0",
            },
          };
        }
        if (payload.action === "reply_comment") {
          return {
            ok: true,
            replyCommentId: CMT_3,
            reply: {
              uid: UID_A,
              commentId: CMT_3,
              postId: payload.postId,
              text: payload.content,
              authorUid: UID_A,
              authorNickname: "Creator A",
              isAuthor: true,
              createTs: Math.floor(now.getTime() / 1000),
              parentId: payload.commentId,
            },
          };
        }
        if (payload.action === "like_comment") {
          return { ok: true };
        }
        if (payload.action === "delete_comment") {
          return { ok: true };
        }
        return { ok: false, error: "unexpected action" };
      },
    });

    // 1. syncComments + listComments + getCommentSummary
    const syncRes = await commentService.syncComments({ uids: ["acct-a"] });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.totalFetched, 2);

    const listed = await commentService.listComments({ uid: "acct-a", includeAuthor: true });
    assert.equal(listed.list.length, 2);

    const summary = await commentService.getCommentSummary({ uids: ["acct-a"] });
    assert.equal(summary.totalCount, 1);
    assert.equal(summary.unrepliedCount, 1);

    // 2. setTopComment returns transparent DOUYIN_WEB_TOP_UNSUPPORTED
    const topRes = commentService.setTopComment({ uid: UID_A, commentId: CMT_2 });
    assert.equal(topRes.ok, false);
    assert.equal(topRes.unsupported, true);
    assert.equal(topRes.code, "DOUYIN_WEB_TOP_UNSUPPORTED");

    // 3. likeComment + cancel like updates diggCount cleanly
    const liked = await commentService.likeComment({ uid: UID_A, commentId: CMT_2 });
    assert.equal(liked.ok, true);
    assert.equal(liked.liked, true);
    assert.equal(db.getComment(UID_A, CMT_2).diggCount, 2);

    const unliked = await commentService.likeComment({
      uid: UID_A,
      commentId: CMT_2,
      cancel: true,
    });
    assert.equal(unliked.ok, true);
    assert.equal(unliked.liked, false);
    assert.equal(db.getComment(UID_A, CMT_2).diggCount, 1);

    // 4. createPostCommentTask: skipHasTop skips POST_1, posts on POST_2 & POST_3,
    //    uses config.comments.batchIntervalSec (12s) for throttling, and notes topIgnored
    const postBatch = await commentService.createPostCommentTask({
      uids: ["acct-a"],
      rangeType: "all",
      comments: ["Thanks for watching!"],
      skipHasTop: true,
      isTop: true,
      wait: true,
    });
    assert.equal(postBatch.ok, true);
    assert.equal(postBatch.totalCount, 3);
    assert.equal(postBatch.skippedCount, 1);
    assert.equal(postBatch.successCount, 3);
    assert.equal(postBatch.detail.topIgnored, true);
    // 3 posts -> 2 sleeps between iterations, each 12000ms from config.comments.batchIntervalSec
    assert.deepEqual(sleeps, [12000, 12000]);

    const postCommentCalls = actions.filter((a) => a.action === "post_comment");
    assert.equal(postCommentCalls.length, 2);
    assert.deepEqual(
      postCommentCalls.map((a) => a.postId),
      [POST_2, POST_3]
    );

    // 5. createReplyCommentTask replies to unreplied viewer comment CMT_2
    sleeps.length = 0;
    const replyBatch = await commentService.createReplyCommentTask({
      uids: ["acct-a"],
      rangeType: "all",
      comments: ["Check the cart link below!"],
      unrepliedOnly: true,
      interval: 7,
      wait: true,
    });
    assert.equal(replyBatch.ok, true);
    assert.equal(replyBatch.totalCount, 1);
    assert.equal(replyBatch.successCount, 1);
    assert.equal(db.getComment(UID_A, CMT_2).repliedByAuthor, true);

    // 6. deleteComment marks cached comment deleted
    const delRes = await commentService.deleteComment({ uid: UID_A, commentId: CMT_2 });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.equal(db.getComment(UID_A, CMT_2).isDelete, true);
  });
});

test("comment_service: selectTargetPosts honors custom config.timezone for range and before queries", async () => {
  await withTempWorkspace(async ({ db, config }) => {
    const laConfig = { ...config, timezone: "America/Los_Angeles" };
    const accountService = createAccountService({ db, config: laConfig });
    accountService.addAccount({
      uid: UID_A,
      accountKey: "acct-la",
      displayName: "Creator LA",
      egoProfile: "Profile 1",
    });

    // 2026-06-15 10:00:00 America/Los_Angeles (PDT, -07:00) == 2026-06-15T17:00:00Z
    // 2026-06-15 10:00:00 Asia/Shanghai (+08:00) == 2026-06-15T02:00:00Z
    const laMorningSec = Math.trunc(Date.parse("2026-06-15T17:00:00Z") / 1000);
    const shanghaiMorningSec = Math.trunc(Date.parse("2026-06-15T02:00:00Z") / 1000);

    db.upsertPosts(UID_A, [
      {
        uid: UID_A,
        postId: POST_1,
        title: "LA Morning Post",
        postTs: laMorningSec,
        postTime: formatIsoInTimezone(laMorningSec, laConfig.timezone),
      },
      {
        uid: UID_A,
        postId: POST_2,
        title: "Shanghai Morning Post",
        postTs: shanghaiMorningSec,
        postTime: formatIsoInTimezone(shanghaiMorningSec, laConfig.timezone),
      },
    ]);

    const postedIds = [];
    const commentService = createCommentService({
      db,
      config: laConfig,
      accountService,
      sleepFn: async () => {},
      runCreatorApi: async (payload) => {
        if (payload.action === "post_comment") {
          postedIds.push(payload.postId);
          return { ok: true, commentId: "7100000000000000991" };
        }
        return { ok: true };
      },
    });

    // Naive wall-clock range "2026-06-15 09:00" .. "2026-06-15 11:00" in America/Los_Angeles
    // must select ONLY POST_1 (17:00Z), NOT POST_2 (02:00Z which would match under hardcoded +08:00)
    const rangeRes = await commentService.createPostCommentTask({
      uids: ["acct-la"],
      rangeType: "range",
      startTime: "2026-06-15 09:00",
      endTime: "2026-06-15 11:00",
      comments: ["Timezone-aware comment"],
      wait: true,
    });
    assert.equal(rangeRes.ok, true);
    assert.equal(rangeRes.totalCount, 1);
    assert.deepEqual(postedIds, [POST_1]);

    // Naive beforeTime "2026-06-15 00:00" in America/Los_Angeles (07:00Z)
    // must select ONLY POST_2 (02:00Z), NOT POST_1 (17:00Z)
    postedIds.length = 0;
    const beforeRes = await commentService.createPostCommentTask({
      uids: ["acct-la"],
      rangeType: "before",
      beforeTime: "2026-06-15 00:00",
      comments: ["Before midnight LA"],
      wait: true,
    });
    assert.equal(beforeRes.ok, true);
    assert.equal(beforeRes.totalCount, 1);
    assert.deepEqual(postedIds, [POST_2]);
  });
});
