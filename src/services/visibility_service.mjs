/**
 * Douyin post visibility management service with cart-post hide protection.
 *
 * Refuses hiding any post carrying shopping-cart goods (checked against both
 * cached `posts` and `publish_tasks`) unless `allowCartHide: true` is passed
 * explicitly or configured via `config.visibility.allowCartHideDefault`.
 */

import {
  DEFAULT_CONFIG,
  createSerialBatchRunner,
  formatIsoInTimezone,
} from "../config.mjs";
import {
  execCreatorApiSubprocess,
  mapVisibilityToDouyin,
} from "../ego/creator_api.mjs";
import { isCartPublishTask, mergePostWithCachedMetadata } from "./sync_service.mjs";

const AWEME_ID_RE = /^\d{15,22}$/;

const defaultSleep = (ms) =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

function toCleanString(value, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

export function normalizeVisibleArg(visible) {
  const mapped = mapVisibilityToDouyin(visible);
  const canonicalVisible = String(
    mapped.visible ??
      mapped.canonicalVisible ??
      (mapped.douyinVisibilityType === 0 ? "1" : mapped.douyinVisibilityType === 2 ? "2" : "3")
  );
  return {
    ...mapped,
    visible: canonicalVisible,
  };
}

export function isCartProtectedPost(post) {
  if (!post || typeof post !== "object") return false;
  const flags = [
    post.hasGoods,
    post.has_goods,
    post.withGoods,
    post.with_goods,
    post.withFusionGoods,
    post.with_fusion_goods,
  ];
  return flags.some((flag) => flag === true || flag === 1);
}

export function createVisibilityService({
  db,
  config = DEFAULT_CONFIG,
  accountService = null,
  egoLock = null,
  runCreatorApi = execCreatorApiSubprocess,
  nowFn = () => new Date(),
  sleepFn = defaultSleep,
} = {}) {
  if (!db) {
    throw new Error("createVisibilityService requires a db instance");
  }

  const lock =
    egoLock && typeof egoLock.withLock === "function"
      ? egoLock
      : { withLock: (_key, fn) => fn() };

  const batchRunner = createSerialBatchRunner(db);
  const timezone = toCleanString(config?.timezone, DEFAULT_CONFIG.timezone || "Asia/Shanghai");
  const allowCartHideDefault = Boolean(
    config?.visibility?.allowCartHideDefault ??
      DEFAULT_CONFIG.visibility?.allowCartHideDefault ??
      false
  );

  function buildCreatorApiOpts() {
    const browser = config?.browser || {};
    return {
      egoBin: browser.egoBin || DEFAULT_CONFIG.browser?.egoBin || "ego-browser",
      timeoutMs: browser.subprocessTimeoutMs || DEFAULT_CONFIG.browser?.subprocessTimeoutMs || 120000,
      requestTimeoutMs: browser.requestTimeoutMs || DEFAULT_CONFIG.browser?.requestTimeoutMs || 15000,
      budgetMs: browser.budgetMs || DEFAULT_CONFIG.browser?.budgetMs || 50000,
      timezone,
    };
  }

  async function resolveAccountFromStore(uidOrAlias) {
    const query = toCleanString(uidOrAlias);
    if (!query) return null;

    if (accountService && typeof accountService.resolveAccount === "function") {
      const hit = await accountService.resolveAccount(query);
      if (hit) {
        return {
          uid: toCleanString(hit.uid),
          accountKey: toCleanString(hit.accountKey ?? hit.account_key),
          douyinId: toCleanString(hit.douyinId ?? hit.douyin_id),
          egoProfile: toCleanString(hit.egoProfile ?? hit.ego_profile),
        };
      }
    }

    const rows = db.listAccounts?.({ pageSize: 500 })?.list || [];
    const fields = [
      "uid",
      "accountKey",
      "account_key",
      "displayName",
      "display_name",
      "nickname",
      "douyinId",
      "douyin_id",
      "egoProfile",
      "ego_profile",
    ];
    const hit =
      rows.find((row) => fields.some((field) => toCleanString(row?.[field]) === query)) ||
      rows.find((row) =>
        fields.some((field) => toCleanString(row?.[field]).toLowerCase() === query.toLowerCase())
      ) ||
      db.getAccount?.(query) ||
      null;

    if (!hit) return null;
    return {
      uid: toCleanString(hit.uid),
      accountKey: toCleanString(hit.accountKey ?? hit.account_key),
      douyinId: toCleanString(hit.douyinId ?? hit.douyin_id),
      egoProfile: toCleanString(hit.egoProfile ?? hit.ego_profile),
    };
  }

  function isPostProtectedByDb(uid, postId) {
    const post = db.getPost?.(uid, postId) || null;
    if (isCartProtectedPost(post)) {
      return { post, isCart: true, source: "posts" };
    }

    if (typeof db.listPublishTasks === "function") {
      const tasks = db.listPublishTasks({ uid, page: 1, pageSize: 200 })?.list || [];
      const hit = tasks.find(
        (task) =>
          toCleanString(task.postId || task._source?.postId) === postId &&
          isCartPublishTask(task)
      );
      if (hit) {
        return { post, isCart: true, source: "publish_tasks" };
      }
    }

    return { post, isCart: false, source: null };
  }

  async function setPostVisibility(args = {}) {
    const rawUid = toCleanString(args.uid ?? args.account);
    const postId = toCleanString(args.postId ?? args.itemId);
    const allowCartHide =
      args.allowCartHide !== undefined ? args.allowCartHide === true : allowCartHideDefault;
    const download = Number(args.download ?? 0) === 1 ? 1 : 0;

    if (!rawUid) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少 uid 参数" };
    }
    if (!AWEME_ID_RE.test(postId)) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        error: `无效 postId：${postId}`,
        uid: rawUid,
        postId,
      };
    }

    let mapped;
    try {
      mapped = normalizeVisibleArg(args.visible ?? args.visibility ?? 3);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_ARGS",
        error: String(err?.message || err),
        uid: rawUid,
        postId,
      };
    }

    const acct = await resolveAccountFromStore(rawUid);
    const resolvedUid = acct?.uid || rawUid;

    const { post: cachedPost, isCart } = isPostProtectedByDb(resolvedUid, postId);
    if (mapped.douyinVisibilityType !== 0 && isCart && !allowCartHide) {
      return {
        ok: false,
        blocked: true,
        code: "CART_HIDE_BLOCKED",
        uid: resolvedUid,
        postId,
        visible: mapped.visible,
        error: `CART_HIDE_BLOCKED: 拒绝隐藏挂车作品 ${postId}（has_goods=true），如需强制隐藏请显式传入 allowCartHide: true`,
      };
    }

    if (!acct?.egoProfile) {
      return {
        ok: false,
        code: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
        uid: resolvedUid,
        postId,
        error: `未找到账号 ${rawUid} 的 egoProfile 配置`,
      };
    }

    const apiOpts = buildCreatorApiOpts();
    let res;
    try {
      res = await lock.withLock(acct.egoProfile || resolvedUid, () =>
        runCreatorApi(
          {
            action: "set_visibility",
            profileId: acct.egoProfile,
            expectedUid: resolvedUid,
            accountKey: acct.accountKey,
            douyinId: acct.douyinId,
            postId,
            visible: mapped.visible,
            visibilityType: mapped.douyinVisibilityType,
            download,
            requestTimeoutMs: apiOpts.requestTimeoutMs,
            budgetMs: apiOpts.budgetMs,
            timeZone: timezone,
            timezone,
          },
          apiOpts
        )
      );
    } catch (err) {
      res = { ok: false, status: "EGO_EXCEPTION", error: String(err?.message || err) };
    }

    if (!res?.ok) {
      return {
        ok: false,
        uid: resolvedUid,
        postId,
        visible: mapped.visible,
        visibilityType: mapped.douyinVisibilityType,
        status: res?.status || "UPDATE_FAILED",
        error: String(res?.error || "修改作品可见性失败"),
      };
    }

    const syncedAt = formatIsoInTimezone(nowFn(), timezone);
    const livePost = res.post && typeof res.post === "object" ? res.post : null;
    const base = mergePostWithCachedMetadata(livePost, cachedPost, resolvedUid, postId) || {
      uid: resolvedUid,
      postId,
      title: "",
      desc: "",
      postTime: "",
      postTs: 0,
      durationMs: 0,
      hasGoods: false,
      withFusionGoods: false,
      anchorName: "",
    };

    const statusText =
      cachedPost?.isDelete || livePost?.isDelete
        ? "已删除"
        : cachedPost?.inReviewing || livePost?.inReviewing
          ? "审核中"
          : mapped.statusText;

    const updatedPost = {
      ...base,
      uid: resolvedUid,
      postId,
      visible: mapped.visible,
      statusText,
      status: "102",
      isPrivate: mapped.isPrivate,
      privateStatus: mapped.privateStatus,
      syncedAt,
      updatedAt: syncedAt,
    };

    db.upsertPosts?.(resolvedUid, [updatedPost]);

    return {
      ok: true,
      uid: resolvedUid,
      postId,
      visible: mapped.visible,
      visibilityType: mapped.douyinVisibilityType,
      statusText,
      verified: Boolean(res.verified ?? true),
      readbackSource: res.readbackSource || "ego",
      post: updatedPost,
    };
  }

  async function createUpdateVisibleSingleTask(args = {}) {
    const rawUid = toCleanString(args.uid ?? args.account);
    const rawPostIds = Array.isArray(args.postIds)
      ? args.postIds
      : args.postId
        ? [args.postId]
        : [];
    const postIds = rawPostIds.map((id) => toCleanString(id)).filter(Boolean);
    const visible = args.visible ?? args.visibility ?? 3;
    const intervalSec = Math.max(0, Math.min(60, Number(args.interval ?? 0) || 0));
    const allowCartHide =
      args.allowCartHide !== undefined ? args.allowCartHide === true : allowCartHideDefault;
    const download = Number(args.download ?? 0) === 1 ? 1 : 0;

    if (!rawUid) {
      throw new Error("createUpdateVisibleSingleTask 缺少 uid");
    }
    if (!postIds.length) {
      throw new Error("createUpdateVisibleSingleTask 缺少 postIds");
    }
    normalizeVisibleArg(visible);

    const acct = await resolveAccountFromStore(rawUid);
    const resolvedUid = acct?.uid || rawUid;
    const name = String(args.name || `修改可见性-${acct?.accountKey || resolvedUid}`).slice(0, 64);

    return batchRunner.enqueue({
      kind: "update_visible",
      uid: resolvedUid,
      name,
      postIds,
      wait: args.wait === true,
      run: async (taskId) => {
        let successCount = 0;
        let failCount = 0;
        const results = [];

        for (let i = 0; i < postIds.length; i += 1) {
          const postId = postIds[i];
          if (i > 0 && intervalSec > 0) {
            await sleepFn(intervalSec * 1000);
          }

          let res;
          try {
            res = await setPostVisibility({
              uid: resolvedUid,
              postId,
              visible,
              download,
              allowCartHide,
            });
          } catch (err) {
            res = { ok: false, error: String(err?.message || err) };
          }

          if (res.ok) {
            successCount += 1;
          } else {
            failCount += 1;
          }

          const errMsg = res.ok ? "" : String(res.error || "UNKNOWN_BATCH_ERROR");
          db.upsertBatchTaskRecord?.({
            taskId,
            uid: resolvedUid,
            postId,
            result: res.ok ? "成功" : "失败",
            statusCode: res.ok ? 1 : 0,
            errorMsg: errMsg,
            error: errMsg,
          });

          results.push({
            postId,
            ok: Boolean(res.ok),
            code: res.code || null,
            error: errMsg,
          });
        }

        return {
          totalCount: postIds.length,
          successCount,
          failCount,
          results,
          detail: { results },
        };
      },
    });
  }

  function getBatchTask(args = {}) {
    const taskId =
      typeof args === "number" || typeof args === "string"
        ? Number(args)
        : Number(args?.taskId ?? args?.task_id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      return { ok: false, error: `无效 taskId：${JSON.stringify(args)}` };
    }
    const errorLimit =
      args && typeof args === "object" && args.errorLimit !== undefined
        ? Number(args.errorLimit)
        : 5;
    const row = db.getBatchTask?.(taskId, { errorLimit }) || null;
    if (!row) return null;
    return {
      ...row,
      taskId: Number(row.taskId ?? row.task_id ?? taskId),
      status: String(row.status || ""),
      statusCode: row.statusCode ?? row.status_code ?? 0,
    };
  }

  function listBatchTaskRecords(args = {}) {
    const taskId = Number(args?.taskId ?? args?.task_id);
    const res = db.listBatchTaskRecords?.({
      taskId,
      uid: args?.uid != null ? String(args.uid) : undefined,
      page: Number(args?.page || 1),
      pageSize: Number(args?.pageSize || 20),
    }) || { list: [] };

    const list = (res.list || []).map((row) => {
      const error = String(row.error ?? row.errorMsg ?? row.error_msg ?? "");
      return {
        ...row,
        taskId: Number(row.taskId ?? row.task_id ?? taskId),
        uid: String(row.uid || ""),
        postId: String(row.postId ?? row.post_id ?? ""),
        result: String(row.result || ""),
        statusCode: row.statusCode ?? row.status_code ?? 0,
        error,
        errorMsg: error,
      };
    });

    return { ...res, list };
  }

  return {
    createUpdateVisibleSingleTask,
    setPostVisibility,
    getBatchTask,
    listBatchTaskRecords,
    waitForTask: batchRunner.waitForTask,
  };
}
