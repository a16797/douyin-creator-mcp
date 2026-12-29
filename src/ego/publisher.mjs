/**
 * Self-contained EGO Douyin publisher, warm-session batch publisher, CDP `create(_v2)`
 * cart-anchor verifier, fail-closed batch verifier & Creator Studio DOM helpers
 * (`src/ego/publisher.mjs`).
 *
 * Preserves:
 *   - High-commission `ins_activity_param` link lock (never downgrades to a plain link)
 *   - Optional strict price & keyword verification
 *   - Dual-input cover upload protection (avoids AI reference-image slot)
 *   - New Douyin editor `[class*="mention-wrapper"]` & non-paid title input selection
 *   - Optional `不同时发布` cross-post option handling
 *   - Non-cart publishing & upload-page visibility selection with DOM readback
 *   - Passive CDP `create(_v2)` interception + cart-anchor verification (`PUBLISHED_WITHOUT_ANCHOR`)
 *   - Fail-closed content-manage & draft checks + guaranteed space cleanup on non-handOff exits
 *
 * Zero external npm dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PUBLISHER_MODULE_PATH = fileURLToPath(import.meta.url);

export const AUTH_TEXT_RE = /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证/;
export const RISK_BLOCKED_RE =
  /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证|当前环境存在风险|请完成下列验证|滑动拼图|滑块|安全验证|人机验证|图形验证|拼图验证/;
export const AUTH_URL_RE = /login|passport/;

export const HOME_URL = "https://creator.douyin.com/creator-micro/home";
export const MANAGE_URL = "https://creator.douyin.com/creator-micro/content/manage";
export const DRAFT_URL = "https://creator.douyin.com/creator-micro/content/manage?enter_from=draft";
export const UPLOAD_URL = "https://creator.douyin.com/creator-micro/content/upload";

export const PUBLISH_CREATE_API_RE = /\/web\/api\/media\/aweme\/create(?:_v2)?\/?(?:\?|$)/i;
export const SHOP_DRAFT_UPDATE_API_RE = /\/web\/api\/media\/shop\/draft\/update\/?(?:\?|$)/i;

export const SEARCH_SELECTOR = 'input[placeholder="搜索作品标题、正文"]';
export const SEARCH_EMPTY_RE =
  /暂无相关|暂无搜索|没有相关|没有找到|没有[“"][^\n]+[”"]相关作品|暂无作品|暂无数据|共\s*0\s*条/;

export const MAX_CARDS = 30;
export const MAX_IDS = 8;
export const MAX_CONTROLS = 12;
export const MAX_BODY_CHARS = 6000;
export const HOME_IDENTITY_ATTEMPTS = 3;
export const BATCH_RECHECK_DELAY_MS = 6000;

const HOME_IDENTITY_RETRY_MS = 3000;
const OK_CARD_STATUSES = ["POSTED", "REVIEWING", "SCHEDULED"];
const CART_INPUT_SEL = 'input[placeholder*="粘贴商品链接"]';
const FALLBACK_COVER_INPUT_SEL = '[role="dialog"] .semi-upload[class*="upload-"] input.semi-upload-hidden-input';

export const CART_BLOCKED_RE =
  /(已达|达到|超过|超出)(每日|今日|当日)?(添加|挂车|带货)?(上限|限额|次数上限)|次数(已用完|已达上限|不足)|未(加入|添加到?)(商品)?橱窗|不在(商品)?橱窗|(不可|不能|无法|暂不支持)(挂|添加|关联)(车|该商品|此商品|商品|购物车)|(暂无|没有|无)(带货|挂车|添加商品)?权限|权限不足/;

export const PRODUCT_CLOSED_RE =
  /商品已下架|商品投放关闭|落地页暂不可用|已关闭推广|推广已关闭|商品已失效|商品不存在|暂不支持添加该商品|未加入商品橱窗|不在商品橱窗/;

const STATUS_RULES = [
  ["REJECTED", /审核未通过|审核不通过|审核失败|不适宜公开|未通过/],
  ["REVIEWING", /审核中/],
  ["SCHEDULED", /定时发布|定时中|待发布|^定时$/],
  ["POSTED", /已发布/],
];
const VOLATILE_STATUS_G = /已发布|审核中|定时发布|定时中|待发布|不适宜公开|审核未通过|审核不通过|审核失败|状态/g;
const DATE_LINE_RE =
  /^(?:(?:发布|更新|创建|保存|定时|预计|提交)?(?:于|时间)?[:：\s]*)?\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/;
const DRAFT_CONTROL_RE = /^(?:继续编辑|编辑草稿|继续发布|删除草稿)$/;
const DRAFT_CONTROL_WORD_RE = /继续编辑|编辑草稿|继续发布|删除草稿/;
const EMPTY_DRAFT_RE = /暂无草稿|没有草稿|暂无数据/;
const CDP_AUTH_CODES = new Set([401, 403, 10008, 40001, 40002, 40005, 40100, 40101]);

const toPosix = (p) => String(p || "").replace(/\\/g, "/");

function dateKeyInTimezone(iso, timeZone = "Asia/Shanghai") {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function draftRes(checked, hasDraft, needAuth = false, error = null, extra = {}) {
  return { checked, hasDraft, needAuth, error, ...extra };
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function waitPage(page, ms) {
  if (!(ms > 0)) return Promise.resolve();
  return typeof page?.waitForTimeout === "function" ? page.waitForTimeout(ms) : sleep(ms);
}

function withBudget(promise, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------
// Pure Contracts: Commission Link Lock, Price Check, CDP/Anchor Parsing, Helpers
// ---------------------------------------------------------------------------

export function hasInsActivityParam(url) {
  try {
    const raw = String(url || "").trim();
    return Boolean(raw && new URL(raw).searchParams.get("ins_activity_param")?.trim());
  } catch {
    return false;
  }
}

/** Never downgrade a high-commission link (with `ins_activity_param`) to a plain link. */
export function productUrlCandidates(payload) {
  const primary = String(payload?.productUrl || "").trim();
  const fallback = String(payload?.productUrlFallback || "").trim();
  if (primary && hasInsActivityParam(primary)) {
    return fallback && fallback !== primary && hasInsActivityParam(fallback) ? [primary, fallback] : [primary];
  }
  return [...new Set([primary, fallback].filter(Boolean))];
}

/** Whether caller omitted `expectedPrice` or set it to 0 (skip strict price match). */
export function isExpectedPriceOmitted(expectedPrice) {
  if (expectedPrice == null) return true;
  const raw = String(expectedPrice).trim();
  if (!raw) return true;
  return Number(raw) === 0;
}

/** Whether caller provided an effective positive `expectedPrice` that must be strictly matched. */
export function hasExpectedPrice(expectedPrice) {
  if (isExpectedPriceOmitted(expectedPrice)) return false;
  const target = Number(String(expectedPrice).trim());
  return Number.isFinite(target) && target > 0;
}

/**
 * Multi-tier SKU helper: Douyin's edit modal displays the lowest SKU price.
 * When caller explicitly supplies `tierPrices` (or `allowedPrices`), accept the
 * modal price if `expectedPrice` is one of the declared tiers and the modal shows
 * the minimum tier price.
 */
export function tierPriceMatches(modalText, item) {
  const raw = Array.isArray(item?.tierPrices)
    ? item.tierPrices
    : Array.isArray(item?.allowedPrices)
      ? item.allowedPrices
      : [];
  const tiers = raw.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
  if (!tiers.length) return false;
  const expected = Number(item?.expectedPrice);
  return Number.isFinite(expected) && tiers.includes(expected) && priceMatchesExpected(modalText, Math.min(...tiers));
}

export function priceMatchesExpected(modalText, expectedPrice) {
  const target = Number(expectedPrice);
  if (!Number.isFinite(target) || target <= 0) return false;
  const match = String(modalText || "").match(/售价\s*[¥￥]\s*(\d+(?:\.\d{1,2})?)(?![\d.])/);
  if (match === null) return false;
  // Douyin's edit modal sometimes displays at most 1 decimal place (e.g., ¥11.99 rendered as ¥12);
  // accept 1-decimal rounding when the modal omits the 2nd decimal, and keep exact match when 2 decimals are shown.
  return Number(match[1]) === target || (!/\.\d{2}$/.test(match[1]) && Number(match[1]) === Math.round(target * 10) / 10);
}

/** Quote 15-22 digit integer IDs before `JSON.parse` to prevent IEEE-754 precision truncation. */
export function safeParseDouyinJson(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  const text = String(raw).trim();
  if (!text) return null;
  const patched = text.replace(
    /("(?:aweme_id|item_id|item_id_str|aweme_id_str|group_id|product_id|promotion_id|shop_draft_id|draft_id|id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
    '$1"$2"',
  );
  return JSON.parse(patched);
}

export function isValidShopDraftId(val) {
  if (val == null) return false;
  const s = String(val).trim();
  if (!s) return false;
  const up = s.toUpperCase();
  return up !== "EDITING" && s !== "-1" && s !== "0" && up !== "NULL" && up !== "UNDEFINED";
}

/** Normalize optional `scheduleTime` into Douyin Creator UI format (`YYYY-MM-DD HH:mm`, Asia/Shanghai). */
export function formatDouyinScheduleTime(scheduleTime) {
  if (scheduleTime == null) return null;
  const raw = String(scheduleTime).trim();
  if (!raw) return null;
  const direct = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[\sT]+(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (direct && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    return `${direct[1]}-${direct[2].padStart(2, "0")}-${direct[3].padStart(2, "0")} ${direct[4].padStart(2, "0")}:${direct[5]}`;
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .formatToParts(dt)
      .map((p) => [p.type, p.value]),
  );
  const hh = parts.hour === "24" ? "00" : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hh}:${parts.minute}`;
}

/** Verify schedule input value read back from DOM matches expected formatted Douyin schedule time. */
export function scheduleMatchesExpected(actualValue, expectedSchedule) {
  const exp = formatDouyinScheduleTime(expectedSchedule);
  if (!exp) return true;
  const raw = String(actualValue || "").trim();
  if (!raw) return false;
  const norm = raw.replace(/[/.]/g, "-").replace("T", " ").replace(/\s+/g, " ");
  const m = norm.match(/(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return norm === exp;
  const formatted = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")} ${m[4].padStart(2, "0")}:${m[5]}`;
  return formatted === exp;
}

function trySafeParseNested(val) {
  if (typeof val !== "string") return val;
  const s = val.trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return val;
  try {
    return safeParseDouyinJson(s);
  } catch {
    return val;
  }
}

function isNonEmptyAnchorValue(val) {
  const parsed = trySafeParseNested(val);
  if (parsed == null) return false;
  if (typeof parsed === "string") {
    const s = parsed.trim();
    return Boolean(s && s !== "null" && s !== "undefined" && s !== "{}" && s !== "[]");
  }
  if (Array.isArray(parsed)) return parsed.some((el) => isNonEmptyAnchorValue(el));
  if (typeof parsed === "object") {
    const keys = Object.keys(parsed);
    if (!keys.length) return false;
    if (keys.length === 1 && keys[0] === "type" && (!parsed.type || Number(parsed.type) === 0)) return false;
    return true;
  }
  return false;
}

/**
 * Inspect publish `create` / `create_v2` request postData (form-urlencoded or JSON) for cart anchor proof.
 * Verifies `shop_draft_id` (non-empty, !== 'EDITING', !== '-1', !== '0') or non-empty `anchor`/`anchors`.
 */
export function parsePublishRequestAnchor(
  postData,
  { expectedShopDraftId = null, expectedProductId = null, expectedShortTitle = null } = {},
) {
  const raw =
    typeof postData === "string"
      ? postData.trim()
      : postData && typeof postData === "object"
        ? JSON.stringify(postData)
        : "";

  const audit = {
    hasPostData: Boolean(raw),
    format: null,
    shopDraftIdRaw: null,
    shopDraftId: null,
    shopDraftValid: false,
    shopDraftMatchesExpected: true,
    hasGenericAnchor: false,
    requestHasAnchor: false,
    requestProductIdMatch: null,
    requestShortTitleMatch: null,
  };
  if (!raw) return audit;

  let root = null;
  if (raw[0] === "{" || raw[0] === "[") {
    audit.format = "json";
    try {
      root = safeParseDouyinJson(raw);
    } catch {
      root = null;
    }
  } else {
    audit.format = "form";
    const obj = {};
    try {
      const sp = new URLSearchParams(raw);
      for (const [k, v] of sp.entries()) obj[k] = v;
      root = obj;
    } catch {
      root = null;
    }
  }

  const anchorBlobs = [];
  const seen = new Set();

  const walk = (node, depth = 0) => {
    if (node == null || depth > 6) return;
    const unwrapped = trySafeParseNested(node);
    if (!unwrapped || typeof unwrapped !== "object") return;
    if (seen.has(unwrapped)) return;
    seen.add(unwrapped);

    if (Array.isArray(unwrapped)) {
      for (const el of unwrapped) walk(el, depth + 1);
      return;
    }

    for (const [k, v] of Object.entries(unwrapped)) {
      const kl = k.toLowerCase();
      if (kl === "shop_draft_id" || kl === "shopdraftid") {
        if (audit.shopDraftIdRaw == null && v != null && String(v).trim() !== "") {
          audit.shopDraftIdRaw = String(v).trim();
        }
        if (isValidShopDraftId(v)) {
          audit.shopDraftId = String(v).trim();
          audit.shopDraftValid = true;
        }
      } else if (
        kl === "anchor" ||
        kl === "anchors" ||
        kl === "anchor_content" ||
        kl === "anchor_info" ||
        kl === "shop_anchor"
      ) {
        if (isNonEmptyAnchorValue(v)) {
          audit.hasGenericAnchor = true;
          anchorBlobs.push(typeof v === "string" ? v : JSON.stringify(v));
        }
      }
      if (v && (typeof v === "object" || (typeof v === "string" && (v.trim()[0] === "{" || v.trim()[0] === "[")))) {
        walk(v, depth + 1);
      }
    }
  };
  if (root) walk(root, 0);

  if (expectedShopDraftId && isValidShopDraftId(expectedShopDraftId)) {
    if (audit.shopDraftValid) {
      audit.shopDraftMatchesExpected = String(audit.shopDraftId) === String(expectedShopDraftId).trim();
    } else if (audit.shopDraftIdRaw != null) {
      audit.shopDraftMatchesExpected = false;
    }
  }

  const anchorText = anchorBlobs.join(" ");
  if (expectedProductId && anchorText) {
    audit.requestProductIdMatch = anchorText.includes(String(expectedProductId).trim());
  }
  if (expectedShortTitle && anchorText) {
    audit.requestShortTitleMatch = anchorText.includes(String(expectedShortTitle).trim());
  }

  const explicitInvalidDraft = audit.shopDraftIdRaw != null && !audit.shopDraftValid;
  audit.requestHasAnchor = Boolean(
    (audit.shopDraftValid && audit.shopDraftMatchesExpected) ||
      (!explicitInvalidDraft && audit.hasGenericAnchor && audit.requestProductIdMatch !== false),
  );
  return audit;
}

/** Extract 15-22 digit string `aweme_id` across both v1 (`aweme.aweme_id`) and v2 (`item_id`) responses. */
export function extractAwemeIdFromCreateResp(resp) {
  if (!resp || typeof resp !== "object") return null;
  const candidates = [
    resp.item_id_str,
    resp.item_id,
    resp.aweme_id_str,
    resp.aweme_id,
    resp.aweme?.aweme_id_str,
    resp.aweme?.aweme_id,
    resp.aweme?.item_id_str,
    resp.aweme?.item_id,
    resp.data?.item_id_str,
    resp.data?.item_id,
    resp.data?.aweme_id_str,
    resp.data?.aweme_id,
    resp.data?.aweme?.aweme_id_str,
    resp.data?.aweme?.aweme_id,
  ];
  for (const c of candidates) {
    if (c == null) continue;
    const s = String(c).trim();
    if (/^\d{15,22}$/.test(s)) return s;
  }
  return null;
}

/**
 * Pure verdict engine for CDP-captured publish `create` / `create_v2` request + response.
 * Prevents bare publishes without cart anchor from ever being misreported as POSTED.
 */
export function analyzePublishCdpResult({
  url = "",
  postData = null,
  rawBody = null,
  httpStatus = null,
  requireCart = true,
  expectedShopDraftId = null,
  expectedProductId = null,
  expectedShortTitle = null,
} = {}) {
  const anchorAudit = parsePublishRequestAnchor(postData, {
    expectedShopDraftId,
    expectedProductId,
    expectedShortTitle,
  });

  if (rawBody == null || String(rawBody).trim() === "") {
    return {
      captured: false,
      outcome: "FALLBACK_VERIFY",
      reason: "empty_response_body",
      url,
      httpStatus,
      anchorAudit,
    };
  }

  let bodyJson = null;
  try {
    bodyJson = safeParseDouyinJson(rawBody);
  } catch (err) {
    return {
      captured: false,
      outcome: "FALLBACK_VERIFY",
      reason: `json_parse_error:${err?.message || err}`,
      url,
      httpStatus,
      anchorAudit,
    };
  }

  if (!bodyJson || typeof bodyJson !== "object") {
    return {
      captured: false,
      outcome: "FALLBACK_VERIFY",
      reason: "non_object_response",
      url,
      httpStatus,
      anchorAudit,
    };
  }

  const rawCode = bodyJson.status_code ?? bodyJson.statusCode ?? bodyJson.code;
  const statusCode = rawCode != null && rawCode !== "" ? Number(rawCode) : null;
  const statusMsg = String(bodyJson.status_msg ?? bodyJson.statusMsg ?? bodyJson.message ?? bodyJson.msg ?? "").trim();

  if (httpStatus === 401 || httpStatus === 403 || (statusCode != null && CDP_AUTH_CODES.has(statusCode))) {
    return { captured: true, outcome: "AUTH", statusCode, statusMsg, url, httpStatus, anchorAudit, bodyJson };
  }

  if (statusCode != null && statusCode !== 0) {
    if (RISK_BLOCKED_RE.test(statusMsg)) {
      return { captured: true, outcome: "AUTH", statusCode, statusMsg, url, httpStatus, anchorAudit, bodyJson };
    }
    if (CART_BLOCKED_RE.test(statusMsg)) {
      return {
        captured: true,
        outcome: "CART_BLOCKED",
        statusCode,
        statusMsg,
        url,
        httpStatus,
        anchorAudit,
        bodyJson,
      };
    }
    if (PRODUCT_CLOSED_RE.test(statusMsg)) {
      return {
        captured: true,
        outcome: "PRODUCT_CLOSED",
        statusCode,
        statusMsg,
        url,
        httpStatus,
        anchorAudit,
        bodyJson,
      };
    }
    return {
      captured: true,
      outcome: "CREATE_REJECTED",
      statusCode,
      statusMsg,
      url,
      httpStatus,
      anchorAudit,
      bodyJson,
    };
  }

  const awemeId = extractAwemeIdFromCreateResp(bodyJson);
  if (!awemeId) {
    return {
      captured: false,
      outcome: "FALLBACK_VERIFY",
      reason: "missing_aweme_id_in_create_resp",
      statusCode,
      statusMsg,
      url,
      httpStatus,
      anchorAudit,
      bodyJson,
    };
  }

  const awemeStatus = bodyJson.aweme?.status || bodyJson.data?.aweme?.status || null;
  const awemeAnchorInfo = bodyJson.aweme?.anchor_info || bodyJson.data?.aweme?.anchor_info || null;
  let responseWithGoods = null;

  if (awemeStatus && typeof awemeStatus === "object") {
    if (awemeStatus.with_goods === true || awemeStatus.with_fusion_goods === true) {
      responseWithGoods = true;
    } else if (
      awemeStatus.with_goods === false &&
      awemeStatus.with_fusion_goods !== true &&
      !(awemeAnchorInfo && Number(awemeAnchorInfo.type) === 3)
    ) {
      responseWithGoods = false;
    }
  } else if (awemeAnchorInfo && Number(awemeAnchorInfo.type) === 3) {
    responseWithGoods = true;
  }

  const shopDraftId =
    anchorAudit.shopDraftId || (isValidShopDraftId(expectedShopDraftId) ? String(expectedShopDraftId).trim() : null);
  const fullAudit = { ...anchorAudit, responseWithGoods, statusCode: statusCode ?? 0 };

  if (!requireCart) {
    return {
      captured: true,
      outcome: "POSTED",
      ok: true,
      status: "POSTED",
      awemeId,
      douyinItemIds: [awemeId],
      anchorVerified: null,
      hasCartBadge: Boolean(responseWithGoods),
      shopDraftId,
      via: "ego_cdp_create",
      url,
      httpStatus,
      statusCode: statusCode ?? 0,
      statusMsg,
      anchorAudit: fullAudit,
    };
  }

  if (responseWithGoods === false) {
    return {
      captured: true,
      outcome: "PUBLISHED_WITHOUT_ANCHOR",
      ok: false,
      status: "PUBLISHED_WITHOUT_ANCHOR",
      awemeId,
      douyinItemIds: [awemeId],
      anchorVerified: false,
      hasCartBadge: false,
      shopDraftId,
      via: "ego_cdp_create",
      reason: "response_with_goods_false",
      url,
      httpStatus,
      anchorAudit: fullAudit,
    };
  }

  if (anchorAudit.hasPostData && !anchorAudit.requestHasAnchor) {
    return {
      captured: true,
      outcome: "PUBLISHED_WITHOUT_ANCHOR",
      ok: false,
      status: "PUBLISHED_WITHOUT_ANCHOR",
      awemeId,
      douyinItemIds: [awemeId],
      anchorVerified: false,
      hasCartBadge: false,
      shopDraftId,
      via: "ego_cdp_create",
      reason: "request_missing_valid_shop_draft_id_or_anchor",
      url,
      httpStatus,
      anchorAudit: fullAudit,
    };
  }

  if (anchorAudit.requestHasAnchor || responseWithGoods === true) {
    return {
      captured: true,
      outcome: "POSTED",
      ok: true,
      status: "POSTED",
      awemeId,
      douyinItemIds: [awemeId],
      anchorVerified: true,
      hasCartBadge: true,
      shopDraftId,
      via: "ego_cdp_create",
      url,
      httpStatus,
      statusCode: statusCode ?? 0,
      statusMsg,
      anchorAudit: fullAudit,
    };
  }

  return {
    captured: false,
    outcome: "FALLBACK_VERIFY",
    reason: "unverified_anchor_no_postdata",
    awemeId,
    douyinItemIds: [awemeId],
    shopDraftId,
    url,
    httpStatus,
    anchorAudit: fullAudit,
  };
}

export function defaultSpaceName(action, packageName, nowMs = Date.now(), accountName = "") {
  const cleanAcct = String(accountName || "")
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "")
    .slice(0, 16);
  const prefix = cleanAcct && cleanAcct.toLowerCase() !== "douyin" ? `douyin-publish-${cleanAcct}` : "douyin-publish";
  const cleanAction = String(action || "publish").replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 20) || "publish";
  const cleanLabel = String(packageName || "task").slice(0, 24);
  return `${prefix}-${cleanAction}-${cleanLabel}-${nowMs.toString(36)}`;
}

export function parseDouyinCardTime(text) {
  const m = String(text || "").match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
  const off = -dt.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${m[4].padStart(2, "0")}:${m[5]}:00${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function cardCountsFrom(cards, nowMs = Date.now(), timeZone = "Asia/Shanghai") {
  const todayKey = dateKeyInTimezone(new Date(nowMs).toISOString(), timeZone);
  let todayCount = 0;
  let latestIso = null;
  let latestMs = 0;

  for (const card of cards || []) {
    const iso = parseDouyinCardTime(card.text);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
    if (dateKeyInTimezone(iso, timeZone) === todayKey) {
      todayCount += 1;
    }
  }
  return { todayCount, latestIso };
}

export function cartAccountOptions(payload, argv = []) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (["--profile", "--douyin-id", "--account-name"].includes(argv[i])) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error(`Missing value: ${argv[i]}`);
      }
      flags[argv[i]] = argv[++i];
    }
  }

  const accountName = flags["--account-name"] ?? payload?.accountName ?? "douyin";
  const profileId = flags["--profile"] ?? payload?.profileId ?? "";
  const douyinId = flags["--douyin-id"] ?? payload?.douyinId ?? "";

  return {
    ...payload,
    accountName: String(accountName || "douyin").trim() || "douyin",
    profileId: String(profileId || "").trim(),
    douyinId: String(douyinId || "").trim(),
  };
}

export function isAuthState(snap) {
  return Boolean(
    snap && (snap.needAuthText || AUTH_TEXT_RE.test(String(snap.body || "")) || AUTH_URL_RE.test(String(snap.href || ""))),
  );
}

function classifyStatusLines(lines) {
  for (const [status, regex] of STATUS_RULES) {
    if (lines.some((line) => regex.test(line))) return status;
  }
  return "UNKNOWN";
}

export function extractStatusFromCard(cardOrText, targetTitle) {
  const card = cardOrText && typeof cardOrText === "object" ? cardOrText : { text: String(cardOrText || "") };
  const title = String(targetTitle || card.titleText || card.title || "").trim();
  const fields = (Array.isArray(card.statusTexts) ? card.statusTexts : card.statusText ? [card.statusText] : [])
    .map((s) => String(s || "").trim())
    .filter((s) => s && !(title && s.includes(title)));

  if (fields.length) {
    const st = classifyStatusLines(fields);
    if (st !== "UNKNOWN") return st;
  }

  const lines = String(card.text || "")
    .split("\n")
    .map((s) => s.trim())
    .filter((l) => l && !(title && (l.includes(title) || (l.length >= 6 && title.includes(l)))));

  const st = classifyStatusLines(lines);
  return st !== "UNKNOWN" ? st : card.v2Published === true ? "POSTED" : "UNKNOWN";
}

export function cardSignature(cards) {
  return (cards || [])
    .slice(0, 10)
    .map((c) => String(c?.text || "").trim().slice(0, 80))
    .join("||");
}

export function normalizedCardTitle(card) {
  if (card.titleText != null) return card.titleText.trim().replace(/\s+/g, " ");
  const controls = new Set((card.controlTexts || []).map((t) => String(t || "").trim()).filter(Boolean));
  const lines = String(card.text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => l.replace(VOLATILE_STATUS_G, "").replace(/[\s:：·|/\-（）()【】[\]]/g, "").length > 0)
    .filter((l) => !DATE_LINE_RE.test(l) && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(l) && !controls.has(l));
  return lines.length ? lines[0].replace(/\s+/g, " ") : "";
}

export function stableCardKey(card) {
  if (!card) return "";
  const ids = Array.isArray(card.ids) ? card.ids.filter(Boolean) : [];
  return ids.length ? [...new Set(ids.map(String))].sort().join(",") : normalizedCardTitle(card);
}

export function cardIdentityKeys(card) {
  if (!card) return [];
  const uniqueIds = Array.isArray(card.ids) ? [...new Set(card.ids.filter(Boolean).map(String))].slice(0, MAX_IDS) : [];
  const keys = uniqueIds.map((id) => `id:${id}`);
  const title = normalizedCardTitle(card);
  if (title) keys.push(`title:${title}`);
  return keys;
}

export function emptyResultIsCurrent(body, keyword, staleEmpty = false) {
  const text = String(body || "");
  if (!SEARCH_EMPTY_RE.test(text)) return false;
  if (!staleEmpty) return true;
  const want = String(keyword ?? "").replace(/\s+/g, " ").trim();
  return (
    Boolean(want) &&
    [...text.matchAll(/没有[“"]([^\n“”"]+)[”"]相关作品/g)].some((m) => m[1].replace(/\s+/g, " ").trim() === want)
  );
}

export function judgeSearchSnapshot(
  snap,
  { title, keyword, preKeys, preHasUnidentified = false, searchResetObserved = false, staleEmpty = false } = {},
) {
  if (isAuthState(snap)) return "AUTH";
  const cards = (snap && snap.cards) || [];
  if (title && cards.some((c) => String(c.text || "").includes(title))) return "FOUND";
  if (snap.searchLoading ?? Boolean(snap.loading && !snap.footerLoading)) return "NOT_READY";
  if (snap.searchInputValue != null && keyword != null && snap.searchInputValue !== keyword) return "NOT_READY";
  if (cards.length === 0) {
    return !snap.footerLoading && emptyResultIsCurrent(snap.body, keyword, staleEmpty) ? "READY" : "NOT_READY";
  }
  if (preHasUnidentified) return "NOT_READY";

  const exhausted =
    searchResetObserved && snap.searchInputValue === keyword && keyword && snap.searchExhausted && !snap.footerLoading;
  const pre = preKeys instanceof Set ? preKeys : new Set(preKeys || []);
  const hasStale = cards.some((c) => {
    const ks = cardIdentityKeys(c);
    return ks.length === 0 || (!exhausted && ks.some((k) => pre.has(k)));
  });
  return hasStale ? "NOT_READY" : "READY";
}

export function findTitleCard(cards, title) {
  return title ? (cards || []).find((c) => String(c?.text || "").includes(title)) || null : null;
}

export function hasDraftControl(card) {
  return (card?.controlTexts || []).some((raw) => {
    const t = String(raw || "").trim();
    return DRAFT_CONTROL_RE.test(t) || (t.length <= 8 && DRAFT_CONTROL_WORD_RE.test(t));
  });
}

export function manageVerdict(scan) {
  if (!scan) return "UNKNOWN";
  if (scan.needAuth) return "NEEDS_AUTH";
  if (scan.matched) return "FOUND";
  if (!scan.listLoaded || scan.searchLoaded === false) return "UNKNOWN";
  return "NOT_FOUND";
}

export function visibilityLabelFor(visibilityType) {
  const v = Number(visibilityType ?? 0);
  if (v === 1) return "仅自己可见";
  if (v === 2) return "好友可见";
  return "公开";
}

// ---------------------------------------------------------------------------
// Self-Contained Browser DOM Functions (Zero Outer Closures for `page.evaluate`)
// ---------------------------------------------------------------------------

export function domSnapshotList() {
  const body = ((document.body && document.body.innerText) || "").slice(0, 6000);
  const cards = [
    ...document.querySelectorAll('[class^="video-card-content-"], article[class*="creator-work-card-"]'),
  ]
    .slice(0, 30)
    .map((el) => {
      const html = el.outerHTML || "";
      const text = el.innerText || "";
      const titleText =
        el.querySelector?.('[class^="info-title-text-"], [class*="creator-work-card__title-"]')?.innerText ||
        undefined;
      const statusTexts = [
        ...el.querySelectorAll('[class*="status"],[class*="Status"],[class*="creator-work-card__labels-"]'),
      ]
        .map((s) => (s.innerText || "").trim())
        .filter(Boolean)
        .slice(0, 6);
      const controlTexts = [...el.querySelectorAll('button, a, [role="button"], [class*="op-btns-"] > *')]
        .filter((b) => !/creator-work-card__(?:title|cover)-/.test(String(b.className || "")))
        .map((b) => (b.innerText || "").trim())
        .filter(Boolean)
        .slice(0, 12);

      const v2Published = Boolean(
        titleText &&
          el.querySelector?.('[class*="creator-work-card__publish-"]')?.innerText?.match(
            /\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}/,
          ) &&
          el.querySelector?.('[class*="creator-work-card__metrics-"]') &&
          el.querySelector?.('[class*="creator-work-card__actions-"]') &&
          controlTexts.includes("编辑作品") &&
          controlTexts.includes("设置权限") &&
          !/审核|未通过|不通过|不适宜公开|下架|仅自己可见|定时|待发布|草稿/.test(
            statusTexts.join("\n") +
              "\n" +
              text.replace(/\s+/g, " ").replace(titleText.replace(/\s+/g, " ").trim(), ""),
          ),
      );

      return {
        text,
        titleText,
        statusTexts,
        controlTexts,
        v2Published,
        workStatus:
          v2Published ||
          /已发布|审核中|不适宜公开|审核未通过|审核不通过|定时发布/.test(statusTexts.join("\n") || text),
        links: [...el.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
        ids: [...new Set(html.match(/\b\d{19}\b/g) || [])].slice(0, 8),
        hasCartBadge:
          /商品|购物车|小黄车|带货|佣金|推广/.test(text) || /cart|shop|goods|promotion|ecommerce/i.test(html),
      };
    });

  const tabs = [...document.querySelectorAll('[role="tab"], div, span, button')]
    .filter((e) => /^草稿箱(?:\s*[（(]?\d+[）)]?)?$/.test((e.innerText || "").trim()))
    .slice(0, 8)
    .map((e) => {
      const h = (e.closest && e.closest('[role="tab"]')) || e;
      const cls = `${h.className || ""} ${e.className || ""}`;
      return {
        text: (e.innerText || "").trim(),
        active:
          h.getAttribute("aria-selected") === "true" ||
          e.getAttribute("aria-selected") === "true" ||
          /(^|[\s_-])(active|selected|checked)([\s_-]|$)|tab-active|is-active/i.test(cls),
      };
    });

  const footers = [
    ...document.querySelectorAll(
      '[class*="footer"],[class*="Footer"],[class*="load-more"],[class*="loadMore"],[class*="LoadMore"],[class*="pagination"],[class*="Pagination"],[data-role="pagination-footer"]',
    ),
  ];
  const inFooter = (el) => footers.some((f) => f === el || (typeof f.contains === "function" && f.contains(el)));

  let searchLoading = /搜索中|查询中/.test(body);
  let footerLoading = false;
  let restText = body;

  for (const sp of document.querySelectorAll('[class*="loading"],[class*="Loading"],[class*="spin"]')) {
    const r = typeof sp.getBoundingClientRect === "function" ? sp.getBoundingClientRect() : { width: 0, height: 0 };
    if (!(r.width > 0 && r.height > 0)) continue;
    if (inFooter(sp)) {
      if (
        !/^(?:没有更多作品|没有[“"][^\n]+[”"]相关作品|暂无相关|暂无搜索|没有找到|暂无作品|暂无数据)/.test(
          (sp.innerText || "").trim(),
        )
      ) {
        footerLoading = true;
      }
    } else {
      searchLoading = true;
    }
  }

  for (const f of footers) {
    const ft = f.innerText || "";
    if (!ft) continue;
    if (/加载中|请稍候/.test(ft)) footerLoading = true;
    const at = restText.lastIndexOf(ft);
    if (at >= 0) restText = restText.slice(0, at) + restText.slice(at + ft.length);
  }
  if (/加载中|请稍候/.test(restText)) searchLoading = true;

  const input = document.querySelector('input[placeholder="搜索作品标题、正文"]');
  const countM = body.match(/作品\s*[（(](\d+)[）)]/);

  return {
    body,
    href: location.href,
    path: location.pathname,
    cards,
    tabs,
    searchLoading,
    footerLoading,
    needAuthText: /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证/.test(body),
    searchExhausted: footers.some((f) => {
      const r = f.getBoundingClientRect?.();
      return r?.width > 0 && r?.height > 0 && (f.innerText || "").trim() === "没有更多作品";
    }),
    loading: Boolean(searchLoading || footerLoading),
    searchInputValue: input && typeof input.value === "string" ? input.value : null,
    postCount: countM ? Number(countM[1]) : null,
  };
}

export function domManageListReady() {
  const body = (document.body && document.body.innerText) || "";
  if (
    /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证/.test(body) ||
    /login|passport/.test(location.href)
  ) {
    return true;
  }
  if (document.querySelectorAll('[class^="video-card-content-"], article[class*="creator-work-card-"]').length > 0) {
    return true;
  }
  return !/加载中|请稍候/.test(body) && /暂无作品|暂无数据|没有更多作品/.test(body);
}

export function domClickDraftTab() {
  const el = [...document.querySelectorAll('[role="tab"], div, span, button')].find((e) => {
    const r = e.getBoundingClientRect();
    return /^草稿箱(?:\s*[（(]?\d+[）)]?)?$/.test((e.innerText || "").trim()) && r.width > 20 && r.height > 12;
  });
  if (!el) return { clicked: false };
  el.click();
  return { clicked: true };
}

export function domHasSearch(sel) {
  return Boolean(document.querySelector(sel));
}

export function domSearchReset(keyword) {
  const input = document.querySelector('input[placeholder="搜索作品标题、正文"]');
  if (
    input?.value !== keyword ||
    document.querySelectorAll('[class^="video-card-content-"], article[class*="creator-work-card-"]').length
  ) {
    return false;
  }
  const loader = document.querySelector('[class^="load-more-"] [class^="loading-text-"]');
  const r = loader?.getBoundingClientRect();
  return Boolean(r?.width && r?.height && /^加载中[.…\s]*$/.test((loader.innerText || "").trim()));
}

/**
 * 100% self-contained Douyin overlay/onboarding sweeper (no outer closures).
 * Clears shepherd tours, non-modal semi-portals, and safe close buttons.
 * NEVER removes `[class*="mention-wrapper"]` (the new Douyin editor wraps title+desc inside it)
 * and immediately halts on auth/captcha/slider prompts.
 */
export function inPageClearDouyinOverlays(cfg = {}) {
  const { preserveModals = true, sendEscape = true } = cfg || {};
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return { ok: true, blockedWord: null, dismissed: 0, removed: 0, actions: [], remainingOverlays: 0 };
  }

  const AUTH_WORDS = [
    "扫码登录",
    "验证码登录",
    "短信登录",
    "请先完成身份验证",
    "短信验证",
    "人脸识别",
    "身份验证",
    "当前环境存在风险",
    "请完成下列验证",
    "滑动拼图",
    "拼图验证",
    "安全验证",
    "人机验证",
    "图形验证",
  ];
  const OVERLAY_CAPTCHA_WORDS = [...AUTH_WORDS, "滑块", "拼图"];
  const DANGER_RE =
    /发布|删除|确认|确定|提交|保存|取消上传|放弃|登录|注册|授权|绑定|退出|立即开启|去开启|一键开启|开关|完成编辑|完成|去认证/i;
  const SAFE_RE =
    /^(我知道了|知道了|关闭|跳过|暂不|暂不开启|暂不需要|下次再说|稍后再说|以后再说|不再提示|×|✕|✖|x)$/i;
  const CLOSE_HINT_RE = /(?:^|[-_\s])(close|dismiss)(?:$|[-_\s])|(?:modal|dialog|popup|popover|guide|notice)-?close|关闭/i;
  const PROTECTED_MODAL_RE = /竖封面|横封面|编辑商品|商品短标题|完成编辑|自主声明|内容由AI生成/;

  const isVis = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    const st = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    if (st && (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const getAttr = (el) =>
    [
      typeof el.className === "string" ? el.className : el.className?.baseVal || "",
      el.getAttribute?.("aria-label"),
      el.getAttribute?.("title"),
      el.getAttribute?.("data-testid"),
      el.id,
    ]
      .filter(Boolean)
      .join(" ");

  const bodyText = String(document.body?.innerText || "");
  const bodyHit = AUTH_WORDS.find((w) => bodyText.includes(w));
  if (bodyHit) {
    return { ok: false, blockedWord: bodyHit, dismissed: 0, removed: 0, actions: [], remainingOverlays: 0 };
  }

  const overlaySel =
    '[role="dialog"], [aria-modal="true"], .semi-modal, .semi-portal, [class*="captcha" i], [class*="verify" i], [class*="overlay" i], [class*="popup" i]';
  for (const el of document.querySelectorAll(overlaySel)) {
    if (!isVis(el)) continue;
    const txt = String(el.innerText || el.textContent || "");
    const hit = OVERLAY_CAPTCHA_WORDS.find((w) => txt.includes(w));
    if (hit) {
      return { ok: false, blockedWord: hit, dismissed: 0, removed: 0, actions: [], remainingOverlays: 1 };
    }
  }

  let removed = 0;
  let dismissed = 0;
  const actions = [];

  // 1. Remove shepherd tour overlays only (NEVER touch [class*="mention-wrapper"]!)
  const hasEditorInput = (el) => Boolean(el?.querySelector?.('input, textarea, [contenteditable="true"]'));
  for (const sel of [".shepherd-element", ".shepherd-modal-overlay-container"]) {
    for (const el of document.querySelectorAll(sel)) {
      if (hasEditorInput(el)) continue;
      if (typeof el.remove === "function") {
        el.remove();
        removed += 1;
        actions.push(`remove:${sel}`);
      }
    }
  }

  // 2. Click safe close buttons on non-protected visible dialogs / popovers / guides BEFORE removing portals
  const modals = [
    ...document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], .semi-modal, .semi-popover, .semi-popover-content, [class*="popover-container"], [class*="guide-modal" i], [class*="promo" i]',
    ),
  ].filter(isVis);

  let remainingOverlays = 0;
  for (const box of modals) {
    const txt = String(box.innerText || "");
    if (preserveModals && PROTECTED_MODAL_RE.test(txt)) continue;
    const controls = [...box.querySelectorAll('button, [role="button"], a, span, i, svg')].filter(isVis);
    const target =
      controls.find((el) => {
        const t = String(el.innerText || "").trim();
        if (t && DANGER_RE.test(t)) return false;
        return Boolean(t) && SAFE_RE.test(t);
      }) ||
      controls.find((el) => {
        if (!CLOSE_HINT_RE.test(getAttr(el))) return false;
        const t = String(el.innerText || "").trim();
        if (t && (DANGER_RE.test(t) || !SAFE_RE.test(t))) return false;
        const btn = el.closest?.("button, [role='button'], a");
        if (btn && DANGER_RE.test(String(btn.innerText || ""))) return false;
        return true;
      });

    if (target) {
      const clickEl = target.closest?.("button, [role='button'], a") || target;
      if (DANGER_RE.test(String(clickEl.innerText || "").trim())) {
        remainingOverlays += 1;
        continue;
      }
      if (typeof clickEl.click === "function") clickEl.click();
      dismissed += 1;
      actions.push(`click:${String(clickEl.innerText || "").trim() || getAttr(clickEl).slice(0, 32) || "close"}`);
    } else if (!box.classList?.contains?.("semi-popover") && !box.classList?.contains?.("semi-popover-content")) {
      remainingOverlays += 1;
    }
  }

  // 3. Hide (never remove) remaining non-modal .semi-portal nodes: they are managed by the page
  // framework, and calling .remove() can trigger unmount errors that tear down the「添加标签」row.
  for (const portal of document.querySelectorAll(".semi-portal")) {
    const hasModal = Boolean(
      portal.querySelector?.('.semi-modal, .semi-modal-content, [role="dialog"], [aria-modal="true"]'),
    );
    if (hasModal || hasEditorInput(portal)) continue;
    const txt = String(portal.innerText || "");
    if (PROTECTED_MODAL_RE.test(txt)) continue;
    if (portal.style && portal.style.display !== "none") {
      portal.style.display = "none";
      removed += 1;
      actions.push("hide:.semi-portal");
    }
  }

  // 4. Blur activeElement & dispatch Escape when safe
  try {
    if (
      document.activeElement &&
      document.activeElement !== document.body &&
      typeof document.activeElement.blur === "function"
    ) {
      document.activeElement.blur();
    }
  } catch {
    // ignore blur failure
  }

  if (sendEscape && !preserveModals && typeof KeyboardEvent === "function") {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
    actions.push("Escape");
  }

  return { ok: true, blockedWord: null, dismissed, removed, actions, remainingOverlays };
}

function domHasCartInput() {
  return Boolean(document.querySelector('input[placeholder*="粘贴商品链接"]'));
}

function domCartRowReady() {
  return (
    Boolean(document.querySelector('input[placeholder*="粘贴商品链接"]')) ||
    [...document.querySelectorAll("div, span, p, button")].some(
      (e) => e.getBoundingClientRect().height > 0 && (e.innerText || "").trim() === "位置",
    )
  );
}

function domCartOptionVisible() {
  return [...document.querySelectorAll("div, span, li")].some(
    (e) => e.getBoundingClientRect().height > 0 && (e.innerText || "").trim() === "购物车",
  );
}

function domMarkLabelSelect() {
  document.querySelectorAll("[data-dy-label-select]").forEach((e) => e.removeAttribute("data-dy-label-select"));
  const labels = [...document.querySelectorAll("div, span, p, button")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (e.innerText || "").trim() === "位置";
  });
  const trigger =
    labels.map((el) => el.closest('.semi-select, [role="combobox"], [class*="select"]')).find(Boolean) ||
    labels[0]?.parentElement ||
    labels[0];
  if (!trigger) return { found: false };
  trigger.setAttribute("data-dy-label-select", "1");
  trigger.scrollIntoView({ block: "center", inline: "center" });
  const r = trigger.getBoundingClientRect();
  return { found: true, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
}

function domDispatchMarked(attr) {
  const el = document.querySelector(`[${attr}="1"]`);
  if (!el) return false;
  for (const type of ["mousedown", "mouseup", "click"]) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  return true;
}

function domClickCartOption() {
  const opts = [...document.querySelectorAll('.semi-select-option, [role="option"], li, div, span')].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (e.innerText || "").trim() === "购物车";
  });
  const opt = opts[opts.length - 1];
  if (!opt) return false;
  opt.scrollIntoView({ block: "center" });
  opt.click();
  return true;
}

function domMarkVisibleText(text) {
  document.querySelectorAll("[data-dy-click]").forEach((e) => e.removeAttribute("data-dy-click"));
  const hits = [...document.querySelectorAll("button, div, span, label, p, li")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (e.innerText || "").trim() === text;
  });
  const el = hits[hits.length - 1];
  if (!el) return { found: false };
  el.setAttribute("data-dy-click", "1");
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return { found: true, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
}

/** Both vertical & horizontal cover buttons read「选择封面」; mark the innermost node of the first (vertical) picker. */
export function domMarkFirstCoverPicker() {
  document.querySelectorAll("[data-dy-click]").forEach((e) => e.removeAttribute("data-dy-click"));
  const hits = [...document.querySelectorAll("button, div, span, label, p, li")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (e.innerText || "").trim() === "选择封面";
  });
  if (!hits.length) return { found: false };
  const inner = hits.filter((e) => hits[0].contains(e));
  const el = inner[inner.length - 1];
  el.setAttribute("data-dy-click", "1");
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return { found: true, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
}

/** Check whether a visible cover editor dialog exists (and optionally contains `text`). */
export function domCoverDialogHas(text) {
  return [...document.querySelectorAll('[role="dialog"]')].some((d) => {
    const r = d.getBoundingClientRect();
    const t = d.innerText || "";
    return r.width > 0 && r.height > 0 && /竖封面|横封面/.test(t) && (!text || t.includes(text));
  });
}

export function domCoverDialogGone() {
  return ![...document.querySelectorAll('[role="dialog"]')].some((d) => {
    const r = d.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && /竖封面|横封面/.test(d.innerText || "");
  });
}

/** True when cover dialog is closed and both vertical & horizontal slots are already applied (no「选择封面」left). */
export function domCoversApplied() {
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  if ([...document.querySelectorAll('[role="dialog"]')].some((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""))) {
    return false;
  }
  const texts = [...document.querySelectorAll("button, div, span, label, p, li")]
    .filter(vis)
    .map((e) => (e.innerText || "").trim());
  return !texts.includes("选择封面") && texts.includes("竖封面3:4") && texts.includes("横封面4:3");
}

/**
 * Self-contained browser predicate for post-cover-save check completion.
 * Dual-cover uploads wait for「封面检测通过」; vertical-only uploads always show「横封面缺失」
 * in Douyin's sidebar and never display「封面检测通过」, so proceed once both slots are applied
 * and detection is no longer in progress (avoiding a 35s dead timeout on every vertical-only video).
 */
export function domCoverCheckDone(hasHorizontal = false) {
  const body = document.body?.innerText || "";
  if (body.includes("封面检测通过")) return true;
  if (hasHorizontal) return false;
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  if ([...document.querySelectorAll('[role="dialog"]')].some((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""))) {
    return false;
  }
  const texts = [...document.querySelectorAll("button, div, span, label, p, li")]
    .filter(vis)
    .map((e) => (e.innerText || "").trim());
  const applied = !texts.includes("选择封面") && texts.includes("竖封面3:4") && texts.includes("横封面4:3");
  return applied && !/封面检测中|检测中[0-9]/.test(body) && /封面优化建议|横封面缺失|作品未见异常|重新检测/.test(body);
}

/** Mark the cover dialog's close/cancel button (never「完成」). */
export function domMarkCoverDialogClose() {
  document.querySelectorAll("[data-dy-cover-close]").forEach((e) => e.removeAttribute("data-dy-cover-close"));
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""));
  if (!dlg) return false;
  const el =
    [...dlg.querySelectorAll('button[class*="modal-close"], [aria-label="close"], [aria-label="关闭"]')].find(vis) ||
    [...dlg.querySelectorAll("button")].find((b) => vis(b) && (b.innerText || "").trim() === "取消");
  if (!el) return false;
  el.setAttribute("data-dy-cover-close", "1");
  return true;
}

/**
 * Fix dual-input cover upload trap: prioritize `.semi-upload` containing `.semi-upload-drag-area-main-text`
 * (the real cover upload slot), avoiding the left-hand AI "生成参考图" (`.semi-upload-drag-area-custom`) input.
 */
export function domMarkCoverUploadInput() {
  document.querySelectorAll("[data-dy-cover-input]").forEach((e) => e.removeAttribute("data-dy-cover-input"));
  const vis = (e) => {
    const r = e?.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""));
  if (!dlg) return null;

  const uploads = [...dlg.querySelectorAll(".semi-upload")];
  const findInput = (u) => u.querySelector("input.semi-upload-hidden-input") || u.querySelector('input[type="file"]');
  const isAiRefSlot = (u) => {
    const cls = String(u.className || "");
    const txt = String(u.innerText || "");
    return (
      Boolean(u.querySelector?.(".semi-upload-drag-area-custom")) ||
      /semi-upload-drag-area-custom/.test(cls) ||
      /生成参考图|参考图|AI\s*生成/.test(txt)
    );
  };

  let chosen = null;
  for (const u of uploads) {
    if (!u.querySelector?.(".semi-upload-drag-area-main-text")) continue;
    const inp = findInput(u);
    if (inp) {
      chosen = inp;
      break;
    }
  }
  if (!chosen) {
    const candidates = [];
    for (const u of uploads) {
      if (isAiRefSlot(u)) continue;
      const inp = findInput(u);
      if (inp) candidates.push(inp);
    }
    if (candidates.length) chosen = candidates[candidates.length - 1];
  }
  if (!chosen) {
    const all = [...dlg.querySelectorAll('input.semi-upload-hidden-input, input[type="file"]')];
    if (all.length) chosen = all[all.length - 1];
  }
  if (!chosen) return null;
  chosen.setAttribute("data-dy-cover-input", "1");
  return '[role="dialog"] input[data-dy-cover-input="1"]';
}

/** True when cover dialog's「完成」button exists and has exited `semi-button-disabled` / `disabled`. */
export function domCoverDoneButtonReady() {
  const vis = (e) => {
    const r = e?.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""));
  if (!dlg) return false;
  const btn = [...dlg.querySelectorAll("button")].find((b) => vis(b) && (b.innerText || "").trim() === "完成");
  if (!btn) return false;
  const cls = String(btn.className || "");
  return !btn.disabled && btn.getAttribute?.("aria-disabled") !== "true" && !/semi-button-disabled|\bdisabled\b/i.test(cls);
}

function domClickCoverDoneFallback() {
  const vis = (e) => {
    const r = e?.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => vis(d) && /竖封面|横封面/.test(d.innerText || ""));
  const confirmBtn = [...document.querySelectorAll('[role="dialog"] button')].find(
    (b) => vis(b) && /^(确定|仍然完成)$/.test((b.innerText || "").trim()),
  );
  if (confirmBtn) {
    confirmBtn.click();
    return "secondary_confirm";
  }
  if (!dlg) return "already_gone";
  const btn = [...dlg.querySelectorAll("button")].find((b) => vis(b) && (b.innerText || "").trim() === "完成");
  if (!btn || btn.disabled || /semi-button-disabled/i.test(String(btn.className || ""))) return "not_ready";

  const r = btn.getBoundingClientRect();
  const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  if (typeof PointerEvent === "function") {
    btn.dispatchEvent(new PointerEvent("pointerdown", opts));
    btn.dispatchEvent(new PointerEvent("pointerup", opts));
  }
  for (const type of ["mousedown", "mouseup", "click"]) {
    btn.dispatchEvent(new MouseEvent(type, opts));
  }
  return "native_dispatch";
}

function domCartResponseSeen() {
  if (/编辑商品|商品短标题|完成编辑/.test(document.body?.innerText || "")) return true;
  return [...document.querySelectorAll(".semi-toast, [role='alert'], [class*='toast']")].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (el.innerText || "").trim();
  });
}

export function domCartAddedReady(expectedShort) {
  const body = document.body?.innerText || "";
  if (/编辑商品|商品短标题|完成编辑/.test(body)) {
    const vis = [...document.querySelectorAll("[class*='modal'], [role='dialog']")].some((m) => {
      const r = m.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /编辑商品|商品短标题|完成编辑/.test(m.innerText || "");
    });
    if (vis) return false;
  }
  return /已添加商品[（(]1[）)]/.test(body) && (!expectedShort || body.includes(expectedShort));
}

function domCartSnapshot() {
  const EDIT_RE = /编辑商品|商品短标题|完成编辑/;
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const texts = (sel) =>
    [...document.querySelectorAll(sel)]
      .filter(vis)
      .map((el) => (el.innerText || "").trim())
      .filter(Boolean);
  const body = document.body?.innerText || "";
  const modals = [...document.querySelectorAll("[class*='modal'], [role='dialog']")].filter(vis);
  const editModal = modals.find((m) => EDIT_RE.test(m.innerText || "")) || null;
  const hasEditModal = Boolean(editModal) || EDIT_RE.test(body);
  const modalText = editModal
    ? (editModal.innerText || "").slice(0, 2500)
    : hasEditModal
      ? body.slice(Math.max(0, body.search(EDIT_RE)), body.search(EDIT_RE) + 2500)
      : "";

  return {
    hasEditModal,
    modalText,
    toastTexts: [...new Set([...texts(".semi-toast"), ...texts('[role="alert"]'), ...texts('[class*="toast"]')])].slice(
      0,
      10,
    ),
    dialogTexts: modals
      .filter((m) => m !== editModal)
      .map((m) => (m.innerText || "").trim().slice(0, 600))
      .filter(Boolean)
      .slice(0, 5),
  };
}

function domMarkShortTitleInput() {
  const inp = [...document.querySelectorAll("input")].find((i) => {
    const r = i.getBoundingClientRect();
    return (
      r.width > 80 &&
      r.height > 16 &&
      (/短标题|10个字|商品标题|推荐语/.test(i.placeholder || "") || (i.maxLength > 0 && i.maxLength <= 15))
    );
  });
  if (!inp) return null;
  inp.setAttribute("data-dy-short", "1");
  return 'input[data-dy-short="1"]';
}

export function domMarkVisibilityOption(targetLabel) {
  document.querySelectorAll("[data-dy-vis]").forEach((e) => e.removeAttribute("data-dy-vis"));
  const vis = (e) => {
    const r = e?.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const matchText = (t) => {
    const s = String(t || "").trim();
    if (!s) return false;
    return s === targetLabel || s.includes(targetLabel) || (targetLabel === "好友可见" && s.includes("互关朋友可见"));
  };
  const sec = [...document.querySelectorAll("div, span, p, label")].find(
    (e) => vis(e) && /^(谁可以看|设置权限)$/.test((e.innerText || "").trim()),
  );
  if (sec && typeof sec.scrollIntoView === "function") sec.scrollIntoView({ block: "center" });

  const isAlreadyChecked = (el) => {
    if (!el) return false;
    if (el.getAttribute?.("aria-checked") === "true") return true;
    if (/semi-radio-checked|is-checked|\bchecked\b/i.test(String(el.className || ""))) return true;
    const inp = el.tagName === "INPUT" ? el : el.querySelector?.('input[type="radio"], input[type="checkbox"]');
    return Boolean(inp?.checked);
  };

  const radioCands = [...document.querySelectorAll('label, [role="radio"], .semi-radio')]
    .filter((e) => vis(e) && matchText(e.innerText) && (e.innerText || "").trim().length <= 40)
    .sort((a, b) => (a.innerText || "").trim().length - (b.innerText || "").trim().length);

  let el = radioCands[0] || null;
  if (!el) {
    const inp = [...document.querySelectorAll('input[type="radio"]')].find(
      (i) => matchText(i.parentElement?.innerText) || matchText(i.closest?.("label")?.innerText),
    );
    el = inp ? inp.closest?.("label") || inp.parentElement || inp : null;
  }
  if (!el) {
    const textCands = [...document.querySelectorAll("span, div, p")].filter(
      (e) => vis(e) && (e.innerText || "").trim() === targetLabel,
    );
    el = textCands[textCands.length - 1] || null;
  }
  if (!el) return { found: false, alreadyChecked: false };

  el.setAttribute("data-dy-vis", "1");
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return { found: true, alreadyChecked: isAlreadyChecked(el), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
}

export function domMarkScheduleTimeInput() {
  document.querySelectorAll("[data-dy-schedule-input]").forEach((e) => e.removeAttribute("data-dy-schedule-input"));
  const vis = (e) => {
    const r = e?.getBoundingClientRect?.();
    return Boolean(r && r.width > 60 && r.height > 16);
  };
  const inp = [...document.querySelectorAll("input, .semi-datepicker input")].find(
    (i) =>
      vis(i) &&
      (/日期|时间|YYYY|发布时间/.test(i.placeholder || "") ||
        Boolean(i.closest?.('.semi-datepicker, [class*="date-picker"], [class*="schedule"]'))),
  );
  if (!inp) return null;
  inp.setAttribute("data-dy-schedule-input", "1");
  return 'input[data-dy-schedule-input="1"]';
}

// ---------------------------------------------------------------------------
// CDP Permission & Network Capture Drivers (Zero XHR Monkey-Patching)
// ---------------------------------------------------------------------------

/** Pre-deny browser geolocation prompt for creator.douyin.com via EGO CDP; safe no-op without `page.cdp`. */
export async function ensureDouyinPermissionsOn(page, { origin = "https://creator.douyin.com" } = {}) {
  if (!page || typeof page.cdp !== "function") return { ok: false, skipped: true, reason: "no_cdp" };
  try {
    const info = await page.cdp("Target.getTargetInfo").catch(() => null);
    const browserContextId = info?.targetInfo?.browserContextId;
    const params = { permission: { name: "geolocation" }, setting: "denied", origin };
    if (browserContextId) params.browserContextId = browserContextId;
    await page.cdp("Browser.setPermission", params);
    return { ok: true, skipped: false, origin, permission: "geolocation", setting: "denied" };
  } catch (err) {
    return { ok: false, skipped: false, error: String(err?.message || err) };
  }
}

/** Sweep Douyin onboarding tours, non-modal portals & safe popups; stops immediately on risk/captcha. */
export async function clearDouyinOverlaysOn(page, opts = {}) {
  const empty = { ok: true, blockedWord: null, dismissed: 0, removed: 0, actions: [], remainingOverlays: 0 };
  if (!page || typeof page.evaluate !== "function") return empty;
  const res = await page.evaluate(inPageClearDouyinOverlays, opts).catch(() => null);
  if (!res || typeof res !== "object") return empty;
  if (res.blockedWord) return { ...empty, ...res, ok: false };
  if (
    res.remainingOverlays > 0 &&
    opts.preserveModals === false &&
    opts.sendEscape !== false &&
    typeof page.keyboard?.press === "function"
  ) {
    await page.keyboard.press("Escape").catch(() => {});
  }
  return { ...empty, ...res };
}

/** Arm EGO native CDP Network monitoring and flush stale events before a cart-save or publish action. */
export async function armPublishNetworkCaptureOn(page) {
  if (!page || typeof page.cdp !== "function" || typeof page.events !== "function") {
    return { ok: false, cdpAvailable: false, drained: 0 };
  }
  try {
    await page.cdp("Network.enable", {
      maxTotalBufferSize: 52428800,
      maxResourceBufferSize: 10485760,
      maxPostDataSize: 2097152,
    });
    const stale = await page.events().catch(() => []);
    return { ok: true, cdpAvailable: true, drained: Array.isArray(stale) ? stale.length : 0 };
  } catch (err) {
    return { ok: false, cdpAvailable: true, drained: 0, error: String(err?.message || err) };
  }
}

function normalizeCdpEvent(ev) {
  if (!ev || typeof ev !== "object") return null;
  const method = String(ev.method || ev.name || "");
  const params =
    ev.params && typeof ev.params === "object"
      ? ev.params
      : ev.data && typeof ev.data === "object"
        ? ev.data
        : ev;
  return method ? { method, params } : null;
}

/** Passively inspect CDP events for `POST /web/api/media/shop/draft/update/` to capture `shop_draft_id`. */
export async function collectShopDraftIdOn(page, { timeoutMs = 2500, pollMs = 120, urlRe = SHOP_DRAFT_UPDATE_API_RE } = {}) {
  if (!page || typeof page.cdp !== "function" || typeof page.events !== "function") {
    return { captured: false, shopDraftId: null };
  }
  const reqs = new Map();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const rawEvents = await page.events().catch(() => []);
    for (const rawEv of Array.isArray(rawEvents) ? rawEvents : []) {
      const ev = normalizeCdpEvent(rawEv);
      if (!ev) continue;
      const { method, params } = ev;
      const reqId = params.requestId;

      if (method === "Network.requestWillBeSent" && reqId) {
        const req = params.request || {};
        if (String(req.method || "").toUpperCase() === "POST" && urlRe.test(String(req.url || ""))) {
          reqs.set(reqId, { requestId: reqId, url: req.url, postData: req.postData || null });
        }
      } else if (method === "Network.responseReceived" && reqId) {
        const resp = params.response || {};
        if (!reqs.has(reqId) && urlRe.test(String(resp.url || ""))) {
          reqs.set(reqId, { requestId: reqId, url: resp.url, postData: null });
        }
      } else if (method === "Network.loadingFinished" && reqId && reqs.has(reqId)) {
        const rec = reqs.get(reqId);
        const bodyRes = await page.cdp("Network.getResponseBody", { requestId: reqId }).catch(() => null);
        if (bodyRes && typeof bodyRes.body === "string") {
          const rawBody = bodyRes.base64Encoded ? Buffer.from(bodyRes.body, "base64").toString("utf8") : bodyRes.body;
          try {
            const parsed = safeParseDouyinJson(rawBody);
            const id = parsed?.shop_draft_id ?? parsed?.data?.shop_draft_id ?? null;
            if (isValidShopDraftId(id)) {
              return { captured: true, shopDraftId: String(id).trim(), url: rec.url, postData: rec.postData };
            }
          } catch {
            // ignore non-JSON body
          }
        }
      }
    }

    if (reqs.size === 0 && Date.now() + pollMs > deadline) break;
    await waitPage(page, Math.min(pollMs, Math.max(20, deadline - Date.now())));
  }
  return { captured: false, shopDraftId: null };
}

/**
 * High-frequency CDP event drain after clicking Publish: captures `create` / `create_v2`
 * request postData (`shop_draft_id` / `anchor`) + response body (`aweme_id` / `item_id` + `with_goods`).
 */
export async function collectPublishNetworkCaptureOn(
  page,
  {
    requireCart = true,
    expectedShopDraftId = null,
    expectedProductId = null,
    expectedShortTitle = null,
    timeoutMs = 35000,
    pollMs = 120,
    urlRe = PUBLISH_CREATE_API_RE,
    manageGraceMs = 1800,
  } = {},
) {
  if (!page || typeof page.cdp !== "function" || typeof page.events !== "function") {
    return { captured: false, outcome: "FALLBACK_VERIFY", reason: "no_cdp" };
  }

  const reqs = new Map();
  const deadline = Date.now() + timeoutMs;
  let lastPageCheckAt = 0;
  let manageSeenAt = null;
  let lastFailureReason = "timeout_no_create_response";

  while (Date.now() <= deadline) {
    const rawEvents = await page.events().catch(() => []);
    for (const rawEv of Array.isArray(rawEvents) ? rawEvents : []) {
      const ev = normalizeCdpEvent(rawEv);
      if (!ev) continue;
      const { method, params } = ev;
      const reqId = params.requestId;

      if (method === "Network.requestWillBeSent" && reqId) {
        const req = params.request || {};
        const reqMethod = String(req.method || "").toUpperCase();
        const reqUrl = String(req.url || "");
        if (reqMethod === "POST" && urlRe.test(reqUrl)) {
          let postData = req.postData || null;
          if (!postData && req.hasPostData) {
            const pdRes = await page.cdp("Network.getRequestPostData", { requestId: reqId }).catch(() => null);
            if (pdRes && typeof pdRes.postData === "string") postData = pdRes.postData;
          }
          reqs.set(reqId, { requestId: reqId, url: reqUrl, postData, httpStatus: null, finished: false });
        }
      } else if (method === "Network.responseReceived" && reqId) {
        const resp = params.response || {};
        const respUrl = String(resp.url || "");
        if (!reqs.has(reqId) && urlRe.test(respUrl)) {
          let postData = null;
          const pdRes = await page.cdp("Network.getRequestPostData", { requestId: reqId }).catch(() => null);
          if (pdRes && typeof pdRes.postData === "string") postData = pdRes.postData;
          reqs.set(reqId, {
            requestId: reqId,
            url: respUrl,
            postData,
            httpStatus: resp.status ?? null,
            finished: false,
          });
        } else if (reqs.has(reqId)) {
          reqs.get(reqId).httpStatus = resp.status ?? null;
        }
      } else if (method === "Network.loadingFinished" && reqId && reqs.has(reqId)) {
        const rec = reqs.get(reqId);
        rec.finished = true;
        if (!rec.postData) {
          const pdRes = await page.cdp("Network.getRequestPostData", { requestId: reqId }).catch(() => null);
          if (pdRes && typeof pdRes.postData === "string") rec.postData = pdRes.postData;
        }
        const bodyRes = await page
          .cdp("Network.getResponseBody", { requestId: reqId })
          .catch((e) => ({ __err: String(e?.message || e) }));
        if (bodyRes && !bodyRes.__err && typeof bodyRes.body === "string") {
          const rawBody = bodyRes.base64Encoded ? Buffer.from(bodyRes.body, "base64").toString("utf8") : bodyRes.body;
          const verdict = analyzePublishCdpResult({
            url: rec.url,
            postData: rec.postData,
            rawBody,
            httpStatus: rec.httpStatus,
            requireCart,
            expectedShopDraftId,
            expectedProductId,
            expectedShortTitle,
          });
          if (verdict.captured || verdict.outcome !== "FALLBACK_VERIFY") return verdict;
          lastFailureReason = verdict.reason || "cdp_response_unverified";
        } else {
          lastFailureReason = bodyRes?.__err || "getResponseBody_empty";
        }
      } else if (method === "Network.loadingFailed" && reqId && reqs.has(reqId)) {
        reqs.get(reqId).finished = true;
        lastFailureReason = `loading_failed:${params.errorText || "unknown"}`;
      }
    }

    const now = Date.now();
    if (now - lastPageCheckAt >= 800 && typeof page.evaluate === "function") {
      lastPageCheckAt = now;
      const state = await page
        .evaluate(() => {
          const body = document.body?.innerText || "";
          const href = location.href || "";
          const pathname = location.pathname || "";
          return {
            auth:
              /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证|滑动拼图|滑块|安全验证|人机验证/.test(
                body,
              ) || /login|passport/.test(href),
            onManage: pathname.endsWith("/content/manage"),
            publishFailed: /发布失败/.test(body),
          };
        })
        .catch(() => null);

      if (state?.auth) {
        return { captured: true, outcome: "AUTH", reason: "page_auth_modal_after_publish" };
      }
      if (state?.onManage) {
        if (!manageSeenAt) manageSeenAt = now;
        const hasPending = [...reqs.values()].some((r) => !r.finished);
        const grace = hasPending ? manageGraceMs * 2 : manageGraceMs;
        if (now - manageSeenAt >= grace) {
          return {
            captured: false,
            outcome: "FALLBACK_VERIFY",
            reason: lastFailureReason || "navigated_to_manage_without_body",
          };
        }
      }
    }

    if (now >= deadline) break;
    await waitPage(page, Math.min(pollMs, Math.max(20, deadline - now)));
  }

  return { captured: false, outcome: "FALLBACK_VERIFY", reason: lastFailureReason };
}

// ---------------------------------------------------------------------------
// Fail-Closed Content-Manage & Draft-Check Page Drivers
// ---------------------------------------------------------------------------

const snapshot = (page) => page.evaluate(domSnapshotList);

async function searchManageTitleOn(page, targetTitle, base, { pollMs = 350, timeoutMs = 10000 } = {}) {
  const keyword = targetTitle.slice(0, 16);
  const preKeys = new Set((base.cards || []).flatMap(cardIdentityKeys));
  const preHasUnidentified = (base.cards || []).some((c) => cardIdentityKeys(c).length === 0);
  const staleEmpty = (base.cards || []).length === 0 && SEARCH_EMPTY_RE.test(String(base.body || ""));

  await page.fill(SEARCH_SELECTOR, keyword);
  await page.press(SEARCH_SELECTOR, "Enter");

  const deadline = Date.now() + timeoutMs;
  const searchResetObserved =
    (base.cards || []).length > 0 &&
    (await page.waitForFunction(domSearchReset, keyword, { timeout: 3000 }).then(
      () => true,
      () => false,
    ));

  const opts = { title: targetTitle, keyword, preKeys, preHasUnidentified, searchResetObserved, staleEmpty };
  let after = await snapshot(page);
  let verdict = judgeSearchSnapshot(after, opts);

  while (verdict === "NOT_READY" && Date.now() < deadline) {
    await page.waitForTimeout(Math.min(pollMs, Math.max(50, deadline - Date.now())));
    after = await snapshot(page);
    verdict = judgeSearchSnapshot(after, opts);
  }

  if (verdict === "AUTH") return { needAuth: true, searchLoaded: true, matched: null, after };
  const matched = verdict === "FOUND" ? findTitleCard(after.cards, targetTitle) : null;
  return { needAuth: false, searchLoaded: Boolean(matched) || verdict === "READY", matched, after };
}

export async function scanManageOn(page, targetTitle, opts = {}) {
  return (await scanManageTitlesOn(page, [targetTitle], opts)).get(targetTitle);
}

export async function scanManageTitlesOn(page, titles, { settleMs = 800 } = {}) {
  const list = [...new Set(titles || [])];
  const out = new Map();

  await page.goto(MANAGE_URL, { timeout: 30000, waitUntil: "commit" });
  let listLoaded = await page.waitForFunction(domManageListReady, undefined, { timeout: 20000 }).then(
    () => true,
    () => false,
  );
  if (listLoaded && settleMs) await page.waitForTimeout(settleMs);

  const first = await snapshot(page);
  if (isAuthState(first)) {
    for (const t of list) {
      out.set(t, { needAuth: true, listLoaded, searchLoaded: null, cards: [], matched: null, postCount: null });
    }
    return out;
  }

  if (first.loading && (first.cards || []).length === 0) listLoaded = false;
  const cards = first.cards || [];
  const postCount = first.postCount ?? null;
  const mk = (extra) => ({ needAuth: false, listLoaded, searchLoaded: null, cards, matched: null, postCount, ...extra });

  let base = first;
  let searched = 0;

  for (const title of list) {
    const matched = findTitleCard(cards, title);
    if (matched || !title) {
      out.set(title, mk({ matched }));
      continue;
    }
    if (!(await page.evaluate(domHasSearch, SEARCH_SELECTOR))) {
      out.set(title, mk({ searchLoaded: false }));
      continue;
    }
    if (searched > 0) base = await snapshot(page);
    let res = await searchManageTitleOn(page, title, base);

    if (!res.needAuth && !res.matched && !res.searchLoaded && searched > 0) {
      await page.goto(MANAGE_URL, { timeout: 30000, waitUntil: "commit" });
      await page.waitForFunction(domManageListReady, undefined, { timeout: 20000 }).catch(() => {});
      if (settleMs) await page.waitForTimeout(settleMs);
      base = await snapshot(page);
      res = isAuthState(base)
        ? { needAuth: true, searchLoaded: null, matched: null }
        : await searchManageTitleOn(page, title, base);
    }

    searched += 1;
    if (res.needAuth) {
      for (const t of list) {
        out.set(t, { needAuth: true, listLoaded, searchLoaded: res.searchLoaded, cards, matched: null, postCount });
      }
      return out;
    }
    out.set(title, mk({ searchLoaded: res.searchLoaded, matched: res.matched }));
  }

  return out;
}

export async function checkDraftsForTitleOn(page, targetTitle, opts = {}) {
  return targetTitle
    ? (await checkDraftsForTitlesOn(page, [targetTitle], opts)).get(targetTitle)
    : draftRes(false, false, false, "缺少标题，无法核对草稿箱");
}

export async function checkDraftsForTitlesOn(page, titles, { pollMs = 500, maxPolls = 16 } = {}) {
  const list = [...new Set((titles || []).filter(Boolean))];
  const out = new Map();
  const fillAll = (res) => {
    for (const t of list) {
      if (!out.has(t)) out.set(t, { ...res });
    }
    return out;
  };
  if (!list.length) return out;

  try {
    await page.goto(DRAFT_URL, { timeout: 20000, waitUntil: "commit" });
    await page.waitForTimeout(1500);
    const before = await snapshot(page);
    if (isAuthState(before)) return fillAll(draftRes(false, false, true));

    const beforeCards = before.cards || [];
    const beforeTexts = new Set(beforeCards.map((c) => String(c.text || "").trim()));
    const beforeSig = cardSignature(beforeCards);
    const isDraftTab = (t) => /^草稿箱/.test(String(t?.text || ""));
    const beforeDraftActive =
      (before.tabs || []).some((t) => isDraftTab(t) && t.active) &&
      !(before.loading && beforeCards.length === 0) &&
      !beforeCards.some((c) => c.workStatus) &&
      ((beforeCards.length === 0 && EMPTY_DRAFT_RE.test(String(before.body || ""))) || beforeCards.some(hasDraftControl));

    if (!(await page.evaluate(domClickDraftTab))?.clicked) {
      return fillAll(draftRes(false, false, false, "未定位到草稿箱标签"));
    }

    let lastReason = "草稿箱切换未能证明";
    for (let i = 0; i < maxPolls; i += 1) {
      await page.waitForTimeout(pollMs);
      const snap = await snapshot(page);
      if (isAuthState(snap)) {
        out.clear();
        return fillAll(draftRes(false, false, true));
      }
      if (!(snap.tabs || []).some((t) => isDraftTab(t) && t.active)) {
        lastReason = "草稿箱标签未激活";
        continue;
      }
      const cards = snap.cards || [];
      if (snap.loading && cards.length === 0) {
        lastReason = "草稿箱列表仍在加载";
        continue;
      }

      const sigChanged = cardSignature(cards) !== beforeSig;
      const noOverlap = cards.every((c) => !beforeTexts.has(String(c.text || "").trim()));
      const emptyProven = cards.length === 0 && !snap.loading && EMPTY_DRAFT_RE.test(String(snap.body || ""));
      const listProven =
        cards.length > 0 && (noOverlap || beforeDraftActive) && cards.some(hasDraftControl) && !cards.some((c) => c.workStatus);

      for (const title of list) {
        if (out.has(title)) continue;
        const card = findTitleCard(cards, title);
        if (card && (hasDraftControl(card) || beforeDraftActive || (sigChanged && !card.workStatus))) {
          out.set(title, draftRes(true, true));
        } else if (!card && (emptyProven || listProven)) {
          out.set(title, draftRes(true, false));
        }
      }
      if (out.size === list.length) return out;
      lastReason = "列表仍是点击前的作品卡片，未证明已切到草稿箱";
    }
    return fillAll(draftRes(false, false, false, lastReason));
  } catch (err) {
    out.clear();
    return fillAll(draftRes(false, false, false, String(err?.message || err)));
  }
}

export async function checkUploadEntryDraftOn(page, { settleMs = 800, timeoutMs = 10000, skipGoto = false } = {}) {
  function inspect(wait = false) {
    const body = document.body?.innerText || "";
    const input = document.querySelector('input[type="file"]');
    const href = location.href;
    const needAuth =
      /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证/.test(body) ||
      /login|passport/.test(href);
    const recovery = /上次未发布的视频|继续编辑|恢复草稿/.test(body);
    const ready =
      href.split("?")[0] === "https://creator.douyin.com/creator-micro/content/upload" &&
      Boolean(input && !input.disabled) &&
      /点击上传\s*或直接将视频文件拖入此区域/.test(body) &&
      !/加载中|请稍候|加载失败|网络异常|错误|出错|失败/.test(body);
    return wait ? needAuth || recovery || ready : { href, body, needAuth, recovery, ready };
  }

  try {
    if (!skipGoto) {
      const receipt = await page.goto(UPLOAD_URL, { timeout: 25000, waitUntil: "commit" });
      if (receipt?.dialog && typeof page.acceptDialog === "function") {
        await page.acceptDialog().catch(() => {});
        await page.goto(UPLOAD_URL, { timeout: 25000, waitUntil: "commit" }).catch(() => {});
      }
    }
    await page.waitForFunction(inspect, true, { timeout: timeoutMs }).catch(() => {});
    if (settleMs) await page.waitForTimeout(settleMs);
    const entry = await page.evaluate(inspect);
    if (entry.needAuth) return draftRes(false, false, true);
    if (entry.recovery) return draftRes(true, true);
    if (entry.ready) return draftRes(true, false, false, null, { uploadPageChecked: true });
    return draftRes(false, false, false, "上传页未就绪，无法核对恢复草稿提示");
  } catch (err) {
    return draftRes(false, false, false, String(err?.message || err));
  }
}

/** Navigate to `/upload` (handling any `beforeunload` dialog), sweep overlays, and fail-closed inspect drafts. */
export async function prepareUploadPageOn(page, { settleMs = 600, timeoutMs = 10000 } = {}) {
  const receipt = await page.goto(UPLOAD_URL, { timeout: 25000, waitUntil: "commit" });
  if (receipt?.dialog && typeof page.acceptDialog === "function") {
    await page.acceptDialog().catch(() => {});
    await page.goto(UPLOAD_URL, { timeout: 25000, waitUntil: "commit" }).catch(() => {});
  }
  const overlay = await clearDouyinOverlaysOn(page, { preserveModals: false, sendEscape: true });
  if (overlay.blockedWord) {
    return draftRes(false, false, true, `命中风控或验证弹窗: ${overlay.blockedWord}`, {
      blockedWord: overlay.blockedWord,
    });
  }
  const entry = await checkUploadEntryDraftOn(page, { settleMs, timeoutMs, skipGoto: true });
  if (entry.checked && !entry.hasDraft && !entry.needAuth) {
    const postOverlay = await clearDouyinOverlaysOn(page, { preserveModals: true, sendEscape: false });
    if (postOverlay.blockedWord) {
      return draftRes(false, false, true, `上传页命中风控或验证弹窗: ${postOverlay.blockedWord}`, {
        blockedWord: postOverlay.blockedWord,
      });
    }
  }
  return entry;
}

export async function checkDraftsWithUploadFallbackOn(page, targetTitle, opts = {}) {
  const draft = await checkDraftsForTitleOn(page, targetTitle, opts);
  if (!draft.checked && !draft.needAuth && draft.error === "未定位到草稿箱标签") {
    return { ...(await checkUploadEntryDraftOn(page, opts)), draftCheckSource: "upload_entry" };
  }
  return draft;
}

export async function checkDraftsWithUploadFallbackTitlesOn(page, titles, opts = {}) {
  const drafts = await checkDraftsForTitlesOn(page, titles, opts);
  if (![...drafts.values()].some((d) => !d.checked && !d.needAuth && d.error === "未定位到草稿箱标签")) {
    return drafts;
  }
  const entry = { ...(await checkUploadEntryDraftOn(page, opts)), draftCheckSource: "upload_entry" };
  return new Map([...drafts.keys()].map((t) => [t, { ...entry }]));
}

// ---------------------------------------------------------------------------
// Exported Self-Healing Cart, Cover & Visibility Steps
// ---------------------------------------------------------------------------

export async function clickTextRobust(page, text, { label = text, timeout = 3000 } = {}) {
  try {
    await page.click(`text="${text}"`, { label, timeout });
    return { ok: true, via: "page.click" };
  } catch (firstErr) {
    const loc = await page.evaluate(domMarkVisibleText, text).catch(() => ({ found: false }));
    if (!loc?.found) return { ok: false, via: null, error: String(firstErr?.message || firstErr) };
    if (
      page.mouse?.click &&
      (await page.mouse.click(loc.cx, loc.cy, { label: `${label} (mouse)` }).then(
        () => true,
        () => false,
      ))
    ) {
      return { ok: true, via: "mouse.click" };
    }
    const dispatched = await page.evaluate(domDispatchMarked, "data-dy-click").catch(() => false);
    return { ok: Boolean(dispatched), via: dispatched ? "MouseEvent" : null };
  }
}

/** Close an open cover dialog and confirm it disappeared: close button first, then Escape, up to 2 rounds. */
export async function closeCoverDialogOn(page, { attempts = 2, goneTimeoutMs = 2000 } = {}) {
  const gone = () =>
    page.waitForFunction(domCoverDialogGone, undefined, { timeout: goneTimeoutMs }).then(
      () => true,
      () => false,
    );
  if (!(await page.evaluate(domCoverDialogHas))) return true;
  for (let i = 0; i < attempts; i += 1) {
    if (await page.evaluate(domMarkCoverDialogClose).catch(() => false)) {
      await page.click('[data-dy-cover-close="1"]', { label: "关闭封面弹窗", timeout: 2000 }).catch(() => {});
      if (await gone()) return true;
    }
    await page.keyboard?.press?.("Escape").catch(() => {});
    if (await gone()) return true;
  }
  return false;
}

/** Ensure vertical cover edit dialog is open; reuse if already open. */
async function openVerticalCoverOn(page) {
  let open = await page.evaluate(domCoverDialogHas);
  if (open && !(await page.evaluate(domCoverDialogHas, "竖封面预览")) && (await closeCoverDialogOn(page))) {
    open = false;
  }
  if (!open) {
    // Under heavy CPU load `page.click` may time out reading CDP's full AX tree; fall back to direct DOM/mouse click.
    try {
      await page.click('text="选择封面" >> nth=0', { label: "打开竖版封面编辑", timeout: 15000 });
    } catch (error) {
      if (!(await page.evaluate(domCoverDialogHas))) {
        const loc = await page.evaluate(domMarkFirstCoverPicker);
        if (!loc?.found) throw error;
        const byMouse = page.mouse?.click
          ? await page.mouse.click(loc.cx, loc.cy, { label: "打开竖版封面编辑 (mouse)" }).then(
              () => true,
              () => false,
            )
          : false;
        if (!byMouse && !(await page.evaluate(domDispatchMarked, "data-dy-click"))) throw error;
      }
    }
  }
  await page.waitForFunction(domCoverDialogHas, "竖封面预览", { timeout: 10000 });
}

const COVER_NOT_CLOSED = "封面弹窗点击「完成」后未关闭";

/**
 * Upload custom vertical (+ optional horizontal) cover using dual-input-safe `domMarkCoverUploadInput`
 * and responsive wait for「完成」to leave `semi-button-disabled`.
 */
export async function uploadCustomCoversOn(
  page,
  verticalPath,
  horizontalPath,
  { doneTimeoutMs = 15000, settleMs = 250 } = {},
) {
  if (!verticalPath) return { ok: true, diag: { skipped: true } };
  try {
    await openVerticalCoverOn(page);
    const vSel = (await page.evaluate(domMarkCoverUploadInput).catch(() => null)) || FALLBACK_COVER_INPUT_SEL;
    await page.setInputFiles(vSel, [toPosix(verticalPath)]);
    await page.waitForFunction(domCoverDoneButtonReady, undefined, { timeout: doneTimeoutMs }).catch(() => {});
    if (settleMs) await waitPage(page, settleMs);

    if (horizontalPath) {
      await page.click('loc=role:button[name="设置横封面"]', { label: "打开横版封面编辑" });
      await page.waitForFunction(domCoverDialogHas, "横封面预览", { timeout: 10000 });
      const hSel = (await page.evaluate(domMarkCoverUploadInput).catch(() => null)) || FALLBACK_COVER_INPUT_SEL;
      await page.setInputFiles(hSel, [toPosix(horizontalPath)]);
      await page.waitForFunction(domCoverDoneButtonReady, undefined, { timeout: doneTimeoutMs }).catch(() => {});
      if (settleMs) await waitPage(page, settleMs);
    }

    await page.waitForFunction(domCoverDoneButtonReady, undefined, { timeout: doneTimeoutMs }).catch(() => {});
    await page.click('loc=role:button[name="完成"]', { label: "应用封面", timeout: 15000 }).catch(() => {});
    let closed = await page.waitForFunction(domCoverDialogGone, undefined, { timeout: 10000 }).then(
      () => true,
      () => false,
    );
    if (!closed) {
      await page.evaluate(domClickCoverDoneFallback).catch(() => null);
      closed = await page.waitForFunction(domCoverDialogGone, undefined, { timeout: 40000 }).then(
        () => true,
        () => false,
      );
      if (!closed) throw new Error(COVER_NOT_CLOSED);
    }
    await page
      .waitForFunction(domCoverCheckDone, Boolean(horizontalPath), { timeout: horizontalPath ? 35000 : 12000 })
      .catch(() => {});
    return { ok: true };
  } catch (error) {
    await closeCoverDialogOn(page).catch(() => false);
    // Under heavy host load the cover modal can close slowly even though cover slots were already saved
    // (true for both dual-cover and vertical-only uploads); retrying would fail because「选择封面」is gone.
    if (
      error?.message === COVER_NOT_CLOSED &&
      (await page.waitForFunction(domCoversApplied, undefined, { timeout: 8000 }).then(
        () => true,
        () => false,
      ))
    ) {
      return { ok: true, diag: { slowClose: true } };
    }
    return { ok: false, reason: String(error?.message || error) };
  }
}

export async function switchToCartTagOn(
  page,
  { attempts = 3, optionWaitMs = 350, inputTimeoutMs = 30000, rowTimeoutMs = 10000 } = {},
) {
  const trace = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await page.evaluate(domHasCartInput)) return { ok: true, trace, already: attempt === 1 };
    const loc = await page.evaluate(domMarkLabelSelect);
    const step = { attempt, loc, opened: null, option: null };
    trace.push(step);
    if (!loc?.found) {
      await page.waitForTimeout(600);
      await page.waitForFunction(domCartRowReady, undefined, { timeout: rowTimeoutMs }).catch(() => {});
      continue;
    }
    await page.waitForTimeout(200);

    const openers = [
      ["page.click", () => page.click('[data-dy-label-select="1"]', { label: "打开扩展标签菜单", timeout: 2500 })],
      [
        "mouse.click",
        () =>
          page.mouse?.click
            ? page.mouse.click(loc.cx, loc.cy, { label: "打开扩展标签菜单 (mouse)" })
            : Promise.reject(new Error("no mouse")),
      ],
      ["MouseEvent", () => page.evaluate(domDispatchMarked, "data-dy-label-select")],
    ];

    for (const [via, open] of openers) {
      await open().catch(() => {});
      await page.waitForTimeout(optionWaitMs);
      if (await page.evaluate(domCartOptionVisible)) {
        step.opened = via;
        break;
      }
    }
    if (!step.opened) continue;

    step.option = await page.click('text="购物车"', { label: "切换到购物车标签", timeout: 2500 }).then(
      () => "page.click",
      async () => ((await page.evaluate(domClickCartOption)) ? "dom.click" : null),
    );
    await page.waitForFunction(domHasCartInput, undefined, { timeout: inputTimeoutMs }).catch(() => {});
    if (await page.evaluate(domHasCartInput)) return { ok: true, trace, already: false };
  }
  return { ok: false, trace };
}

export const TRANSIENT_CART_TOAST_RE = /网络不佳|请重试|网络异常|系统繁忙|服务繁忙|请求超时|稍后再试/;

export async function addProductLinkOn(
  page,
  urls,
  { responseTimeoutMs = 15000, settleMs = 450, transientRetries = 2, retryDelayMs = 1500 } = {},
) {
  const list = (urls || []).map((u) => String(u || "").trim()).filter(Boolean);
  const lockCommission = list.length > 0 && hasInsActivityParam(list[0]);
  const safeUrls = lockCommission ? list.filter((u, idx) => idx === 0 || hasInsActivityParam(u)) : list;
  const skippedDowngrade = lockCommission && safeUrls.length < list.length;
  const attempts = [];

  for (const url of safeUrls) {
    for (let tryIdx = 0; tryIdx <= transientRetries; tryIdx += 1) {
      await page.fill(CART_INPUT_SEL, url);
      await page.waitForTimeout(250);
      const click = await clickTextRobust(page, "添加链接", { label: "Add product link" });
      await page.waitForFunction(domCartResponseSeen, undefined, { timeout: responseTimeoutMs }).catch(() => {});
      if (settleMs) await page.waitForTimeout(settleMs);
      const snap = await page.evaluate(domCartSnapshot);
      const msgBundle = [...(snap.toastTexts || []), ...(snap.dialogTexts || [])].join(" | ");
      const blocked = !snap.hasEditModal && CART_BLOCKED_RE.test(msgBundle);
      const closed = !snap.hasEditModal && PRODUCT_CLOSED_RE.test(msgBundle);
      const transient = !snap.hasEditModal && !blocked && !closed && TRANSIENT_CART_TOAST_RE.test(msgBundle);

      attempts.push({
        url,
        click: click.via,
        hasEditModal: snap.hasEditModal,
        blocked,
        closed,
        transient,
        toastTexts: snap.toastTexts,
        dialogTexts: snap.dialogTexts,
      });
      if (snap.hasEditModal) return { ok: true, url, snap, attempts };
      if (blocked) return { ok: false, blocked: true, closed, snap, attempts };
      if (closed) return { ok: false, blocked: false, closed: true, snap, attempts };
      if (transient && tryIdx < transientRetries) {
        if (retryDelayMs) await page.waitForTimeout(retryDelayMs);
        continue;
      }
      break;
    }
  }
  return { ok: false, blocked: false, closed: false, skippedDowngrade, attempts };
}

export async function selectVisibilityOn(page, visibilityType) {
  const v = Number(visibilityType ?? 0);
  if (v !== 1 && v !== 2) return { ok: true, skipped: true, label: "公开" };
  const label = visibilityLabelFor(v);
  const loc = await page.evaluate(domMarkVisibilityOption, label).catch(() => null);
  if (loc?.alreadyChecked) return { ok: true, via: "already_checked", label };

  if (loc?.found) {
    const clicked = await page.click('[data-dy-vis="1"]', { label: `选择可见性:${label}`, timeout: 3000 }).then(
      () => "page.click",
      async () => {
        if (
          page.mouse?.click &&
          (await page.mouse.click(loc.cx, loc.cy, { label: `选择可见性:${label} (mouse)` }).then(
            () => true,
            () => false,
          ))
        ) {
          return "mouse.click";
        }
        return (await page.evaluate(domDispatchMarked, "data-dy-vis").catch(() => false)) ? "MouseEvent" : null;
      },
    );
    if (clicked) {
      await waitPage(page, 250);
      return { ok: true, via: clicked, label };
    }
  }

  const fb = await clickTextRobust(page, label, { label: `选择可见性:${label}` });
  if (fb.ok) {
    await waitPage(page, 250);
    return { ok: true, via: fb.via, label };
  }
  return { ok: false, label, error: fb.error || `未找到可见性选项「${label}」` };
}

export async function findShortTitleInputOn(page, { attempts = 4, waitMs = 600 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const sel = await page.evaluate(domMarkShortTitleInput);
    if (sel) return sel;
    await page.waitForTimeout(waitMs);
  }
  return null;
}

/**
 * Click「完成编辑」and verify that「已添加商品(1)」plus the short title appear on the form.
 * - Retries clicking once while the edit modal remains open without a permanent block/closed toast.
 * - Sets `canReadd: true` if the modal dismissed without saving and the link input is still visible,
 *   allowing the caller to re-paste the same commission-locked link once instead of failing bare.
 */
export async function confirmCartShortTitleOn(
  page,
  shortTitle,
  { confirmTimeoutMs = 10000, modalRetries = 1, retryDelayMs = 800 } = {},
) {
  const attempts = [];
  for (let tryIdx = 0; tryIdx <= modalRetries; tryIdx += 1) {
    const click = await clickTextRobust(page, "完成编辑", { label: "Confirm cart short title" });
    const ready = await page
      .waitForFunction(domCartAddedReady, shortTitle, { timeout: confirmTimeoutMs })
      .then(() => true, () => false);
    if (ready) {
      attempts.push({ tryIdx, click: click.via, ready: true });
      return { ok: true, blocked: false, closed: false, modalOpen: false, canReadd: false, attempts };
    }
    const snap = await page
      .evaluate(domCartSnapshot)
      .catch(() => ({ hasEditModal: false, modalText: "", toastTexts: [], dialogTexts: [] }));
    const msgBundle = [...(snap.toastTexts || []), ...(snap.dialogTexts || [])].join(" | ");
    const blocked = CART_BLOCKED_RE.test(msgBundle);
    const closed = PRODUCT_CLOSED_RE.test(msgBundle);
    const savedNow = Boolean(await page.evaluate(domCartAddedReady, shortTitle).catch(() => false));
    attempts.push({
      tryIdx,
      click: click.via,
      ready: savedNow,
      hasEditModal: snap.hasEditModal,
      blocked,
      closed,
      toastTexts: snap.toastTexts,
      dialogTexts: snap.dialogTexts,
    });
    if (savedNow) {
      return { ok: true, blocked: false, closed: false, modalOpen: false, canReadd: false, attempts };
    }
    if (blocked) {
      return {
        ok: false,
        blocked: true,
        closed: false,
        modalOpen: Boolean(snap.hasEditModal),
        canReadd: false,
        snap,
        attempts,
      };
    }
    if (closed) {
      return {
        ok: false,
        blocked: false,
        closed: true,
        modalOpen: Boolean(snap.hasEditModal),
        canReadd: false,
        snap,
        attempts,
      };
    }
    if (snap.hasEditModal && tryIdx < modalRetries) {
      if (retryDelayMs) await waitPage(page, retryDelayMs);
      continue;
    }
    const canReadd = !snap.hasEditModal && Boolean(await page.evaluate(domHasCartInput).catch(() => false));
    return {
      ok: false,
      blocked: false,
      closed: false,
      modalOpen: Boolean(snap.hasEditModal),
      canReadd,
      snap,
      attempts,
    };
  }
  return { ok: false, blocked: false, closed: false, modalOpen: true, canReadd: false, attempts };
}

/**
 * Same-origin `work_list` fallback lookup (with `Agw-Js-Conv: str`) to obtain exact 19-digit
 * `aweme_id` and authoritative `status.with_goods` when CDP body was missed or DOM card lacked ID/badge.
 */
export async function lookupRecentWorkByTitleOn(page, title) {
  const want = String(title || "").trim();
  if (!want || !page || typeof page.evaluate !== "function") return null;

  const res = await page
    .evaluate(async (targetTitle) => {
      if (typeof fetch !== "function" || !String(location?.origin || "").includes("creator.douyin.com")) return null;
      try {
        const url =
          "/janus/douyin/creator/pc/work_list?status=0&count=20&max_cursor=0&scene=star_atlas&device_platform=android&creator_pc_work_manage_version=1&aid=1128";
        const r = await fetch(url, { credentials: "include", headers: { "Agw-Js-Conv": "str" } });
        if (!r.ok) return null;
        const raw = await r.text();
        const patched = raw.replace(
          /("(?:aweme_id|item_id|item_id_str|aweme_id_str|id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi,
          '$1"$2"',
        );
        const data = JSON.parse(patched);
        if (!data || Number(data.status_code) !== 0 || !Array.isArray(data.aweme_list)) return null;

        const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
        const needle = norm(targetTitle);
        const hit = data.aweme_list.find((a) => {
          const desc = norm(a?.desc);
          const it = norm(a?.item_title);
          return desc === needle || it === needle || (needle.length >= 6 && (desc.includes(needle) || it.includes(needle)));
        });
        if (!hit) return null;

        const awemeId = String(hit.aweme_id || hit.status?.aweme_id || "").trim();
        if (!/^\d{15,22}$/.test(awemeId)) return null;

        const st = hit.status || {};
        const withGoods = st.with_goods === true;
        const withFusionGoods = st.with_fusion_goods === true;
        const anchorType = Number(hit.anchor_info?.type || 0);
        return {
          viaWorkList: true,
          awemeId,
          withGoods,
          withFusionGoods,
          hasGoods: withGoods || withFusionGoods || anchorType === 3,
          inReviewing: Boolean(st.in_reviewing),
          isProhibited: Boolean(st.is_prohibited),
          createTime: hit.create_time ? Number(hit.create_time) : null,
        };
      } catch {
        return null;
      }
    }, want)
    .catch(() => null);

  return res && res.viaWorkList === true ? res : null;
}

// ---------------------------------------------------------------------------
// Session Identity, Cleanup, Warm Form Fill & Publish State Machine
// ---------------------------------------------------------------------------

async function tryFastApiIdentityOn(page, expectedId, expectedUid = "") {
  const res = await page
    .evaluate(
      async ({ id, uid }) => {
        if (typeof fetch !== "function" || !String(location?.origin || "").includes("creator.douyin.com")) return null;
        try {
          const r = await fetch("/aweme/v1/creator/user/info/", {
            credentials: "include",
            headers: { "Agw-Js-Conv": "str" },
          });
          if (r.status === 401 || r.status === 403) {
            return { viaApi: true, needAuth: true, hasId: false, seenId: null, url: location.href, lines: [`http_${r.status}`] };
          }
          const j = await r.json().catch(() => null);
          if (!j || typeof j !== "object") return null;
          if (j.status_code !== 0) {
            const auth =
              [401, 403, 10008, 40001, 40002].includes(Number(j.status_code)) ||
              /登录|验证/.test(String(j.status_msg || ""));
            return auth
              ? {
                  viaApi: true,
                  needAuth: true,
                  hasId: false,
                  seenId: null,
                  url: location.href,
                  lines: [String(j.status_msg || j.status_code)],
                }
              : null;
          }

          const seenId = String(j.douyin_user_verify_info?.douyin_unique_id || "").trim() || null;
          const nick = String(j.douyin_user_verify_info?.nick_name || "").trim();

          if (id) {
            if (!seenId) return null;
            return {
              viaApi: true,
              needAuth: false,
              hasId: seenId === id,
              seenId,
              url: location.href,
              lines: [`${nick} 抖音号：${seenId}`],
            };
          }

          if (uid) {
            const pcResp = await fetch("/aweme/v1/creator/pc/user/info/", {
              credentials: "include",
              headers: { "Agw-Js-Conv": "str" },
            });
            const rawPc = await pcResp.text();
            const patchedPc = rawPc.replace(/("(?:uid|user_id)"\s*:\s*)(\d{15,22})(?=\s*[,}\]])/gi, '$1"$2"');
            const pcJson = patchedPc.trim() ? JSON.parse(patchedPc) : null;
            const seenUid = pcJson && Number(pcJson.status_code) === 0 ? String(pcJson.uid || "").trim() : "";
            if (!seenUid) return null;
            return {
              viaApi: true,
              needAuth: false,
              hasId: seenUid === uid,
              seenId: seenUid,
              url: location.href,
              lines: [`${nick} UID:${seenUid}${seenId ? ` 抖音号：${seenId}` : ""}`],
            };
          }
          return null;
        } catch {
          return null;
        }
      },
      { id: expectedId || "", uid: expectedUid || "" },
    )
    .catch(() => null);

  return res && res.viaApi === true ? res : null;
}

async function resolveHomeIdentityOn(page, expectedId, expectedUid = "") {
  let homeCheck = null;
  const targetId = String(expectedId || "").trim();
  const targetUid = String(expectedUid || "").trim();

  for (let attempt = 1; attempt <= HOME_IDENTITY_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await page.waitForTimeout(HOME_IDENTITY_RETRY_MS);
    await page.goto(HOME_URL, { timeout: 30000, waitUntil: "commit" });

    const apiIdentity = await tryFastApiIdentityOn(page, targetId, targetUid);
    if (apiIdentity) {
      homeCheck = apiIdentity;
      if (homeCheck.needAuth || AUTH_URL_RE.test(homeCheck.url) || homeCheck.hasId || homeCheck.seenId) break;
    }

    if (targetId) {
      await page
        .waitForFunction(
          (id) =>
            (document.body?.innerText || "").includes(id) ||
            /扫码登录|验证码登录|短信登录|身份验证|请先完成身份验证|人脸识别/.test(document.body?.innerText || ""),
          targetId,
          { timeout: 20000 },
        )
        .catch(() => {});
    }

    homeCheck = await page.evaluate((id) => {
      const body = document.body?.innerText || "";
      const seen = body.match(/抖音号\s*[：:]\s*([A-Za-z0-9_.\-]+)/);
      return {
        url: location.href,
        needAuth: /扫码登录|验证码登录|短信登录|身份验证|请先完成身份验证|人脸识别/.test(body),
        hasId: Boolean(id && seen && seen[1] === id),
        seenId: seen ? seen[1] : null,
        lines: body
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => /抖音号|登录|验证/.test(s))
          .slice(0, 8),
      };
    }, targetId);

    if (homeCheck.needAuth || AUTH_URL_RE.test(homeCheck.url) || homeCheck.hasId || homeCheck.seenId) break;
  }

  if (homeCheck.needAuth || AUTH_URL_RE.test(homeCheck.url)) return { verdict: "AUTH", homeCheck };
  const expectedMatch = targetId || targetUid;
  if (homeCheck.seenId && expectedMatch && homeCheck.seenId !== expectedMatch) {
    return { verdict: "OTHER_ACCOUNT", homeCheck };
  }
  return { verdict: homeCheck.hasId ? "OK" : "NOT_READY", homeCheck };
}

function cardFields(card, title) {
  return {
    status: extractStatusFromCard(card, title),
    publishedAt: parseDouyinCardTime(card.text),
    douyinItemIds: card.ids || [],
    hasCartBadge: Boolean(card.hasCartBadge),
    cardLines: String(card.text || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10),
  };
}

function makeSessionHelpers(task, page, base, errorScreenshot) {
  let handedOff = false;
  let finished = false;

  async function saveShot(targetPath) {
    if (!targetPath) return null;
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      await page.screenshot({ path: toPosix(targetPath) });
      return targetPath;
    } catch {
      return null;
    }
  }

  async function finishSpace() {
    if (handedOff || finished) return;
    finished = true;
    await withBudget(task.finish({ keep: [] }).catch(() => {}), 5000);
  }

  async function handOffHuman(reason, stage, extra = {}, shotOverride = undefined) {
    const shot = await saveShot(shotOverride !== undefined ? shotOverride : errorScreenshot);
    handedOff = true;
    await task.handOff().catch(() => {});
    return { ...base, ok: false, status: "NEEDS_HUMAN", stage, reason, handedOff: true, screenshot: shot, ...extra };
  }

  async function failClean(error, stage, extra = {}, { closeSpace = true, shotOverride = undefined } = {}) {
    const shot = await saveShot(shotOverride !== undefined ? shotOverride : errorScreenshot);
    if (closeSpace) await finishSpace();
    return { ...base, ok: false, status: "FAILED", stage, error: String(error), screenshot: shot, ...extra };
  }

  async function verifyHome(expectedId, extraFactory = () => ({}), expectedUid = "") {
    const home = await resolveHomeIdentityOn(page, expectedId, expectedUid);
    if (home.verdict === "AUTH") {
      return {
        stop: await handOffHuman("抖音创作者中心需要登录或身份验证", "home_auth", {
          homeCheck: home.homeCheck,
          ...extraFactory("AUTH"),
        }),
      };
    }
    if (home.verdict === "OTHER_ACCOUNT") {
      return {
        stop: await handOffHuman(
          `创作者中心登录的是账号 ${home.homeCheck.seenId}，不是期望的 ${expectedId || expectedUid}`,
          "home_identity",
          { homeCheck: home.homeCheck, ...extraFactory("OTHER_ACCOUNT") },
        ),
      };
    }
    if (home.verdict === "NOT_READY") {
      return {
        stop: await failClean(
          `创作者中心主页 ${HOME_IDENTITY_ATTEMPTS} 次加载都没渲染出账号信息`,
          "home_identity_not_ready",
          {
            status: "HOME_IDENTITY_NOT_READY",
            retryable: true,
            homeCheck: home.homeCheck,
            ...extraFactory("NOT_READY"),
          },
        ),
      };
    }
    return { home };
  }

  return {
    saveShot,
    finishSpace,
    handOffHuman,
    failClean,
    verifyHome,
    isHandedOff: () => handedOff,
    isFinished: () => finished,
  };
}

/** Open a single warm Creator Studio session: 1 taskSpace, pre-deny geolocation, 1 verifyHome. */
export async function openDouyinCreatorSession(
  sdk,
  {
    spaceName,
    profileId,
    douyinId = "",
    uid = "",
    base = {},
    errorScreenshot = null,
    verifyHomeExtraFactory = () => ({}),
  } = {},
) {
  const createSpace =
    typeof sdk?.createTaskSpace === "function" ? sdk.createTaskSpace.bind(sdk) : sdk.taskSpace.bind(sdk);
  const task = await createSpace(spaceName, { profileId });
  const sessionBase = { taskSpaceId: task.spaceId, spaceName, ...base };
  let page = null;
  let helpers = null;

  try {
    page = task.page("p1");
    helpers = makeSessionHelpers(task, page, sessionBase, errorScreenshot);
    const cdpPermissions = await ensureDouyinPermissionsOn(page);
    const hv = await helpers.verifyHome(String(douyinId || ""), verifyHomeExtraFactory, String(uid || ""));
    if (hv.stop) return { ok: false, stop: hv.stop, task, page, helpers, cdpPermissions, sessionBase };
    return { ok: true, task, page, helpers, home: hv.home, cdpPermissions, sessionBase };
  } catch (err) {
    if (helpers) {
      const stop = await helpers.failClean(err?.stack || err, "session_open_exception");
      return { ok: false, stop, task, page, helpers, sessionBase };
    }
    await task.finish({ keep: [] }).catch(() => {});
    throw err;
  }
}

/**
 * Wait until video upload itself finishes ("重新上传" visible, "取消上传" gone; up to 180s).
 * Douyin's side-panel "检测中99%" sometimes stalls indefinitely during peak hours even after
 * upload completes; allow a short grace window, then proceed (final formPasses still checks
 * the Publish button is enabled and !hasAbnormal).
 */
export async function waitForVideoUploadReadyOn(
  page,
  { uploadTimeoutMs = 180000, precheckGraceMs = 30000 } = {},
) {
  await page.waitForFunction(
    () => {
      const b = document.body?.innerText || "";
      return b.includes("重新上传") && !b.includes("取消上传");
    },
    undefined,
    { timeout: uploadTimeoutMs },
  );
  const precheckDone = await page
    .waitForFunction(
      () => !/检测中[0-9]/.test(document.body?.innerText || ""),
      undefined,
      { timeout: precheckGraceMs },
    )
    .then(
      () => true,
      () => false,
    );
  return { uploaded: true, precheckDone };
}

/**
 * Fill and verify all 7 steps on an already-prepared upload page.
 * Supports optional `expectedPrice`, optional `tierPrices`, optional `scheduleTime`,
 * optional cart (`requireCart`), optional upload-page visibility, responsive waits,
 * and passive CDP `shop/draft/update` capture.
 */
export async function fillAndVerifyCartFormOn(
  page,
  item,
  {
    helpers,
    itemBase = {},
    closeOnFail = true,
    handOffPriceMismatch = true,
    formPollTimeoutMs = 5000,
    formPollIntervalMs = 300,
  } = {},
) {
  const requireCart = item.requireCart !== false;
  const visibilityType = [1, 2].includes(Number(item.visibilityType)) ? Number(item.visibilityType) : 0;
  const targetVisibilityLabel = visibilityLabelFor(visibilityType);
  const formattedSchedule = formatDouyinScheduleTime(item.scheduleTime);
  const isScheduled = Boolean(formattedSchedule);

  const failItem = (error, stage, extra = {}) =>
    helpers.failClean(error, stage, { ...itemBase, ...extra }, { closeSpace: closeOnFail, shotOverride: item.errorScreenshot });
  const handOffItem = (reason, stage, extra = {}) =>
    helpers.handOffHuman(reason, stage, { ...itemBase, ...extra }, item.errorScreenshot);

  const readFormCheck = () =>
    page.evaluate(
      ({ expectedTitle, expectedShort, checkCart, checkScheduled, expectedVisibilityLabel, requireNonPublic }) => {
        const btn = document.querySelector("#popover-tip-container button");
        const body = document.body.innerText || "";
        const checkedInputs = [...document.querySelectorAll("input:checked")];
        const checked = checkedInputs.map((e) => e.parentElement?.innerText?.trim() || "");
        const checkedLabels = [
          ...checked,
          ...checkedInputs.map((e) => e.closest?.('label, [role="radio"]')?.innerText?.trim() || ""),
          ...[
            ...document.querySelectorAll(
              '[role="radio"][aria-checked="true"], .semi-radio-checked, label[class*="checked"]',
            ),
          ].map((e) => e.innerText?.trim() || ""),
        ].filter(Boolean);

        const schedInp = document.querySelector('input[data-dy-schedule-input="1"]');
        const titleEl =
          document.querySelector('input[data-dy-title="1"]') ||
          [...document.querySelectorAll('input[placeholder*="标题"]')].find((i) => {
            const r = i.getBoundingClientRect?.();
            return r && r.width > 40 && r.height > 10 && !/付费/.test(i.placeholder || "");
          }) ||
          document.querySelector('input[placeholder*="填写作品标题"]') ||
          document.querySelector('input[placeholder*="标题"]');

        const hasPublic = checkedLabels.some((t) => t === "公开" || t.startsWith("公开"));
        const hasTargetVisibility = !requireNonPublic
          ? hasPublic
          : !hasPublic &&
            checkedLabels.some(
              (t) =>
                t.includes(expectedVisibilityLabel) ||
                (expectedVisibilityLabel === "好友可见" && t.includes("互关朋友可见")),
            );

        return {
          btnText: btn?.innerText?.trim(),
          btnDisabled: Boolean(btn?.disabled),
          titleOk: (titleEl?.value || "") === expectedTitle,
          hasPublic,
          hasTargetVisibility,
          visibilityLabel: expectedVisibilityLabel,
          hasImmediate: checked.includes("立即发布"),
          hasScheduled: checked.includes("定时发布") || (checkScheduled && Boolean(schedInp?.value)),
          scheduleValue: schedInp?.value || null,
          hasNoSync: !body.includes("不同时发布") || checkedLabels.some((t) => t.includes("不同时发布")),
          hasAi: body.includes("内容由AI生成"),
          hasReupload: body.includes("重新上传"),
          hasCartAdded: checkCart
            ? /已添加商品[（(]1[）)]/.test(body) && (!expectedShort || body.includes(expectedShort))
            : true,
          hasAbnormal: /作品存在异常|请修改后发布/.test(body),
        };
      },
      {
        expectedTitle: item.title,
        expectedShort: item.shortTitle || "",
        checkCart: requireCart,
        checkScheduled: isScheduled,
        expectedVisibilityLabel: targetVisibilityLabel,
        requireNonPublic: visibilityType !== 0,
      },
    );

  const formPasses = (f) =>
    Boolean(
      f &&
        f.btnText === "发布" &&
        !f.btnDisabled &&
        f.titleOk &&
        (visibilityType === 0 ? f.hasPublic : Boolean(f.hasTargetVisibility)) &&
        (isScheduled
          ? Boolean(f.hasScheduled) && scheduleMatchesExpected(f.scheduleValue, formattedSchedule)
          : f.hasImmediate) &&
        f.hasNoSync &&
        f.hasAi &&
        f.hasReupload &&
        f.hasCartAdded &&
        !f.hasAbnormal,
    );

  await page.waitForSelector("input[type=file]", { state: "attached", timeout: 20000 });
  await page.setInputFiles("input[type=file] >> nth=0", [toPosix(item.videoPath)]);

  await page
    .waitForFunction(
      () => {
        const okTitle = [...document.querySelectorAll('input[placeholder*="标题"]')].some((i) => {
          if (/付费/.test(i.placeholder || "")) return false;
          const r = i.getBoundingClientRect?.();
          return r ? r.width > 40 && r.height > 10 : true;
        });
        return okTitle || /身份验证|扫码登录|上传失败/.test(document.body.innerText);
      },
      undefined,
      { timeout: 45000 },
    )
    .catch(() => {});

  const afterSelect = await page.evaluate(() => {
    document.querySelectorAll("[data-dy-title]").forEach((e) => e.removeAttribute("data-dy-title"));
    const all = [...document.querySelectorAll('input[placeholder*="标题"]')];
    const visTitle =
      all.find(
        (i) =>
          !/付费/.test(i.placeholder || "") &&
          (i.getBoundingClientRect ? i.getBoundingClientRect().width > 40 && i.getBoundingClientRect().height > 10 : true),
      ) ||
      document.querySelector('input[placeholder*="填写作品标题"]') ||
      all[0];

    if (visTitle) {
      visTitle.setAttribute("data-dy-title", "1");
      if (typeof visTitle.scrollIntoView === "function") visTitle.scrollIntoView({ block: "center" });
    }
    return {
      hasTitle: Boolean(visTitle),
      titleSel: visTitle ? 'input[data-dy-title="1"]' : 'input[placeholder*="标题"]',
      needAuth: /身份验证|扫码登录|短信验证|人脸识别/.test(document.body.innerText),
      uploadErr: /上传失败/.test(document.body.innerText),
    };
  });

  if (afterSelect.needAuth) {
    return { ok: false, touchedUpload: true, result: await handOffItem("选择视频后触发抖音身份验证", "upload_select_auth") };
  }
  if (!afterSelect.hasTitle || afterSelect.uploadErr) {
    return {
      ok: false,
      touchedUpload: true,
      result: await failItem("未能进入视频编辑表单或上传失败", "upload_select"),
    };
  }

  // Clear onboarding / floating popups that appear right after video selection
  const midOverlay = await clearDouyinOverlaysOn(page, { preserveModals: true, sendEscape: false });
  if (midOverlay.blockedWord) {
    return {
      ok: false,
      touchedUpload: true,
      result: await handOffItem(`编辑表单触发风控验证: ${midOverlay.blockedWord}`, "upload_form_auth", {
        blockedWord: midOverlay.blockedWord,
      }),
    };
  }

  const titleSelector = afterSelect.titleSel || 'input[placeholder*="标题"]';
  await page
    .evaluate((sel) => {
      const el = document.querySelector(sel);
      if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
    }, titleSelector)
    .catch(() => {});
  await page.fill(titleSelector, item.title);

  const cleanDesc = String(item.desc || "").trim();
  const topics = (item.topics || [])
    .map((t) => String(t).replace(/^#/, "").trim())
    .filter(Boolean)
    .slice(0, 5);

  if (cleanDesc) {
    await page.click('[contenteditable="true"] >> nth=0', { label: "Focus description" });
    await page.keyboard.paste(cleanDesc);
  }
  if (topics.length) {
    if (!cleanDesc) {
      await page.click('[contenteditable="true"] >> nth=0', { label: "Focus description" });
    } else {
      await page.keyboard.press("Enter");
    }
    for (const clean of topics) {
      await page.keyboard.insertText(`#${clean}`);
      await page.waitForTimeout(250);
      await page.keyboard.press("Space");
      await page.waitForTimeout(120);
    }
  }
  await clearDouyinOverlaysOn(page, { preserveModals: true, sendEscape: false });

  await page.evaluate(() => {
    const el = [...document.querySelectorAll("div, span, label")].find((e) => (e.innerText || "").trim() === "自主声明");
    if (el) el.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(200);
  for (const text of ["请选择自主声明", "内容由AI生成", "确定"]) {
    await clickTextRobust(page, text);
    await page.waitForTimeout(250);
  }

  // Ensure「不同时发布」is selected whenever the cross-post sync option is rendered on this account
  const needClickNoSync = await page
    .evaluate(() => {
      const body = document.body?.innerText || "";
      if (!body.includes("不同时发布")) return false;
      const checked = [...document.querySelectorAll("input:checked")].map((e) =>
        (e.closest?.("label")?.innerText || e.parentElement?.innerText || "").trim(),
      );
      return !checked.some((t) => t.includes("不同时发布"));
    })
    .catch(() => false);

  if (needClickNoSync) {
    await clickTextRobust(page, "不同时发布").catch(() => {});
    await page.waitForTimeout(200);
  }

  await waitForVideoUploadReadyOn(page);

  if (String(item.coverVerticalPath || "").trim()) {
    let coverRes = await uploadCustomCoversOn(page, item.coverVerticalPath, item.coverHorizontalPath);
    if (!coverRes.ok) {
      const firstReason = coverRes.reason;
      await page.waitForTimeout(800);
      coverRes = await uploadCustomCoversOn(page, item.coverVerticalPath, item.coverHorizontalPath);
      if (!coverRes.ok) coverRes.reason = `${coverRes.reason}（首轮：${firstReason}）`;
    }
    if (!coverRes.ok) {
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem(`自定义封面上传失败: ${coverRes.reason}`, "custom_cover"),
      };
    }
  }

  let cartUrl = null;
  let capturedShopDraftId = null;

  if (requireCart) {
    const cartTag = await switchToCartTagOn(page);
    if (!cartTag.ok) {
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem("扩展标签切换到「购物车」失败", "cart_tag_switch", { cartTag }),
      };
    }

    const cartCandidates = productUrlCandidates(item);
    for (let cartTry = 0; cartTry <= 1; cartTry += 1) {
      const linkRes = await addProductLinkOn(page, cartCandidates);
      if (!linkRes.ok) {
        if (linkRes.blocked) {
          return {
            ok: false,
            touchedUpload: true,
            result: await failItem("抖音拒绝添加商品（挂车上限/橱窗/权限）", "cart_blocked", {
              status: "CART_BLOCKED",
              cartAttempts: linkRes.attempts,
            }),
          };
        }
        if (linkRes.closed) {
          return {
            ok: false,
            touchedUpload: true,
            result: await failItem("商品已下架或关闭推广", "cart_product_closed", {
              status: "PRODUCT_CLOSED",
              cartAttempts: linkRes.attempts,
            }),
          };
        }
        return {
          ok: false,
          touchedUpload: true,
          result: await failItem("添加商品链接后未弹出「编辑商品」", "cart_add_link", {
            cartAttempts: linkRes.attempts,
          }),
        };
      }

      cartUrl = linkRes.url;
      const modalText = linkRes.snap.modalText || "";
      const kwList = item.productKeywords || [];
      const kwOk = kwList.length === 0 || kwList.some((kw) => modalText.includes(kw));
      const priceOmitted = isExpectedPriceOmitted(item.expectedPrice);
      const priceOk =
        priceOmitted ||
        priceMatchesExpected(modalText, item.expectedPrice) ||
        tierPriceMatches(modalText, item);

      if (!kwOk || !priceOk) {
        const why = `购物车商品或售价核对不通过 (expected ¥${item.expectedPrice ?? "N/A"})`;
        return {
          ok: false,
          touchedUpload: true,
          result: handOffPriceMismatch
            ? await handOffItem(why, "cart_price_mismatch", { modalText, cartUrl })
            : await failItem(
                `${why}，页面显示：${modalText.replace(/\s+/g, " ").slice(0, 120)}`,
                "cart_price_mismatch",
                { status: "CART_PRICE_MISMATCH", modalText, cartUrl },
              ),
        };
      }

      const shortSel = await findShortTitleInputOn(page);
      if (!shortSel) {
        return {
          ok: false,
          touchedUpload: true,
          result: await failItem("未找到商品短标题输入框", "cart_short_title_missing"),
        };
      }

      await page.fill(shortSel, item.shortTitle);
      await page.waitForTimeout(200);

      // Arm CDP before clicking「完成编辑」to passively capture shop_draft_id from shop/draft/update
      const shopCdpArm = await armPublishNetworkCaptureOn(page);
      const confirmRes = await confirmCartShortTitleOn(page, item.shortTitle);
      if (confirmRes.ok) {
        if (shopCdpArm.ok) {
          const sd = await collectShopDraftIdOn(page, { timeoutMs: 1200, pollMs: 100 });
          if (sd.captured && sd.shopDraftId) capturedShopDraftId = sd.shopDraftId;
        }
        break;
      }
      if (confirmRes.blocked) {
        return {
          ok: false,
          touchedUpload: true,
          result: await failItem("抖音拒绝保存商品（挂车上限/橱窗/权限）", "cart_blocked", {
            status: "CART_BLOCKED",
            cartConfirm: confirmRes,
          }),
        };
      }
      if (confirmRes.closed) {
        return {
          ok: false,
          touchedUpload: true,
          result: await failItem("保存商品时提示商品已下架或关闭推广", "cart_product_closed", {
            status: "PRODUCT_CLOSED",
            cartConfirm: confirmRes,
          }),
        };
      }
      if (confirmRes.canReadd && cartTry === 0) {
        await waitPage(page, 1200);
        continue;
      }
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem("点击「完成编辑」后购物车未保存成功", "cart_confirm_failed", {
          cartConfirm: confirmRes,
        }),
      };
    }
  }

  if (visibilityType !== 0) {
    const visRes = await selectVisibilityOn(page, visibilityType);
    if (!visRes.ok) {
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem(`设置可见性「${visRes.label}」失败: ${visRes.error}`, "visibility_select"),
      };
    }
  }

  if (isScheduled) {
    const schedClick = await clickTextRobust(page, "定时发布", { label: "选择定时发布" });
    if (!schedClick.ok) {
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem("未能点击「定时发布」选项", "schedule_select"),
      };
    }
    await page.waitForTimeout(250);
    const schedSel = await page.evaluate(domMarkScheduleTimeInput).catch(() => null);
    if (!schedSel) {
      return {
        ok: false,
        touchedUpload: true,
        result: await failItem("未找到定时发布时间输入框", "schedule_input_missing"),
      };
    }
    await page.fill(schedSel, formattedSchedule);
    await page.press(schedSel, "Enter").catch(() => {});
    await page.waitForTimeout(200);
  }

  // Responsive poll for formPasses instead of fixed sleeps
  let formCheck = await readFormCheck();
  const pollDeadline = Date.now() + formPollTimeoutMs;
  while (!formPasses(formCheck) && Date.now() < pollDeadline) {
    await waitPage(page, Math.min(formPollIntervalMs, Math.max(50, pollDeadline - Date.now())));
    formCheck = await readFormCheck();
  }

  if (!formPasses(formCheck)) {
    return {
      ok: false,
      touchedUpload: true,
      result: await failItem(`发布前全量核对未通过: ${JSON.stringify(formCheck)}`, "pre_publish_verify", { formCheck }),
    };
  }

  return {
    ok: true,
    touchedUpload: true,
    formCheck,
    cartUrl,
    capturedShopDraftId,
    scheduleTime: formattedSchedule,
    visibilityType,
  };
}

/** Validate required fields before touching the browser upload form (isolated per item). */
function preValidatePublishItem(item) {
  const requireCart = item.requireCart !== false;
  if (!String(item.title || "").trim()) return "缺少视频标题 (title)";
  if (!String(item.videoPath || "").trim()) return "缺少视频路径 (videoPath)";
  if (requireCart) {
    if (!productUrlCandidates(item).length) return "挂车任务缺少商品链接 (productUrl)";
    if (!String(item.shortTitle || "").trim()) return "挂车任务缺少商品短标题 (shortTitle)";
  }
  return null;
}

/**
 * Single-item state machine on an already-opened warm Creator Studio page.
 * Handles pre-validation, upload prep, 7-step form fill, dry-run stop gate,
 * sentinel write, CDP `create(_v2)` interception + anchor verification, and manage fallback.
 */
export async function publishItemOnWarmPage(page, item, sessionCtx = {}) {
  const {
    helpers,
    base = {},
    closeOnExit = true,
    skipManagePrecheck = false,
    preScannedManage = null,
    prevItemTouchedUpload = false,
    cdpTimeoutMs = 35000,
    cdpPollMs = 120,
    manageGraceMs = 1800,
    postPublishSettleMs = 3500,
  } = sessionCtx;

  const itemBase = {
    ...base,
    ...(item.localId != null ? { localId: item.localId } : {}),
    ...(item.key != null ? { key: item.key } : {}),
    packageName: item.packageName || base.packageName || null,
    title: item.title || base.title || null,
  };
  const requireCart = item.requireCart !== false;
  const visibilityType = [1, 2].includes(Number(item.visibilityType)) ? Number(item.visibilityType) : 0;

  const failItem = (error, stage, extra = {}) =>
    helpers.failClean(error, stage, { ...itemBase, ...extra }, { closeSpace: closeOnExit, shotOverride: item.errorScreenshot });
  const handOffItem = (reason, stage, extra = {}) =>
    helpers.handOffHuman(reason, stage, { ...itemBase, ...extra }, item.errorScreenshot);

  let submitted = false;
  let touchedUpload = false;

  try {
    const preErr = preValidatePublishItem(item);
    if (preErr) {
      return {
        touchedUpload: false,
        result: await failItem(preErr, "pre_validate", { preValidateFailed: true }),
      };
    }

    // Step 2: Manage pre-check (or reuse batch pre-scan), with 1 slow-page retry on UNKNOWN
    if (!skipManagePrecheck) {
      let manage = preScannedManage ?? (await scanManageOn(page, item.title, { settleMs: 1200 }));
      if (!manage?.needAuth && !manage?.matched && manageVerdict(manage) === "UNKNOWN") {
        await waitPage(page, 1500);
        manage = await scanManageOn(page, item.title, { settleMs: 1800 });
      }
      if (manage?.needAuth) {
        return { touchedUpload: false, result: await handOffItem("进入内容管理时触发登录或身份验证", "manage_auth") };
      }
      if (manage?.matched) {
        const card = cardFields(manage.matched, item.title);
        const rawBadge = manage.matched?.hasCartBadge;
        let anchorVerified = requireCart ? (typeof rawBadge === "boolean" ? rawBadge : null) : null;
        let douyinItemIds = card.douyinItemIds;
        let hasCartBadge = card.hasCartBadge;
        if (requireCart && (!douyinItemIds.length || anchorVerified !== true)) {
          const wl = await lookupRecentWorkByTitleOn(page, item.title);
          if (wl) {
            douyinItemIds = [wl.awemeId];
            anchorVerified = wl.withGoods ? true : wl.hasGoods ? true : false;
            hasCartBadge = Boolean(wl.hasGoods);
          }
        }
        if (closeOnExit) await helpers.finishSpace();
        return {
          touchedUpload: false,
          result: {
            ...itemBase,
            ...card,
            douyinItemIds,
            hasCartBadge,
            anchorVerified,
            ok: OK_CARD_STATUSES.includes(card.status),
            alreadyExists: true,
            ...cardCountsFrom(manage.cards),
          },
        };
      }
      if (manageVerdict(manage) === "UNKNOWN") {
        return {
          touchedUpload: false,
          result: await failItem(
            `内容管理查重未知 (listLoaded=${manage?.listLoaded} searchLoaded=${manage?.searchLoaded})`,
            "manage_verify_unknown",
          ),
        };
      }
    }

    // Step 3: Enter /upload, clear overlays, fail-closed draft check (with 1 slow-page reload retry)
    let uploadEntry = await prepareUploadPageOn(page, { settleMs: 600 });
    if (!uploadEntry.checked && !uploadEntry.needAuth && !uploadEntry.hasDraft) {
      await waitPage(page, 1200);
      uploadEntry = await prepareUploadPageOn(page, { settleMs: 1000, timeoutMs: 15000 });
    }
    if (uploadEntry.needAuth) {
      return {
        touchedUpload: false,
        result: await handOffItem("进入发布页核对草稿时触发登录或身份验证", "draft_auth", {
          blockedWord: uploadEntry.blockedWord || null,
        }),
      };
    }
    if (uploadEntry.hasDraft) {
      if (prevItemTouchedUpload) {
        return {
          touchedUpload: false,
          result: await failItem("上一条失败后上传页残留未发布草稿，冻结本号后续队列", "dirty_draft_from_prev_item", {
            status: "STOPPED_DIRTY_DRAFT_FROM_PREV_ITEM",
            dirtyDraft: true,
          }),
        };
      }
      return {
        touchedUpload: false,
        result: await failItem("发布页提示恢复未发布视频，需核对原草稿", "draft_exists", { dirtyDraft: true }),
      };
    }
    if (!uploadEntry.checked) {
      return { touchedUpload: false, result: await failItem(uploadEntry.error, "draft_check_failed") };
    }

    // Steps 4–7: Fill form & verify
    const fill = await fillAndVerifyCartFormOn(page, item, {
      helpers,
      itemBase,
      closeOnFail: closeOnExit,
      handOffPriceMismatch: closeOnExit,
    });
    touchedUpload = Boolean(fill.touchedUpload);
    if (!fill.ok) return { touchedUpload, result: fill.result };

    const beforeShot = await helpers.saveShot(item.beforePublishScreenshot);

    // Dry-run hard stop gate: BEFORE writing sentinel and BEFORE clicking Publish
    if (item.dryRunStopBeforePublish) {
      const cdpProbe = await armPublishNetworkCaptureOn(page);
      let dryHandedOff = false;
      if (item.keepSpaceOnDryRun) {
        await helpers.handOffHuman(
          "dryRunStopBeforePublish 保留现场供人工核对",
          "pre_publish_verified",
          { status: "DRY_RUN_STOPPED_BEFORE_PUBLISH" },
          null,
        );
        dryHandedOff = true;
      } else if (closeOnExit) {
        await helpers.finishSpace();
      }
      return {
        touchedUpload: true,
        result: {
          ...itemBase,
          ok: true,
          status: "DRY_RUN_STOPPED_BEFORE_PUBLISH",
          stage: "pre_publish_verified",
          dryRun: true,
          submitted: false,
          handedOff: dryHandedOff,
          cdpReady: Boolean(cdpProbe?.ok),
          shopDraftId: fill.capturedShopDraftId || null,
          formCheck: fill.formCheck,
          cartUrl: fill.cartUrl,
          scheduleTime: fill.scheduleTime || null,
          beforePublishScreenshot: beforeShot,
          warning: "unsubmitted_form_may_leave_upload_recovery_draft",
        },
      };
    }

    // Write submit sentinel ONLY right before clicking Publish
    if (item.submittingSentinelPath) {
      fs.mkdirSync(path.dirname(item.submittingSentinelPath), { recursive: true });
      fs.writeFileSync(
        item.submittingSentinelPath,
        JSON.stringify(
          {
            localId: item.localId || null,
            packageName: item.packageName || null,
            title: item.title,
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      );
    }

    // Arm CDP Network capture cleanly before Publish click (zero XHR monkey-patch)
    const cdpArm = await armPublishNetworkCaptureOn(page);

    await page.evaluate(() =>
      document.querySelector("#popover-tip-container button")?.scrollIntoView({ block: "center", inline: "center" }),
    );
    submitted = true;
    await page.click("#popover-tip-container button", { label: "Publish verified video" });

    // Primary confirmation path: CDP create(_v2) passive interception
    if (cdpArm.ok) {
      const cdpRes = await collectPublishNetworkCaptureOn(page, {
        requireCart,
        expectedShopDraftId: fill.capturedShopDraftId,
        expectedProductId: item.productId || null,
        expectedShortTitle: item.shortTitle || null,
        timeoutMs: cdpTimeoutMs,
        pollMs: cdpPollMs,
        manageGraceMs,
      });

      if (cdpRes.outcome === "AUTH") {
        return {
          touchedUpload: true,
          result: await handOffItem(
            `点击发布后触发身份验证或风控: ${cdpRes.statusMsg || cdpRes.reason || "auth"}`,
            "post_submit_auth",
            { cdpResult: cdpRes },
          ),
        };
      }
      if (cdpRes.outcome === "CART_BLOCKED") {
        return {
          touchedUpload: true,
          result: await failItem(`发布接口拦截挂车权限/上限: ${cdpRes.statusMsg}`, "post_submit_cart_blocked", {
            status: "CART_BLOCKED",
            createRejected: true,
            cdpResult: cdpRes,
          }),
        };
      }
      if (cdpRes.outcome === "PRODUCT_CLOSED") {
        return {
          touchedUpload: true,
          result: await failItem(`发布接口提示商品已下架/关闭推广: ${cdpRes.statusMsg}`, "post_submit_product_closed", {
            status: "PRODUCT_CLOSED",
            createRejected: true,
            cdpResult: cdpRes,
          }),
        };
      }
      if (cdpRes.outcome === "CREATE_REJECTED") {
        return {
          touchedUpload: true,
          result: await failItem(
            `抖音发布接口拒绝 (${cdpRes.statusCode}): ${cdpRes.statusMsg}`,
            "post_submit_create_rejected",
            { createRejected: true, cdpResult: cdpRes },
          ),
        };
      }
      if (cdpRes.outcome === "PUBLISHED_WITHOUT_ANCHOR") {
        return {
          touchedUpload: true,
          result: await handOffItem(
            `作品 ${cdpRes.awemeId} 已发布但未携带有效商品锚点 (${cdpRes.reason})`,
            "published_without_anchor",
            {
              status: "PUBLISHED_WITHOUT_ANCHOR",
              douyinItemIds: cdpRes.douyinItemIds,
              anchorVerified: false,
              hasCartBadge: false,
              shopDraftId: cdpRes.shopDraftId || null,
              anchorAudit: cdpRes.anchorAudit,
              via: "ego_cdp_create",
              cartUrl: fill.cartUrl,
              beforePublishScreenshot: beforeShot,
            },
          ),
        };
      }
      if (cdpRes.outcome === "POSTED" && cdpRes.awemeId) {
        if (closeOnExit) {
          await helpers.finishSpace();
        } else if (postPublishSettleMs > 0 && typeof page.evaluate === "function") {
          // Warm session: wait for frontend post-publish redirect away from /upload before next item
          const settleDeadline = Date.now() + postPublishSettleMs;
          while (Date.now() < settleDeadline) {
            const nav = await page
              .evaluate(() => {
                const p = String(location?.pathname || "");
                return { checked: true, leftUpload: Boolean(p) && !p.endsWith("/content/upload") };
              })
              .catch(() => null);
            if (!nav || nav.checked !== true || nav.leftUpload) break;
            await waitPage(page, Math.min(250, Math.max(20, settleDeadline - Date.now())));
          }
        }
        return {
          touchedUpload: true,
          result: {
            ...itemBase,
            ok: true,
            status: "POSTED",
            douyinItemIds: cdpRes.douyinItemIds,
            anchorVerified: cdpRes.anchorVerified,
            hasCartBadge: cdpRes.hasCartBadge,
            shopDraftId: cdpRes.shopDraftId || null,
            via: "ego_cdp_create",
            publishedAt: new Date().toISOString(),
            cartUrl: fill.cartUrl,
            scheduleTime: fill.scheduleTime || null,
            beforePublishScreenshot: beforeShot,
            verifyScreenshot: null,
            anchorAudit: cdpRes.anchorAudit,
          },
        };
      }
      // Otherwise FALLBACK_VERIFY -> degrade seamlessly to scanManageOn below
    }

    // Safe fallback confirmation path: wait for manage navigation + scanManageOn
    await page
      .waitForFunction(
        () =>
          location.pathname.endsWith("/content/manage") ||
          /请先完成身份验证|短信验证|人脸识别|身份验证|发布失败/.test(document.body.innerText || ""),
        undefined,
        { timeout: 35000 },
      )
      .catch(() => {});
    await page.waitForTimeout(2500);

    const postAuth = await page.evaluate(
      () =>
        /扫码登录|验证码登录|短信登录|请先完成身份验证|短信验证|人脸识别|身份验证/.test(document.body?.innerText || "") ||
        /login|passport/.test(location.href),
    );
    if (postAuth) {
      return { touchedUpload: true, result: await handOffItem("点击发布后抖音弹出身份验证", "post_submit_auth") };
    }

    let postManage = await scanManageOn(page, item.title, { settleMs: 1200 });
    if (postManage.needAuth) {
      return { touchedUpload: true, result: await handOffItem("发布后内容管理触发身份验证", "post_submit_manage_auth") };
    }
    if (!postManage.matched) {
      await page.waitForTimeout(3000);
      postManage = await scanManageOn(page, item.title, { settleMs: 1200 });
    }
    if (postManage.needAuth) {
      return {
        touchedUpload: true,
        result: await handOffItem("发布后复查触发身份验证", "post_submit_manage_auth_retry"),
      };
    }

    await helpers.saveShot(item.verifyScreenshot);
    if (!postManage.matched) {
      return {
        touchedUpload: true,
        result: await handOffItem("点击发布后未在内容管理读回对应作品", "post_submit_unconfirmed"),
      };
    }

    const card = cardFields(postManage.matched, item.title);
    if (
      visibilityType !== 0 &&
      card.status === "UNKNOWN" &&
      String(postManage.matched?.text || "").includes(visibilityLabelFor(visibilityType))
    ) {
      card.status = "POSTED";
    }
    if (card.status === "REJECTED") {
      return { touchedUpload: true, result: await failItem("作品落盘但平台显示未通过/不适宜公开", "post_submit_rejected") };
    }
    if (!OK_CARD_STATUSES.includes(card.status)) {
      return { touchedUpload: true, result: await failItem("作品落盘但卡片状态未知", "post_submit_unknown_status") };
    }

    let douyinItemIds = card.douyinItemIds;
    let hasCartBadge = card.hasCartBadge;
    let anchorVerified = requireCart ? (card.hasCartBadge ? true : null) : null;
    let via = "ego_manage_fallback";

    // Same-origin work_list enrichment when fallback DOM card lacks 19-digit ID or cart badge proof
    if ((requireCart && (!douyinItemIds.length || !hasCartBadge)) || (!requireCart && !douyinItemIds.length)) {
      const wl = await lookupRecentWorkByTitleOn(page, item.title);
      if (wl) {
        douyinItemIds = [wl.awemeId];
        hasCartBadge = Boolean(wl.hasGoods);
        via = "ego_manage_worklist";
        if (requireCart && wl.withGoods === false && wl.hasGoods === false) {
          return {
            touchedUpload: true,
            result: await handOffItem(
              `作品 ${wl.awemeId} 已发布但同域 work_list 证实 with_goods=false`,
              "published_without_anchor",
              {
                status: "PUBLISHED_WITHOUT_ANCHOR",
                douyinItemIds: [wl.awemeId],
                anchorVerified: false,
                hasCartBadge: false,
                shopDraftId: fill.capturedShopDraftId || null,
                via,
                cartUrl: fill.cartUrl,
                beforePublishScreenshot: beforeShot,
                verifyScreenshot: item.verifyScreenshot || null,
              },
            ),
          };
        }
        anchorVerified = requireCart ? (wl.withGoods ? true : wl.hasGoods ? true : null) : null;
      }
    }

    if (closeOnExit) await helpers.finishSpace();
    return {
      touchedUpload: true,
      result: {
        ...itemBase,
        ...card,
        douyinItemIds,
        hasCartBadge,
        ok: true,
        anchorVerified,
        shopDraftId: fill.capturedShopDraftId || null,
        via,
        publishedAt: card.publishedAt || new Date().toISOString(),
        cartUrl: fill.cartUrl,
        scheduleTime: fill.scheduleTime || null,
        beforePublishScreenshot: beforeShot,
        verifyScreenshot: item.verifyScreenshot || null,
      },
    };
  } catch (err) {
    if (submitted) {
      return {
        touchedUpload: true,
        result: await handOffItem(`点击发布后脚本异常，落盘状态不明: ${err?.message || err}`, "post_submit_exception"),
      };
    }
    return {
      touchedUpload,
      result: await failItem(err?.stack || err, "exception"),
    };
  }
}

// ---------------------------------------------------------------------------
// Warm-Session Batch Publisher (`action: "batch_publish"`)
// ---------------------------------------------------------------------------

function shouldFreezeAccount(res) {
  if (!res || typeof res !== "object") return { freeze: false, handedOff: false, reason: null };
  if (res.status === "PUBLISHED_WITHOUT_ANCHOR") {
    return { freeze: true, handedOff: true, reason: `PUBLISHED_WITHOUT_ANCHOR: ${res.reason || "裸发无商品锚点"}` };
  }
  if (res.status === "NEEDS_HUMAN" || res.handedOff) {
    return {
      freeze: true,
      handedOff: true,
      reason: `${res.stage || "NEEDS_HUMAN"}: ${res.reason || res.error || "需要人工处理"}`,
    };
  }
  if (res.status === "CART_BLOCKED") {
    return { freeze: true, handedOff: false, reason: `CART_BLOCKED: ${res.error || "挂车上限或权限受限"}` };
  }
  if (res.status === "STOPPED_DIRTY_DRAFT_FROM_PREV_ITEM" || res.dirtyDraft || res.stage === "draft_exists") {
    return {
      freeze: true,
      handedOff: false,
      reason: `${res.status || res.stage}: ${res.error || "上传页存在残留草稿"}`,
    };
  }
  return { freeze: false, handedOff: false, reason: null };
}

function appendProgressLine(progressFile, row) {
  if (!progressFile) return;
  fs.mkdirSync(path.dirname(progressFile), { recursive: true });
  fs.appendFileSync(progressFile, `${JSON.stringify(row)}\n`, "utf8");
}

function toProgressEvent(res, { spaceName, handedOff = false, frozen = false, freezeReason = null } = {}) {
  return {
    localId: res.localId ?? null,
    key: res.key ?? null,
    packageName: res.packageName ?? null,
    title: res.title ?? null,
    ok: Boolean(res.ok),
    status: res.status || (res.ok ? "POSTED" : "FAILED"),
    douyinItemIds: Array.isArray(res.douyinItemIds) ? res.douyinItemIds : [],
    anchorVerified: res.anchorVerified !== undefined ? res.anchorVerified : null,
    hasCartBadge: res.hasCartBadge !== undefined ? res.hasCartBadge : null,
    shopDraftId: res.shopDraftId ?? null,
    publishedAt: res.publishedAt ?? null,
    via: res.via ?? null,
    error: res.error ?? res.reason ?? null,
    stage: res.stage ?? null,
    dryRun: Boolean(res.dryRun),
    alreadyExists: Boolean(res.alreadyExists),
    handedOff: Boolean(handedOff || res.handedOff),
    frozen: Boolean(frozen || res.frozen),
    freezeReason: freezeReason ?? res.freezeReason ?? null,
    spaceName: spaceName ?? res.spaceName ?? null,
  };
}

/**
 * Warm-session multi-item publisher (`action: "batch_publish"`).
 * Reuses a single `taskSpace` per account, emits 1 JSON line to `payload.progressFile` per item,
 * freezes remaining items on account-level blocks/dirty drafts, and isolates clean pre-validation failures.
 */
export async function runDouyinPublisherBatchPublish(payload, sdk, opts = {}) {
  payload = cartAccountOptions(payload, []);
  const identityUid = String(payload.expectedUid || payload.uid || "").trim();
  if (!payload.profileId || (!payload.douyinId && !identityUid)) {
    return {
      ok: false,
      status: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
      handedOff: false,
      frozen: false,
      freezeReason: null,
      items: [],
    };
  }

  const action = payload.action || "batch_publish";
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems.map((it, idx) => ({
    ...it,
    localId: it.localId ?? null,
    key: it.key != null ? String(it.key) : String(it.localId ?? idx),
    requireCart:
      it.requireCart !== undefined
        ? Boolean(it.requireCart)
        : payload.requireCart !== undefined
          ? Boolean(payload.requireCart)
          : true,
    visibilityType: it.visibilityType !== undefined ? it.visibilityType : (payload.visibilityType ?? 0),
    dryRunStopBeforePublish: it.dryRunStopBeforePublish ?? Boolean(payload.dryRunStopBeforePublish),
    keepSpaceOnDryRun: it.keepSpaceOnDryRun ?? Boolean(payload.keepSpaceOnDryRun),
  }));

  const spaceName = payload.spaceName || defaultSpaceName(action, `${items.length}条`, Date.now(), payload.accountName);
  const progressFile = payload.progressFile || null;
  const minItemCycleMs = Math.max(0, Number(opts.minItemCycleMs ?? payload.minItemCycleMs ?? 0) || 0);
  const itemJitterMs = Math.max(0, Number(opts.itemJitterMs ?? payload.itemJitterMs ?? 0) || 0);

  if (!items.length) {
    return {
      ok: true,
      status: "BATCH_PUBLISH_EMPTY",
      action,
      spaceName,
      handedOff: false,
      frozen: false,
      freezeReason: null,
      items: [],
    };
  }

  const results = [];
  let frozen = false;
  let freezeReason = null;
  let freezeStatus = null;
  let handedOff = false;
  let session = null;

  const emitFrozenRemainder = (startIdx, reason, isHandedOff) => {
    for (let j = startIdx; j < items.length; j += 1) {
      const rem = items[j];
      const skipped = {
        taskSpaceId: session?.task?.spaceId ?? null,
        spaceName,
        action,
        localId: rem.localId,
        key: rem.key,
        packageName: rem.packageName || null,
        title: rem.title || null,
        ok: false,
        status: "SKIPPED_ACCOUNT_FROZEN",
        stage: "account_frozen",
        frozen: true,
        freezeReason: reason,
        error: reason,
        handedOff: isHandedOff,
      };
      results.push(skipped);
      appendProgressLine(
        progressFile,
        toProgressEvent(skipped, { spaceName, handedOff: isHandedOff, frozen: true, freezeReason: reason }),
      );
    }
  };

  try {
    session = await openDouyinCreatorSession(sdk, {
      spaceName,
      profileId: payload.profileId,
      douyinId: payload.douyinId,
      uid: identityUid,
      base: { action, itemCount: items.length },
      errorScreenshot: payload.errorScreenshot || null,
    });

    if (!session.ok) {
      const stop = session.stop;
      handedOff = Boolean(stop?.status === "NEEDS_HUMAN" || stop?.handedOff);
      frozen = handedOff;
      freezeStatus = stop?.status || "FAILED";
      freezeReason = stop?.reason || stop?.error || freezeStatus;

      if (frozen) {
        emitFrozenRemainder(0, freezeReason, handedOff);
      } else {
        for (const it of items) {
          const row = {
            taskSpaceId: session?.task?.spaceId ?? null,
            spaceName,
            action,
            localId: it.localId,
            key: it.key,
            packageName: it.packageName || null,
            title: it.title || null,
            ok: false,
            status: freezeStatus,
            stage: stop?.stage || "session_open",
            error: freezeReason,
            retryable: Boolean(stop?.retryable),
          };
          results.push(row);
          appendProgressLine(progressFile, toProgressEvent(row, { spaceName }));
        }
      }

      return {
        ...stop,
        ok: false,
        status: freezeStatus,
        spaceName,
        handedOff,
        frozen,
        freezeReason,
        items: results,
      };
    }

    const { page, helpers, sessionBase } = session;

    // 1x batch-level manage pre-check for all structurally valid items
    let preScans = null;
    if (!payload.skipManagePrecheck) {
      const validTitles = items.filter((it) => !preValidatePublishItem(it)).map((it) => it.title);
      if (validTitles.length) {
        preScans = await scanManageTitlesOn(page, validTitles, { settleMs: payload.manageSettleMs ?? 800 });
        if ([...preScans.values()].some((sc) => sc?.needAuth)) {
          const stop = await helpers.handOffHuman("内容管理页查重触发登录或身份验证", "batch_manage_auth");
          handedOff = true;
          frozen = true;
          freezeStatus = "NEEDS_HUMAN";
          freezeReason = stop.reason;
          emitFrozenRemainder(0, freezeReason, true);
          return {
            ...stop,
            ok: false,
            status: "NEEDS_HUMAN",
            spaceName,
            handedOff: true,
            frozen: true,
            freezeReason,
            items: results,
          };
        }
      }
    }

    let prevTouchedUpload = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const itemStartedAt = Date.now();
      const preScanned = preScans ? (preScans.get(item.title) ?? null) : null;

      const run = await publishItemOnWarmPage(page, item, {
        helpers,
        base: sessionBase,
        closeOnExit: false,
        skipManagePrecheck: Boolean(payload.skipManagePrecheck),
        preScannedManage: preScanned,
        prevItemTouchedUpload: prevTouchedUpload,
        cdpTimeoutMs: opts.cdpTimeoutMs ?? payload.cdpTimeoutMs ?? 35000,
        cdpPollMs: opts.cdpPollMs ?? payload.cdpPollMs ?? 120,
        manageGraceMs: opts.manageGraceMs ?? payload.manageGraceMs ?? 1800,
        postPublishSettleMs: opts.postPublishSettleMs ?? payload.postPublishSettleMs ?? 3500,
      });

      const res = run.result;
      const freezeCheck = shouldFreezeAccount(res);
      if (freezeCheck.freeze) {
        frozen = true;
        freezeReason = freezeCheck.reason;
        freezeStatus = res.status || "ACCOUNT_FROZEN";
        if (freezeCheck.handedOff) handedOff = true;
      }

      results.push(res);
      appendProgressLine(
        progressFile,
        toProgressEvent(res, {
          spaceName,
          handedOff: Boolean(res.handedOff || freezeCheck.handedOff),
          frozen: freezeCheck.freeze,
          freezeReason: freezeCheck.reason,
        }),
      );

      if (freezeCheck.freeze) {
        emitFrozenRemainder(i + 1, freezeReason, handedOff);
        break;
      }

      // Only mark dirty-upload risk if this item touched the upload page AND did NOT complete a normal submit
      if (run.touchedUpload && (!res.ok || res.dryRun)) {
        prevTouchedUpload = true;
      } else if (res.ok && !res.dryRun) {
        prevTouchedUpload = false;
      }

      // Pacing throttle between items inside one warm session (recommended 60-75s/video cadence)
      if (i + 1 < items.length && minItemCycleMs > 0 && res.ok && !res.dryRun && !res.alreadyExists) {
        const elapsed = payload.paceFromFinish ? 0 : Date.now() - itemStartedAt;
        if (elapsed < minItemCycleMs) {
          const jitter = itemJitterMs > 0 ? Math.floor(Math.random() * (itemJitterMs + 1)) : 0;
          await sleep(minItemCycleMs - elapsed + jitter);
        }
      }
    }

    if (!handedOff && !session.helpers.isHandedOff()) {
      await helpers.finishSpace();
    }

    const allOk = results.length === items.length && results.every((r) => r.ok) && !frozen && !handedOff;
    const summaryStatus = handedOff
      ? freezeStatus || "NEEDS_HUMAN"
      : frozen
        ? freezeStatus || "ACCOUNT_FROZEN"
        : allOk
          ? "BATCH_PUBLISH_OK"
          : "BATCH_PUBLISH_PARTIAL";

    return {
      taskSpaceId: session.task.spaceId,
      spaceName,
      action,
      ok: allOk,
      status: summaryStatus,
      handedOff: Boolean(handedOff || session.helpers.isHandedOff()),
      frozen,
      freezeReason,
      itemCount: items.length,
      successCount: results.filter((r) => r.ok).length,
      failCount: results.filter((r) => !r.ok).length,
      items: results,
    };
  } catch (err) {
    const errMsg = String(err?.stack || err);
    if (session?.helpers && !session.helpers.isHandedOff()) {
      await session.helpers.finishSpace();
    }
    const doneCount = results.length;
    for (let j = doneCount; j < items.length; j += 1) {
      const rem = items[j];
      const row = {
        taskSpaceId: session?.task?.spaceId ?? null,
        spaceName,
        action,
        localId: rem.localId,
        key: rem.key,
        packageName: rem.packageName || null,
        title: rem.title || null,
        ok: false,
        status: "FAILED",
        stage: "batch_publish_exception",
        error: errMsg,
      };
      results.push(row);
      appendProgressLine(progressFile, toProgressEvent(row, { spaceName }));
    }
    return {
      taskSpaceId: session?.task?.spaceId ?? null,
      spaceName,
      action,
      ok: false,
      status: "FAILED",
      stage: "batch_publish_exception",
      error: errMsg,
      handedOff: Boolean(handedOff || session?.helpers?.isHandedOff?.()),
      frozen,
      freezeReason,
      items: results,
    };
  } finally {
    if (session?.helpers && !session.helpers.isHandedOff()) {
      await session.helpers.finishSpace();
    }
  }
}

// ---------------------------------------------------------------------------
// Fail-Closed Batch Verifier (`action: "batch_verify_post"`)
// ---------------------------------------------------------------------------

/** Fail-closed batch verification of publish tasks (`batch_verify_post`). */
export async function runDouyinPublisherBatchVerify(payload, sdk, { recheckDelayMs } = {}) {
  const action = payload.action || "batch_verify_post";
  const items = (payload.items || []).map((it, i) => ({
    key: String(it.key ?? i),
    title: String(it.title || ""),
    packageName: it.packageName || null,
  }));
  const expectedId = String(payload.douyinId || "").trim();
  const expectedUid = String(payload.expectedUid || payload.uid || "").trim();
  const spaceName = payload.spaceName || defaultSpaceName(action, `${items.length}条`, Date.now(), payload.accountName);
  const createSpace =
    typeof sdk?.createTaskSpace === "function" ? sdk.createTaskSpace.bind(sdk) : sdk.taskSpace.bind(sdk);
  const task = await createSpace(spaceName, { profileId: payload.profileId });
  const base = { taskSpaceId: task.spaceId, spaceName, action, itemCount: items.length };
  const delayMs = Number(recheckDelayMs ?? payload.recheckDelayMs ?? BATCH_RECHECK_DELAY_MS);

  const emptyCard = {
    found: false,
    alreadyExists: false,
    publishedAt: null,
    douyinItemIds: [],
    hasCartBadge: false,
    cardLines: [],
  };
  const miss = (row, status, extra = {}) => ({
    ...row,
    ...emptyCard,
    ok: false,
    hasDraft: false,
    draftChecked: false,
    status,
    ...extra,
  });
  const unknownItems = (error) => items.map((it) => miss({ key: it.key, title: it.title }, "VERIFY_UNKNOWN", { error }));

  let page = null;
  let helpers = null;
  try {
    page = task.page("p1");
    helpers = makeSessionHelpers(task, page, base, payload.errorScreenshot);
    await ensureDouyinPermissionsOn(page);
    const { saveShot, finishSpace, handOffHuman, verifyHome } = helpers;

    const hv = await verifyHome(expectedId, (r) => ({ items: unknownItems(r) }), expectedUid);
    if (hv.stop) return hv.stop;

    const titles = items.map((it) => it.title);
    const scans = await scanManageTitlesOn(page, titles, { settleMs: 1500 });
    if ([...scans.values()].some((sc) => sc.needAuth)) {
      return await handOffHuman("内容管理页触发登录或身份验证", "batch_manage_auth", { items: unknownItems("AUTH") });
    }

    const firstScan = scans.get(titles[0]) || { cards: [], postCount: null };
    const missing = titles.filter((t) => !scans.get(t)?.matched);
    if (missing.length) {
      await page.waitForTimeout(delayMs);
      const again = await scanManageTitlesOn(page, missing, { settleMs: 1500 });
      if ([...again.values()].some((sc) => sc.needAuth)) {
        return await handOffHuman("内容管理页复查时触发登录或身份验证", "batch_manage_auth_retry", {
          items: unknownItems("AUTH"),
        });
      }
      for (const t of missing) scans.set(t, again.get(t));
    }

    const draftTitles = payload.checkDraftsIfMissing
      ? titles.filter((t) => !scans.get(t)?.matched && manageVerdict(scans.get(t)) === "NOT_FOUND")
      : [];
    let drafts = new Map();
    if (draftTitles.length) {
      drafts = await checkDraftsWithUploadFallbackTitlesOn(page, draftTitles);
      if ([...drafts.values()].some((d) => d.needAuth)) {
        return await handOffHuman("草稿箱触发登录或身份验证", "batch_draft_auth", { items: unknownItems("AUTH") });
      }
    }

    await saveShot(payload.verifyScreenshot);
    await finishSpace();

    const out = items.map((it) => {
      const scan = scans.get(it.title);
      const row = { key: it.key, title: it.title, packageName: it.packageName };
      if (scan?.matched) {
        const card = cardFields(scan.matched, it.title);
        return {
          ...row,
          ...card,
          ok: OK_CARD_STATUSES.includes(card.status),
          found: true,
          alreadyExists: true,
          hasDraft: false,
          draftChecked: false,
        };
      }
      if (manageVerdict(scan) !== "NOT_FOUND") {
        return miss(row, "VERIFY_UNKNOWN", {
          error: `内容管理未就绪 (listLoaded=${scan?.listLoaded} searchLoaded=${scan?.searchLoaded})`,
        });
      }
      if (!payload.checkDraftsIfMissing) return miss(row, "NOT_FOUND");
      const d = drafts.get(it.title);
      return d?.checked
        ? miss(row, "NOT_FOUND", { hasDraft: Boolean(d.hasDraft), draftChecked: true })
        : miss(row, "VERIFY_UNKNOWN", { error: d?.error || "草稿箱未核对" });
    });

    return {
      ...base,
      ok: true,
      status: "BATCH_OK",
      postCount: firstScan.postCount ?? null,
      ...cardCountsFrom(firstScan.cards),
      accountLines: hv.home.homeCheck.lines,
      verifyScreenshot: payload.verifyScreenshot || null,
      items: out,
    };
  } catch (err) {
    if (helpers) {
      return await helpers.failClean(err?.stack || err, "batch_exception", { items: unknownItems(String(err)) });
    }
    await task.finish({ keep: [] }).catch(() => {});
    return {
      ...base,
      ok: false,
      status: "FAILED",
      stage: "batch_exception",
      error: String(err?.stack || err),
      screenshot: null,
      items: unknownItems(String(err)),
    };
  } finally {
    if (helpers) await helpers.finishSpace();
  }
}

// ---------------------------------------------------------------------------
// Primary Entry Point (`publish` / `batch_publish` / `batch_verify_post`)
// ---------------------------------------------------------------------------

/** EGO publisher (`publish` / `batch_publish`) or batch verifier (`batch_verify_post`). */
export async function runDouyinPublisher(payload, sdk) {
  payload = cartAccountOptions(payload, process.argv.slice(2));
  const identityUid = String(payload.expectedUid || payload.uid || "").trim();
  if (!payload.profileId || (!payload.douyinId && !identityUid)) {
    return { ok: false, status: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED" };
  }

  const action = payload.action || "publish";
  if (action === "batch_verify_post") return await runDouyinPublisherBatchVerify(payload, sdk);
  if (action === "batch_publish") return await runDouyinPublisherBatchPublish(payload, sdk);
  if (action !== "publish") return { ok: false, status: "UNSUPPORTED_ACTION", action };

  const spaceName = payload.spaceName || defaultSpaceName(action, payload.packageName, Date.now(), payload.accountName);
  let session = null;
  try {
    session = await openDouyinCreatorSession(sdk, {
      spaceName,
      profileId: payload.profileId,
      douyinId: payload.douyinId,
      uid: identityUid,
      base: { action, packageName: payload.packageName || null, title: payload.title || null },
      errorScreenshot: payload.errorScreenshot || null,
    });
    if (!session.ok) return session.stop;

    const run = await publishItemOnWarmPage(session.page, payload, {
      helpers: session.helpers,
      base: session.sessionBase,
      closeOnExit: true,
      skipManagePrecheck: Boolean(payload.skipManagePrecheck),
      cdpTimeoutMs: payload.cdpTimeoutMs ?? 35000,
      cdpPollMs: payload.cdpPollMs ?? 120,
      manageGraceMs: payload.manageGraceMs ?? 1800,
    });
    return run.result;
  } catch (err) {
    if (session?.helpers) return await session.helpers.failClean(err?.stack || err, "exception");
    return {
      spaceName,
      action,
      ok: false,
      status: "FAILED",
      stage: "exception",
      error: String(err?.stack || err),
      screenshot: null,
    };
  } finally {
    if (session?.helpers && !session.helpers.isHandedOff()) {
      await session.helpers.finishSpace();
    }
  }
}
