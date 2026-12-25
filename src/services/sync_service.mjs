/**
 * Douyin post sync, live item fetch, account verification, and cart-goods check service.
 *
 * Resolves accounts strictly from `accountService` / SQLite with zero external
 * hardcoded account files or third-party backend coupling.
 */

import crypto from "node:crypto";
import { DEFAULT_CONFIG, formatIsoInTimezone } from "../config.mjs";
import { WORK_LIST_MAX_COUNT, execCreatorApiSubprocess } from "../ego/creator_api.mjs";

const CONFIRMED_AUTH_FAIL_STATUSES = new Set([
  "AUTH_REQUIRED",
  "ACCOUNT_MISMATCH",
]);

function toCleanString(value, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function isConfirmedAuthFailure(result) {
  const status = toCleanString(result?.status);
  return (
    CONFIRMED_AUTH_FAIL_STATUSES.has(status) ||
    result?.loginStatus === "登录失效" ||
    result?.account?.loginStatus === "登录失效"
  );
}

/**
 * Determine whether a publish task carries e-commerce cart metadata.
 */
export function isCartPublishTask(task) {
  if (!task || typeof task !== "object") return false;
  const formData = task._source?.formData || task.platformOptions || {};
  const meta = task.dyHubMeta || task.meta || {};
  const hasShopPayload = Boolean(
    formData.CAT_shop &&
      typeof formData.CAT_shop === "object" &&
      Object.keys(formData.CAT_shop).length > 0
  );
  return (
    formData.CAT_linkType === "shop" ||
    hasShopPayload ||
    meta.requireCart === true ||
    Boolean(meta.productId || meta.productUrl || meta.shortTitle)
  );
}

/**
 * Merge a live post snapshot with cached SQLite metadata so partial readbacks
 * (e.g. `item/mget` without full `work_list` aweme metadata) never wipe
 * existing title, publish timestamp, goods flags, or punishment fields.
 */
export function mergePostWithCachedMetadata(livePost, cachedPost, uid, postId) {
  const live = livePost && typeof livePost === "object" ? livePost : null;
  const cached = cachedPost && typeof cachedPost === "object" ? cachedPost : null;
  if (!cached) return live;

  const pickNonEmptyStr = (primary, fallback) => {
    if (primary != null && String(primary).trim() !== "") return String(primary);
    if (fallback != null && String(fallback).trim() !== "") return String(fallback);
    return "";
  };

  const pickPositiveInt = (primary, fallback) => {
    if (primary != null && Number(primary) > 0) return Math.trunc(Number(primary));
    if (fallback != null && Number(fallback) > 0) return Math.trunc(Number(fallback));
    return 0;
  };

  const hasAweme = live?.hasAwemeMetadata === true;
  const goodsSource = hasAweme ? live : cached;
  const withGoodsRaw =
    goodsSource.withGoods ?? goodsSource.with_goods ?? live?.withGoods;

  return {
    ...cached,
    ...(live || {}),
    uid,
    postId,
    title: pickNonEmptyStr(live?.title, cached.title),
    desc: pickNonEmptyStr(live?.desc, cached.desc),
    postTime: pickNonEmptyStr(live?.postTime, cached.postTime),
    postTs: pickPositiveInt(live?.postTs, cached.postTs),
    durationMs: pickPositiveInt(live?.durationMs, cached.durationMs),
    hasGoods: Boolean(
      goodsSource.hasGoods ?? goodsSource.has_goods ?? live?.hasGoods ?? false
    ),
    ...(withGoodsRaw !== undefined ? { withGoods: Boolean(withGoodsRaw) } : {}),
    withFusionGoods: Boolean(
      goodsSource.withFusionGoods ??
        goodsSource.with_fusion_goods ??
        live?.withFusionGoods ??
        false
    ),
    anchorName: hasAweme
      ? pickNonEmptyStr(live?.anchorName, cached.anchorName)
      : pickNonEmptyStr(cached.anchorName, live?.anchorName),
    isDelete: Boolean(hasAweme ? live.isDelete : cached.isDelete ?? live?.isDelete),
    inReviewing: Boolean(
      hasAweme ? live.inReviewing : cached.inReviewing ?? live?.inReviewing
    ),
    punish: Boolean(hasAweme ? live.punish : cached.punish ?? live?.punish),
    punishReason: hasAweme
      ? String(live.punishReason || "")
      : pickNonEmptyStr(cached.punishReason, live?.punishReason),
  };
}

function extractPostTimestampMs(post) {
  const raw = post?.postTs ?? post?.post_ts;
  if (raw != null && Number(raw) > 0) {
    const num = Number(raw);
    return num < 1e12 ? num * 1000 : num;
  }
  const isoText = toCleanString(post?.postTime || post?.post_time_pt || post?.post_time);
  if (!isoText) return null;
  const ms = Date.parse(isoText);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeDbAccount(raw) {
  if (!raw || typeof raw !== "object") return null;
  const uid = toCleanString(raw.uid);
  if (!uid) return null;
  const nickname = toCleanString(raw.nickname);
  const accountKey = toCleanString(raw.accountKey ?? raw.account_key, nickname || uid);
  const displayName = toCleanString(
    raw.displayName ?? raw.display_name,
    nickname || accountKey
  );
  return {
    uid,
    accountKey,
    displayName,
    nickname: nickname || displayName,
    douyinId: toCleanString(raw.douyinId ?? raw.douyin_id),
    egoProfile: toCleanString(raw.egoProfile ?? raw.ego_profile),
    egoProfileName: toCleanString(raw.egoProfileName ?? raw.ego_profile_name),
  };
}

function buildUpdatedAccountRecord(acct, result, checkedAtIso) {
  const live = result?.account || {};
  const nickname = toCleanString(live.nickname, acct.nickname || acct.displayName || acct.accountKey);
  const accountKey = toCleanString(acct.accountKey || live.accountKey, nickname || acct.uid);
  const loginStatus =
    result?.ok && live.loginStatus === "登录有效"
      ? "登录有效"
      : isConfirmedAuthFailure(result)
        ? "登录失效"
        : toCleanString(result?.loginStatus || live.loginStatus, "同步异常");

  return {
    uid: toCleanString(live.uid, acct.uid),
    accountKey,
    displayName: toCleanString(acct.displayName, nickname || accountKey),
    douyinId: toCleanString(live.douyinId, acct.douyinId),
    egoProfile: toCleanString(acct.egoProfile || live.profileId),
    egoProfileName: toCleanString(acct.egoProfileName),
    nickname,
    followerCount: Number(live.followerCount ?? 0) || 0,
    followingCount: Number(live.followingCount ?? 0) || 0,
    totalFavorited: Number(live.totalFavorited ?? 0) || 0,
    awemeCount: Number(live.awemeCount ?? 0) || 0,
    loginStatus,
    lastCheckedAt: checkedAtIso,
    raw: live.raw || result || null,
  };
}

export function createSyncService({
  db,
  config = DEFAULT_CONFIG,
  accountService = null,
  egoLock = null,
  runCreatorApi = execCreatorApiSubprocess,
  nowFn = () => new Date(),
  syncBeatMs = 30000,
} = {}) {
  if (!db) {
    throw new Error("createSyncService requires a db instance");
  }

  const lock =
    egoLock && typeof egoLock.withLock === "function"
      ? egoLock
      : { withLock: (_key, fn) => fn() };

  const timezone = toCleanString(config?.timezone, DEFAULT_CONFIG.timezone || "Asia/Shanghai");
  const defaultLimit = Math.max(
    1,
    Number(config?.sync?.defaultLimit ?? DEFAULT_CONFIG.sync?.defaultLimit ?? WORK_LIST_MAX_COUNT)
  );
  const settleMinutes = Math.max(
    0,
    Number(config?.sync?.settleMinutes ?? DEFAULT_CONFIG.sync?.settleMinutes ?? 10)
  );

  let activeSyncPromise = null;
  let activeSyncUids = [];
  let settleFailure = null;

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

  async function resolveAccountFromStore(query) {
    const cleanQuery = toCleanString(query);
    if (!cleanQuery) return null;

    if (accountService && typeof accountService.resolveAccount === "function") {
      const resolved = await accountService.resolveAccount(cleanQuery);
      if (resolved) return normalizeDbAccount(resolved);
    }

    const rows = db.listAccounts?.({ pageSize: 500 })?.list || [];
    const accounts = rows.map(normalizeDbAccount).filter(Boolean);
    const fields = [
      "uid",
      "accountKey",
      "displayName",
      "nickname",
      "douyinId",
      "egoProfile",
      "egoProfileName",
    ];

    const exact = accounts.find((acct) =>
      fields.some((field) => toCleanString(acct[field]) === cleanQuery)
    );
    if (exact) return exact;

    const lower = cleanQuery.toLowerCase();
    const ci = accounts.find((acct) =>
      fields.some((field) => toCleanString(acct[field]).toLowerCase() === lower)
    );
    if (ci) return ci;

    if (typeof db.getAccount === "function") {
      const direct = db.getAccount(cleanQuery);
      if (direct) return normalizeDbAccount(direct);
    }

    return null;
  }

  async function resolveAccountTargets(uids) {
    const hasExplicit = Array.isArray(uids) && uids.length > 0;
    const rawQueries = hasExplicit
      ? uids.map((item) => toCleanString(item)).filter(Boolean)
      : (db.listAccounts?.({ pageSize: 500 })?.list || [])
          .map(normalizeDbAccount)
          .filter((acct) => acct && acct.uid && acct.egoProfile)
          .map((acct) => acct.uid);

    const targets = [];
    const seen = new Set();
    const unresolved = [];

    for (const query of rawQueries) {
      const acct = await resolveAccountFromStore(query);
      if (!acct) {
        unresolved.push(query);
        continue;
      }
      if (seen.has(acct.uid)) continue;
      seen.add(acct.uid);
      targets.push(acct);
    }

    return { targets, unresolved };
  }

  async function settleSync(runId, uids, opts) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const res = db.setSyncFinished?.(uids, { ...opts, runId });
        if (res?.superseded) {
          process.stderr.write(
            `[douyin-creator-mcp] post sync ${runId} superseded by another run, state left untouched\n`
          );
        }
        return;
      } catch (err) {
        process.stderr.write(
          `[douyin-creator-mcp] post sync settle attempt ${attempt}/3: ${err?.stack || err}\n`
        );
        if (attempt >= 3) {
          const suffix = opts.error ? `；${opts.error}` : "";
          settleFailure = {
            runId,
            error: `SYNC_SETTLE_FAILED: 同步已结束但收尾写库失败（${activeSyncUids.join(",")}）：${err?.message || err}${suffix}`,
          };
          db.markSyncUnsettled?.(runId, settleFailure.error);
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  async function syncOrVerifyOne(acct, extraPayload) {
    if (!acct.egoProfile) {
      return {
        missingProfile: true,
        error: `账号 ${acct.accountKey || acct.uid} 缺少 egoProfile 配置`,
      };
    }

    const opts = buildCreatorApiOpts();
    let res;
    try {
      res = await lock.withLock(acct.egoProfile || acct.uid, () =>
        runCreatorApi(
          {
            action: "sync_account",
            profileId: acct.egoProfile,
            expectedUid: acct.uid,
            accountKey: acct.accountKey,
            douyinId: acct.douyinId,
            requestTimeoutMs: opts.requestTimeoutMs,
            budgetMs: opts.budgetMs,
            timeZone: timezone,
            timezone,
            ...extraPayload,
          },
          opts
        )
      );
    } catch (err) {
      res = { ok: false, status: "EGO_EXCEPTION", error: String(err?.message || err) };
    }

    const rec = buildUpdatedAccountRecord(acct, res, formatIsoInTimezone(nowFn(), timezone));
    if (
      typeof db.upsertAccount === "function" &&
      rec.uid &&
      (res?.ok || isConfirmedAuthFailure(res))
    ) {
      db.upsertAccount(rec);
    }

    return { missingProfile: false, res, rec };
  }

  async function executeSerialSync(
    runId,
    targets,
    { limit = defaultLimit, postRangeType = "latest", unresolved = [] } = {}
  ) {
    const syncState = db.getSyncState?.() || {};
    const prevLastSuccess = toCleanString(
      syncState?.task?.lastSuccess ?? syncState?.last_success_pt ?? syncState?.lastSuccess
    );
    const targetUids = targets.map((acct) => acct.uid);
    const succeededUids = [];
    const failedUids = unresolved.map(String);
    const errors = unresolved.map((q) => `未找到抖音账号：${q}`);
    const results = [];
    let totalPosts = 0;

    for (const acct of targets) {
      const uid = acct.uid;
      const run = await syncOrVerifyOne(acct, {
        limit: Math.max(1, Number(limit || defaultLimit)),
        postRangeType,
      });

      if (run.missingProfile) {
        failedUids.push(uid);
        errors.push(run.error);
        results.push({
          uid,
          accountKey: acct.accountKey,
          ok: false,
          loginStatus: "登录失效",
          postsCount: 0,
          total: 0,
          error: run.error,
        });
        continue;
      }

      const { res, rec } = run;
      if (res?.ok) {
        const posts = Array.isArray(res.posts) ? res.posts : [];
        db.upsertPosts?.(uid, posts);
        succeededUids.push(uid);
        totalPosts += posts.length;
        results.push({
          uid,
          accountKey: acct.accountKey,
          ok: true,
          loginStatus: rec.loginStatus,
          postsCount: posts.length,
          total: Number(res.total ?? posts.length),
          pagesFetched: Number(res.pagesFetched ?? 1),
          error: null,
        });
      } else {
        const errMsg = `${acct.accountKey || uid}: ${res?.error || res?.status || "同步失败"}`;
        failedUids.push(uid);
        errors.push(errMsg);
        results.push({
          uid,
          accountKey: acct.accountKey,
          ok: false,
          loginStatus: rec.loginStatus,
          postsCount: 0,
          total: 0,
          error: errMsg,
        });
      }
    }

    const allOk = failedUids.length === 0 && succeededUids.length > 0;
    const nowDate = nowFn();
    let syncedAt = formatIsoInTimezone(nowDate, timezone);
    if (allOk && prevLastSuccess && syncedAt === prevLastSuccess) {
      syncedAt = formatIsoInTimezone(new Date(nowDate.getTime() + 1000), timezone);
    }

    const nextLastSuccess = allOk ? syncedAt : prevLastSuccess;
    await settleSync(runId, succeededUids, {
      ok: allOk,
      error: errors.length ? errors.join("; ") : null,
      succeededUids,
      lastSuccess: nextLastSuccess,
    });

    return {
      ok: allOk,
      syncedAt,
      uids: targetUids,
      succeededUids,
      failedUids,
      successCount: succeededUids.length,
      failCount: failedUids.length,
      totalPosts,
      results,
      errors,
    };
  }

  async function launchSync(uids, { limit = defaultLimit, postRangeType = "latest" } = {}) {
    const { targets, unresolved } = await resolveAccountTargets(uids);
    const targetUids = targets.map((acct) => acct.uid);
    const runId = crypto.randomUUID();

    db.setSyncRunning?.(targetUids, { runId });
    settleFailure = null;
    activeSyncUids = targetUids;

    const beatIntervalMs = Math.max(0, Number(syncBeatMs) || 0);
    const beatTimer =
      beatIntervalMs > 0 && typeof db.touchSync === "function"
        ? setInterval(() => {
            try {
              db.touchSync(runId);
            } catch {
              // Ignore transient SQLite contention on heartbeat tick.
            }
          }, beatIntervalMs)
        : null;
    beatTimer?.unref?.();

    const runPromise = (async () => {
      try {
        return await executeSerialSync(runId, targets, { limit, postRangeType, unresolved });
      } catch (err) {
        const alreadySettled = settleFailure?.runId === runId;
        const msg = alreadySettled ? settleFailure.error : String(err?.message || err);
        if (!alreadySettled) {
          await settleSync(runId, targetUids, { ok: false, error: msg }).catch(() => {});
        }
        return {
          ok: false,
          uids: targetUids,
          succeededUids: [],
          failedUids: targetUids,
          totalPosts: 0,
          results: [],
          errors: [msg],
        };
      } finally {
        if (beatTimer) {
          clearInterval(beatTimer);
        }
        if (activeSyncPromise === runPromise) {
          activeSyncPromise = null;
          activeSyncUids = [];
        }
      }
    })();

    activeSyncPromise = runPromise;
    return { targetUids, runPromise };
  }

  async function startPostSync(args = {}) {
    if (activeSyncPromise) {
      return {
        started: false,
        alreadyRunning: true,
        ok: true,
        uids: [...activeSyncUids],
      };
    }

    const { targetUids } = await launchSync(args?.uids ?? null, {
      limit: args?.limit ?? defaultLimit,
      postRangeType: args?.postRangeType || "latest",
    });

    return {
      started: true,
      ok: true,
      uids: targetUids,
    };
  }

  function getPostSync() {
    const raw = db.getSyncState?.() || {};
    const stats = db.getStats?.() || null;
    const isStuckSettle =
      !activeSyncPromise &&
      settleFailure &&
      Boolean(raw?.looping) &&
      raw.syncRunId === settleFailure.runId;

    const running = Boolean(activeSyncPromise) || (Boolean(raw?.looping) && !isStuckSettle);
    const lastError = isStuckSettle ? settleFailure.error : raw?.lastError || raw?.last_error;

    return {
      looping: running ? 1 : 0,
      loopingText: running ? "同步中" : "空闲",
      localCount: {
        posts: Number(raw?.localCount?.posts ?? stats?.postsCount ?? stats?.posts ?? 0) || 0,
      },
      task: {
        lastSuccess: toCleanString(raw?.task?.lastSuccess ?? raw?.last_success_pt ?? raw?.lastSuccess),
        uids: isStuckSettle
          ? []
          : Array.isArray(raw?.task?.uids)
            ? raw.task.uids
            : [...activeSyncUids],
      },
      ...(lastError ? { lastError: String(lastError) } : {}),
    };
  }

  async function syncAccountsNow(uids = null, opts = {}) {
    if (activeSyncPromise) {
      if (opts.waitIfRunning === false) {
        return {
          ok: false,
          busy: true,
          error: "已有同步任务正在运行",
          uids: [...activeSyncUids],
        };
      }
      await activeSyncPromise;
    }

    const launched = await launchSync(uids, {
      limit: opts.limit ?? defaultLimit,
      postRangeType: opts.postRangeType || "latest",
    });
    return launched.runPromise;
  }

  async function verifyAccounts(uids = null) {
    const { targets, unresolved } = await resolveAccountTargets(uids);
    const accounts = [];
    const errors = unresolved.map((q) => `未找到抖音账号：${q}`);

    for (const acct of targets) {
      const run = await syncOrVerifyOne(acct, { verifyOnly: true });
      if (run.missingProfile) {
        errors.push(run.error);
        accounts.push({
          uid: acct.uid,
          accountKey: acct.accountKey,
          loginStatus: "登录失效",
          ok: false,
          error: run.error,
        });
        continue;
      }

      const { res, rec } = run;
      if (!res?.ok) {
        errors.push(`${acct.accountKey || acct.uid}: ${res?.error || "验活失败"}`);
      }

      accounts.push({
        uid: rec.uid,
        accountKey: rec.accountKey,
        nickname: rec.nickname,
        douyinId: rec.douyinId,
        followerCount: rec.followerCount,
        awemeCount: rec.awemeCount,
        loginStatus: rec.loginStatus,
        ok: Boolean(res?.ok),
        error: res?.ok ? null : res?.error || "验活失败",
      });
    }

    return {
      ok: errors.length === 0 && accounts.every((item) => item.ok),
      verifiedAt: formatIsoInTimezone(nowFn(), timezone),
      accounts,
      errors,
    };
  }

  async function getPostLive(uidOrAlias, postId, opts = {}) {
    const query = toCleanString(uidOrAlias);
    const cleanPostId = toCleanString(postId);
    if (!query || !cleanPostId) {
      return { ok: false, error: "getPostLive 需要 uid 和 postId" };
    }

    const acct = await resolveAccountFromStore(query);
    const resolvedUid = acct?.uid || query;
    if (!acct?.egoProfile) {
      const cached = db.getPost?.(resolvedUid, cleanPostId);
      if (cached && opts.fallbackCache) {
        return { ...cached, ok: true, live: false };
      }
      return { ok: false, error: `未找到账号 ${query} 的 egoProfile 配置` };
    }

    const apiOpts = buildCreatorApiOpts();
    let res;
    try {
      res = await lock.withLock(acct.egoProfile || resolvedUid, () =>
        runCreatorApi(
          {
            action: "get_post",
            profileId: acct.egoProfile,
            expectedUid: resolvedUid,
            accountKey: acct.accountKey,
            douyinId: acct.douyinId,
            ids: [cleanPostId],
            includeWorkListGoods: opts.includeWorkListGoods !== false,
            requestTimeoutMs: apiOpts.requestTimeoutMs,
            budgetMs: apiOpts.budgetMs,
            timeZone: timezone,
            timezone,
          },
          apiOpts
        )
      );
    } catch (err) {
      res = { ok: false, error: String(err?.message || err) };
    }

    if (res?.ok && res.post) {
      const merged = mergePostWithCachedMetadata(
        res.post,
        db.getPost?.(resolvedUid, cleanPostId),
        resolvedUid,
        cleanPostId
      );
      db.upsertPosts?.(resolvedUid, [merged]);
      return { ...merged, ok: true, live: true };
    }

    if (opts.fallbackCache) {
      const cached = db.getPost?.(resolvedUid, cleanPostId);
      if (cached) {
        return {
          ...cached,
          ok: true,
          live: false,
          liveError: res?.error || "live_fetch_failed",
        };
      }
    }

    return {
      ok: false,
      status: res?.status || "GET_POST_FAILED",
      error: res?.error || "获取作品详情失败",
      uid: resolvedUid,
      postId: cleanPostId,
    };
  }

  async function checkCartGoods({
    uids = null,
    postIds = null,
    hours = 24,
    forceSync = false,
  } = {}) {
    const { targets } = await resolveAccountTargets(uids);
    const targetUids = targets.map((acct) => acct.uid);
    const acctByUid = new Map(targets.map((acct) => [acct.uid, acct]));

    const syncResult =
      forceSync && targetUids.length > 0
        ? await syncAccountsNow(targetUids, { limit: defaultLimit })
        : null;

    const nowMs = nowFn().getTime();
    const hoursNum = Number(hours) > 0 ? Number(hours) : 24;
    const cutoffMs = nowMs - hoursNum * 3600 * 1000;
    const settleMs = settleMinutes * 60 * 1000;
    const wantIds =
      Array.isArray(postIds) && postIds.length > 0
        ? new Set(postIds.map((id) => toCleanString(id)).filter(Boolean))
        : null;

    const okPosts = [];
    const missing = [];
    const unknown = [];
    const nonCartSkipped = [];
    const seen = new Set();
    const hasTaskAttribution = typeof db.listPublishTasks === "function";

    for (const uid of targetUids) {
      const acct = acctByUid.get(uid);
      const cartTaskIds = new Set(
        hasTaskAttribution
          ? (db.listPublishTasks({ uid, page: 1, pageSize: 200 })?.list || [])
              .filter(isCartPublishTask)
              .map((task) => toCleanString(task.postId || task._source?.postId))
              .filter(Boolean)
          : []
      );

      const posts =
        db.listPosts?.({ uid, page: 1, pageSize: 100, sortBy: "postTime", sortOrder: "desc" })
          ?.list || [];

      for (const post of posts) {
        const pid = toCleanString(post?.postId || post?.post_id);
        const tsMs = extractPostTimestampMs(post);
        if (!pid) continue;
        if (wantIds ? !wantIds.has(pid) : tsMs === null || tsMs < cutoffMs) continue;

        seen.add(pid);
        const settled = tsMs !== null && nowMs - tsMs >= settleMs;
        const rawWithGoods = post.withGoods ?? post.with_goods;
        const withGoods =
          rawWithGoods !== undefined && rawWithGoods !== null ? Boolean(rawWithGoods) : null;
        const withFusionGoods = Boolean(post.withFusionGoods ?? post.with_fusion_goods);
        const hasGoods = Boolean(post.hasGoods ?? post.has_goods);
        const inReviewing = Boolean(post.inReviewing ?? post.in_reviewing);
        const isCartAttributed =
          cartTaskIds.has(pid) || post.expectCart === true || post.isCart === true;

        const entry = {
          uid,
          account: acct?.accountKey || uid,
          postId: pid,
          title: String(post.title || post.desc || ""),
          postTime: String(post.postTime || post.post_time_pt || ""),
          withGoods,
          hasGoods,
          withFusionGoods,
          inReviewing,
          settled,
          anchorName: String(post.anchorName || post.anchor_name || ""),
        };

        if (
          !wantIds &&
          hasTaskAttribution &&
          !isCartAttributed &&
          withGoods !== true &&
          !withFusionGoods &&
          !hasGoods
        ) {
          nonCartSkipped.push({ ...entry, reason: "non_cart_post" });
          continue;
        }

        if (withGoods === true || (withGoods === null && hasGoods && !withFusionGoods)) {
          okPosts.push(entry);
        } else if (withFusionGoods && withGoods !== true) {
          unknown.push({ ...entry, reason: "fusion_goods_only" });
        } else if (!inReviewing && settled) {
          missing.push({ ...entry, reason: "no_goods_settled" });
        } else {
          unknown.push({
            ...entry,
            reason: inReviewing ? "in_reviewing" : "not_settled_yet",
          });
        }
      }
    }

    if (wantIds) {
      for (const pid of wantIds) {
        if (seen.has(pid)) continue;
        const soleUid = targetUids.length === 1 ? targetUids[0] : "";
        unknown.push({
          uid: soleUid,
          account: soleUid ? acctByUid.get(soleUid)?.accountKey || soleUid : "",
          postId: pid,
          title: "",
          postTime: "",
          withGoods: null,
          hasGoods: null,
          withFusionGoods: null,
          inReviewing: null,
          settled: false,
          reason: "not_found_in_posts",
        });
      }
    }

    return {
      ok: missing.length === 0 && unknown.length === 0,
      checkedAt: formatIsoInTimezone(nowFn(), timezone),
      hours: hoursNum,
      uids: targetUids,
      forcedSync: Boolean(forceSync),
      syncResult,
      okPosts,
      missing,
      unknown,
      nonCartSkipped,
      summary: {
        total: okPosts.length + missing.length + unknown.length,
        ok: okPosts.length,
        missing: missing.length,
        unknown: unknown.length,
        nonCartSkipped: nonCartSkipped.length,
      },
    };
  }

  return {
    startPostSync,
    getPostSync,
    syncAccountsNow,
    verifyAccounts,
    getPostLive,
    checkCartGoods,
    isRunning: () => Boolean(activeSyncPromise),
    waitForCurrentSync: async () => activeSyncPromise || null,
  };
}
