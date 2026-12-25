/**
 * Douyin comment management service.
 *
 * Supports comment sync, query, summary, publish, reply, like/unlike, delete,
 * transparent unsupported status for web comment-pinning, and throttled batch
 * post-comment / reply-comment tasks.
 */

import {
  DEFAULT_CONFIG,
  createSerialBatchRunner,
  parseTimestampMs,
} from "../config.mjs";
import { execCreatorApiSubprocess } from "../ego/creator_api.mjs";

const AWEME_OR_COMMENT_ID_RE = /^\d{15,22}$/;

const TOP_UNSUPPORTED_MSG =
  "抖音网页版与创作者中心暂未开放评论置顶写接口（仅移动端 App 支持）；读取已有置顶状态（stick_position / isTop）和批量发评 skipHasTop 跳过已有置顶均已支持";

const defaultSleep = (ms) =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

function toCleanString(value, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function parseTimeSec(raw, timezone = DEFAULT_CONFIG.timezone) {
  const s = toCleanString(raw);
  if (!s) return null;

  const ms = parseTimestampMs(s, timezone);
  return ms !== null ? Math.trunc(ms / 1000) : null;
}

function selectTargetPosts(db, uids, args = {}, timezone = DEFAULT_CONFIG.timezone) {
  const rangeType = toCleanString(args.rangeType, "all").toLowerCase();
  if (!["all", "range", "before", "filter"].includes(rangeType)) {
    throw new Error(`不支持的 rangeType：${rangeType}`);
  }

  const startSec = parseTimeSec(args.startTime, timezone);
  const endSec = parseTimeSec(args.endTime, timezone);
  const beforeSec = parseTimeSec(args.beforeTime, timezone);

  if (rangeType === "range" && (startSec === null || endSec === null)) {
    throw new Error("rangeType=range 时必须提供合法 startTime 和 endTime");
  }
  if (rangeType === "before" && beforeSec === null) {
    throw new Error("rangeType=before 时必须提供合法 beforeTime");
  }

  const keyword = toCleanString(args.keyword).toLowerCase();
  const viewGreaterThan =
    args.viewGreaterThan != null ? Number(args.viewGreaterThan) : null;
  const viewLessThan = args.viewLessThan != null ? Number(args.viewLessThan) : null;

  const selected = [];
  for (const uid of uids) {
    const posts =
      db.listPosts({ uid, page: 1, pageSize: 500, sortBy: "postTime", sortOrder: "desc" })
        ?.list || [];

    for (const post of posts) {
      if (post.isDelete) continue;
      const ts = Number(post.postTs || 0);

      if (rangeType === "range" && (ts < startSec || ts > endSec)) continue;
      if (rangeType === "before" && ts >= beforeSec) continue;
      if (rangeType === "filter") {
        if (startSec !== null && ts < startSec) continue;
        if (endSec !== null && ts > endSec) continue;
        if (keyword && !`${post.title || ""} ${post.desc || ""}`.toLowerCase().includes(keyword)) {
          continue;
        }
        if (viewGreaterThan !== null && !(Number(post.view || 0) > viewGreaterThan)) continue;
        if (viewLessThan !== null && !(Number(post.view || 0) < viewLessThan)) continue;
      }

      selected.push(post);
    }
  }

  return selected;
}

function validateBatchComments(comments) {
  if (!Array.isArray(comments) || comments.length === 0) {
    throw new Error("comments 必须为非空字符串数组");
  }
  const clean = comments.map((item) => toCleanString(item)).filter(Boolean);
  if (clean.length === 0) {
    throw new Error("comments 不能为空白");
  }
  if (clean.length > 50) {
    throw new Error("comments 最多 50 条");
  }
  for (const item of clean) {
    if (item.length > 100) {
      throw new Error(`单条批量评论长度超过 100 字：${item.slice(0, 20)}...`);
    }
  }
  return clean;
}

export function createCommentService({
  db,
  config = DEFAULT_CONFIG,
  accountService = null,
  egoLock = null,
  runCreatorApi = execCreatorApiSubprocess,
  nowFn = () => new Date(),
  sleepFn = defaultSleep,
  randFn = () => Math.random(),
} = {}) {
  if (!db) {
    throw new Error("createCommentService requires a db instance");
  }

  const lock =
    egoLock && typeof egoLock.withLock === "function"
      ? egoLock
      : { withLock: (_key, fn) => fn() };

  const batchRunner = createSerialBatchRunner(db);
  const timezone = toCleanString(config?.timezone, DEFAULT_CONFIG.timezone || "Asia/Shanghai");
  const defaultLimitPerPost = Math.max(
    1,
    Math.min(
      200,
      Number(
        config?.comments?.defaultLimitPerPost ??
          DEFAULT_CONFIG.comments?.defaultLimitPerPost ??
          20
      )
    )
  );
  const defaultMaxPostsPerAccount = Math.max(
    1,
    Math.min(
      100,
      Number(
        config?.comments?.maxPostsPerAccount ??
          DEFAULT_CONFIG.comments?.maxPostsPerAccount ??
          20
      )
    )
  );
  const defaultBatchIntervalSec = Math.max(
    5,
    Math.min(
      600,
      Number(
        config?.comments?.batchIntervalSec ??
          DEFAULT_CONFIG.comments?.batchIntervalSec ??
          30
      )
    )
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

  function pickComment(list) {
    const ratio = Math.max(0, Math.min(0.999999, Number(randFn()) || 0));
    const idx = Math.min(list.length - 1, Math.floor(ratio * list.length));
    return list[idx];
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

  async function resolveUidList(rawUids) {
    const queries = Array.isArray(rawUids)
      ? rawUids.map((item) => toCleanString(item)).filter(Boolean)
      : [];
    const resolved = [];
    const seen = new Set();

    for (const q of queries) {
      const acct = await resolveAccountFromStore(q);
      const uid = acct?.uid || q;
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      resolved.push(uid);
    }

    return resolved;
  }

  async function withAccountEgo(uidOrAlias, payload) {
    const rawUid = toCleanString(uidOrAlias);
    if (!rawUid) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少 uid 参数" };
    }

    const acct = await resolveAccountFromStore(rawUid);
    if (!acct?.egoProfile) {
      return {
        ok: false,
        code: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
        uid: acct?.uid || rawUid,
        error: `未找到账号 ${rawUid} 的 egoProfile 配置`,
      };
    }

    const apiOpts = buildCreatorApiOpts();
    try {
      const res = await lock.withLock(acct.egoProfile || acct.uid, () =>
        runCreatorApi(
          {
            ...payload,
            profileId: acct.egoProfile,
            expectedUid: acct.uid,
            accountKey: acct.accountKey,
            douyinId: acct.douyinId,
            requestTimeoutMs: apiOpts.requestTimeoutMs,
            budgetMs: apiOpts.budgetMs,
            timeZone: timezone,
            timezone,
          },
          apiOpts
        )
      );
      return (
        res || {
          ok: false,
          status: "EMPTY_RESPONSE",
          error: "EGO 评论执行返回空结果",
        }
      );
    } catch (err) {
      return {
        ok: false,
        status: "EGO_EXCEPTION",
        error: String(err?.message || err),
      };
    }
  }

  async function syncComments({
    uids = null,
    postIds = null,
    limitPerPost = defaultLimitPerPost,
    maxPostsPerAccount = defaultMaxPostsPerAccount,
    includeReplies = true,
  } = {}) {
    const targetUids =
      Array.isArray(uids) && uids.length > 0
        ? await resolveUidList(uids)
        : (db.listAccounts?.({ pageSize: 500 })?.list || [])
            .map((acct) => toCleanString(acct.uid))
            .filter(Boolean);

    const explicitPostIds = Array.isArray(postIds)
      ? [...new Set(postIds.map((pid) => toCleanString(pid)).filter(Boolean))]
      : [];
    const capPosts = Math.max(1, Math.min(100, Number(maxPostsPerAccount || defaultMaxPostsPerAccount)));
    const perPostCap = Math.max(1, Math.min(200, Number(limitPerPost || defaultLimitPerPost)));

    const accounts = [];
    let totalFetched = 0;
    let totalUpserted = 0;

    for (const uid of targetUids) {
      let pids = explicitPostIds;
      if (!pids.length) {
        const posts =
          db.listPosts({ uid, page: 1, pageSize: 200, sortBy: "postTime", sortOrder: "desc" })
            ?.list || [];
        pids = posts
          .filter((post) => !post.isDelete && Number(post.comment || 0) > 0)
          .slice(0, capPosts)
          .map((post) => post.postId);
      }

      if (!pids.length) {
        accounts.push({
          uid,
          ok: true,
          postsScanned: 0,
          fetched: 0,
          upserted: 0,
          skipped: "no_commented_posts",
        });
        continue;
      }

      const res = await withAccountEgo(uid, {
        action: "sync_comments",
        postIds: pids,
        limitPerPost: perPostCap,
        includeReplies: includeReplies !== false,
      });

      if (!res.ok) {
        accounts.push({
          uid,
          ok: false,
          postsScanned: pids.length,
          fetched: 0,
          upserted: 0,
          status: res.status || res.code,
          error: res.error || "评论同步失败",
        });
        continue;
      }

      const items = Array.isArray(res.comments) ? res.comments : [];
      const upserted = items.length > 0 ? db.upsertComments(uid, items) : 0;
      totalFetched += items.length;
      totalUpserted += upserted;

      accounts.push({
        uid,
        ok: true,
        postsScanned: pids.length,
        fetched: items.length,
        upserted,
        postSummaries: res.postSummaries || [],
      });
    }

    const ok = accounts.every((item) => item.ok);
    return { ok, totalFetched, totalUpserted, accounts };
  }

  async function listComments(args = {}) {
    const queryArgs = { ...args };
    if (queryArgs.uid) {
      const acct = await resolveAccountFromStore(queryArgs.uid);
      if (acct?.uid) queryArgs.uid = acct.uid;
    }
    if (Array.isArray(queryArgs.uids) && queryArgs.uids.length > 0) {
      queryArgs.uids = await resolveUidList(queryArgs.uids);
    }

    if (args.live === true || args.sync === true) {
      const syncUids = [
        ...(Array.isArray(queryArgs.uids) ? queryArgs.uids : []),
        ...(queryArgs.uid ? [queryArgs.uid] : []),
      ].filter(Boolean);
      const syncPostIds = queryArgs.postId ? [queryArgs.postId] : null;
      const syncRes = await syncComments({
        uids: syncUids.length ? syncUids : null,
        postIds: syncPostIds,
        limitPerPost: args.limitPerPost || defaultLimitPerPost,
        includeReplies: args.includeReplies !== false,
      });
      const data = db.listComments(queryArgs);
      return {
        ...data,
        synced: syncRes.ok,
        syncSummary: {
          totalFetched: syncRes.totalFetched,
          totalUpserted: syncRes.totalUpserted,
          accounts: syncRes.accounts,
        },
      };
    }

    return db.listComments(queryArgs);
  }

  async function getCommentSummary(args = {}) {
    const uids =
      Array.isArray(args.uids) && args.uids.length > 0
        ? await resolveUidList(args.uids)
        : args.uids;

    if (args.live === true) {
      await syncComments({ uids: uids || null, limitPerPost: defaultLimitPerPost });
    }

    return db.getCommentSummary({ uids, refDate: nowFn(), timeZone: timezone });
  }

  async function postComment({ uid, postId, content, text } = {}) {
    const rawUid = toCleanString(uid);
    const pid = toCleanString(postId);
    const body = toCleanString(content ?? text);

    if (!rawUid || !AWEME_OR_COMMENT_ID_RE.test(pid)) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少合法 uid 或 postId" };
    }
    if (!body || body.length > 500) {
      return { ok: false, code: "INVALID_ARGS", error: "评论内容需为 1~500 字" };
    }

    const acct = await resolveAccountFromStore(rawUid);
    const cleanUid = acct?.uid || rawUid;
    const res = await withAccountEgo(cleanUid, {
      action: "post_comment",
      postId: pid,
      content: body,
    });

    if (!res.ok) {
      return {
        ok: false,
        uid: cleanUid,
        postId: pid,
        status: res.status || res.code || "POST_COMMENT_FAILED",
        error: String(res.error || "发表评论失败"),
      };
    }

    if (res.comment) {
      db.upsertComments(cleanUid, [{ ...res.comment, isAuthor: true }]);
    }

    return {
      ok: true,
      uid: cleanUid,
      postId: pid,
      commentId: toCleanString(res.commentId || res.comment?.commentId),
      comment: res.comment || null,
    };
  }

  async function replyComment({ uid, commentId, postId, content, text } = {}) {
    const rawUid = toCleanString(uid);
    const cid = toCleanString(commentId);
    const body = toCleanString(content ?? text);

    if (!rawUid || !AWEME_OR_COMMENT_ID_RE.test(cid)) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少合法 uid 或 commentId" };
    }
    if (!body || body.length > 500) {
      return { ok: false, code: "INVALID_ARGS", error: "回复内容需为 1~500 字" };
    }

    const acct = await resolveAccountFromStore(rawUid);
    const cleanUid = acct?.uid || rawUid;
    const cached = db.getComment(cleanUid, cid);
    const pid = toCleanString(postId || cached?.postId);

    if (!AWEME_OR_COMMENT_ID_RE.test(pid)) {
      return {
        ok: false,
        code: "COMMENT_NOT_FOUND_IN_CACHE",
        uid: cleanUid,
        commentId: cid,
        error: `本地评论缓存未找到 commentId=${cid} 对应的 postId，请先调用 dy_sync_comments 或显式传入 postId`,
      };
    }

    const res = await withAccountEgo(cleanUid, {
      action: "reply_comment",
      postId: pid,
      commentId: cid,
      content: body,
    });

    if (!res.ok) {
      return {
        ok: false,
        uid: cleanUid,
        postId: pid,
        commentId: cid,
        status: res.status || res.code || "REPLY_COMMENT_FAILED",
        error: String(res.error || "回复评论失败"),
      };
    }

    if (cached) {
      db.patchComment(cleanUid, cid, {
        repliedByAuthor: true,
        replyCount: Number(cached.replyCount || 0) + 1,
      });
    }
    if (res.reply) {
      db.upsertComments(cleanUid, [{ ...res.reply, isAuthor: true, parentId: cid }]);
    }

    return {
      ok: true,
      uid: cleanUid,
      postId: pid,
      commentId: cid,
      replyCommentId: toCleanString(res.replyCommentId || res.reply?.commentId),
      reply: res.reply || null,
    };
  }

  async function likeComment({ uid, commentId, postId, cancel = false } = {}) {
    const rawUid = toCleanString(uid);
    const cid = toCleanString(commentId);
    const isCancel = Boolean(cancel);

    if (!rawUid || !AWEME_OR_COMMENT_ID_RE.test(cid)) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少合法 uid 或 commentId" };
    }

    const acct = await resolveAccountFromStore(rawUid);
    const cleanUid = acct?.uid || rawUid;
    const cached = db.getComment(cleanUid, cid);
    const pid = toCleanString(postId || cached?.postId);

    if (!AWEME_OR_COMMENT_ID_RE.test(pid)) {
      return {
        ok: false,
        code: "COMMENT_NOT_FOUND_IN_CACHE",
        uid: cleanUid,
        commentId: cid,
        error: `本地评论缓存未找到 commentId=${cid} 对应的 postId，请先调用 dy_sync_comments 或显式传入 postId`,
      };
    }

    const res = await withAccountEgo(cleanUid, {
      action: "like_comment",
      postId: pid,
      commentId: cid,
      cancel: isCancel,
    });

    if (!res.ok) {
      return {
        ok: false,
        uid: cleanUid,
        postId: pid,
        commentId: cid,
        cancel: isCancel,
        status: res.status || res.code || "LIKE_COMMENT_FAILED",
        error: String(res.error || "评论点赞操作失败"),
      };
    }

    if (cached) {
      const delta = isCancel
        ? cached.userDigged
          ? -1
          : 0
        : cached.userDigged
          ? 0
          : 1;
      db.patchComment(cleanUid, cid, {
        userDigged: !isCancel,
        isAuthorDigged: !isCancel,
        diggCount: Math.max(0, Number(cached.diggCount || 0) + delta),
      });
    }

    return {
      ok: true,
      uid: cleanUid,
      postId: pid,
      commentId: cid,
      cancel: isCancel,
      liked: !isCancel,
    };
  }

  async function deleteComment({ uid, commentId, postId, needBlock = false } = {}) {
    const rawUid = toCleanString(uid);
    const cid = toCleanString(commentId);

    if (!rawUid || !AWEME_OR_COMMENT_ID_RE.test(cid)) {
      return { ok: false, code: "INVALID_ARGS", error: "缺少合法 uid 或 commentId" };
    }

    const acct = await resolveAccountFromStore(rawUid);
    const cleanUid = acct?.uid || rawUid;
    const res = await withAccountEgo(cleanUid, {
      action: "delete_comment",
      commentId: cid,
      postId: toCleanString(postId),
      needBlock: Boolean(needBlock),
    });

    if (!res.ok) {
      return {
        ok: false,
        uid: cleanUid,
        commentId: cid,
        status: res.status || res.code || "DELETE_COMMENT_FAILED",
        error: String(res.error || "删除评论失败"),
      };
    }

    db.patchComment(cleanUid, cid, { isDelete: true });
    return { ok: true, uid: cleanUid, commentId: cid, deleted: true };
  }

  function setTopComment({ uid, commentId } = {}) {
    return {
      ok: false,
      unsupported: true,
      code: "DOUYIN_WEB_TOP_UNSUPPORTED",
      uid: toCleanString(uid),
      commentId: toCleanString(commentId),
      error: TOP_UNSUPPORTED_MSG,
    };
  }

  async function prepareBatchArgs(args) {
    const uids = await resolveUidList(args.uids);
    if (uids.length === 0) {
      throw new Error("uids 不能为空");
    }

    const comments = validateBatchComments(args.comments);
    const rawInterval = args.interval ?? defaultBatchIntervalSec;
    const intervalSec = Math.max(5, Math.min(600, Number(rawInterval) || defaultBatchIntervalSec));
    const posts = selectTargetPosts(db, uids, args, timezone);

    return { uids, comments, intervalSec, posts };
  }

  async function createPostCommentTask(args = {}) {
    const { uids, comments, intervalSec, posts } = await prepareBatchArgs(args);
    const skipHasTop = Boolean(args.skipHasTop);
    const isTop = Boolean(args.isTop);

    const detail = {
      rangeType: args.rangeType || "all",
      intervalSec,
      skipHasTop,
      ...(isTop
        ? {
            isTopRequested: true,
            topIgnored: true,
            topNote: TOP_UNSUPPORTED_MSG,
          }
        : {}),
    };

    return batchRunner.enqueue({
      kind: "post_comment",
      uid: uids.join(","),
      name: args.name || "批量发表评论",
      postIds: posts.map((post) => post.postId),
      detail,
      wait: args.wait === true,
      extraImmediate: isTop ? { topIgnored: true, topNote: TOP_UNSUPPORTED_MSG } : {},
      run: async (taskId) => {
        let successCount = 0;
        let failCount = 0;
        let skippedCount = 0;
        const results = [];

        for (let i = 0; i < posts.length; i += 1) {
          const post = posts[i];
          if (i > 0) {
            await sleepFn(intervalSec * 1000);
          }

          if (skipHasTop) {
            let existing = db.listComments({
              uid: post.uid,
              postId: post.postId,
              includeAuthor: true,
              page: 1,
              pageSize: 50,
            }).list;

            if (!existing.length && Number(post.comment || 0) > 0) {
              await syncComments({
                uids: [post.uid],
                postIds: [post.postId],
                limitPerPost: defaultLimitPerPost,
                includeReplies: false,
              });
              existing = db.listComments({
                uid: post.uid,
                postId: post.postId,
                includeAuthor: true,
                page: 1,
                pageSize: 50,
              }).list;
            }

            if (existing.some((comment) => comment.isTop)) {
              skippedCount += 1;
              successCount += 1;
              db.upsertBatchTaskRecord({
                taskId,
                uid: post.uid,
                postId: post.postId,
                result: "跳过(已有置顶评论)",
                statusCode: 1,
                errorMsg: "",
              });
              results.push({
                uid: post.uid,
                postId: post.postId,
                ok: true,
                skipped: "has_top_comment",
              });
              continue;
            }
          }

          const chosen = pickComment(comments);
          const res = await postComment({
            uid: post.uid,
            postId: post.postId,
            content: chosen,
          });

          if (res.ok) {
            successCount += 1;
          } else {
            failCount += 1;
          }

          const errMsg = res.ok ? "" : String(res.error || "POST_COMMENT_FAILED");
          db.upsertBatchTaskRecord({
            taskId,
            uid: post.uid,
            postId: post.postId,
            result: res.ok ? "成功" : "失败",
            statusCode: res.ok ? 1 : 0,
            errorMsg: errMsg,
          });
          results.push({
            uid: post.uid,
            postId: post.postId,
            ok: Boolean(res.ok),
            commentId: res.commentId || "",
            text: chosen,
            error: errMsg,
          });
        }

        return {
          totalCount: posts.length,
          successCount,
          failCount,
          skippedCount,
          detail: { ...detail, skippedCount, results },
        };
      },
    });
  }

  async function createReplyCommentTask(args = {}) {
    const { uids, comments, intervalSec, posts } = await prepareBatchArgs(args);
    const unrepliedOnly = args.unrepliedOnly !== false;
    const commentKeyword = toCleanString(args.commentKeyword);

    const targets = [];
    for (const post of posts) {
      const list = db.listComments({
        uid: post.uid,
        postId: post.postId,
        replyState: unrepliedOnly ? "unreply" : "all",
        keyword: commentKeyword || undefined,
        includeAuthor: false,
        page: 1,
        pageSize: 100,
      }).list;

      for (const comment of list) {
        if (comment.parentId === "0" || !comment.parentId) {
          targets.push(comment);
        }
      }
    }

    const detail = {
      rangeType: args.rangeType || "all",
      intervalSec,
      unrepliedOnly,
      commentKeyword,
    };

    return batchRunner.enqueue({
      kind: "reply_comment",
      uid: uids.join(","),
      name: args.name || "批量回复评论",
      postIds: targets.map((comment) => comment.commentId),
      detail,
      wait: args.wait === true,
      run: async (taskId) => {
        let successCount = 0;
        let failCount = 0;
        const results = [];

        for (let i = 0; i < targets.length; i += 1) {
          const comment = targets[i];
          if (i > 0) {
            await sleepFn(intervalSec * 1000);
          }

          const chosen = pickComment(comments);
          const res = await replyComment({
            uid: comment.uid,
            commentId: comment.commentId,
            postId: comment.postId,
            content: chosen,
          });

          if (res.ok) {
            successCount += 1;
          } else {
            failCount += 1;
          }

          const errMsg = res.ok ? "" : String(res.error || "REPLY_COMMENT_FAILED");
          db.upsertBatchTaskRecord({
            taskId,
            uid: comment.uid,
            postId: `${comment.postId}:${comment.commentId}`,
            result: res.ok ? "成功" : "失败",
            statusCode: res.ok ? 1 : 0,
            errorMsg: errMsg,
          });
          results.push({
            uid: comment.uid,
            postId: comment.postId,
            commentId: comment.commentId,
            ok: Boolean(res.ok),
            replyCommentId: res.replyCommentId || "",
            text: chosen,
            error: errMsg,
          });
        }

        return {
          totalCount: targets.length,
          successCount,
          failCount,
          detail: { ...detail, results },
        };
      },
    });
  }

  return {
    syncComments,
    listComments,
    getCommentSummary,
    postComment,
    replyComment,
    likeComment,
    deleteComment,
    setTopComment,
    createPostCommentTask,
    createReplyCommentTask,
    waitForTask: batchRunner.waitForTask,
  };
}
