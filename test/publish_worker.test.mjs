/**
 * Unit tests for publish_worker.mjs.
 *
 * Covers config-driven pacing & jitter, round-robin account interleaving,
 * CDP PUBLISHED_WITHOUT_ANCHOR freeze/resume, non-cart & visibility passthrough,
 * dry-run safety, real-time progress tailing, sentinel crash handling, and
 * orphan recovery on real SQLite.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, createKeyedMutex, readPublishPause } from "../src/config.mjs";
import { openDb } from "../src/db.mjs";
import {
  addProductLinkOn,
  confirmCartShortTitleOn,
  domCartAddedReady,
  domCoverCheckDone,
  domCoverDialogGone,
  domCoversApplied,
  domSnapshotList,
  inPageClearDouyinOverlays,
  priceMatchesExpected,
  tierPriceMatches,
  uploadCustomCoversOn,
  waitForVideoUploadReadyOn,
} from "../src/ego/publisher.mjs";
import { createAccountService } from "../src/services/account_service.mjs";
import {
  buildEgoBatchPayload,
  classifyPublishOutcome,
  createPublishWorker,
  mapTaskToEgoItem,
  pruneOldPublishRuns,
} from "../src/services/publish_worker.mjs";

const UID_A = "100000000001";
const UID_B = "100000000002";
const UID_C = "100000000003";
const DEMO_PRODUCT_URL = "https://example.com/ecommerce/item?id=8001";

function withTempDb(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-mcp-worker-test-"));
  const db = openDb(path.join(tmpDir, "worker.sqlite"));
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

function seedDemoAccounts(db, config) {
  const accountService = createAccountService({ db, config });
  accountService.addAccount({
    uid: UID_A,
    accountKey: "creator-a",
    displayName: "Demo Creator A",
    douyinId: "demo_dy_a",
    egoProfile: "Profile 1",
  });
  accountService.addAccount({
    uid: UID_B,
    accountKey: "creator-b",
    displayName: "Demo Creator B",
    douyinId: "demo_dy_b",
    egoProfile: "Profile 2",
  });
  accountService.addAccount({
    uid: UID_C,
    accountKey: "creator-c",
    displayName: "Demo Creator C",
    douyinId: "demo_dy_c",
    egoProfile: "Profile 3",
  });
  return accountService;
}

function makeCartTaskInput(uid, batchName, overrides = {}) {
  return {
    uid,
    batchName,
    videoPath: `/tmp/videos/${batchName}.mp4`,
    title: `Demo Title ${batchName}`,
    desc: "Demo description",
    tags: ["snack", "demo"],
    coverPath: "/tmp/covers/v.jpg",
    cover2Path: "/tmp/covers/h.jpg",
    scheduleType: "now",
    platformOptions: {
      item_title: `Demo Title ${batchName}`,
      CAT_linkType: "shop",
      CAT_shop: {
        type: "link",
        promotions: [{ link: DEMO_PRODUCT_URL, shortTitle: "Demo Product" }],
      },
    },
    dyHubMeta: {
      expectedPrice: "19.9",
      productId: "8001",
      productUrl: DEMO_PRODUCT_URL,
      shortTitle: "Demo Product",
    },
    ...overrides,
  };
}

// ================================================================ 1. Pure mapping & classification

test("mapTaskToEgoItem & buildEgoBatchPayload normalize cart, non-cart, visibility, and pacing options", () => {
  const cartRow = {
    local_id: "task-cart-1",
    uid: UID_A,
    batch_name: "demo-batch-01",
    video_path: "/tmp/demo/v1.mp4",
    title: "Crispy Snack",
    desc_text: "Tastes great",
    tags_json: JSON.stringify(["food", "review"]),
    cover_path: "/tmp/demo/cover_v.jpg",
    cover2_path: "/tmp/demo/cover_h.jpg",
    schedule_type: "schedule",
    schedule_time: "2026-07-01 18:00",
    platform_options_json: JSON.stringify({
      CAT_linkType: "shop",
      CAT_shop: {
        type: "link",
        promotions: [{ link: DEMO_PRODUCT_URL, shortTitle: "Crispy Snack" }],
      },
    }),
    dy_hub_meta_json: JSON.stringify({
      expectedPrice: "15.8",
      dryRunStopBeforePublish: true,
    }),
  };

  const cartItem = mapTaskToEgoItem(cartRow, "/tmp/run-01");
  assert.equal(cartItem.localId, "task-cart-1");
  assert.equal(cartItem.requireCart, true);
  assert.equal(cartItem.visibilityType, 0);
  assert.equal(cartItem.productUrl, DEMO_PRODUCT_URL);
  assert.equal(cartItem.productId, "8001");
  assert.equal(cartItem.shortTitle, "Crispy Snack");
  assert.equal(cartItem.expectedPrice, "15.8");
  assert.equal(cartItem.scheduleTime, "2026-07-01 18:00");
  assert.equal(cartItem.dryRunStopBeforePublish, true);
  assert.deepEqual(cartItem.topics, ["food", "review"]);

  const nonCartPrivate = mapTaskToEgoItem({
    localId: "task-nc-1",
    uid: UID_A,
    videoPath: "/tmp/demo/v2.mp4",
    title: "Private Non-Cart",
    platformOptions: { visibility_type: 1 },
  });
  assert.equal(nonCartPrivate.requireCart, false);
  assert.equal(nonCartPrivate.visibilityType, 1);
  assert.equal(nonCartPrivate.coverVerticalPath, null);

  const payload = buildEgoBatchPayload({
    uid: UID_A,
    account: {
      uid: UID_A,
      accountKey: "creator-a",
      douyinId: "demo_dy_a",
      egoProfile: "Profile 1",
    },
    tasks: [cartRow],
    progressFile: "/tmp/run-01/progress.jsonl",
    runDir: "/tmp/run-01",
    minItemCycleMs: 45000,
    itemJitterMs: 10000,
  });
  assert.equal(payload.action, "batch_publish");
  assert.equal(payload.profileId, "Profile 1");
  assert.equal(payload.douyinId, "demo_dy_a");
  assert.equal(payload.accountName, "creator-a");
  assert.equal(payload.minItemCycleMs, 45000);
  assert.equal(payload.itemJitterMs, 10000);
  assert.match(payload.spaceName, /^douyin-publish-creator-a-1items-/);
});

test("classifyPublishOutcome enforces CDP anchor guard, dry-run safety, freeze rules, and null anchor preservation", () => {
  const baseTask = { localId: "t1", maxRetries: 2 };

  // 1. Verified cart publish
  const ok = classifyPublishOutcome(
    {
      ok: true,
      status: "POSTED",
      douyinItemIds: ["7000000000000001001"],
      anchorVerified: true,
      shopDraftId: "draft-1",
    },
    baseTask
  );
  assert.equal(ok.outcome, "SUCCESS");
  assert.equal(ok.freeze, false);
  assert.equal(ok.patch.status, "发布成功");
  assert.equal(ok.patch.statusCode, "2");
  assert.equal(ok.patch.postId, "7000000000000001001");
  assert.equal(ok.patch.anchorVerified, true);

  // 2. PUBLISHED_WITHOUT_ANCHOR -> fail + maxRetries + freeze
  const bare = classifyPublishOutcome(
    {
      ok: false,
      status: "PUBLISHED_WITHOUT_ANCHOR",
      douyinItemIds: ["7000000000000001002"],
      anchorVerified: false,
      spaceName: "sp-bare",
    },
    baseTask
  );
  assert.equal(bare.outcome, "PUBLISHED_WITHOUT_ANCHOR");
  assert.equal(bare.freeze, true);
  assert.equal(bare.handoffSpaceName, "sp-bare");
  assert.equal(bare.patch.status, "发布失败");
  assert.equal(bare.patch.statusCode, "4");
  assert.equal(bare.patch.retryCount, 2);
  assert.equal(bare.patch.anchorVerified, false);

  // 3. ok: true without valid awemeId -> MISSING_AWEME_ID + freeze + anchorVerified null
  const missingId = classifyPublishOutcome(
    { ok: true, status: "POSTED", douyinItemIds: [], anchorVerified: true },
    baseTask
  );
  assert.equal(missingId.outcome, "MISSING_AWEME_ID");
  assert.equal(missingId.freeze, true);
  assert.equal(missingId.patch.anchorVerified, null);

  // 4. Unverified anchorVerified: null stays null (never forged true)
  const unverified = classifyPublishOutcome(
    { ok: true, status: "POSTED", douyinItemIds: ["7000000000000001003"], anchorVerified: null },
    baseTask
  );
  assert.equal(unverified.outcome, "SUCCESS");
  assert.equal(unverified.patch.anchorVerified, null);

  // 5. Dry-run -> 已取消 / statusCode=5
  const dry = classifyPublishOutcome(
    { ok: true, status: "DRY_RUN_STOPPED_BEFORE_PUBLISH", dryRun: true },
    baseTask
  );
  assert.equal(dry.outcome, "DRY_RUN");
  assert.equal(dry.freeze, false);
  assert.equal(dry.patch.status, "已取消");
  assert.equal(dry.patch.statusCode, "5");

  // 6. SKIPPED_ACCOUNT_FROZEN -> requeued to 待发布 / statusCode=0
  const skipped = classifyPublishOutcome(
    {
      ok: false,
      status: "SKIPPED_ACCOUNT_FROZEN",
      freezeReason: "captcha",
      handedOff: true,
      spaceName: "sp-cap",
    },
    baseTask
  );
  assert.equal(skipped.outcome, "REQUEUED_FROZEN");
  assert.equal(skipped.freeze, true);
  assert.equal(skipped.patch.status, "待发布");
  assert.equal(skipped.patch.statusCode, "0");
});

// ================================================================ 2. Round-robin interleaveAccounts

test("publish_worker: interleaveAccounts=true round-robins across accounts, interleaveAccounts=false runs FIFO", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);

    // Enqueue 2 tasks for A, 1 for B, 1 for C
    db.createPublishTask(makeCartTaskInput(UID_A, "rr-a1"));
    db.createPublishTask(makeCartTaskInput(UID_A, "rr-a2"));
    db.createPublishTask(makeCartTaskInput(UID_B, "rr-b1"));
    db.createPublishTask(makeCartTaskInput(UID_C, "rr-c1"));

    const publishedOrder = [];
    let seq = 0;

    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 1,
          interleaveAccounts: true,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        seq += 1;
        publishedOrder.push(payload.uid);
        const ev = {
          localId: payload.items[0].localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: [`700000000000000200${seq}`],
          anchorVerified: true,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    for (let i = 0; i < 4; i += 1) {
      const r = await worker.runOnce();
      assert.equal(r.ran, true);
    }
    assert.equal((await worker.runOnce()).idle, true);

    // Round-robin: A -> B -> C -> A (NOT A -> A -> B -> C!)
    assert.deepEqual(publishedOrder, [UID_A, UID_B, UID_C, UID_A]);
  });

  // Now verify interleaveAccounts: false preserves strict FIFO queue order (A, B, A)
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);
    db.createPublishTask(makeCartTaskInput(UID_A, "fifo-a1"));
    db.createPublishTask(makeCartTaskInput(UID_B, "fifo-b1"));
    db.createPublishTask(makeCartTaskInput(UID_A, "fifo-a2"));

    const order = [];
    let seq = 0;

    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 5,
          interleaveAccounts: false,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        seq += 1;
        order.push({ uid: payload.uid, count: payload.items.length });
        const ev = {
          localId: payload.items[0].localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: [`700000000000000300${seq}`],
          anchorVerified: true,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    assert.equal((await worker.runOnce()).ran, true);
    assert.equal((await worker.runOnce()).ran, true);
    assert.equal((await worker.runOnce()).ran, true);
    assert.deepEqual(order, [
      { uid: UID_A, count: 1 },
      { uid: UID_B, count: 1 },
      { uid: UID_A, count: 1 },
    ]);
  });
});

// ================================================================ 3. Config-driven pacing, jitter & instant stop()

test("publish_worker: reads pacing & jitter from config.publish, enforces inter-batch delay, and stop() interrupts immediately", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);

    // Verify default config values exposed in getStatus()
    const defaultWorker = createPublishWorker({ db, config, accountService });
    const defaultStatus = defaultWorker.getStatus();
    assert.equal(defaultStatus.minIntervalSec, DEFAULT_CONFIG.publish.minIntervalSec);
    assert.equal(defaultStatus.intervalJitterSec, DEFAULT_CONFIG.publish.intervalJitterSec);
    assert.equal(defaultStatus.warmChunkSize, DEFAULT_CONFIG.publish.warmChunkSize);
    assert.equal(defaultStatus.interleaveAccounts, DEFAULT_CONFIG.publish.interleaveAccounts);

    // Fast pacing test with deterministic randFn=0.5 -> 120ms + 0.5*40ms = 140ms
    db.createPublishTask(makeCartTaskInput(UID_A, "pace-1"));
    db.createPublishTask(makeCartTaskInput(UID_A, "pace-2"));

    const callTimestamps = [];
    const seenPayloads = [];
    const pacedWorker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 1,
          pollMs: 50,
          minIntervalSec: 0.12,
          intervalJitterSec: 0.04,
          progressPollMs: 10,
        },
      },
      accountService,
      randFn: () => 0.5,
      runEgoBatch: async (payload) => {
        callTimestamps.push(Date.now());
        seenPayloads.push(payload);
        const ev = {
          localId: payload.items[0].localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: [`700000000000000400${callTimestamps.length}`],
          anchorVerified: true,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    assert.equal((await pacedWorker.runOnce()).ran, true);
    assert.equal((await pacedWorker.runOnce()).ran, true);
    assert.equal(seenPayloads[0].minItemCycleMs, 120);
    assert.equal(seenPayloads[0].itemJitterMs, 40);
    const gap = callTimestamps[1] - callTimestamps[0];
    assert.ok(gap >= 120, `Expected pacing gap >= 120ms, got ${gap}ms`);

    // Long pacing sleep interrupted immediately by stop(), leaving task in 待发布
    const tLong = db.createPublishTask(makeCartTaskInput(UID_A, "pace-long"));
    const longWorker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 1,
          pollMs: 100,
          minIntervalSec: 30,
          intervalJitterSec: 10,
          progressPollMs: 10,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        const ev = {
          localId: payload.items[0].localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: ["7000000000000004099"],
          anchorVerified: true,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    // Run 1st task to arm the 30s pacing window, then enqueue 2nd task and cancel via stop()
    assert.equal((await longWorker.runOnce()).ran, true);
    assert.equal(db.getPublishTask(tLong.localId).status, "发布成功");

    const tWait = db.createPublishTask(makeCartTaskInput(UID_A, "pace-interrupted"));
    const startedStop = Date.now();
    const pending = longWorker.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await longWorker.stop();
    const interruptedRes = await pending;

    assert.equal(interruptedRes.ran, false);
    assert.equal(interruptedRes.interrupted, true);
    assert.ok(Date.now() - startedStop < 1000);
    assert.equal(db.getPublishTask(tWait.localId).status, "待发布");
  });
});

// ================================================================ 4. CDP PUBLISHED_WITHOUT_ANCHOR freeze, non-cart & dry-run

test("publish_worker: freezes on PUBLISHED_WITHOUT_ANCHOR, resumes after unfreeze, supports non-cart and dry-run", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);
    const egoLock = createKeyedMutex();

    const t1 = db.createPublishTask(makeCartTaskInput(UID_A, "anchor-ok"));
    const t2 = db.createPublishTask(makeCartTaskInput(UID_A, "anchor-bare"));
    const t3 = db.createPublishTask(makeCartTaskInput(UID_A, "anchor-after-resume"));

    let callNo = 0;
    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 5,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      egoLock,
      runEgoBatch: async (payload) => {
        callNo += 1;
        if (callNo === 1) {
          const evs = [
            {
              localId: t1.localId,
              ok: true,
              status: "POSTED",
              douyinItemIds: ["7000000000000005001"],
              anchorVerified: true,
              shopDraftId: "sd-1",
            },
            {
              localId: t2.localId,
              ok: false,
              status: "PUBLISHED_WITHOUT_ANCHOR",
              douyinItemIds: ["7000000000000005002"],
              anchorVerified: false,
              handedOff: true,
              frozen: true,
              freezeReason: "PUBLISHED_WITHOUT_ANCHOR: missing cart anchor",
              spaceName: payload.spaceName,
            },
            {
              localId: t3.localId,
              ok: false,
              status: "SKIPPED_ACCOUNT_FROZEN",
              frozen: true,
              freezeReason: "PUBLISHED_WITHOUT_ANCHOR: missing cart anchor",
              handedOff: true,
              spaceName: payload.spaceName,
            },
          ];
          for (const ev of evs) {
            fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
          }
          return {
            ok: false,
            status: "PUBLISHED_WITHOUT_ANCHOR",
            handedOff: true,
            frozen: true,
            freezeReason: "PUBLISHED_WITHOUT_ANCHOR: missing cart anchor",
            spaceName: payload.spaceName,
            items: evs,
          };
        }
        const ev = {
          localId: payload.items[0].localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: ["7000000000000005003"],
          anchorVerified: true,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    const r1 = await worker.runOnce();
    assert.equal(r1.ran, true);
    assert.equal(r1.frozen, true);
    assert.equal(db.getPublishTask(t1.localId).status, "发布成功");
    assert.equal(db.getPublishTask(t2.localId).status, "发布失败");
    assert.equal(db.getPublishTask(t2.localId).anchorVerified, false);
    assert.equal(db.getPublishTask(t3.localId).status, "待发布");
    assert.equal(db.getAccountQueueState(UID_A).frozen, true);

    // Frozen account skipped until resumed
    assert.equal((await worker.runOnce()).idle, true);

    db.resumeAccountQueue(UID_A);
    const r2 = await worker.runOnce();
    assert.equal(r2.ran, true);
    assert.equal(db.getPublishTask(t3.localId).status, "发布成功");

    // Non-cart private task + Dry-run task
    const tNonCart = db.createPublishTask({
      uid: UID_B,
      batchName: "non-cart-priv",
      videoPath: "/tmp/noncart.mp4",
      title: "Private Non-Cart Post",
      platformOptions: { visibility_type: 1 },
    });
    const tDry = db.createPublishTask(
      makeCartTaskInput(UID_C, "dry-run-item", {
        dyHubMeta: {
          productId: "8001",
          productUrl: DEMO_PRODUCT_URL,
          dryRunStopBeforePublish: true,
        },
      })
    );

    const worker2 = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 1,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        const item = payload.items[0];
        if (item.dryRunStopBeforePublish) {
          const ev = {
            localId: item.localId,
            ok: true,
            status: "DRY_RUN_STOPPED_BEFORE_PUBLISH",
            dryRun: true,
          };
          fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
          return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
        }
        assert.equal(item.requireCart, false);
        assert.equal(item.visibilityType, 1);
        const ev = {
          localId: item.localId,
          ok: true,
          status: "POSTED",
          douyinItemIds: ["7000000000000005099"],
          anchorVerified: null,
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
      },
    });

    await worker2.runOnce();
    await worker2.runOnce();

    const savedNonCart = db.getPublishTask(tNonCart.localId);
    assert.equal(savedNonCart.status, "发布成功");
    assert.equal(savedNonCart.anchorVerified, null);

    const savedDry = db.getPublishTask(tDry.localId);
    assert.equal(savedDry.status, "已取消");
    assert.equal(savedDry.statusCode, "5");
    assert.equal(worker2.getStatus().itemsDryRun, 1);
  });
});

// ================================================================ 5. Sentinel crash protection & orphan recovery

test("publish_worker: sentinel crash marks EGO_SUBMIT_STATE_UNKNOWN + freezes; orphan recovery blocks duplicate publish", async () => {
  await withTempDb(async ({ tmpDir, db, config }) => {
    const accountService = seedDemoAccounts(db, config);

    // Part A: runner crashes after writing submit sentinel for c1, before touching c2
    const c1 = db.createPublishTask(makeCartTaskInput(UID_A, "crash-1"));
    const c2 = db.createPublishTask(makeCartTaskInput(UID_A, "crash-2"));

    const crashWorker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 5,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        const sentinelPath = payload.items[0].submittingSentinelPath;
        fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
        fs.writeFileSync(sentinelPath, JSON.stringify({ startedAt: new Date().toISOString() }), "utf8");
        throw new Error("simulated browser process crash");
      },
    });

    const crashRes = await crashWorker.runOnce();
    assert.equal(crashRes.ran, true);
    assert.equal(crashRes.frozen, true);

    const gotC1 = db.getPublishTask(c1.localId);
    assert.equal(gotC1.status, "发布失败");
    assert.equal(gotC1.errorCategory, "EGO_SUBMIT_STATE_UNKNOWN");
    assert.equal(gotC1.retryCount, 2);

    const gotC2 = db.getPublishTask(c2.localId);
    assert.equal(gotC2.status, "待发布");
    assert.equal(db.getAccountQueueState(UID_A).frozen, true);

    // Part B: simulate daemon hard-kill while UID_B task is in 发布中 with sentinel on disk
    const orphanTask = db.createPublishTask(makeCartTaskInput(UID_B, "orphan-sentinel-1"));
    const orphanSentinel = path.join(tmpDir, "publish-runs", "orphan-run", orphanTask.localId, "submitting-sentinel.json");
    fs.mkdirSync(path.dirname(orphanSentinel), { recursive: true });
    fs.writeFileSync(orphanSentinel, JSON.stringify({ phase: "clicking_publish" }), "utf8");

    db.updatePublishTask(orphanTask.localId, {
      status: "发布中",
      statusCode: "1",
      rawResult: { submittingSentinelPath: orphanSentinel },
    });

    const recovered = db.recoverOrphanPublishingTasks({ workDir: tmpDir });
    assert.equal(recovered.recoveredCount, 1);
    assert.deepEqual(recovered.submitUnknownIds, [orphanTask.localId]);
    assert.deepEqual(recovered.frozenUids, [UID_B]);
    assert.equal(db.getAccountQueueState(UID_B).frozen, true);

    // Re-creating the same batchName is deduplicated so orphan cannot double-publish!
    const dupAttempt = db.createPublishTask(makeCartTaskInput(UID_B, "orphan-sentinel-1"));
    assert.equal(dupAttempt.deduplicated, true);
    assert.equal(dupAttempt.localId, orphanTask.localId);
  });
});

test("publish_worker: concurrency=1 rejects overlapping runOnce and tails progress.jsonl in real time", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);
    const t1 = db.createPublishTask(makeCartTaskInput(UID_A, "rt-1"));
    const t2 = db.createPublishTask(makeCartTaskInput(UID_A, "rt-2"));

    let t1CommittedBeforeBatchEnd = false;
    let activeCount = 0;
    let maxConcurrent = 0;

    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 2,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          progressPollMs: 25,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        try {
          fs.appendFileSync(
            payload.progressFile,
            `${JSON.stringify({
              localId: t1.localId,
              ok: true,
              status: "POSTED",
              douyinItemIds: ["7000000000000006001"],
              anchorVerified: true,
            })}\n`,
            "utf8"
          );
          await new Promise((resolve) => setTimeout(resolve, 120));
          t1CommittedBeforeBatchEnd =
            db.getPublishTask(t1.localId).status === "发布成功" &&
            db.getPublishTask(t1.localId).postId === "7000000000000006001";

          fs.appendFileSync(
            payload.progressFile,
            `${JSON.stringify({
              localId: t2.localId,
              ok: true,
              status: "POSTED",
              douyinItemIds: ["7000000000000006002"],
              anchorVerified: true,
            })}\n`,
            "utf8"
          );
          return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [] };
        } finally {
          activeCount -= 1;
        }
      },
    });

    const [r1, rBusy] = await Promise.all([worker.runOnce(), worker.runOnce()]);
    assert.equal(r1.ran, true);
    assert.equal(r1.batchSize, 2);
    assert.equal(rBusy.ran, false);
    assert.equal(rBusy.busy, true);
    assert.equal(maxConcurrent, 1);
    assert.equal(t1CommittedBeforeBatchEnd, true);
    assert.equal(db.getPublishTask(t2.localId).status, "发布成功");
  });
});

// ================================================================ 6. Production publisher & Vcat-grade queue upgrades

test("publisher fixes: tierPriceMatches, hide:.semi-portal, waitForVideoUploadReadyOn & addProductLinkOn transient retry", async () => {
  // 1. tierPriceMatches
  assert.equal(
    tierPriceMatches("编辑商品 售价 ¥9.90 起", { expectedPrice: "29.9", tierPrices: [9.9, 19.9, 29.9] }),
    true,
  );
  assert.equal(
    tierPriceMatches("编辑商品 售价 ¥9.90 起", { expectedPrice: "39.9", tierPrices: [9.9, 19.9, 29.9] }),
    false,
  );
  assert.equal(
    tierPriceMatches("编辑商品 售价 ¥12.90 起", { expectedPrice: "29.9", tierPrices: [9.9, 19.9, 29.9] }),
    false,
  );

  // 2. inPageClearDouyinOverlays hides .semi-portal instead of calling .remove()
  let removedCalled = false;
  const fakePortal = {
    innerText: "tooltip text",
    style: { display: "block" },
    querySelector: () => null,
    remove() {
      removedCalled = true;
    },
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    body: { innerText: "" },
    activeElement: null,
    querySelectorAll(sel) {
      if (sel === ".semi-portal") return [fakePortal];
      return [];
    },
    dispatchEvent() {},
  };
  try {
    const res = inPageClearDouyinOverlays({ preserveModals: true, sendEscape: false });
    assert.equal(res.ok, true);
    assert.equal(removedCalled, false);
    assert.equal(fakePortal.style.display, "none");
    assert.ok(res.actions.includes("hide:.semi-portal"));
  } finally {
    globalThis.document = prevDoc;
  }

  // 3. waitForVideoUploadReadyOn tolerates stalled 检测中99% after upload completes
  let wfCall = 0;
  const mockUploadPage = {
    async waitForFunction(_fn, _arg, _opts) {
      wfCall += 1;
      if (wfCall === 1) return true; // upload complete
      throw new Error("timeout waiting for precheck");
    },
  };
  const uploadRes = await waitForVideoUploadReadyOn(mockUploadPage, {
    uploadTimeoutMs: 1000,
    precheckGraceMs: 50,
  });
  assert.deepEqual(uploadRes, { uploaded: true, precheckDone: false });

  // 4. addProductLinkOn retries transient network toast and succeeds on 2nd attempt
  let snapCall = 0;
  const mockCartPage = {
    async fill() {},
    async waitForTimeout() {},
    async click() {},
    async waitForFunction() {},
    async evaluate() {
      snapCall += 1;
      if (snapCall === 1) {
        return { hasEditModal: false, toastTexts: ["网络不佳，请重试"], dialogTexts: [], modalText: "" };
      }
      return { hasEditModal: true, toastTexts: [], dialogTexts: [], modalText: "编辑商品 售价 ¥19.9" };
    },
  };
  const cartRes = await addProductLinkOn(mockCartPage, [DEMO_PRODUCT_URL], {
    responseTimeoutMs: 100,
    settleMs: 0,
    transientRetries: 2,
    retryDelayMs: 5,
  });
  assert.equal(cartRes.ok, true);
  assert.equal(cartRes.attempts.length, 2);
  assert.equal(cartRes.attempts[0].transient, true);
});

test("publisher fixes (batch 2): 1-decimal price rounding, slow-closing cover recovery & confirmCartShortTitleOn retry", async () => {
  // 1. priceMatchesExpected accepts 1-decimal modal rounding (¥11.99 -> ¥12) while staying strict on 2-decimal displays
  assert.equal(priceMatchesExpected("每单赚¥1.9售价¥12 取消完成编辑", "11.99"), true);
  assert.equal(priceMatchesExpected("售价¥9.9", "9.90"), true);
  for (const [shown, want] of [
    ["¥12", 11.9],
    ["¥11.9", 11.99],
    ["¥12.00", 11.99],
    ["¥13", 11.99],
    ["¥12.1", 11.99],
  ]) {
    assert.equal(priceMatchesExpected(`售价${shown}`, want), false, `${shown} vs ${want}`);
  }
  assert.equal(
    tierPriceMatches("编辑商品 售价¥12 起", { expectedPrice: "19.99", tierPrices: [11.99, 19.99] }),
    true,
  );

  // 2. uploadCustomCoversOn recovers when cover dialog closes slowly but both covers are already applied
  const runSlowCoverCase = async (applied) => {
    const mockPage = {
      async click() {},
      async setInputFiles() {},
      async waitForTimeout() {},
      async evaluate() { return null; },
      async waitForFunction(fn) {
        if (fn === domCoverDialogGone) throw new Error("timeout");
        if (fn === domCoversApplied) {
          if (applied) return true;
          throw new Error("covers not applied");
        }
        return true;
      },
    };
    return uploadCustomCoversOn(mockPage, "v.jpg", "h.jpg", { doneTimeoutMs: 20, settleMs: 0 });
  };
  const slowOk = await runSlowCoverCase(true);
  assert.equal(slowOk.ok, true);
  assert.equal(slowOk.diag?.slowClose, true);
  const slowFail = await runSlowCoverCase(false);
  assert.equal(slowFail.ok, false);

  // 3. confirmCartShortTitleOn: in-modal retry, vanished-modal canReadd flag, and blocked fast-fail
  let wfTry = 0;
  const modalRetryPage = {
    async click() {},
    async waitForTimeout() {},
    async waitForFunction(fn) {
      if (fn === domCartAddedReady) {
        wfTry += 1;
        if (wfTry === 1) throw new Error("timeout");
        return true;
      }
      return true;
    },
    async evaluate(fn) {
      if (fn.name === "domCartSnapshot") return { hasEditModal: true, modalText: "编辑商品", toastTexts: ["请重试"], dialogTexts: [] };
      if (fn === domCartAddedReady) return false;
      return false;
    },
  };
  const cRetry = await confirmCartShortTitleOn(modalRetryPage, "视频同款示例", { confirmTimeoutMs: 20, modalRetries: 1, retryDelayMs: 0 });
  assert.equal(cRetry.ok, true);
  assert.equal(cRetry.attempts.length, 2);

  const vanishedModalPage = {
    async click() {},
    async waitForTimeout() {},
    async waitForFunction() { throw new Error("timeout"); },
    async evaluate(fn) {
      if (fn.name === "domCartSnapshot") return { hasEditModal: false, modalText: "", toastTexts: [], dialogTexts: [] };
      if (fn === domCartAddedReady) return false;
      if (fn.name === "domHasCartInput") return true;
      return false;
    },
  };
  const cVanish = await confirmCartShortTitleOn(vanishedModalPage, "视频同款示例", { confirmTimeoutMs: 20, modalRetries: 1, retryDelayMs: 0 });
  assert.equal(cVanish.ok, false);
  assert.equal(cVanish.canReadd, true);
  assert.equal(cVanish.attempts.length, 1);

  const blockedModalPage = {
    async click() {},
    async waitForTimeout() {},
    async waitForFunction() { throw new Error("timeout"); },
    async evaluate(fn) {
      if (fn.name === "domCartSnapshot") return { hasEditModal: false, modalText: "", toastTexts: ["今日添加商品已达上限"], dialogTexts: [] };
      if (fn === domCartAddedReady) return false;
      return false;
    },
  };
  const cBlocked = await confirmCartShortTitleOn(blockedModalPage, "视频同款示例", { confirmTimeoutMs: 20, modalRetries: 1, retryDelayMs: 0 });
  assert.equal(cBlocked.ok, false);
  assert.equal(cBlocked.blocked, true);
  assert.equal(cBlocked.canReadd, false);
});

test("publish_worker: 3-bucket safe auto-retry with backoff, permanent errors skip breaker, and circuit breaker trips & resumes", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);
    let fakeNow = Date.parse("2026-12-25T10:00:00+08:00");

    // 1. Permanent Bucket B error (CART_PRICE_MISMATCH) -> 0 retry, no freeze, no breaker
    const tPerm = db.createPublishTask(makeCartTaskInput(UID_A, "perm-price"));
    // 2. Transient Bucket C error (sentinel absent) -> auto-retry 60s -> 120s -> terminal fail
    const tRetry = db.createPublishTask(makeCartTaskInput(UID_B, "transient-retry"));
    // 3. Second terminal failure to trip pauseAfterFailures=2
    const tTrip = db.createPublishTask(makeCartTaskInput(UID_C, "trip-breaker", { maxRetries: 0 }));

    let retryAttempt = 0;
    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          warmChunkSize: 1,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          maxRetries: 2,
          retryDelaySec: 60,
          retryBackoffFactor: 2,
          pauseAfterFailures: 2,
          progressPollMs: 10,
        },
      },
      accountService,
      nowMsFn: () => fakeNow,
      runEgoBatch: async (payload) => {
        const item = payload.items[0];
        if (item.localId === tPerm.localId) {
          const ev = {
            localId: item.localId,
            ok: false,
            status: "CART_PRICE_MISMATCH",
            stage: "cart_price_mismatch",
            error: "expected 19.9 got 29.9",
          };
          fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
          return { ok: false, status: "BATCH_PUBLISH_PARTIAL", spaceName: payload.spaceName, items: [ev] };
        }
        if (item.localId === tRetry.localId) {
          retryAttempt += 1;
          const ev = {
            localId: item.localId,
            ok: false,
            status: "FAILED",
            stage: "manage_verify_unknown",
            error: `slow page attempt ${retryAttempt}`,
          };
          fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
          return { ok: false, status: "BATCH_PUBLISH_PARTIAL", spaceName: payload.spaceName, items: [ev] };
        }
        const ev = {
          localId: item.localId,
          ok: false,
          status: "FAILED",
          stage: "draft_check_failed",
          error: "upload page stuck",
        };
        fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
        return { ok: false, status: "BATCH_PUBLISH_PARTIAL", spaceName: payload.spaceName, items: [ev] };
      },
    });

    // Run 1: UID_A permanent price mismatch -> terminal fail, NOT frozen, breaker streak stays 0
    await worker.runOnce();
    const afterPerm = db.getPublishTask(tPerm.localId);
    assert.equal(afterPerm.status, "发布失败");
    assert.equal(afterPerm.errorCategory, "CART_PRICE_MISMATCH");
    assert.equal(db.getAccountQueueState(UID_A).frozen, false);
    assert.equal(worker.getStatus().failStreakCount, 0);

    // Run 2: UID_B transient failure #1 -> requeued to 待发布 with retryCount=1 and +60s nextRetryAt
    await worker.runOnce();
    const afterRetry1 = db.getPublishTask(tRetry.localId);
    assert.equal(afterRetry1.status, "待发布");
    assert.equal(afterRetry1.retryCount, 1);
    assert.equal(afterRetry1.nextRetryAt, "2026-12-25T10:01:00+08:00");
    assert.equal(worker.getStatus().failStreakCount, 0);

    // Run 3: UID_C (maxRetries=0) fails terminally -> failStreak becomes 1 (UID_B still cooling down!)
    await worker.runOnce();
    assert.equal(db.getPublishTask(tTrip.localId).status, "发布失败");
    assert.equal(worker.getStatus().failStreakCount, 1);

    // Before 60s cooldown expires, worker sees idle
    assert.equal((await worker.runOnce()).idle, true);

    // Advance 61s -> UID_B retry #2 -> requeued with retryCount=2 and +120s backoff!
    fakeNow += 61 * 1000;
    await worker.runOnce();
    const afterRetry2 = db.getPublishTask(tRetry.localId);
    assert.equal(afterRetry2.status, "待发布");
    assert.equal(afterRetry2.retryCount, 2);
    assert.equal(afterRetry2.nextRetryAt, "2026-12-25T10:03:01+08:00");

    // Advance 121s -> UID_B exhausts retries -> terminal fail -> trips circuit breaker (failStreak=2)!
    fakeNow += 121 * 1000;
    await worker.runOnce();
    const afterRetry3 = db.getPublishTask(tRetry.localId);
    assert.equal(afterRetry3.status, "发布失败");
    assert.equal(afterRetry3.sentinelPresent, false);
    assert.equal(readPublishPause(config.workDir)?.paused, true);
    assert.equal(readPublishPause(config.workDir)?.by, "worker_circuit_breaker");

    // While paused, worker refuses to claim new tasks
    db.createPublishTask(makeCartTaskInput(UID_A, "blocked-by-pause"));
    const pausedRun = await worker.runOnce();
    assert.equal(pausedRun.ran, false);
    assert.equal(pausedRun.paused, true);

    // retryFailedTasks safely requeues sentinelPresent===false failed tasks; resumeQueue lifts pause
    const requeueRes = worker.retryFailedTasks({ uid: UID_B });
    assert.equal(requeueRes.requeuedCount, 1);
    assert.deepEqual(requeueRes.requeuedIds, [tRetry.localId]);
    assert.equal(db.getPublishTask(tRetry.localId).status, "待发布");
    assert.equal(db.getPublishTask(tRetry.localId).retryCount, 0);

    const resumed = worker.resumeQueue();
    assert.equal(resumed.ok, true);
    assert.equal(resumed.pause.paused, false);
    assert.equal(worker.getStatus().failStreakCount, 0);
  });
});

test("publish_worker: maxConcurrency=2 runs distinct accounts concurrently while keeping same account strictly serial", async () => {
  await withTempDb(async ({ db, config }) => {
    const accountService = seedDemoAccounts(db, config);
    const tA1 = db.createPublishTask(makeCartTaskInput(UID_A, "par-a1"));
    const tA2 = db.createPublishTask(makeCartTaskInput(UID_A, "par-a2"));
    const tB1 = db.createPublishTask(makeCartTaskInput(UID_B, "par-b1"));

    let activeTotal = 0;
    let maxTotal = 0;
    const activePerUid = new Map();
    let maxSameUid = 0;
    let seq = 0;

    const worker = createPublishWorker({
      db,
      config: {
        ...config,
        publish: {
          ...config.publish,
          maxConcurrency: 2,
          warmChunkSize: 1,
          minIntervalSec: 0,
          intervalJitterSec: 0,
          slotStaggerMs: 0,
          progressPollMs: 15,
        },
      },
      accountService,
      runEgoBatch: async (payload) => {
        seq += 1;
        const mySeq = seq;
        activeTotal += 1;
        maxTotal = Math.max(maxTotal, activeTotal);
        const curUid = (activePerUid.get(payload.uid) || 0) + 1;
        activePerUid.set(payload.uid, curUid);
        maxSameUid = Math.max(maxSameUid, curUid);
        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const ev = {
            localId: payload.items[0].localId,
            ok: true,
            status: "POSTED",
            douyinItemIds: [`700000000000000900${mySeq}`],
            anchorVerified: true,
          };
          fs.appendFileSync(payload.progressFile, `${JSON.stringify(ev)}\n`, "utf8");
          return { ok: true, status: "BATCH_PUBLISH_OK", spaceName: payload.spaceName, items: [ev] };
        } finally {
          activeTotal -= 1;
          activePerUid.set(payload.uid, (activePerUid.get(payload.uid) || 1) - 1);
        }
      },
    });

    // Launching 3 concurrent runOnce calls: 2 succeed in parallel (UID_A + UID_B), 3rd returns busy!
    const [r1, r2, r3] = await Promise.all([worker.runOnce(), worker.runOnce(), worker.runOnce()]);
    assert.equal(r1.ran, true);
    assert.equal(r2.ran, true);
    assert.notEqual(r1.uid, r2.uid);
    assert.equal(r3.ran, false);
    assert.equal(r3.busy, true);
    assert.equal(maxTotal, 2);
    assert.equal(maxSameUid, 1);

    // Remaining UID_A task runs next
    const r4 = await worker.runOnce();
    assert.equal(r4.ran, true);
    assert.equal(r4.uid, UID_A);
    assert.equal(db.getPublishTask(tA1.localId).status, "发布成功");
    assert.equal(db.getPublishTask(tA2.localId).status, "发布成功");
    assert.equal(db.getPublishTask(tB1.localId).status, "发布成功");
  });
});

test("3-day audit fixes: vertical-only cover slow-close & fast check, footer empty search, and publish-runs pruning", async () => {
  // 1. uploadCustomCoversOn recovers on slow-closing dialog for vertical-only uploads (horizontalPath=null)
  const slowVertPage = {
    async click() {},
    async setInputFiles() {},
    async waitForTimeout() {},
    async evaluate() { return null; },
    async waitForFunction(fn) {
      if (fn === domCoverDialogGone) throw new Error("timeout");
      if (fn === domCoversApplied) return true;
      return true;
    },
  };
  const slowVertRes = await uploadCustomCoversOn(slowVertPage, "v.jpg", null, { doneTimeoutMs: 20, settleMs: 0 });
  assert.equal(slowVertRes.ok, true);
  assert.equal(slowVertRes.diag?.slowClose, true);

  // 2. domCoverCheckDone returns true immediately for vertical-only uploads with '横封面缺失', stays strict for dual covers
  const box = (w = 1) => ({ getBoundingClientRect: () => ({ width: w, height: w }) });
  const evalCheck = ({ body, slots, hasHorizontal }) => {
    const prev = globalThis.document;
    globalThis.document = {
      body: { innerText: body },
      querySelectorAll: (sel) => (sel.startsWith("button, div") ? slots.map((t) => ({ ...box(), innerText: t })) : []),
    };
    try { return domCoverCheckDone(hasHorizontal); } finally { globalThis.document = prev; }
  };
  assert.equal(evalCheck({ body: "作品未见异常\n封面优化建议 共1条\n横封面缺失\n重新检测", slots: ["竖封面3:4", "横封面4:3"], hasHorizontal: false }), true);
  assert.equal(evalCheck({ body: "封面检测中50%\n横封面缺失", slots: ["竖封面3:4", "横封面4:3"], hasHorizontal: false }), false);
  assert.equal(evalCheck({ body: "作品未见异常\n横封面缺失", slots: ["竖封面3:4", "横封面4:3"], hasHorizontal: true }), false);
  assert.equal(evalCheck({ body: "封面检测通过", slots: ["竖封面3:4", "横封面4:3"], hasHorizontal: true }), true);

  // 3. domSnapshotList does not treat footer empty-search notice as footerLoading
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const emptyFooter = {
    innerText: "没有“示例标题”相关作品",
    getBoundingClientRect: () => ({ width: 200, height: 24 }),
    contains: (el) => el === emptyFooter,
  };
  globalThis.document = {
    body: { innerText: "作品（12）\n没有“示例标题”相关作品" },
    querySelector: (sel) => (sel.includes("搜索") ? { value: "示例标题" } : null),
    querySelectorAll: (sel) => {
      if (sel.includes("footer")) return [emptyFooter];
      if (sel.includes("loading")) return [emptyFooter];
      return [];
    },
  };
  globalThis.location = { href: "https://creator.douyin.com/creator-micro/content/manage", pathname: "/creator-micro/content/manage" };
  try {
    const snap = domSnapshotList();
    assert.equal(snap.footerLoading, false);
    assert.equal(snap.loading, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }

  // 4. pruneOldPublishRuns removes expired dirs while preserving recent, min-kept, active, and protected-sentinel dirs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "douyin-mcp-prune-"));
  try {
    const runsDir = path.join(tmpDir, "publish-runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const nowMs = Date.parse("2026-12-28T20:00:00Z");
    const dayMs = 24 * 3600 * 1000;
    const mk = (name, ageDays, sentinelLid = null) => {
      const p = path.join(runsDir, name);
      fs.mkdirSync(p, { recursive: true });
      if (sentinelLid) {
        const sub = path.join(p, sentinelLid);
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, "submitting-sentinel.json"), "{}", "utf8");
      }
      const dt = new Date(nowMs - ageDays * dayMs);
      fs.utimesSync(p, dt, dt);
    };
    mk("r-recent", 1);
    mk("r-keep-min", 9);
    mk("r-active", 11);
    mk("r-protected", 13, "task-unknown-1");
    mk("r-expired-a", 12);
    mk("r-expired-b", 15, "task-done-1");

    const pr = pruneOldPublishRuns(runsDir, {
      retentionDays: 7,
      keepMinDirs: 2,
      protectedLocalIds: new Set(["task-unknown-1"]),
      activeDirNames: new Set(["r-active"]),
      nowMs,
    });
    assert.equal(pr.scanned, 6);
    assert.equal(pr.removed, 2);
    assert.equal(pr.skippedProtected, 1);
    assert.deepEqual(fs.readdirSync(runsDir).sort(), ["r-active", "r-keep-min", "r-protected", "r-recent"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
