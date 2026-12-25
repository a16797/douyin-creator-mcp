/**
 * Douyin Creator Studio same-origin API driver (`src/ego/creator_api.mjs`).
 *
 * Actions supported by `runCreatorApiAction`:
 *   - `sync_account`   : verify identity and fetch paginated `work_list` posts
 *   - `get_post`       : fetch single/batch post metrics via `item/mget` (+ `work_list` enrichment)
 *   - `set_visibility` : update visibility via `aweme/update` + readback verification
 *   - `sync_comments`  : fetch post comments & replies (with `ip_label` stripped)
 *   - `post_comment`   : publish a top-level comment as the author
 *   - `reply_comment`  : reply to a comment via `multi_publish`
 *   - `like_comment`   : like or cancel like via `digg` (`digg_type` 1 / 2)
 *   - `delete_comment` : delete a comment via `multi_delete`
 *
 * Zero external npm dependencies.
 */

import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { formatIsoInTimezone } from "../config.mjs";
import { runEgoModuleSubprocess } from "./subprocess.mjs";

const __filename = fileURLToPath(import.meta.url);

export const CREATOR_ORIGIN = "https://creator.douyin.com";
export const MANAGE_URL = "https://creator.douyin.com/creator-micro/content/manage";
export const COMMENT_URL = "https://creator.douyin.com/creator-micro/interactive/comment";
export const WORK_LIST_MAX_COUNT = 40;

const COMMENT_PUBLISH_PATH = "/aweme/janus/creator/comment/aweme/v1/comment/publish/";
const COMMENT_MULTI_PUBLISH_PATH = "/aweme/janus/creator/comment/aweme/v1/web/comment/multi_publish/";
const COMMENT_DIGG_PATH = "/aweme/janus/creator/comment/aweme/v1/web/comment/digg/";
const COMMENT_MULTI_DELETE_PATH = "/aweme/janus/creator/comment/aweme/v1/web/comment/multi_delete/";

const AUTH_URL_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;
const DEFAULT_TIMEZONE = "Asia/Shanghai";
const DEFAULT_SLICE_MS = 10000;
const DEFAULT_BUDGET_MS = 50000;
const DEFAULT_REQ_MS = 15000;
const DEFAULT_SUBPROC_MS = 120000;
const DEFAULT_READBACK_DELAYS_MS = Object.freeze([400, 1000]);

const BIGINT_ID_RE =
  /("(?:aweme_id|item_id|item_id_str|aweme_id_str|id|uid|user_id|author_user_id|group_id|product_id|promotion_id|cid|comment_id|reply_id|reply_to_reply_id|reply_to_comment_id|reply_to_userid)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi;

const VISIBILITY_SPECS = Object.freeze({
  "1": {
    visible: "1",
    douyinVisibilityType: 0,
    expectedMgetStatus: 1,
    statusText: "已发布",
    label: "公开",
    isPrivate: false,
    privateStatus: 0,
  },
  "2": {
    visible: "2",
    douyinVisibilityType: 2,
    expectedMgetStatus: 2,
    statusText: "好友可见",
    label: "好友可见",
    isPrivate: false,
    privateStatus: 2,
  },
  "3": {
    visible: "3",
    douyinVisibilityType: 1,
    expectedMgetStatus: 3,
    statusText: "仅自己可见",
    label: "仅自己可见",
    isPrivate: true,
    privateStatus: 1,
  },
});

const VISIBILITY_ALIASES = Object.freeze({
  "1": "1",
  public: "1",
  公开: "1",
  已发布: "1",
  "2": "2",
  friends: "2",
  friend: "2",
  好友可见: "2",
  "3": "3",
  private: "3",
  仅自己可见: "3",
  私密: "3",
});

// ---------------------------------------------------------------------------
// Pure Helpers & Data Mapping
// ---------------------------------------------------------------------------

export function formatTimestampIso(val = new Date(), timeZone = DEFAULT_TIMEZONE) {
  if (val == null || val === "") return "";
  if (typeof val === "number" && (!Number.isFinite(val) || val <= 0)) return "";
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return "";
    if (/^\d+(?:\.\d+)?$/.test(trimmed) && !(Number(trimmed) > 0)) return "";
  }
  try {
    return formatIsoInTimezone(val, timeZone || DEFAULT_TIMEZONE);
  } catch {
    return "";
  }
}

/**
 * Quote 15-22 digit integer IDs as strings before `JSON.parse` so 19-digit
 * Douyin IDs never lose precision under IEEE-754 double-precision floats.
 */
export function safeParseDouyinJson(raw) {
  if (raw != null && typeof raw === "object") return raw;
  const text = String(raw ?? "");
  if (!text.trim()) return null;
  return JSON.parse(text.replace(BIGINT_ID_RE, '$1"$2"'));
}

export function round2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const out = Number(n.toFixed(2));
  return Object.is(out, -0) ? 0 : out;
}

function toNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toInt(v) {
  const n = toNum(v);
  return n === null ? null : Math.trunc(n);
}

export function uniqueSyncSpaceName(action, tag = "acct") {
  const clean = (s, max, fallback) =>
    String(s || fallback)
      .replace(/[^a-zA-Z0-9_-]+/g, "")
      .slice(0, max) || fallback;
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(2).toString("hex");
  return `dy-api-${clean(action, 18, "sync")}-${clean(tag, 20, "acct")}-${stamp}-${rand}`;
}

export function mapVisibilityToDouyin(visible) {
  const key = VISIBILITY_ALIASES[String(visible ?? "").trim().toLowerCase()];
  if (!key) {
    throw new Error(
      `不支持的可见性参数 visible=${JSON.stringify(visible)}（仅支持 1=公开 / 2=好友可见 / 3=仅自己可见）`,
    );
  }
  const { label: _label, ...spec } = VISIBILITY_SPECS[key];
  return { ...spec };
}

export function mapVisibilityFromDouyin({ awemeStatus = null, itemVisibility = null } = {}) {
  const build = (key, source) => ({
    visible: key,
    isPrivate: VISIBILITY_SPECS[key].isPrivate,
    privateStatus: VISIBILITY_SPECS[key].privateStatus,
    label: VISIBILITY_SPECS[key].label,
    source,
  });

  if (
    awemeStatus &&
    typeof awemeStatus === "object" &&
    ("private_status" in awemeStatus || "is_private" in awemeStatus || "self_see" in awemeStatus)
  ) {
    const ps = toInt(awemeStatus.private_status);
    if (Boolean(awemeStatus.is_private) || ps === 1) return build("3", "work_list");
    if (ps === 2) return build("2", "work_list");
    return build("1", "work_list");
  }

  if (itemVisibility && typeof itemVisibility === "object" && itemVisibility.status != null) {
    const st = toInt(itemVisibility.status);
    if (st === 3) return build("3", "item_mget");
    if (st === 2 || toInt(itemVisibility.close_friend) === 1 || toInt(itemVisibility.part_see) === 1) {
      return build("2", "item_mget");
    }
    if (st === 1) return build("1", "item_mget");
  }

  return build("1", "default");
}

/**
 * Evaluate moderation / violation status on a work item.
 * Note: `risk_infos` entries with `type === 44` (author AI-generated content declaration)
 * are informational labels and are explicitly excluded from violations.
 */
export function evaluatePunish(aweme = null, item = null) {
  const reasons = [];
  const add = (value) => {
    if (value) reasons.push(value);
  };

  if (aweme?.status?.is_prohibited === true) {
    add("作品被禁止/审核未通过");
  }

  const warnNotice = aweme?.item_warn_notification;
  if (typeof warnNotice === "string") {
    add(warnNotice.trim());
  } else if (warnNotice && typeof warnNotice === "object" && warnNotice.show !== false) {
    const text = String(warnNotice.content || warnNotice.msg || warnNotice.title || "").trim();
    if (text || (warnNotice.type != null && Number(warnNotice.type) > 0)) {
      add(text || `作品警告通知(type=${warnNotice.type})`);
    }
  }

  const reviewResult = aweme?.review_result;
  if (typeof reviewResult === "string" && !/^(?:pass|passed|ok|normal|通过)$/i.test(reviewResult.trim())) {
    add(reviewResult.trim());
  } else if (reviewResult && typeof reviewResult === "object") {
    const text = String(
      reviewResult.reason || reviewResult.reject_reason || reviewResult.msg || reviewResult.content || "",
    ).trim();
    const isRejected =
      reviewResult.is_prohibited === true ||
      reviewResult.violated === true ||
      reviewResult.passed === false ||
      [3, 4, 5].includes(Number(reviewResult.review_status));
    if (text || isRejected) {
      add(text || `审核结果异常(status=${reviewResult.review_status ?? "unknown"})`);
    }
  }

  const riskList = Array.isArray(aweme?.risk_infos)
    ? aweme.risk_infos
    : aweme?.risk_infos && typeof aweme.risk_infos === "object"
      ? [aweme.risk_infos]
      : [];

  for (const risk of riskList) {
    if (!risk || typeof risk !== "object") continue;
    const riskType = Number(risk.type ?? 0);
    const riskContent = String(risk.content || "").trim();
    // AI declaration (`type === 44`) is never a violation.
    if (riskType === 44 || /^作者声明[：:]\s*内容由\s*AI\s*生成$/i.test(riskContent)) {
      continue;
    }
    if (risk.warn === true || (riskContent && riskType > 0)) {
      add(riskContent || `平台风险提示(type=${riskType})`);
    }
  }

  const itemReview = item?.review;
  if (itemReview && typeof itemReview === "object") {
    const text = String(itemReview.reject_reason || itemReview.reason || itemReview.msg || "").trim();
    if (text || [3, 4, 5].includes(Number(itemReview.status))) {
      add(text || `审核未通过(review.status=${itemReview.status})`);
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    punish: uniqueReasons.length > 0,
    punishReason: uniqueReasons.join("；"),
  };
}

export function normalizeWorkItem(
  aweme = null,
  item = null,
  { uid = "", syncedAt = "", syncedAtPt = "", timeZone = DEFAULT_TIMEZONE } = {},
) {
  const st = aweme?.status || {};
  const stats = aweme?.statistics || {};
  const metrics = item?.metrics || null;

  const postId = String(aweme?.aweme_id ?? item?.id ?? "").trim();
  const postTs = toInt(aweme?.create_time) ?? toInt(item?.create_time) ?? 0;
  const desc = String(aweme?.desc ?? item?.description ?? aweme?.item_title ?? item?.title ?? "");
  const isDelete = Boolean(st.is_delete);
  const inReviewing = Boolean(st.in_reviewing);
  const isProhibited = Boolean(st.is_prohibited);

  const vis = mapVisibilityFromDouyin({
    awemeStatus: aweme ? st : null,
    itemVisibility: item?.visibility || null,
  });

  let statusText = "已发布";
  if (isDelete) statusText = "已删除";
  else if (inReviewing) statusText = "审核中";
  else if (vis.privateStatus === 1 || vis.isPrivate) statusText = "仅自己可见";
  else if (vis.privateStatus === 2) statusText = "好友可见";
  else if (isProhibited) statusText = "审核未通过";

  const pct = (v) => {
    const n = toNum(v);
    return n === null ? null : round2(n * 100);
  };

  const avgSec = toNum(metrics?.avg_view_second);
  const withGoods = st.with_goods === true;
  const withFusionGoods = st.with_fusion_goods === true;
  const { punish, punishReason } = evaluatePunish(aweme, item);
  const synced = syncedAt || syncedAtPt || formatTimestampIso(new Date(), timeZone);

  return {
    uid: String(uid || aweme?.author_user_id || item?.user_id || "").trim(),
    postId,
    title: String(aweme?.item_title || item?.title || desc),
    desc,
    postTime: postTs > 0 ? formatTimestampIso(postTs, timeZone) : "",
    postTs,
    durationMs: toInt(aweme?.duration) ?? toInt(item?.video_info?.duration) ?? 0,
    statusText,
    visible: vis.visible,
    status: "102",
    view: toInt(metrics?.view_count) ?? toInt(stats.play_count) ?? 0,
    like: toInt(metrics?.like_count) ?? toInt(stats.digg_count) ?? 0,
    comment: toInt(metrics?.comment_count) ?? toInt(stats.comment_count) ?? 0,
    forward: toInt(metrics?.share_count) ?? toInt(stats.share_count) ?? 0,
    favorite: toInt(metrics?.favorite_count) ?? toInt(stats.collect_count) ?? 0,
    fansAdd: toInt(metrics?.subscribe_count),
    fullView: pct(metrics?.completion_rate),
    view2s: pct(metrics?.bounce_rate_2s),
    view5s: pct(metrics?.completion_rate_5s),
    viewTime: avgSec !== null ? round2(avgSec) : null,
    avgViewProportion: pct(metrics?.avg_view_proportion),
    hasGoods: Boolean(withGoods || withFusionGoods || toInt(aweme?.anchor_info?.type) === 3),
    withGoods,
    withFusionGoods,
    inReviewing,
    isDelete,
    isPrivate: vis.isPrivate,
    privateStatus: vis.privateStatus,
    punish,
    punishReason,
    anchorName: String(aweme?.anchor_info?.name || aweme?.anchor_info?.desc || ""),
    hasAwemeMetadata: Boolean(aweme && typeof aweme === "object"),
    syncedAt: synced,
    updatedAt: synced,
    raw: {
      aweme: aweme || null,
      item: item || null,
    },
  };
}

function parseEnvelope(respOrRaw, label) {
  const json = typeof respOrRaw === "string" ? safeParseDouyinJson(respOrRaw) : respOrRaw;
  if (!json || typeof json !== "object") {
    return { ok: false, statusCode: null, statusMsg: `${label} 响应为空或非 JSON`, json: null };
  }
  const sc = json.status_code ?? null;
  const msg = String(json.status_msg || json.message || "");
  if (sc !== null && Number(sc) !== 0) {
    return { ok: false, statusCode: Number(sc), statusMsg: msg || `${label} status_code=${sc}`, json };
  }
  return { ok: true, statusCode: sc === null ? 0 : Number(sc), statusMsg: msg, json };
}

export function parseWorkListResponse(
  respOrRaw,
  { uid = "", syncedAt = "", syncedAtPt = "", timeZone = DEFAULT_TIMEZONE } = {},
) {
  const env = parseEnvelope(respOrRaw, "work_list");
  if (!env.ok) {
    return {
      ok: false,
      statusCode: env.statusCode,
      statusMsg: env.statusMsg,
      posts: [],
      total: 0,
      hasMore: false,
      maxCursor: null,
      minCursor: null,
      matchedMetricsCount: 0,
      rawCount: 0,
    };
  }

  const { json } = env;
  const awemeList = Array.isArray(json.aweme_list) ? json.aweme_list : [];
  const items = Array.isArray(json.items) ? json.items : [];
  const itemsById = new Map(
    items
      .filter((it) => it?.id != null && String(it.id).trim())
      .map((it) => [String(it.id).trim(), it]),
  );

  const synced = syncedAt || syncedAtPt || formatTimestampIso(new Date(), timeZone);
  const posts = [];
  const list = awemeList.length ? awemeList : items;
  let matchedMetricsCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry || typeof entry !== "object") continue;

    let item = entry;
    if (awemeList.length) {
      const aid = String(entry.aweme_id ?? "").trim();
      const positionalMatch =
        items.length === awemeList.length &&
        items[i] &&
        (!items[i].id || String(items[i].id).trim() === aid)
          ? items[i]
          : null;
      item = (aid && itemsById.get(aid)) || positionalMatch;
    }

    if (item?.metrics) matchedMetricsCount += 1;
    const norm = normalizeWorkItem(awemeList.length ? entry : null, item, {
      uid,
      syncedAt: synced,
      timeZone,
    });
    if (norm.postId) posts.push(norm);
  }

  return {
    ok: true,
    statusCode: env.statusCode,
    statusMsg: env.statusMsg,
    posts,
    total: toInt(json.total) ?? posts.length,
    hasMore: Boolean(json.has_more),
    maxCursor: json.max_cursor != null ? String(json.max_cursor) : null,
    minCursor: json.min_cursor != null ? String(json.min_cursor) : null,
    matchedMetricsCount,
    rawCount: list.length,
  };
}

export function parseMgetResponse(
  respOrRaw,
  { uid = "", workListById = null, syncedAt = "", syncedAtPt = "", timeZone = DEFAULT_TIMEZONE } = {},
) {
  const env = parseEnvelope(respOrRaw, "item/mget");
  if (!env.ok) {
    return { ok: false, statusCode: env.statusCode, statusMsg: env.statusMsg, posts: [] };
  }

  const rawItems = Array.isArray(env.json.items)
    ? env.json.items
    : Array.isArray(env.json.data?.items)
      ? env.json.data.items
      : [];
  const wlMap =
    workListById instanceof Map
      ? workListById
      : workListById && typeof workListById === "object"
        ? new Map(Object.entries(workListById))
        : new Map();

  const synced = syncedAt || syncedAtPt || formatTimestampIso(new Date(), timeZone);
  const posts = [];

  for (const it of rawItems) {
    const pid = String(it?.id ?? "").trim();
    if (!it || typeof it !== "object" || !pid) continue;

    const wl = wlMap.get(pid);
    const aweme = wl?.raw?.aweme || (wl?.aweme_id ? wl : null);
    const base = normalizeWorkItem(aweme, it, { uid, syncedAt: synced, timeZone });

    if (it.visibility?.status != null) {
      const mv = mapVisibilityFromDouyin({ itemVisibility: it.visibility });
      base.visible = mv.visible;
      base.isPrivate = mv.isPrivate;
      base.privateStatus = mv.privateStatus;
      if (!base.isDelete && !base.inReviewing) {
        base.statusText = VISIBILITY_SPECS[mv.visible].statusText;
      }
    }
    posts.push(base);
  }

  return { ok: true, statusCode: env.statusCode, statusMsg: env.statusMsg, posts };
}

/**
 * Normalize a raw Douyin comment object.
 * Strictly strips `ip_label` (and any geo/IP metadata) — never persists IP location fields.
 */
export function normalizeCommentItem(
  c = null,
  { uid = "", postId = "", syncedAt = "", syncedAtPt = "", extraReplies = null, timeZone = DEFAULT_TIMEZONE } = {},
) {
  if (!c || typeof c !== "object") return null;

  const commentId = String(c.cid ?? c.comment_id ?? "").trim();
  const awemeId = String(c.aweme_id ?? c.item_id ?? postId ?? "").trim();
  if (!commentId || !awemeId) return null;

  const acctUid = String(uid || "").trim();
  const user = c.user || c.user_info || {};
  const authorUid = String(user.uid ?? user.user_id ?? "").trim();
  const authorNickname = String(user.nickname ?? user.screen_name ?? "").trim();
  const isAuthor = Boolean(
    Number(c.label_type) === 1 ||
      String(c.label_text || "") === "作者" ||
      (acctUid && authorUid && authorUid === acctUid),
  );

  const createTs = toInt(c.create_time) ?? 0;
  const synced = syncedAt || syncedAtPt || formatTimestampIso(new Date(), timeZone);
  const replyList = [
    ...(Array.isArray(c.reply_comment) ? c.reply_comment : []),
    ...(Array.isArray(c.reply_list) ? c.reply_list : []),
    ...(Array.isArray(extraReplies) ? extraReplies : []),
  ];

  const repliedByAuthor = replyList.some((reply) => {
    if (!reply) return false;
    const replyUserUid = String(reply.user?.uid ?? reply.user_info?.user_id ?? "");
    return (
      Number(reply.label_type) === 1 ||
      String(reply.label_text || "") === "作者" ||
      (acctUid && replyUserUid === acctUid)
    );
  });

  const isAuthorDigged = Boolean(c.is_author_digged);
  const userDigged = Number(c.user_digged) === 1 || c.user_digged === true || isAuthorDigged;

  // Deliberately whitelist only non-sensitive metadata (no `ip_label` or geo fields).
  const rawSafe = {
    cid: commentId,
    aweme_id: awemeId,
    status: c.status ?? 1,
    label_type: c.label_type ?? -1,
    stick_position: toInt(c.stick_position) ?? 0,
    level: toInt(c.level) ?? 1,
  };

  return {
    uid: acctUid,
    commentId,
    postId: awemeId,
    text: String(c.text ?? ""),
    content: String(c.text ?? ""),
    authorUid,
    authorNickname,
    authorName: authorNickname,
    isAuthor,
    createTime: createTs > 0 ? formatTimestampIso(createTs, timeZone) : "",
    createTs,
    diggCount: toInt(c.digg_count) ?? 0,
    userDigged,
    isAuthorDigged,
    replyCount: toInt(c.reply_comment_total ?? c.reply_count) ?? 0,
    repliedByAuthor,
    isTop: Boolean((toInt(c.stick_position) ?? 0) > 0 || c.is_top === true),
    parentId: String(c.reply_id ?? "0") || "0",
    isDelete: false,
    syncedAt: synced,
    raw: rawSafe,
  };
}

// ---------------------------------------------------------------------------
// Page Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function waitPage(page, ms) {
  if (!(ms > 0)) return Promise.resolve();
  return typeof page?.waitForTimeout === "function" ? page.waitForTimeout(ms) : sleep(ms);
}

async function withTimeout(promise, ms, fallback = undefined) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function ensureDouyinPermissionsOn(page, origin = CREATOR_ORIGIN) {
  if (!page || typeof page.cdp !== "function") {
    return { applied: false, reason: "no_cdp" };
  }
  try {
    const targetInfo = (await page.cdp("Target.getTargetInfo"))?.targetInfo;
    const browserContextId = targetInfo?.browserContextId;
    const params = {
      permission: { name: "geolocation" },
      setting: "denied",
      origin,
    };
    if (browserContextId) params.browserContextId = browserContextId;
    await page.cdp("Browser.setPermission", params);
    return { applied: true };
  } catch (err) {
    return { applied: false, error: String(err?.message || err) };
  }
}

export async function waitForSignedXhr(page, timeoutMs = 3000, settleMs = 250) {
  if (typeof page?.waitForFunction !== "function") {
    return waitPage(page, Math.min(timeoutMs, 1000));
  }
  await page
    .waitForFunction(
      () =>
        typeof XMLHttpRequest !== "undefined" &&
        (!/\[native code\]/.test(String(XMLHttpRequest.prototype.send || "")) ||
          !/\[native code\]/.test(String(XMLHttpRequest.prototype.open || ""))),
      undefined,
      { timeout: timeoutMs },
    )
    .catch(() => {});
  await waitPage(page, settleMs);
}

// ---------------------------------------------------------------------------
// Self-Contained In-Page Functions (Zero Outer Closures for `page.evaluate`)
// ---------------------------------------------------------------------------

export async function inPageFetchUserIdentity(cfg = {}) {
  const reqMs = cfg?.requestTimeoutMs ?? 12000;
  const AUTH_RE =
    /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证|当前环境存在风险|请完成下列验证|滑动拼图|滑块|安全验证|人机验证|图形验证|拼图验证|登录失效|请登录/;
  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;

  const parse = (raw) => {
    try {
      const s = String(raw ?? "");
      if (!s.trim()) return null;
      return JSON.parse(
        s.replace(
          /("(?:aweme_id|item_id|id|uid|user_id|author_user_id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        ),
      );
    } catch {
      return null;
    }
  };

  const href = String(globalThis.location?.href || "");
  const body = String(globalThis.document?.body?.innerText || "").slice(0, 2000);
  if (LOGIN_RE.test(href)) {
    return { ok: false, blocked: "login_redirect", href, error: `重定向至登录页：${href}` };
  }

  const getFetch = async (url) => {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(new Error(`请求超时(${reqMs}ms)`)), reqMs) : null;
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: { "Agw-Js-Conv": "str" },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      const text = await response.text();
      return {
        httpStatus: response.status,
        finalUrl: response.url || url,
        json: parse(text),
        rawText: text.slice(0, 400),
      };
    } catch (err) {
      return { httpStatus: 0, finalUrl: url, json: null, fetchError: String(err?.message || err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const getXhr = (url) =>
    new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, true);
        xhr.withCredentials = true;
        xhr.timeout = reqMs;
        xhr.setRequestHeader("Agw-Js-Conv", "str");
        xhr.onload = () => {
          const text = String(xhr.responseText || "");
          resolve({
            httpStatus: xhr.status,
            finalUrl: xhr.responseURL || url,
            json: parse(text),
            rawText: text.slice(0, 400),
          });
        };
        xhr.onerror = () => resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: "XHR 网络错误" });
        xhr.ontimeout = () =>
          resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: `XHR 超时(${reqMs}ms)` });
        xhr.send();
      } catch (err) {
        resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: String(err?.message || err) });
      }
    });

  const [pcRes, creatorRes, mediaRes] = await Promise.all([
    getFetch("/aweme/v1/creator/pc/user/info/"),
    getFetch("/aweme/v1/creator/user/info/"),
    getXhr("/web/api/media/user/info/?device_platform=web"),
  ]);

  const blockedHit = [pcRes, creatorRes, mediaRes].find(
    (r) => r && (r.httpStatus === 401 || r.httpStatus === 403 || LOGIN_RE.test(String(r.finalUrl || ""))),
  );
  if (blockedHit) {
    const blockedCode =
      blockedHit.httpStatus === 401 || blockedHit.httpStatus === 403
        ? `http_${blockedHit.httpStatus}`
        : "api_login_redirect";
    return {
      ok: false,
      blocked: blockedCode,
      href,
      pcRes,
      creatorRes,
      mediaRes,
      error: `账号鉴权失败（http=${blockedHit.httpStatus}, url=${blockedHit.finalUrl}）`,
    };
  }

  const pc = pcRes?.json || null;
  const cr = creatorRes?.json || null;
  const mu = mediaRes?.json?.user || null;
  const verify = cr?.douyin_user_verify_info || {};

  const pcOk = Boolean(pc && Number(pc.status_code) === 0 && pc.is_registered !== false && String(pc.uid || "").trim());
  const crOk = Boolean(cr && Number(cr.status_code) === 0 && cr.is_registered !== false);
  const mediaOk = Boolean(
    mediaRes?.json && Number(mediaRes.json.status_code) === 0 && mu && String(mu.uid || "").trim(),
  );

  if (!pcOk && !mediaOk) {
    const match = body.match(AUTH_RE);
    const code = pc?.status_code ?? mediaRes?.json?.status_code ?? null;
    const msg = String(pc?.status_msg || mediaRes?.json?.status_msg || pcRes?.fetchError || "");
    return {
      ok: false,
      blocked: match ? match[0] : code != null ? `status_${code}` : "not_logged_in",
      href,
      pcRes,
      creatorRes,
      mediaRes,
      error: match
        ? `页面命中登录/风控提示：${match[0]}`
        : `未获取到登录态（pc.status_code=${pc?.status_code}, media.status_code=${mediaRes?.json?.status_code} ${msg}）`,
    };
  }

  return {
    ok: true,
    blocked: null,
    href,
    raw: {
      pcUserInfo: pc,
      creatorUserInfo: cr,
      mediaUserInfo: mediaRes?.json || null,
    },
    account: {
      uid: String((pcOk ? pc.uid : null) || (mediaOk ? mu.uid : "") || "").trim(),
      nickname: String(verify.nick_name || mu?.nickname || "").trim(),
      douyinId: String(verify.douyin_unique_id || mu?.unique_id || mu?.short_id || "").trim(),
      followerCount: Number(verify.follower_count ?? mu?.follower_count ?? 0) || 0,
      followingCount: Number(verify.following_count ?? mu?.following_count ?? 0) || 0,
      totalFavorited: Number(verify.total_favorited ?? mu?.total_favorited ?? 0) || 0,
      awemeCount: Number(mu?.aweme_count ?? 0) || 0,
      loginStatus: "登录有效",
      pcOk,
      creatorOk: crOk,
      mediaOk,
    },
  };
}

export async function inPageStartWorkListJob(p) {
  if (p.jobKey) {
    const { jobKey, ...rest } = p;
    globalThis.__dySyncJobs = globalThis.__dySyncJobs || Object.create(null);
    globalThis.__dySyncJobs[jobKey] = inPageStartWorkListJob(rest).then(
      (r) => ({ done: true, r }),
      (err) => ({ done: true, error: String(err?.message || err) }),
    );
    return { started: true };
  }

  const limit = Math.max(1, Number(p.limit || 40));
  const pageCount = Math.min(40, Math.max(1, Number(p.pageCount || 40)));
  const maxPages = Math.max(1, Number(p.maxPages || Math.ceil(limit / pageCount) + 2));
  const reqCap = Math.max(2000, Number(p.requestTimeoutMs || 15000));
  const deadline = performance.now() + Math.max(5000, Number(p.budgetMs || 45000));
  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;
  const AUTH_CODES = [8, 401, 403, 40001, 40002, 40005, 40100, 40101, 10008];

  const parse = (raw) => {
    try {
      const s = String(raw ?? "");
      if (!s.trim()) return null;
      return JSON.parse(
        s.replace(
          /("(?:aweme_id|item_id|item_id_str|aweme_id_str|id|uid|user_id|author_user_id|group_id|product_id|promotion_id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        ),
      );
    } catch {
      return null;
    }
  };

  const pages = [];
  let cursor = "0";
  let collected = 0;
  let totalReported = null;

  for (let i = 0; i < maxPages; i += 1) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 500) {
      return {
        ok: false,
        blocked: null,
        pages,
        totalReported,
        error: "work_list 翻页超过总预算",
        partial: collected > 0,
      };
    }

    const reqTimeout = Math.min(reqCap, remaining);
    const params = new URLSearchParams({
      status: String(p.status ?? 0),
      count: String(pageCount),
      max_cursor: String(cursor),
      scene: "star_atlas",
      device_platform: "android",
      creator_pc_work_manage_version: "1",
      aid: "1128",
    });
    const url = `/janus/douyin/creator/pc/work_list?${params.toString()}`;

    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(new Error(`work_list 请求超时(${reqTimeout}ms)`)), reqTimeout) : null;
    let res;
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: { "Agw-Js-Conv": "str" },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      const text = await response.text();
      res = {
        httpStatus: response.status,
        finalUrl: response.url || url,
        json: parse(text),
        rawText: text.slice(0, 400),
      };
    } catch (err) {
      res = { httpStatus: 0, finalUrl: url, json: null, fetchError: String(err?.message || err) };
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (res.httpStatus === 401 || res.httpStatus === 403 || LOGIN_RE.test(String(res.finalUrl || ""))) {
      return {
        ok: false,
        blocked:
          res.httpStatus === 401 || res.httpStatus === 403
            ? `work_list_http_${res.httpStatus}`
            : "work_list_login_redirect",
        pages,
        totalReported,
        error: `work_list 鉴权拦截（http=${res.httpStatus}, url=${res.finalUrl}）`,
      };
    }

    if (res.fetchError || !res.json || res.httpStatus !== 200) {
      return {
        ok: false,
        blocked: null,
        pages,
        totalReported,
        error: res.fetchError || `work_list HTTP=${res.httpStatus} 非法响应：${res.rawText || ""}`,
      };
    }

    const j = res.json;
    const sc = Number(j.status_code ?? 0);
    if (sc !== 0) {
      const isAuthErr =
        AUTH_CODES.includes(sc) || /未登录|请登录|登录失效|风控|验证/i.test(String(j.status_msg || ""));
      return {
        ok: false,
        blocked: isAuthErr ? `work_list_auth_${sc}` : null,
        pages,
        totalReported,
        error: `work_list status_code=${sc} msg=${j.status_msg || ""}`,
      };
    }

    const awemeList = Array.isArray(j.aweme_list) ? j.aweme_list : [];
    const items = Array.isArray(j.items) ? j.items : [];
    const count = awemeList.length || items.length;
    if (i === 0 && j.total != null) totalReported = Number(j.total);

    pages.push({
      page: i + 1,
      reqCursor: cursor,
      status_code: 0,
      total: j.total ?? null,
      has_more: Boolean(j.has_more),
      max_cursor: j.max_cursor ?? null,
      min_cursor: j.min_cursor ?? null,
      aweme_list: awemeList,
      items,
    });
    collected += count;

    const nextCursor = j.max_cursor != null ? String(j.max_cursor) : "";
    if (collected >= limit || !j.has_more || !nextCursor || nextCursor === "0" || nextCursor === cursor || count === 0) {
      break;
    }
    cursor = nextCursor;
  }

  return { ok: true, blocked: null, pages, totalReported, pagesFetched: pages.length };
}

export async function inPageAwaitJob({ jobKey, waitMs }) {
  const job = globalThis.__dySyncJobs?.[jobKey];
  if (!job) {
    return { done: true, error: "页面里的同步任务不见了（页面可能刷新过）" };
  }
  let timer = null;
  const res = await Promise.race([
    job,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ done: false }), waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (res?.done && globalThis.__dySyncJobs) {
    delete globalThis.__dySyncJobs[jobKey];
  }
  return res;
}

export function inPageCleanupSyncJobs(jobKey) {
  if (globalThis.__dySyncJobs && jobKey in globalThis.__dySyncJobs) {
    delete globalThis.__dySyncJobs[jobKey];
  }
}

export async function inPageFetchMget(cfg = {}) {
  const { ids = [], includeWorkListGoods = true, requestTimeoutMs = 12000 } = cfg || {};
  const cleanIds = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean);
  if (!cleanIds.length) return { ok: false, error: "缺少 ids 参数" };

  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;
  const parse = (raw) => {
    try {
      const s = String(raw ?? "");
      if (!s.trim()) return null;
      return JSON.parse(
        s.replace(
          /("(?:aweme_id|item_id|item_id_str|aweme_id_str|id|uid|user_id|author_user_id|group_id|product_id|promotion_id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        ),
      );
    } catch {
      return null;
    }
  };

  const xhrGet = (url) =>
    new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, true);
        xhr.withCredentials = true;
        xhr.timeout = requestTimeoutMs;
        xhr.setRequestHeader("Agw-Js-Conv", "str");
        xhr.onload = () => {
          const text = String(xhr.responseText || "");
          resolve({
            httpStatus: xhr.status,
            finalUrl: xhr.responseURL || url,
            json: parse(text),
            rawText: text.slice(0, 400),
          });
        };
        xhr.onerror = () => resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: "XHR 网络错误" });
        xhr.ontimeout = () =>
          resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: `XHR 超时(${requestTimeoutMs}ms)` });
        xhr.send();
      } catch (err) {
        resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: String(err?.message || err) });
      }
    });

  const mgetUrl = `/web/api/creator/item/mget?ids=${encodeURIComponent(cleanIds.join(","))}&fields=metrics,review,play_info,visibility,description,create_time,video_info`;
  const wlUrl =
    "/janus/douyin/creator/pc/work_list?status=0&count=40&max_cursor=0&scene=star_atlas&device_platform=android&creator_pc_work_manage_version=1&aid=1128";

  const [mgetRes, workListRes] = await Promise.all([
    xhrGet(mgetUrl),
    includeWorkListGoods ? xhrGet(wlUrl) : Promise.resolve(null),
  ]);

  if (mgetRes.httpStatus === 401 || mgetRes.httpStatus === 403 || LOGIN_RE.test(String(mgetRes.finalUrl || ""))) {
    return {
      ok: false,
      blocked: `mget_http_${mgetRes.httpStatus || "redirect"}`,
      error: "item/mget 鉴权失败",
      mgetRes,
      workListRes,
    };
  }
  return { ok: true, blocked: null, mgetRes, workListRes };
}

export async function inPageUpdateVisibility(cfg = {}) {
  const { itemId, visibilityType, download = 0, requestTimeoutMs = 15000 } = cfg || {};
  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;

  const getCookie = (name) => {
    const match = String(globalThis.document?.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  };

  const csrf = getCookie("csrftoken") || getCookie("tt_csrf_token") || "";
  const url = "/web/api/media/aweme/update/";
  const body = new URLSearchParams({
    item_id: String(itemId),
    visibility_type: String(visibilityType),
    download: String(download ?? 0),
  }).toString();

  const fail = (fetchError) => ({
    httpStatus: 0,
    finalUrl: url,
    statusCode: null,
    statusMsg: "",
    json: null,
    blocked: null,
    fetchError,
  });

  return new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.timeout = requestTimeoutMs;
      xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded");
      xhr.setRequestHeader("Agw-Js-Conv", "str");
      if (csrf) xhr.setRequestHeader("X-CSRFToken", csrf);

      xhr.onload = () => {
        const text = String(xhr.responseText || "");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        const blocked =
          xhr.status === 401 || xhr.status === 403 || LOGIN_RE.test(String(xhr.responseURL || ""))
            ? `update_http_${xhr.status || "redirect"}`
            : null;
        resolve({
          httpStatus: xhr.status,
          finalUrl: xhr.responseURL || url,
          statusCode: json?.status_code ?? null,
          statusMsg: String(json?.status_msg || json?.message || ""),
          json,
          rawText: json ? null : text.slice(0, 600),
          blocked,
          fetchError: null,
        });
      };

      xhr.onerror = () => resolve(fail("XHR 网络错误"));
      xhr.ontimeout = () => resolve(fail(`XHR 超时(${requestTimeoutMs}ms)`));
      xhr.send(body);
    } catch (err) {
      resolve(fail(String(err?.message || err)));
    }
  });
}

export async function inPageCommentXhr(cfg = {}) {
  const { method = "GET", path: reqPath = "", query = {}, body = null, requestTimeoutMs = 15000 } = cfg || {};
  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;

  const parse = (raw) => {
    try {
      const s = String(raw ?? "");
      if (!s.trim()) return null;
      return JSON.parse(
        s.replace(
          /("(?:aweme_id|item_id|id|uid|user_id|cid|comment_id|reply_id|reply_to_reply_id|reply_to_comment_id|reply_to_userid)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        ),
      );
    } catch {
      return null;
    }
  };

  const getCookie = (name) => {
    const match = String(globalThis.document?.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : "";
  };

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) qs.set(k, String(v));
  }
  const fullUrl = qs.toString() ? `${reqPath}${reqPath.includes("?") ? "&" : "?"}${qs.toString()}` : reqPath;
  const upperMethod = String(method).toUpperCase();
  const csrf = getCookie("csrftoken") || getCookie("tt_csrf_token") || "";

  return new Promise((resolve) => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open(upperMethod, fullUrl, true);
      xhr.withCredentials = true;
      xhr.timeout = requestTimeoutMs;
      xhr.setRequestHeader("Agw-Js-Conv", "str");
      if (upperMethod === "POST") {
        xhr.setRequestHeader("Content-Type", "application/json");
        if (csrf) xhr.setRequestHeader("X-CSRFToken", csrf);
      }

      xhr.onload = () => {
        const text = String(xhr.responseText || "");
        const json = parse(text);
        const blocked =
          xhr.status === 401 || xhr.status === 403 || LOGIN_RE.test(String(xhr.responseURL || ""))
            ? `comment_http_${xhr.status || "redirect"}`
            : null;
        resolve({
          httpStatus: xhr.status,
          finalUrl: xhr.responseURL || fullUrl,
          statusCode: json?.status_code ?? null,
          statusMsg: String(json?.status_msg || json?.message || ""),
          json,
          rawText: json ? null : text.slice(0, 600),
          blocked,
          fetchError: null,
        });
      };

      xhr.onerror = () =>
        resolve({
          httpStatus: 0,
          finalUrl: fullUrl,
          statusCode: null,
          statusMsg: "",
          json: null,
          blocked: null,
          fetchError: "XHR 网络错误",
        });
      xhr.ontimeout = () =>
        resolve({
          httpStatus: 0,
          finalUrl: fullUrl,
          statusCode: null,
          statusMsg: "",
          json: null,
          blocked: null,
          fetchError: `XHR 超时(${requestTimeoutMs}ms)`,
        });

      xhr.send(body != null && upperMethod === "POST" ? JSON.stringify(body) : null);
    } catch (err) {
      resolve({
        httpStatus: 0,
        finalUrl: fullUrl,
        statusCode: null,
        statusMsg: "",
        json: null,
        blocked: null,
        fetchError: String(err?.message || err),
      });
    }
  });
}

export async function inPageSyncCommentsBatch(cfg = {}) {
  const { postIds = [], limitPerPost = 20, includeReplies = true, maxReplyProbes = 15, requestTimeoutMs = 15000 } =
    cfg || {};
  const LOGIN_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;

  const parse = (raw) => {
    try {
      const s = String(raw ?? "");
      if (!s.trim()) return null;
      return JSON.parse(
        s.replace(
          /("(?:aweme_id|item_id|id|uid|user_id|cid|comment_id|reply_id|reply_to_reply_id|reply_to_comment_id|reply_to_userid)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        ),
      );
    } catch {
      return null;
    }
  };

  const stripIpFields = (comment) => {
    if (!comment || typeof comment !== "object") return comment;
    const copy = { ...comment };
    delete copy.ip_label;
    if (copy.user && typeof copy.user === "object") {
      const userCopy = { ...copy.user };
      delete userCopy.ip_label;
      copy.user = userCopy;
    }
    if (copy.user_info && typeof copy.user_info === "object") {
      const userInfoCopy = { ...copy.user_info };
      delete userInfoCopy.ip_label;
      copy.user_info = userInfoCopy;
    }
    if (Array.isArray(copy.reply_comment)) {
      copy.reply_comment = copy.reply_comment.map(stripIpFields);
    }
    if (Array.isArray(copy.reply_list)) {
      copy.reply_list = copy.reply_list.map(stripIpFields);
    }
    return copy;
  };

  const xhrGet = (url) =>
    new Promise((resolve) => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, true);
        xhr.withCredentials = true;
        xhr.timeout = requestTimeoutMs;
        xhr.setRequestHeader("Agw-Js-Conv", "str");
        xhr.onload = () => {
          const text = String(xhr.responseText || "");
          resolve({
            httpStatus: xhr.status,
            finalUrl: xhr.responseURL || url,
            json: parse(text),
            rawText: text.slice(0, 400),
          });
        };
        xhr.onerror = () => resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: "XHR 网络错误" });
        xhr.ontimeout = () =>
          resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: `XHR 超时(${requestTimeoutMs}ms)` });
        xhr.send();
      } catch (err) {
        resolve({ httpStatus: 0, finalUrl: url, json: null, fetchError: String(err?.message || err) });
      }
    });

  const cap = Math.max(1, Math.min(200, Number(limitPerPost || 20)));
  const results = [];

  for (const rawPid of postIds || []) {
    const pid = String(rawPid || "").trim();
    if (!pid) continue;

    const comments = [];
    const repliesByCid = {};
    let cursor = "0";
    let total = 0;
    let err = null;
    let blocked = null;

    for (let page = 0; page < 10 && comments.length < cap; page += 1) {
      const count = Math.min(20, cap - comments.length);
      const qs = new URLSearchParams({
        aweme_id: pid,
        cursor,
        count: String(count),
        keyword: "",
        sort_options: "0",
        comment_select_options: "0",
        channel_id: "618",
        app_id: "2906",
        aid: "2906",
        device_platform: "webapp",
      });
      const res = await xhrGet(`/web/api/third_party/aweme/api/comment/read/aweme/v1/web/comment/list/select/?${qs.toString()}`);

      if (res.httpStatus === 401 || res.httpStatus === 403 || LOGIN_RE.test(String(res.finalUrl || ""))) {
        blocked = `comment_http_${res.httpStatus || "redirect"}`;
        err = "评论列表鉴权拦截";
        break;
      }
      if (res.fetchError || !res.json || res.httpStatus !== 200) {
        err = res.fetchError || `HTTP=${res.httpStatus} ${res.rawText || ""}`.trim();
        break;
      }
      const sc = Number(res.json.status_code ?? 0);
      if (sc !== 0) {
        err = `status_code=${sc} ${res.json.status_msg || ""}`.trim();
        break;
      }

      if (page === 0) total = Number(res.json.total || 0);
      const batch = (Array.isArray(res.json.comments) ? res.json.comments : []).map(stripIpFields);
      comments.push(...batch);

      const nextCursor = res.json.cursor != null ? String(res.json.cursor) : "";
      if (!res.json.has_more || !nextCursor || nextCursor === cursor || !batch.length) break;
      cursor = nextCursor;
    }

    if (blocked) {
      return { ok: false, blocked, error: err, results };
    }

    if (includeReplies && !err) {
      let probes = 0;
      for (const c of comments) {
        if (probes >= maxReplyProbes) break;
        const replyTotal = Number(c?.reply_comment_total || 0);
        const inlineReplies = Array.isArray(c?.reply_comment) ? c.reply_comment : [];
        if (replyTotal > 0 && !inlineReplies.length && c?.cid) {
          probes += 1;
          const rqs = new URLSearchParams({
            comment_id: String(c.cid),
            item_id: pid,
            cursor: "0",
            count: "10",
            channel_id: "618",
            app_id: "2906",
            aid: "2906",
            device_platform: "webapp",
          });
          const rr = await xhrGet(
            `/web/api/third_party/aweme/api/comment/read/aweme/v1/web/comment/list/reply/?${rqs.toString()}`,
          );
          if (rr.httpStatus === 200 && rr.json && Number(rr.json.status_code ?? 0) === 0 && Array.isArray(rr.json.comments)) {
            repliesByCid[String(c.cid)] = rr.json.comments.map(stripIpFields);
          }
        }
      }
    }

    results.push({ postId: pid, total, comments, repliesByCid, error: err });
  }

  return { ok: true, blocked: null, results };
}

// ---------------------------------------------------------------------------
// Session & Action Orchestration
// ---------------------------------------------------------------------------

export async function evaluateWorkListJob(page, arg, { endAt, sliceMs = DEFAULT_SLICE_MS } = {}) {
  const jobKey = arg.jobKey || `wl-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  await page.evaluate(inPageStartWorkListJob, { ...arg, jobKey });

  for (;;) {
    const remaining = Math.max(50, endAt - Date.now());
    const result = await page.evaluate(inPageAwaitJob, {
      jobKey,
      waitMs: Math.min(sliceMs, remaining),
    });
    if (result?.done) {
      if (result.error) throw new Error(result.error);
      return result.r;
    }
    if (Date.now() >= endAt) {
      throw new Error("work_list 采集超过总时限未完成");
    }
  }
}

async function runWithCreatorSession(sdk, payload, handler, { entryUrl = MANAGE_URL } = {}) {
  const openSpace = sdk?.createTaskSpace ?? sdk?.taskSpace;
  if (typeof openSpace !== "function") {
    throw new Error("EGO SDK 缺少 taskSpace / createTaskSpace 方法");
  }

  const profileId = String(payload?.profileId || "").trim();
  if (!profileId) {
    return {
      ok: false,
      status: "PROFILE_NOT_CONFIGURED",
      error: "缺少 profileId",
      loginStatus: "登录失效",
    };
  }

  const timeZone = String(payload?.timezone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  const tStart = Date.now();
  const timing = {};
  const budgetMs = Math.max(10000, Number(payload.budgetMs || DEFAULT_BUDGET_MS));
  const spaceName = String(
    payload.spaceName || uniqueSyncSpaceName(payload.action || "sync", payload.accountKey || profileId),
  );
  const jobKey = `dy-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

  let task = null;
  let page = null;
  let handedOff = false;

  const handOff = async (reason) => {
    if (task && typeof task.handOff === "function") {
      handedOff = true;
      await task.handOff(reason);
    }
  };

  const timed = async (key, fn) => {
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      timing[key] = Date.now() - startedAt;
    }
  };

  const doneTiming = (extra = {}) => ({ ...timing, ...extra, totalMs: Date.now() - tStart });

  try {
    task = await timed("openSpaceMs", () => openSpace(spaceName, { profileId }));
    page = task.page("p1");

    const geoPerm = await ensureDouyinPermissionsOn(page, CREATOR_ORIGIN);
    timing.geoPermissionDenied = Boolean(geoPerm.applied);

    await timed("gotoManageMs", async () => {
      try {
        await page.goto(entryUrl, {
          timeout: Math.min(35000, budgetMs),
          waitUntil: "domcontentloaded",
        });
      } catch (err) {
        const curUrl = typeof page.url === "function" ? String((await page.url().catch(() => "")) || "") : "";
        if (!/navigation committed/i.test(String(err?.message || err || "")) && !curUrl.startsWith(CREATOR_ORIGIN)) {
          throw err;
        }
        timing.gotoCommittedTimeout = true;
      }
    });

    const liveUrl = typeof page.url === "function" ? String((await page.url()) || "") : "";
    if (AUTH_URL_RE.test(liveUrl)) {
      return {
        ok: false,
        status: "AUTH_REQUIRED",
        loginStatus: "登录失效",
        blocked: "login_redirect",
        error: `打开创作者中心被重定向至登录页：${liveUrl}`,
        timing: doneTiming(),
      };
    }

    const idRes = await timed("verifyIdentityMs", () =>
      page.evaluate(inPageFetchUserIdentity, {
        requestTimeoutMs: Number(payload.requestTimeoutMs || DEFAULT_REQ_MS),
      }),
    );

    if (!idRes?.ok || !idRes?.account?.uid) {
      return {
        ok: false,
        status: "AUTH_REQUIRED",
        loginStatus: "登录失效",
        blocked: idRes?.blocked || "auth_failed",
        error: idRes?.error || "未能验证创作者中心登录状态",
        timing: doneTiming(),
      };
    }

    const expectedUid = String(payload.expectedUid || "").trim();
    const actualUid = String(idRes.account.uid).trim();
    if (expectedUid && actualUid !== expectedUid) {
      return {
        ok: false,
        status: "ACCOUNT_MISMATCH",
        loginStatus: "登录失效",
        blocked: "uid_mismatch",
        expectedUid,
        actualUid,
        account: { ...idRes.account, loginStatus: "登录失效" },
        error: `登录账号 UID 不匹配：期望 ${expectedUid}，实际 ${actualUid}（${idRes.account.nickname || "未知"}）`,
        timing: doneTiming(),
      };
    }

    const account = {
      ...idRes.account,
      accountKey: payload.accountKey || "",
      profileId,
      checkedAt: formatTimestampIso(new Date(), timeZone),
      raw: idRes.raw || null,
    };

    const inner = await handler({
      task,
      page,
      account,
      jobKey,
      timing,
      tStart,
      budgetMs,
      timeZone,
      handOff,
      timed,
    });

    return {
      ...inner,
      account: inner?.account || account,
      handedOff,
      timing: doneTiming(inner?.timing),
    };
  } catch (err) {
    return {
      ok: false,
      status: "EGO_RUNNER_ERROR",
      error: String(err?.message || err),
      handedOff,
      timing: doneTiming(),
    };
  } finally {
    if (page && typeof page.evaluate === "function") {
      await withTimeout(page.evaluate(inPageCleanupSyncJobs, jobKey).catch(() => {}), 1500);
    }
    if (task && !handedOff && typeof task.finish === "function") {
      await withTimeout(task.finish({ keep: [] }).catch(() => {}), 5000);
    }
  }
}

async function handleSyncAccount({ page, account, jobKey, tStart, budgetMs, timeZone, timed }, payload) {
  if (payload.verifyOnly) {
    return {
      ok: true,
      status: "OK",
      action: "sync_account",
      verifyOnly: true,
      loginStatus: "登录有效",
      account,
      posts: [],
      total: account.awemeCount || 0,
      pagesFetched: 0,
    };
  }

  const limit = Math.max(1, Number(payload.limit || WORK_LIST_MAX_COUNT));
  const endAt = tStart + budgetMs;

  const wlRaw = await timed("workListMs", () =>
    evaluateWorkListJob(
      page,
      {
        jobKey,
        status: payload.status ?? 0,
        limit,
        pageCount: Math.min(WORK_LIST_MAX_COUNT, Number(payload.pageCount || WORK_LIST_MAX_COUNT)),
        maxPages: payload.maxPages,
        requestTimeoutMs: Number(payload.requestTimeoutMs || DEFAULT_REQ_MS),
        budgetMs: Math.max(5000, endAt - Date.now()),
      },
      {
        endAt,
        sliceMs: Math.max(100, Number(payload.sliceMs || DEFAULT_SLICE_MS)),
      },
    ),
  );

  if (!wlRaw?.ok) {
    const isAuth = Boolean(wlRaw?.blocked);
    return {
      ok: false,
      status: isAuth ? "AUTH_REQUIRED" : "WORK_LIST_FAILED",
      action: "sync_account",
      loginStatus: isAuth ? "登录失效" : "登录有效",
      blocked: wlRaw?.blocked || null,
      account: isAuth ? { ...account, loginStatus: "登录失效" } : account,
      posts: [],
      error: wlRaw?.error || "work_list 拉取失败",
    };
  }

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const byId = new Map();
  let totalReported = wlRaw.totalReported ?? 0;

  for (const pg of wlRaw.pages || []) {
    const parsed = parseWorkListResponse(pg, { uid: account.uid, syncedAt, timeZone });
    if (!parsed.ok) continue;
    if (parsed.total > totalReported) totalReported = parsed.total;
    for (const post of parsed.posts) {
      if (!byId.has(post.postId)) byId.set(post.postId, post);
    }
  }

  const posts = [...byId.values()].slice(0, limit);
  return {
    ok: true,
    status: "OK",
    action: "sync_account",
    loginStatus: "登录有效",
    account,
    posts,
    total: totalReported || posts.length,
    pagesFetched: Number(wlRaw.pagesFetched || (wlRaw.pages || []).length),
    syncedAt,
  };
}

async function handleGetPost({ page, account, timeZone, timed }, payload) {
  const ids = (Array.isArray(payload.ids) ? payload.ids : payload.postId ? [payload.postId] : [])
    .map((x) => String(x || "").trim())
    .filter(Boolean);

  if (!ids.length) {
    return { ok: false, status: "INVALID_ARGS", action: "get_post", error: "缺少 ids / postId 参数" };
  }

  await waitForSignedXhr(
    page,
    Number(payload.signedXhrTimeoutMs || 2500),
    Number(payload.signedXhrSettleMs ?? 200),
  );

  const res = await timed("mgetMs", () =>
    page.evaluate(inPageFetchMget, {
      ids,
      includeWorkListGoods: payload.includeWorkListGoods !== false,
      requestTimeoutMs: Number(payload.requestTimeoutMs || DEFAULT_REQ_MS),
    }),
  );

  if (!res?.ok) {
    return {
      ok: false,
      status: res?.blocked ? "AUTH_REQUIRED" : "MGET_FAILED",
      action: "get_post",
      loginStatus: res?.blocked ? "登录失效" : "登录有效",
      blocked: res?.blocked || null,
      error: res?.error || "item/mget 拉取失败",
    };
  }

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const wlById = new Map();
  if (res.workListRes?.json) {
    const parsedWl = parseWorkListResponse(res.workListRes.json, { uid: account.uid, syncedAt, timeZone });
    for (const post of parsedWl.posts) {
      wlById.set(post.postId, post);
    }
  }

  const mgetParsed = parseMgetResponse(res.mgetRes?.json, {
    uid: account.uid,
    workListById: wlById,
    syncedAt,
    timeZone,
  });

  if (!mgetParsed.ok) {
    return {
      ok: false,
      status: "MGET_FAILED",
      action: "get_post",
      error: mgetParsed.statusMsg || "item/mget 返回非 0 状态码",
    };
  }

  return {
    ok: true,
    status: "OK",
    action: "get_post",
    account,
    posts: mgetParsed.posts,
    post: mgetParsed.posts[0] || null,
    syncedAt,
  };
}

function checkVisibilityReadback(mgetRes, workListRes, postId, target) {
  const mj = mgetRes?.json;
  const wj = workListRes?.json;

  let mgetMatched = null;
  let mgetItem = null;
  let wlMatched = null;
  let wlAweme = null;

  if (mj && Number(mj.status_code ?? 0) === 0) {
    const items = Array.isArray(mj.items) ? mj.items : Array.isArray(mj.data?.items) ? mj.data.items : [];
    mgetItem = items.find((it) => String(it?.id ?? "").trim() === postId) || null;
    if (mgetItem?.visibility?.status != null) {
      mgetMatched = Number(mgetItem.visibility.status) === target.expectedMgetStatus;
    }
  }

  if (wj && Number(wj.status_code ?? 0) === 0) {
    const awemeList = Array.isArray(wj.aweme_list) ? wj.aweme_list : [];
    wlAweme = awemeList.find((a) => String(a?.aweme_id ?? "").trim() === postId) || null;
    if (wlAweme?.status) {
      const ps = toInt(wlAweme.status.private_status);
      wlMatched =
        target.douyinVisibilityType === 1
          ? ps === 1 && (wlAweme.status.is_private === undefined || wlAweme.status.is_private === true)
          : ps === target.douyinVisibilityType && wlAweme.status.is_private !== true;
    }
  }

  const verified = (wlMatched === true && mgetMatched !== false) || (mgetMatched === true && wlMatched === null);
  const readbackSource =
    wlMatched === true && mgetMatched === true
      ? "work_list+item_mget"
      : wlMatched === true
        ? "work_list"
        : mgetMatched === true
          ? "item_mget"
          : "unconfirmed";

  return {
    verified,
    readbackSource,
    mgetMatched,
    wlMatched,
    mgetVisibilityStatus: mgetItem?.visibility?.status ?? null,
    wlPrivateStatus: wlAweme?.status?.private_status ?? null,
    wlIsPrivate: wlAweme?.status?.is_private ?? null,
    mgetItem,
    wlAweme,
  };
}

async function handleSetVisibility({ page, account, timeZone, timed }, payload) {
  const postId = String(payload.postId || payload.itemId || "").trim();
  if (!/^\d{15,22}$/.test(postId)) {
    return { ok: false, status: "INVALID_ARGS", action: "set_visibility", error: `无效 postId：${postId}` };
  }

  const rawVis =
    payload.visible !== undefined && payload.visible !== null && payload.visible !== ""
      ? payload.visible
      : payload.visibilityType !== undefined && payload.visibilityType !== null
        ? { 1: "3", 2: "2", 0: "1" }[Number(payload.visibilityType)]
        : undefined;

  if (rawVis === undefined) {
    const err =
      payload.visibilityType != null
        ? `无效 visibilityType：${payload.visibilityType}`
        : "缺少 visible / visibilityType 参数";
    return { ok: false, status: "INVALID_ARGS", action: "set_visibility", error: err };
  }

  const target = mapVisibilityToDouyin(rawVis);
  await waitForSignedXhr(
    page,
    Number(payload.signedXhrTimeoutMs || 3000),
    Number(payload.signedXhrSettleMs ?? 250),
  );

  const reqTimeout = Number(payload.requestTimeoutMs || DEFAULT_REQ_MS);
  const upd = await timed("updateVisibilityMs", () =>
    page.evaluate(inPageUpdateVisibility, {
      itemId: postId,
      visibilityType: target.douyinVisibilityType,
      download: Number(payload.download ?? 0) === 1 ? 1 : 0,
      requestTimeoutMs: reqTimeout,
    }),
  );

  const base = {
    action: "set_visibility",
    postId,
    visibilityType: target.douyinVisibilityType,
    visible: target.visible,
    updateResponse: upd || null,
  };

  if (!upd || upd.fetchError) {
    return {
      ok: false,
      status: "UPDATE_FAILED",
      ...base,
      error: `修改作品可见性请求失败：${upd?.fetchError || "无响应"}`,
    };
  }

  if (upd.blocked) {
    return {
      ok: false,
      status: "AUTH_REQUIRED",
      action: "set_visibility",
      loginStatus: "登录失效",
      blocked: upd.blocked,
      postId,
      error: `修改作品可见性命中鉴权拦截（${upd.blocked}）`,
      updateResponse: upd,
    };
  }

  if (upd.httpStatus !== 200 || upd.statusCode !== 0) {
    return {
      ok: false,
      status: "UPDATE_FAILED",
      ...base,
      httpStatus: upd.httpStatus,
      statusCode: upd.statusCode,
      statusMsg: upd.statusMsg,
      error: `aweme/update 失败：http=${upd.httpStatus} status_code=${upd.statusCode} msg=${upd.statusMsg || upd.rawText || ""}`.trim(),
    };
  }

  const delays = Array.isArray(payload.readbackDelaysMs) ? payload.readbackDelaysMs : DEFAULT_READBACK_DELAYS_MS;
  let lastCheck = null;

  await timed("readbackMs", async () => {
    for (let i = 0; i < Math.max(1, delays.length); i += 1) {
      const waitMs = Number(delays[i] ?? 0);
      if (waitMs > 0) await waitPage(page, waitMs);
      const rb = await page.evaluate(inPageFetchMget, {
        ids: [postId],
        includeWorkListGoods: true,
        requestTimeoutMs: reqTimeout,
      });
      lastCheck = checkVisibilityReadback(rb?.mgetRes, rb?.workListRes, postId, target);
      if (lastCheck.verified) break;
    }
  });

  if (!lastCheck?.verified) {
    return {
      ok: false,
      status: "READBACK_MISMATCH",
      ...base,
      verified: false,
      readback: lastCheck,
      error: `写后回读未确认可见性生效（期望 visibility_type=${target.douyinVisibilityType}/mget=${target.expectedMgetStatus}，实际 work_list.private_status=${lastCheck?.wlPrivateStatus} / item_mget.visibility.status=${lastCheck?.mgetVisibilityStatus}）`,
    };
  }

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const post =
    lastCheck.wlAweme || lastCheck.mgetItem
      ? normalizeWorkItem(lastCheck.wlAweme, lastCheck.mgetItem, {
          uid: account.uid,
          syncedAt,
          timeZone,
        })
      : null;

  return {
    ok: true,
    status: "OK",
    ...base,
    statusText: target.statusText,
    verified: true,
    readbackSource: lastCheck.readbackSource,
    post,
  };
}

async function handleSyncComments({ page, account, timeZone, timed }, payload) {
  const postIds = [
    ...new Set(
      (Array.isArray(payload.postIds) ? payload.postIds : payload.postId ? [payload.postId] : [])
        .map((x) => String(x || "").trim())
        .filter((s) => /^\d{15,22}$/.test(s)),
    ),
  ];

  if (!postIds.length) {
    return {
      ok: true,
      status: "OK",
      action: "sync_comments",
      account,
      comments: [],
      postSummaries: [],
      syncedAt: formatTimestampIso(new Date(), timeZone),
    };
  }

  await waitForSignedXhr(
    page,
    Number(payload.signedXhrTimeoutMs || 4000),
    Number(payload.signedXhrSettleMs ?? 300),
  );

  const raw = await timed("syncCommentsMs", () =>
    page.evaluate(inPageSyncCommentsBatch, {
      postIds,
      limitPerPost: Number(payload.limitPerPost || 20),
      includeReplies: payload.includeReplies !== false,
      maxReplyProbes: Number(payload.maxReplyProbes || 15),
      requestTimeoutMs: Number(payload.requestTimeoutMs || DEFAULT_REQ_MS),
    }),
  );

  if (!raw?.ok) {
    return {
      ok: false,
      status: raw?.blocked ? "AUTH_REQUIRED" : "SYNC_COMMENTS_FAILED",
      action: "sync_comments",
      loginStatus: raw?.blocked ? "登录失效" : "登录有效",
      blocked: raw?.blocked || null,
      error: raw?.error || "评论拉取失败",
    };
  }

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const comments = [];
  const postSummaries = [];

  for (const item of raw.results || []) {
    const repliesByCid = item.repliesByCid || {};
    let okCount = 0;
    for (const c of item.comments || []) {
      const norm = normalizeCommentItem(c, {
        uid: account.uid,
        postId: item.postId,
        syncedAt,
        extraReplies: repliesByCid[String(c?.cid || "")],
        timeZone,
      });
      if (norm) {
        comments.push(norm);
        okCount += 1;
      }
    }
    postSummaries.push({
      postId: item.postId,
      total: Number(item.total || okCount),
      fetched: okCount,
      error: item.error || null,
    });
  }

  return {
    ok: true,
    status: "OK",
    action: "sync_comments",
    account,
    comments,
    postSummaries,
    syncedAt,
  };
}

async function execCommentWrite(page, timed, timerKey, action, pathStr, data, payload) {
  await waitForSignedXhr(
    page,
    Number(payload.signedXhrTimeoutMs || 4000),
    Number(payload.signedXhrSettleMs ?? 300),
  );

  const res = await timed(timerKey, () =>
    page.evaluate(inPageCommentXhr, {
      method: "POST",
      path: pathStr,
      query: { ...data, aid: 2906, device_platform: "webapp" },
      body: data,
      requestTimeoutMs: Number(payload.requestTimeoutMs || DEFAULT_REQ_MS),
    }),
  );

  if (!res || res.fetchError) {
    return {
      ok: false,
      status: "COMMENT_WRITE_FAILED",
      action,
      error: res?.fetchError || "评论写请求无响应",
      response: res,
    };
  }

  if (res.blocked) {
    return {
      ok: false,
      status: "AUTH_REQUIRED",
      action,
      loginStatus: "登录失效",
      blocked: res.blocked,
      error: `评论操作鉴权拦截（${res.blocked}）`,
      response: res,
    };
  }

  if (res.httpStatus !== 200 || Number(res.statusCode) !== 0) {
    return {
      ok: false,
      status: "COMMENT_WRITE_FAILED",
      action,
      httpStatus: res.httpStatus,
      statusCode: res.statusCode,
      statusMsg: res.statusMsg,
      error: `评论接口失败：http=${res.httpStatus} status_code=${res.statusCode} msg=${res.statusMsg || res.rawText || ""}`.trim(),
      response: res,
    };
  }

  return { ok: true, res };
}

async function handlePostComment({ page, account, timeZone, timed }, payload) {
  const postId = String(payload.postId || "").trim();
  const text = String(payload.content ?? payload.text ?? "").trim();
  if (!/^\d{15,22}$/.test(postId) || !text) {
    return {
      ok: false,
      status: "INVALID_ARGS",
      action: "post_comment",
      error: "缺少合法 postId 或评论内容",
    };
  }

  const write = await execCommentWrite(
    page,
    timed,
    "postCommentMs",
    "post_comment",
    COMMENT_PUBLISH_PATH,
    { aweme_id: postId, text },
    payload,
  );
  if (!write.ok) return write;

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const comment = write.res.json?.comment
    ? normalizeCommentItem(write.res.json.comment, { uid: account.uid, postId, syncedAt, timeZone })
    : null;

  return {
    ok: true,
    status: "OK",
    action: "post_comment",
    postId,
    commentId: comment?.commentId || String(write.res.json?.comment?.cid || ""),
    comment,
  };
}

async function handleReplyComment({ page, account, timeZone, timed }, payload) {
  const postId = String(payload.postId || "").trim();
  const commentId = String(payload.commentId || "").trim();
  const text = String(payload.content ?? payload.text ?? "").trim();

  if (!/^\d{15,22}$/.test(postId) || !/^\d{15,22}$/.test(commentId) || !text) {
    return {
      ok: false,
      status: "INVALID_ARGS",
      action: "reply_comment",
      error: "缺少合法 postId / commentId 或回复内容",
    };
  }

  const write = await execCommentWrite(
    page,
    timed,
    "replyCommentMs",
    "reply_comment",
    COMMENT_MULTI_PUBLISH_PATH,
    {
      aweme_id: postId,
      text,
      reply_to_comment_ids: commentId,
      channel_id: 618,
    },
    payload,
  );
  if (!write.ok) return write;

  const item = Array.isArray(write.res.json?.comments) ? write.res.json.comments[0] : null;
  if (item && Number(item.code ?? 0) !== 0) {
    return {
      ok: false,
      status: "COMMENT_WRITE_FAILED",
      action: "reply_comment",
      error: `回复失败（item.code=${item.code}）`,
      response: write.res,
    };
  }

  const syncedAt = formatTimestampIso(new Date(), timeZone);
  const reply = item?.comment
    ? normalizeCommentItem(item.comment, { uid: account.uid, postId, syncedAt, timeZone })
    : null;

  return {
    ok: true,
    status: "OK",
    action: "reply_comment",
    postId,
    commentId,
    replyCommentId: reply?.commentId || String(item?.comment?.cid || ""),
    reply,
  };
}

async function handleLikeComment({ page, timed }, payload) {
  const postId = String(payload.postId || "").trim();
  const commentId = String(payload.commentId || "").trim();
  const cancel = Boolean(payload.cancel);

  if (!/^\d{15,22}$/.test(postId) || !/^\d{15,22}$/.test(commentId)) {
    return {
      ok: false,
      status: "INVALID_ARGS",
      action: "like_comment",
      error: "缺少合法 postId 或 commentId",
    };
  }

  const write = await execCommentWrite(
    page,
    timed,
    "likeCommentMs",
    "like_comment",
    COMMENT_DIGG_PATH,
    {
      cid: commentId,
      aweme_id: postId,
      digg_type: cancel ? 2 : 1,
      channel_id: 618,
    },
    payload,
  );
  if (!write.ok) return write;

  return {
    ok: true,
    status: "OK",
    action: "like_comment",
    postId,
    commentId,
    cancel,
    liked: !cancel,
  };
}

async function handleDeleteComment({ page, timed }, payload) {
  const commentId = String(payload.commentId || "").trim();
  const needBlock = Boolean(payload.needBlock);

  if (!/^\d{15,22}$/.test(commentId)) {
    return {
      ok: false,
      status: "INVALID_ARGS",
      action: "delete_comment",
      error: "缺少合法 commentId",
    };
  }

  const write = await execCommentWrite(
    page,
    timed,
    "deleteCommentMs",
    "delete_comment",
    COMMENT_MULTI_DELETE_PATH,
    {
      cids: commentId,
      need_block: needBlock,
    },
    payload,
  );
  if (!write.ok) return write;

  const delResults = Array.isArray(write.res.json?.delete_result) ? write.res.json.delete_result : [];
  const match = delResults.find((x) => String(x?.cid) === commentId) || null;
  if (match && !match.result) {
    return {
      ok: false,
      status: "COMMENT_WRITE_FAILED",
      action: "delete_comment",
      error: `删除评论未生效（cid=${commentId}）`,
      response: write.res,
    };
  }

  return {
    ok: true,
    status: "OK",
    action: "delete_comment",
    commentId,
    deleted: true,
  };
}

const COMMENT_ACTIONS = new Set([
  "sync_comments",
  "post_comment",
  "reply_comment",
  "like_comment",
  "delete_comment",
]);

const ACTION_HANDLERS = Object.freeze({
  sync_account: handleSyncAccount,
  get_post: handleGetPost,
  set_visibility: handleSetVisibility,
  sync_comments: handleSyncComments,
  post_comment: handlePostComment,
  reply_comment: handleReplyComment,
  like_comment: handleLikeComment,
  delete_comment: handleDeleteComment,
});

export async function runCreatorApiAction(payload, sdk) {
  const action = String(payload?.action || "").trim();
  const handler = ACTION_HANDLERS[action];
  if (!handler) {
    return { ok: false, status: "UNKNOWN_ACTION", error: `不支持的 action：${action}` };
  }
  const entryUrl = COMMENT_ACTIONS.has(action) ? COMMENT_URL : MANAGE_URL;
  return runWithCreatorSession(sdk, payload, (ctx) => handler(ctx, payload), { entryUrl });
}

// ---------------------------------------------------------------------------
// EGO Subprocess Wrapper
// ---------------------------------------------------------------------------

export async function execCreatorApiSubprocess(payload, opts = {}) {
  const action = String(payload?.action || "sync").replace(/[^a-zA-Z0-9_-]+/g, "") || "sync";
  const timeoutMs = Math.max(5000, Number(opts.timeoutMs || DEFAULT_SUBPROC_MS));
  const result = await runEgoModuleSubprocess({
    modulePath: __filename,
    exportName: "runCreatorApiAction",
    payload,
    runDir: opts.runDir || null,
    tmpPrefix: `dy-creator-${action}-`,
    resultPrefix: "DY_MCP_EGO_RESULT:",
    timeoutMs,
    egoBin: opts.egoBin,
    keepDir: Boolean(opts.keepTemp),
  });

  if (result.parsed) return result.data;
  if (result.timedOut) {
    return {
      ok: false,
      status: "EGO_TIMEOUT",
      action,
      error: `ego-browser 超过 ${Math.round(timeoutMs / 1000)}s 未返回`,
    };
  }
  return {
    ok: false,
    status: "EGO_CLI_ERROR",
    action,
    error: `ego-browser exit=${result.code}: ${(result.stderr || result.stdout || "").trim().slice(-400)}`,
  };
}
