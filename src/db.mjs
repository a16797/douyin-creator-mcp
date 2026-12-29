/**
 * SQLite WAL persistence layer for douyin-creator-mcp.
 * Stores accounts, posts, comments (with ip_label stripped), publish tasks,
 * account queue freeze state, batch tasks/records, and sync state.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_CONFIG,
  findSubmitSentinel,
  formatIsoInTimezone,
  getDayBounds,
  getDbPath,
  parseTimestampMs,
  safeJson,
} from "./config.mjs";

const STATUS_TO_CODE = Object.freeze({
  待发布: "0",
  waiting: "0",
  发布中: "1",
  正在发布: "1",
  上传中: "1",
  publishing: "1",
  发布成功: "2",
  success: "2",
  已暂停: "3",
  paused: "3",
  发布失败: "4",
  failed: "4",
  已取消: "5",
  canceled: "5",
});

const CODE_TO_STATUS = Object.freeze({
  "0": "待发布",
  "1": "发布中",
  "2": "发布成功",
  "3": "已暂停",
  "4": "发布失败",
  "5": "已取消",
});

// Orphaned tasks left in "publishing" across a process restart must never be auto-duplicated
// until a human verifies whether the video actually landed and cancels the old task.
const ORPHAN_REASON = "DAEMON_RESTART_ORPHAN_DO_NOT_DUP";
const SUBMIT_UNKNOWN = "EGO_SUBMIT_STATE_UNKNOWN";

const PUBLISHING_CONDITION_SQL = "(status_code = '1' OR status IN ('发布中', '正在发布', '上传中', 'publishing'))";

const DEDUP_CONDITION_SQL = `(
  status_code IN ('0', '1', '2')
  OR status IN ('待发布', '发布中', '正在发布', '上传中', 'waiting', 'publishing', '发布成功', 'success')
  OR (
    status_code = '4'
    AND (
      error_category = '${SUBMIT_UNKNOWN}'
      OR instr(fail_reason, '${SUBMIT_UNKNOWN}') > 0
      OR instr(fail_reason, '${ORPHAN_REASON}') > 0
    )
  )
)`;

// Tracks sync runs initiated by this process: runId -> settle failure error ("" while healthy).
const OWN_SYNC_RUNS = new Map();
const SYNC_BEAT_MAX_MS = 2 * 60000;
const SYNC_LEGACY_MAX_MS = 10 * 60000;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function deadSyncReason(row, timezone = DEFAULT_CONFIG.timezone) {
  const runId = String(row.sync_run_id || "");
  if (runId && OWN_SYNC_RUNS.has(runId)) {
    return OWN_SYNC_RUNS.get(runId);
  }
  const pid = Number(row.sync_owner_pid) || 0;
  const beatMs = parseTimestampMs(row.updated_at, timezone);
  const lastDesc = `最后动静 ${row.updated_at || "不明"}`;
  const maxMs = pid > 0 ? SYNC_BEAT_MAX_MS : SYNC_LEGACY_MAX_MS;
  if (pid === process.pid || (pid > 0 && !isPidAlive(pid))) {
    return `SYNC_INTERRUPTED: 上次同步未收尾（${lastDesc}，发起进程 PID ${pid} 已退出）`;
  }
  if (beatMs === null || Date.now() - beatMs > maxMs) {
    return `SYNC_INTERRUPTED: 上次同步未收尾（${lastDesc}，超过 ${maxMs / 60000} 分钟无心跳）`;
  }
  return "";
}

const POST_SORT_COLUMNS = Object.freeze({
  postTime: "post_ts",
  post_time: "post_ts",
  postTs: "post_ts",
  post_ts: "post_ts",
  createTime: "post_ts",
  view: "view_count",
  view_count: "view_count",
  like: "like_count",
  like_count: "like_count",
  comment: "comment_count",
  comment_count: "comment_count",
  forward: "forward_count",
  forward_count: "forward_count",
  favorite: "favorite_count",
  favorite_count: "favorite_count",
  fansAdd: "fans_add",
  fans_add: "fans_add",
  fullView: "full_view",
  full_view: "full_view",
  view2s: "view_2s",
  view_2s: "view_2s",
  view5s: "view_5s",
  view_5s: "view_5s",
  viewTime: "view_time",
  view_time: "view_time",
});

// [dbColumn, camelKey, type(s|i|f|b), defaultValue, extraInputKeys?]
const POST_METRIC_FIELDS = [
  ["status_text", "statusText", "s", "已发布"],
  ["visible", "visible", "s", "1"],
  ["view_count", "view", "i", 0],
  ["like_count", "like", "i", 0],
  ["comment_count", "comment", "i", 0],
  ["forward_count", "forward", "i", 0, ["share", "share_count"]],
  ["favorite_count", "favorite", "i", 0],
  ["fans_add", "fansAdd", "i", 0],
  ["full_view", "fullView", "f", null],
  ["view_2s", "view2s", "f", null],
  ["view_5s", "view5s", "f", null],
  ["view_time", "viewTime", "f", null],
  ["avg_view_proportion", "avgViewProportion", "f", null],
  ["in_reviewing", "inReviewing", "b", 0],
  ["is_delete", "isDelete", "b", 0],
  ["is_private", "isPrivate", "b", 0],
  ["private_status", "privateStatus", "i", 0],
  ["punish", "punish", "b", 0],
  ["punish_reason", "punishReason", "s", ""],
];

const ACCOUNT_STAT_FIELDS = [
  ["follower_count", "followerCount"],
  ["following_count", "followingCount"],
  ["total_favorited", "totalFavorited"],
  ["aweme_count", "awemeCount"],
];

const ACCOUNT_COLUMNS = [
  "uid",
  "account_key",
  "display_name",
  "douyin_id",
  "ego_profile",
  "ego_profile_name",
  "cart_daily_max",
  "nickname",
  ...ACCOUNT_STAT_FIELDS.map(([col]) => col),
  "login_status",
  "last_checked_at",
  "raw_json",
];

const POST_COLUMNS = [
  "uid",
  "post_id",
  "title",
  "desc_text",
  "post_time",
  "post_ts",
  "duration_ms",
  "status_code_str",
  "has_goods",
  "with_goods",
  "with_fusion_goods",
  "anchor_name",
  "synced_at",
  "raw_json",
  ...POST_METRIC_FIELDS.map(([col]) => col),
];

// Exclude large raw_json payloads from list queries to keep event-loop latency low.
const POST_LIST_COLUMNS = POST_COLUMNS.filter((col) => col !== "raw_json").join(", ");

const PUBLISH_COLUMNS = [
  "local_id",
  "uid",
  "account_key",
  "batch_source",
  "batch_name",
  "video_path",
  "title",
  "desc_text",
  "tags_json",
  "cover_path",
  "cover2_path",
  "schedule_type",
  "schedule_time",
  "platform_options_json",
  "meta_json",
  "status",
  "status_code",
  "retry_count",
  "max_retries",
  "next_retry_at",
  "post_id",
  "anchor_verified",
  "fail_reason",
  "error_category",
  "handoff_space_name",
  "created_at",
  "updated_at",
  "post_end_time",
  "raw_result_json",
];

const COMMENT_COLUMNS = [
  "uid",
  "comment_id",
  "post_id",
  "text",
  "author_uid",
  "author_nickname",
  "is_author",
  "create_time",
  "create_ts",
  "digg_count",
  "user_digged",
  "is_author_digged",
  "reply_count",
  "replied_by_author",
  "is_top",
  "parent_id",
  "is_delete",
  "synced_at",
  "raw_json",
];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  uid TEXT PRIMARY KEY,
  account_key TEXT DEFAULT '',
  display_name TEXT DEFAULT '',
  douyin_id TEXT DEFAULT '',
  ego_profile TEXT DEFAULT '',
  ego_profile_name TEXT DEFAULT '',
  cart_daily_max INTEGER DEFAULT 10,
  nickname TEXT DEFAULT '',
  follower_count INTEGER DEFAULT 0,
  following_count INTEGER DEFAULT 0,
  total_favorited INTEGER DEFAULT 0,
  aweme_count INTEGER DEFAULT 0,
  login_status TEXT DEFAULT '登录有效',
  last_checked_at TEXT DEFAULT '',
  raw_json TEXT DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS posts (
  uid TEXT NOT NULL,
  post_id TEXT NOT NULL,
  title TEXT DEFAULT '',
  desc_text TEXT DEFAULT '',
  post_time TEXT DEFAULT '',
  post_ts INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0,
  status_text TEXT DEFAULT '已发布',
  visible TEXT DEFAULT '1',
  status_code_str TEXT DEFAULT '102',
  view_count INTEGER DEFAULT 0,
  like_count INTEGER DEFAULT 0,
  comment_count INTEGER DEFAULT 0,
  forward_count INTEGER DEFAULT 0,
  favorite_count INTEGER DEFAULT 0,
  fans_add INTEGER DEFAULT 0,
  full_view REAL,
  view_2s REAL,
  view_5s REAL,
  view_time REAL,
  avg_view_proportion REAL,
  has_goods INTEGER DEFAULT 0,
  with_goods INTEGER,
  with_fusion_goods INTEGER DEFAULT 0,
  in_reviewing INTEGER DEFAULT 0,
  is_delete INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0,
  private_status INTEGER DEFAULT 0,
  punish INTEGER DEFAULT 0,
  punish_reason TEXT DEFAULT '',
  anchor_name TEXT DEFAULT '',
  synced_at TEXT DEFAULT '',
  raw_json TEXT DEFAULT '{}',
  PRIMARY KEY (uid, post_id)
);
CREATE INDEX IF NOT EXISTS idx_posts_uid_ts ON posts(uid, post_ts DESC);
CREATE INDEX IF NOT EXISTS idx_posts_punish ON posts(uid, punish, is_delete);

CREATE TABLE IF NOT EXISTS publish_tasks (
  local_id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  account_key TEXT DEFAULT '',
  batch_source TEXT DEFAULT '',
  batch_name TEXT DEFAULT '',
  video_path TEXT DEFAULT '',
  title TEXT DEFAULT '',
  desc_text TEXT DEFAULT '',
  tags_json TEXT DEFAULT '[]',
  cover_path TEXT DEFAULT '',
  cover2_path TEXT DEFAULT '',
  schedule_type TEXT DEFAULT 'now',
  schedule_time TEXT DEFAULT '',
  platform_options_json TEXT DEFAULT '{}',
  meta_json TEXT DEFAULT '{}',
  status TEXT DEFAULT '待发布',
  status_code TEXT DEFAULT '0',
  retry_count INTEGER DEFAULT 0,
  max_retries INTEGER DEFAULT 2,
  next_retry_at TEXT DEFAULT '',
  post_id TEXT DEFAULT '',
  anchor_verified INTEGER,
  fail_reason TEXT DEFAULT '',
  error_category TEXT DEFAULT '',
  handoff_space_name TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  post_end_time TEXT DEFAULT '',
  raw_result_json TEXT DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_publish_uid_status ON publish_tasks(uid, status_code, created_at);
CREATE INDEX IF NOT EXISTS idx_publish_uid_batch ON publish_tasks(uid, batch_name);

CREATE TABLE IF NOT EXISTS account_queue_state (
  uid TEXT PRIMARY KEY,
  frozen INTEGER DEFAULT 0,
  freeze_reason TEXT DEFAULT '',
  handoff_space_name TEXT DEFAULT '',
  frozen_at TEXT DEFAULT '',
  updated_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS batch_tasks (
  task_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT DEFAULT 'update_visible',
  uid TEXT DEFAULT '',
  name TEXT DEFAULT '',
  status TEXT DEFAULT '执行中',
  status_code INTEGER DEFAULT 1,
  total_count INTEGER DEFAULT 0,
  success_count INTEGER DEFAULT 0,
  fail_count INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  detail_json TEXT DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS batch_task_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  post_id TEXT DEFAULT '',
  result TEXT DEFAULT '',
  status_code INTEGER DEFAULT 0,
  error_msg TEXT DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_btr_task_uid ON batch_task_records(task_id, uid);

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  looping INTEGER DEFAULT 0,
  looping_text TEXT DEFAULT '空闲',
  last_success_at TEXT DEFAULT '',
  uids_json TEXT DEFAULT '[]',
  last_error TEXT DEFAULT '',
  updated_at TEXT DEFAULT '',
  sync_run_id TEXT DEFAULT '',
  sync_owner_pid INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS comments (
  uid TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  text TEXT DEFAULT '',
  author_uid TEXT DEFAULT '',
  author_nickname TEXT DEFAULT '',
  is_author INTEGER DEFAULT 0,
  create_time TEXT DEFAULT '',
  create_ts INTEGER DEFAULT 0,
  digg_count INTEGER DEFAULT 0,
  user_digged INTEGER DEFAULT 0,
  is_author_digged INTEGER DEFAULT 0,
  reply_count INTEGER DEFAULT 0,
  replied_by_author INTEGER DEFAULT 0,
  is_top INTEGER DEFAULT 0,
  parent_id TEXT DEFAULT '0',
  is_delete INTEGER DEFAULT 0,
  synced_at TEXT DEFAULT '',
  raw_json TEXT DEFAULT '{}',
  PRIMARY KEY (uid, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_comments_uid_ts ON comments(uid, create_ts DESC);
CREATE INDEX IF NOT EXISTS idx_comments_uid_post ON comments(uid, post_id, create_ts DESC);
`;

// ---------------------------------------------------------------------------
// Scalar conversion & SQL builders
// ---------------------------------------------------------------------------

function toInt(value, fallback = 0) {
  if (value == null || value === "") {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function toFloat(value) {
  if (value == null || value === "") {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toBoolInt(value, fallback = 0) {
  if (value == null) {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "number") {
    return value !== 0 ? 1 : 0;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes"].includes(normalized)) {
    return 1;
  }
  if (["false", "0", "no", ""].includes(normalized)) {
    return 0;
  }
  return fallback;
}

function pick(obj, keys, fallback) {
  for (const key of keys) {
    if (obj[key] != null) {
      return obj[key];
    }
  }
  return fallback;
}

function pickDefined(obj, keys, fallback) {
  for (const key of keys) {
    if (obj[key] !== undefined) {
      return obj[key];
    }
  }
  return fallback;
}

function pickNonEmptyString(obj, keys, existingValue) {
  for (const key of keys) {
    if (obj[key] != null && String(obj[key]).trim() !== "") {
      return String(obj[key]);
    }
  }
  return existingValue ? String(existingValue) : "";
}

function toJsonString(value, fallback = "{}") {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value ?? JSON.parse(fallback));
}

function resolveOptionalFlag(camelVal, snakeVal, fallback) {
  if (typeof camelVal === "boolean") {
    return camelVal ? 1 : 0;
  }
  if (typeof snakeVal === "boolean") {
    return snakeVal ? 1 : 0;
  }
  if (snakeVal === 0 || snakeVal === 1) {
    return snakeVal;
  }
  return fallback;
}

function clampPage(page, pageSize, defaultSize = 50) {
  const limit = Math.max(1, Math.min(500, toInt(pageSize, defaultSize)));
  const safePage = Math.max(1, toInt(page, 1));
  return { limit, offset: (safePage - 1) * limit };
}

function buildUpsertSql(table, columns, primaryKeys) {
  const pkSet = new Set(primaryKeys);
  const placeholders = columns.map(() => "?").join(", ");
  const updates = columns
    .filter((col) => !pkSet.has(col))
    .map((col) => `${col} = excluded.${col}`)
    .join(", ");
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT(${primaryKeys.join(", ")}) DO UPDATE SET ${updates}`;
}

function buildInsertSql(table, columns) {
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
}

function buildUpdateSql(table, columns, whereCol) {
  const sets = columns.map((col) => `${col} = ?`).join(", ");
  return `UPDATE ${table} SET ${sets} WHERE ${whereCol} = ?`;
}

function normalizePublishStatus(statusRaw, codeRaw, fallbackStatus = "待发布", fallbackCode = "0") {
  const status = statusRaw != null ? String(statusRaw).trim() : "";
  const code = codeRaw != null ? String(codeRaw).trim() : "";
  if (status && code) {
    return { status, statusCode: code };
  }
  if (status) {
    return { status, statusCode: STATUS_TO_CODE[status] ?? fallbackCode };
  }
  if (code) {
    return { status: CODE_TO_STATUS[code] ?? fallbackStatus, statusCode: code };
  }
  return { status: fallbackStatus, statusCode: fallbackCode };
}

function resolveTimestampAndIso(tsRaw, isoRaw, existingTs, existingIso, timeZone) {
  let ts = 0;
  let iso = String(isoRaw || "").trim();

  if (tsRaw !== "" && tsRaw != null) {
    const num = Number(tsRaw);
    if (Number.isFinite(num) && num > 0) {
      ts = Math.abs(num) >= 1e12 ? Math.trunc(num / 1000) : Math.trunc(num);
    }
  }

  if (iso) {
    const parsedMs = parseTimestampMs(iso, timeZone);
    if (parsedMs !== null) {
      iso = formatIsoInTimezone(parsedMs, timeZone);
      if (ts <= 0) {
        ts = Math.trunc(parsedMs / 1000);
      }
    }
  }

  if (ts <= 0 && toInt(existingTs) > 0) {
    ts = toInt(existingTs);
  }
  if (!iso && String(existingIso || "").trim()) {
    iso = String(existingIso).trim();
  }
  if (!iso && ts > 0) {
    iso = formatIsoInTimezone(ts, timeZone);
  }
  return [ts, iso];
}

function readMetricColumn(row, col, type, defaultVal) {
  if (type === "i") {
    return toInt(row[col], defaultVal);
  }
  if (type === "f") {
    return toFloat(row[col]);
  }
  if (type === "b") {
    return Boolean(row[col]);
  }
  return String(row[col] || defaultVal);
}

function writeMetricColumn(item, existingRow, fieldDef) {
  const [col, key, type, defaultVal, extraKeys = []] = fieldDef;
  const val = pick(item, [key, col, ...extraKeys], existingRow?.[col] ?? defaultVal);
  if (type === "i") {
    return toInt(val, defaultVal);
  }
  if (type === "f") {
    return toFloat(val);
  }
  if (type === "b") {
    return toBoolInt(val, defaultVal);
  }
  return String(val ?? defaultVal);
}

/**
 * Recursively strips `ip_label` / `ipLabel` from comment raw payloads so location metadata
 * is never persisted to SQLite.
 */
function stripIpFields(value) {
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stripIpFields);
  }
  const cleaned = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "ip_label" || key === "ipLabel") {
      continue;
    }
    cleaned[key] = entry && typeof entry === "object" ? stripIpFields(entry) : entry;
  }
  return cleaned;
}

function deriveCartSlotKey(row) {
  const videoPath = String(row.video_path || "").trim();
  if (videoPath) {
    const normalized = videoPath.replace(/\\/g, "/");
    return `video:${normalized.toLowerCase()}`;
  }
  const batchBase = String(row.batch_source || row.batch_name || "")
    .trim()
    .replace(/_\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/, "");
  return batchBase ? `batch:${batchBase}` : `task:${row.local_id}`;
}

function isCartTaskRow(row) {
  const platformOptions = safeJson(row.platform_options_json, {});
  const meta = safeJson(row.meta_json, {});
  return Boolean(
    (platformOptions?.CAT_linkType === "shop" && platformOptions?.CAT_shop) ||
      meta?.productId ||
      meta?.productUrl ||
      meta?.shortTitle
  );
}

// ---------------------------------------------------------------------------
// Row formatters
// ---------------------------------------------------------------------------

function formatAccount(row, defaultCartDailyMax = DEFAULT_CONFIG.publish.cartDailyMaxDefault) {
  const stats = {};
  for (const [col, key] of ACCOUNT_STAT_FIELDS) {
    stats[key] = toInt(row[col]);
  }
  return {
    uid: String(row.uid),
    accountKey: String(row.account_key || ""),
    platform: "Douyin",
    displayName: String(row.display_name || row.nickname || ""),
    nickname: String(row.nickname || row.display_name || ""),
    loginStatus: String(row.login_status || "登录有效"),
    douyinId: String(row.douyin_id || ""),
    egoProfile: String(row.ego_profile || ""),
    egoProfileName: String(row.ego_profile_name || ""),
    cartDailyMax: toInt(row.cart_daily_max, defaultCartDailyMax),
    lastCheckedAt: String(row.last_checked_at || ""),
    ...stats,
  };
}

function formatPost(row) {
  const statusCode = String(row.status_code_str || "").trim();
  const hasGoods = Boolean(row.has_goods);
  const withFusionGoods = Boolean(row.with_fusion_goods);

  const formatted = {
    uid: String(row.uid),
    postId: String(row.post_id),
    postTime: String(row.post_time || ""),
    postTs: toInt(row.post_ts),
    durationMs: toInt(row.duration_ms),
    title: String(row.title || ""),
    desc: String(row.desc_text || ""),
    status: !statusCode || statusCode === "140" ? "102" : statusCode,
    hasGoods,
    withGoods: row.with_goods == null ? hasGoods && !withFusionGoods : Boolean(row.with_goods),
    withFusionGoods,
    anchorName: String(row.anchor_name || ""),
    syncedAt: String(row.synced_at || ""),
  };

  for (const [col, key, type, defaultVal] of POST_METRIC_FIELDS) {
    formatted[key] = readMetricColumn(row, col, type, defaultVal);
  }
  return formatted;
}

function failedSentinelPresent(rawResult) {
  if (rawResult?.sentinelPresent !== false) {
    return rawResult?.sentinelPresent === true ? true : null;
  }
  try {
    return findSubmitSentinel(null, "", [rawResult.submittingSentinelPath]) ? true : false;
  } catch {
    return null;
  }
}

function formatPublishTask(row) {
  const platformOptions = safeJson(row.platform_options_json, {});
  const meta = safeJson(row.meta_json, {});
  const tags = safeJson(row.tags_json, []);
  const rawResult = safeJson(row.raw_result_json, {});

  const formData = { ...(platformOptions && typeof platformOptions === "object" ? platformOptions : {}) };
  if (row.title && !formData.item_title) {
    formData.item_title = row.title;
  }
  if (row.desc_text != null && formData.text === undefined) {
    formData.text = row.desc_text;
  }
  if (formData?.CAT_shop?.promotions?.[0]?.shortTitle && !formData.CAT_shortTitle) {
    formData.CAT_shortTitle = formData.CAT_shop.promotions[0].shortTitle;
  }

  const anchorVerified =
    row.anchor_verified == null ? (rawResult?.anchorVerified ?? null) : Boolean(row.anchor_verified);
  const isFailed = String(row.status_code) === "4" || row.status === "发布失败";
  const batchSource = String(row.batch_source || row.batch_name || "");
  const batchName = String(row.batch_name || row.batch_source || "");
  const retryTimes = toInt(row.retry_count);
  const sentinelPresent = isFailed ? failedSentinelPresent(rawResult) : null;

  const shared = {
    uid: String(row.uid),
    postId: String(row.post_id || ""),
    batchSource,
    batchName,
    videoPath: String(row.video_path || ""),
    postEndTime: String(row.post_end_time || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
    updateTime: String(row.updated_at || ""),
    retryTimes,
    anchorVerified,
    handoffSpaceName: String(row.handoff_space_name || ""),
  };

  return {
    localId: String(row.local_id),
    ...shared,
    accountKey: String(row.account_key || ""),
    status: String(row.status),
    statusCode: String(row.status_code),
    title: String(row.title || ""),
    desc: String(row.desc_text || ""),
    tags: Array.isArray(tags) ? tags : [],
    cover: String(row.cover_path || ""),
    cover2: String(row.cover2_path || ""),
    scheduleType: String(row.schedule_type || "now"),
    scheduleTime: String(row.schedule_time || ""),
    failReason: String(row.fail_reason || ""),
    errorCategory: String(row.error_category || ""),
    retryCount: retryTimes,
    maxRetries: toInt(row.max_retries, 2),
    nextRetryAt: String(row.next_retry_at || ""),
    sentinelPresent,
    platformOptions,
    meta,
    dyHubMeta: meta,
    _source: {
      ...shared,
      formData,
      failTime: isFailed ? String(rawResult?.failTime || row.updated_at || "") : "",
      errorMessage: String(row.fail_reason || ""),
      shopDraftId: String(rawResult?.shopDraftId ?? rawResult?.shop_draft_id ?? ""),
      sentinelPresent,
    },
  };
}

function formatQueueState(row) {
  return {
    uid: String(row.uid),
    frozen: Boolean(row.frozen),
    freezeReason: String(row.freeze_reason || ""),
    handoffSpaceName: String(row.handoff_space_name || ""),
    frozenAt: String(row.frozen_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

function formatBatchRecord(row) {
  return {
    id: Number(row.id),
    taskId: Number(row.task_id),
    uid: String(row.uid),
    postId: String(row.post_id || ""),
    result: String(row.result || ""),
    statusCode: Number(row.status_code ?? 0),
    error: String(row.error_msg || ""),
    errorMsg: String(row.error_msg || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

function formatComment(row) {
  const base = {
    uid: String(row.uid),
    commentId: String(row.comment_id),
    postId: String(row.post_id),
    content: String(row.text || ""),
    text: String(row.text || ""),
    authorUid: String(row.author_uid || ""),
    authorName: String(row.author_nickname || ""),
    authorNickname: String(row.author_nickname || ""),
    isAuthor: Boolean(row.is_author),
    createTime: String(row.create_time || ""),
    createTs: toInt(row.create_ts),
    diggCount: toInt(row.digg_count),
    likeCount: toInt(row.digg_count),
    userDigged: Boolean(row.user_digged),
    isAuthorDigged: Boolean(row.is_author_digged),
    replyCount: toInt(row.reply_count),
    replied: Boolean(row.replied_by_author),
    repliedByAuthor: Boolean(row.replied_by_author),
    isTop: Boolean(row.is_top),
    parentId: String(row.parent_id || "0"),
    isDelete: Boolean(row.is_delete),
    syncedAt: String(row.synced_at || ""),
  };
  if (row.post_title != null) {
    base.postTitle = String(row.post_title || "");
  }
  return base;
}

// ---------------------------------------------------------------------------
// DouyinHubDb class
// ---------------------------------------------------------------------------

export class DouyinHubDb {
  constructor(
    dbPath,
    sqliteDb,
    {
      timezone = DEFAULT_CONFIG.timezone,
      cartDailyMaxDefault = DEFAULT_CONFIG.publish.cartDailyMaxDefault,
    } = {}
  ) {
    this.dbPath = dbPath;
    this.sqlite = sqliteDb;
    this.timezone = String(timezone || DEFAULT_CONFIG.timezone);
    this.cartDailyMaxDefault = Math.max(1, toInt(cartDailyMaxDefault, DEFAULT_CONFIG.publish.cartDailyMaxDefault));
  }

  close() {
    if (this.sqlite) {
      this.sqlite.close();
      this.sqlite = null;
    }
  }

  _nowIso(date = new Date()) {
    return formatIsoInTimezone(date, this.timezone);
  }

  _get(sql, ...params) {
    return this.sqlite.prepare(sql).get(...params);
  }

  _all(sql, ...params) {
    return this.sqlite.prepare(sql).all(...params);
  }

  _run(sql, ...params) {
    return this.sqlite.prepare(sql).run(...params);
  }

  _inTransaction(fn) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.sqlite.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.sqlite.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when connection already aborted.
      }
      throw err;
    }
  }

  _queryPage(table, whereClauses, params, orderBy, page, pageSize, defaultSize, mapRow, includeTotal = true, columns = "*") {
    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const { limit, offset } = clampPage(page, pageSize, defaultSize);
    const list = this._all(
      `SELECT ${columns} FROM ${table} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    ).map(mapRow);

    if (!includeTotal) {
      return { list };
    }
    const countRow = this._get(`SELECT COUNT(*) AS cnt FROM ${table} ${whereSql}`, ...params);
    return { list, total: toInt(countRow?.cnt) };
  }

  // -------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------

  upsertAccount(account) {
    if (!account || typeof account !== "object") {
      throw new Error("upsertAccount requires an account object");
    }
    const uid = String(account.uid || "").trim();
    if (!uid) {
      throw new Error("upsertAccount requires uid");
    }

    const existing = this._get("SELECT * FROM accounts WHERE uid = ?", uid);
    const displayName = String(
      pick(account, ["displayName", "display_name"], existing?.display_name || account.nickname || "")
    );
    const rawInput = pickDefined(account, ["rawJson", "raw_json", "raw"], undefined);
    const cartDailyMax = Math.max(
      1,
      toInt(
        pick(account, ["cartDailyMax", "cart_daily_max"], existing?.cart_daily_max ?? this.cartDailyMaxDefault),
        this.cartDailyMaxDefault
      )
    );

    this._run(
      buildUpsertSql("accounts", ACCOUNT_COLUMNS, ["uid"]),
      uid,
      String(pick(account, ["accountKey", "account_key"], existing?.account_key || "")),
      displayName,
      String(pick(account, ["douyinId", "douyin_id"], existing?.douyin_id || "")),
      String(pick(account, ["egoProfile", "ego_profile"], existing?.ego_profile || "")),
      String(pick(account, ["egoProfileName", "ego_profile_name"], existing?.ego_profile_name || "")),
      cartDailyMax,
      String(pick(account, ["nickname"], existing?.nickname || displayName || "")),
      ...ACCOUNT_STAT_FIELDS.map(([col, key]) => toInt(pick(account, [key, col], existing?.[col] ?? 0))),
      String(pick(account, ["loginStatus", "login_status"], existing?.login_status || "登录有效")),
      String(pick(account, ["lastCheckedAt", "last_checked_at"], this._nowIso())),
      rawInput !== undefined ? toJsonString(rawInput) : existing?.raw_json || "{}"
    );

    const saved = this._get("SELECT * FROM accounts WHERE uid = ?", uid);
    return formatAccount(saved, this.cartDailyMaxDefault);
  }

  listAccounts({ pageSize = 100 } = {}) {
    const { limit } = clampPage(1, pageSize, 100);
    const rows = this._all("SELECT * FROM accounts ORDER BY rowid ASC LIMIT ?", limit);
    return {
      list: rows.map((row) => formatAccount(row, this.cartDailyMaxDefault)),
    };
  }

  getAccount(uidOrAlias) {
    const query = String(uidOrAlias ?? "").trim();
    if (!query) {
      return null;
    }

    const byUid = this._get("SELECT * FROM accounts WHERE uid = ?", query);
    if (byUid) {
      return formatAccount(byUid, this.cartDailyMaxDefault);
    }

    const byExactField = this._get(
      `SELECT * FROM accounts
       WHERE account_key = ?
          OR display_name = ?
          OR nickname = ?
          OR douyin_id = ?
          OR ego_profile = ?
          OR ego_profile_name = ?
       ORDER BY rowid ASC
       LIMIT 1`,
      query,
      query,
      query,
      query,
      query,
      query
    );
    if (byExactField) {
      return formatAccount(byExactField, this.cartDailyMaxDefault);
    }

    const lower = query.toLowerCase();
    const byLowerField = this._get(
      `SELECT * FROM accounts
       WHERE lower(account_key) = ?
          OR lower(display_name) = ?
          OR lower(nickname) = ?
          OR lower(douyin_id) = ?
          OR lower(ego_profile) = ?
          OR lower(ego_profile_name) = ?
       ORDER BY rowid ASC
       LIMIT 1`,
      lower,
      lower,
      lower,
      lower,
      lower,
      lower
    );
    return byLowerField ? formatAccount(byLowerField, this.cartDailyMaxDefault) : null;
  }

  deleteAccount(uid) {
    const cleanUid = String(uid ?? "").trim();
    if (!cleanUid) {
      return { ok: false, deleted: false, uid: "", error: "missing_uid" };
    }

    return this._inTransaction(() => {
      const existing = this._get("SELECT * FROM accounts WHERE uid = ?", cleanUid);
      if (!existing) {
        return { ok: false, deleted: false, uid: cleanUid, error: "account_not_found" };
      }
      this._run("DELETE FROM accounts WHERE uid = ?", cleanUid);
      this._run("DELETE FROM account_queue_state WHERE uid = ?", cleanUid);
      return {
        ok: true,
        deleted: true,
        uid: cleanUid,
        account: formatAccount(existing, this.cartDailyMaxDefault),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Posts
  // -------------------------------------------------------------------------

  upsertPosts(uid, normalizedPosts = []) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) {
      throw new Error("upsertPosts requires uid");
    }
    if (!Array.isArray(normalizedPosts)) {
      throw new Error("upsertPosts requires an array");
    }

    const nowIso = this._nowIso();
    const selectStmt = this.sqlite.prepare("SELECT * FROM posts WHERE uid = ? AND post_id = ?");
    const upsertStmt = this.sqlite.prepare(buildUpsertSql("posts", POST_COLUMNS, ["uid", "post_id"]));
    let count = 0;

    this._inTransaction(() => {
      for (const item of normalizedPosts) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const postId = String(pick(item, ["postId", "post_id", "awemeId", "aweme_id"], "")).trim();
        if (!postId) {
          continue;
        }

        const existing = selectStmt.get(cleanUid, postId);
        const [postTs, postTime] = resolveTimestampAndIso(
          pick(item, ["postTs", "post_ts", "createTime", "create_time"], ""),
          pick(item, ["postTime", "post_time"], ""),
          existing?.post_ts,
          existing?.post_time,
          this.timezone
        );

        const rawStatus = String(
          pick(item, ["status", "status_code_str", "statusCodeStr"], existing?.status_code_str || "102") || ""
        ).trim();
        const sanitizedStatus = !rawStatus || rawStatus === "140" ? "102" : rawStatus;

        const inputDuration = toInt(pick(item, ["durationMs", "duration_ms"], 0));
        const durationMs = inputDuration > 0 ? inputDuration : toInt(existing?.duration_ms);

        const withFusionGoods = resolveOptionalFlag(
          item.withFusionGoods,
          item.with_fusion_goods,
          toInt(existing?.with_fusion_goods)
        );

        const existingWithGoods = existing?.with_goods != null ? toInt(existing.with_goods) : null;
        const withGoodsFallback =
          existingWithGoods !== null
            ? existingWithGoods
            : typeof item.hasGoods === "boolean"
              ? item.hasGoods && !withFusionGoods
                ? 1
                : 0
              : null;
        const withGoods = resolveOptionalFlag(item.withGoods, item.with_goods, withGoodsFallback);

        let hasGoods;
        if (typeof item.hasGoods === "boolean") {
          hasGoods = item.hasGoods ? 1 : 0;
        } else if (typeof item.has_goods === "boolean") {
          hasGoods = item.has_goods ? 1 : 0;
        } else if (!existing && (item.has_goods === 0 || item.has_goods === 1)) {
          hasGoods = item.has_goods;
        } else if (existing) {
          hasGoods = toInt(existing.has_goods);
        } else if (withGoods !== null) {
          hasGoods = withGoods || withFusionGoods ? 1 : 0;
        } else {
          hasGoods = 0;
        }

        const rawInput = pickDefined(item, ["rawJson", "raw_json", "raw"], undefined);

        upsertStmt.run(
          cleanUid,
          postId,
          pickNonEmptyString(item, ["title"], existing?.title),
          pickNonEmptyString(item, ["desc", "desc_text"], existing?.desc_text),
          postTime,
          postTs,
          durationMs,
          sanitizedStatus,
          hasGoods,
          withGoods,
          withFusionGoods,
          pickNonEmptyString(item, ["anchorName", "anchor_name"], existing?.anchor_name),
          String(pick(item, ["syncedAt", "synced_at"], nowIso)),
          rawInput !== undefined ? toJsonString(rawInput) : existing?.raw_json || "{}",
          ...POST_METRIC_FIELDS.map((fieldDef) => writeMetricColumn(item, existing, fieldDef))
        );
        count += 1;
      }
    });

    return count;
  }

  listPosts({
    uid,
    page = 1,
    pageSize = 50,
    sortBy = "postTime",
    sortOrder = "desc",
    onlyGoods,
    onlyPunish,
    keyword,
  } = {}) {
    const where = [];
    const params = [];

    if (uid != null && String(uid).trim()) {
      where.push("uid = ?");
      params.push(String(uid).trim());
    }
    if (typeof onlyGoods === "boolean") {
      where.push(`has_goods = ${onlyGoods ? 1 : 0}`);
    }
    if (onlyPunish === true) {
      where.push("punish = 1");
    }
    if (keyword && String(keyword).trim()) {
      const pattern = `%${String(keyword).trim()}%`;
      where.push("(title LIKE ? OR desc_text LIKE ? OR post_id LIKE ?)");
      params.push(pattern, pattern, pattern);
    }

    const direction = String(sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const sortColumn = POST_SORT_COLUMNS[sortBy] || "post_ts";

    return this._queryPage(
      "posts",
      where,
      params,
      `${sortColumn} ${direction}, post_id DESC`,
      page,
      pageSize,
      50,
      formatPost,
      true,
      POST_LIST_COLUMNS
    );
  }

  getPost(uid, postId) {
    if (!uid || !postId) {
      return null;
    }
    const row = this._get(
      "SELECT * FROM posts WHERE uid = ? AND post_id = ?",
      String(uid).trim(),
      String(postId).trim()
    );
    return row ? formatPost(row) : null;
  }

  listPunishFeeds({ uid, onlyUndeleted = true, page = 1, pageSize = 100 } = {}) {
    const where = ["punish = 1"];
    const params = [];
    if (uid && String(uid).trim()) {
      where.push("uid = ?");
      params.push(String(uid).trim());
    }
    if (onlyUndeleted) {
      where.push("is_delete = 0");
    }
    return this._queryPage(
      "posts",
      where,
      params,
      "post_ts DESC, post_id DESC",
      page,
      pageSize,
      100,
      (row) => ({
        ...formatPost(row),
        platform: "Douyin",
        punishState: String(row.punish_reason || "平台违规/限流标记"),
      }),
      true,
      POST_LIST_COLUMNS
    );
  }

  // -------------------------------------------------------------------------
  // Comments (ip_label stripped)
  // -------------------------------------------------------------------------

  upsertComments(uid, items = []) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) {
      throw new Error("upsertComments requires uid");
    }
    if (!Array.isArray(items)) {
      throw new Error("upsertComments requires an array");
    }

    const nowIso = this._nowIso();
    const selectStmt = this.sqlite.prepare("SELECT * FROM comments WHERE uid = ? AND comment_id = ?");
    const upsertStmt = this.sqlite.prepare(buildUpsertSql("comments", COMMENT_COLUMNS, ["uid", "comment_id"]));
    let count = 0;

    this._inTransaction(() => {
      for (const item of items) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const commentId = String(pick(item, ["commentId", "comment_id", "cid"], "")).trim();
        const postId = String(pick(item, ["postId", "post_id", "awemeId", "aweme_id"], "")).trim();
        if (!commentId || !postId) {
          continue;
        }

        const existing = selectStmt.get(cleanUid, commentId);
        const [createTs, createTime] = resolveTimestampAndIso(
          pick(item, ["createTs", "create_ts", "create_time"], ""),
          pick(item, ["createTime", "create_time_str"], ""),
          existing?.create_ts,
          existing?.create_time,
          this.timezone
        );

        const authorUid = pickNonEmptyString(item, ["authorUid", "author_uid"], existing?.author_uid);
        const isAuthor = toBoolInt(
          pickDefined(item, ["isAuthor", "is_author"], authorUid && authorUid === cleanUid ? 1 : (existing?.is_author ?? 0)),
          0
        );
        const repliedInput = pickDefined(item, ["repliedByAuthor", "replied_by_author", "replied"], undefined);
        const repliedByAuthor =
          repliedInput !== undefined ? toBoolInt(repliedInput, 0) : toInt(existing?.replied_by_author, 0);

        const rawInput = pickDefined(item, ["rawJson", "raw_json", "raw"], undefined);
        let rawJsonStr = existing?.raw_json || "{}";
        if (rawInput !== undefined) {
          const parsedRaw = typeof rawInput === "string" ? safeJson(rawInput, null) : rawInput;
          if (parsedRaw && typeof parsedRaw === "object") {
            rawJsonStr = JSON.stringify(stripIpFields(parsedRaw));
          } else {
            rawJsonStr = toJsonString(rawInput);
          }
        }

        upsertStmt.run(
          cleanUid,
          commentId,
          postId,
          pickNonEmptyString(item, ["text", "content"], existing?.text),
          authorUid,
          pickNonEmptyString(item, ["authorNickname", "authorName", "author_nickname"], existing?.author_nickname),
          isAuthor,
          createTime,
          createTs,
          toInt(pick(item, ["diggCount", "likeCount", "digg_count"], existing?.digg_count ?? 0)),
          toBoolInt(pickDefined(item, ["userDigged", "user_digged"], existing?.user_digged ?? 0), 0),
          toBoolInt(pickDefined(item, ["isAuthorDigged", "is_author_digged"], existing?.is_author_digged ?? 0), 0),
          toInt(pick(item, ["replyCount", "reply_count"], existing?.reply_count ?? 0)),
          repliedByAuthor,
          toBoolInt(pickDefined(item, ["isTop", "is_top"], existing?.is_top ?? 0), 0),
          pickNonEmptyString(item, ["parentId", "parent_id"], existing?.parent_id || "0") || "0",
          toBoolInt(pickDefined(item, ["isDelete", "is_delete"], existing?.is_delete ?? 0), 0),
          String(pick(item, ["syncedAt", "synced_at"], nowIso)),
          rawJsonStr
        );
        count += 1;
      }
    });

    return count;
  }

  getComment(uid, commentId) {
    if (!uid || !commentId) {
      return null;
    }
    const row = this._get(
      `SELECT c.*, p.title AS post_title
       FROM comments c
       LEFT JOIN posts p ON p.uid = c.uid AND p.post_id = c.post_id
       WHERE c.uid = ? AND c.comment_id = ?`,
      String(uid).trim(),
      String(commentId).trim()
    );
    return row ? formatComment(row) : null;
  }

  patchComment(uid, commentId, patch = {}) {
    if (!uid || !commentId) {
      return null;
    }
    const cleanUid = String(uid).trim();
    const cleanCommentId = String(commentId).trim();
    const existing = this._get("SELECT * FROM comments WHERE uid = ? AND comment_id = ?", cleanUid, cleanCommentId);
    if (!existing) {
      return null;
    }

    const sets = [];
    const params = [];
    const updatableFields = [
      ["digg_count", ["diggCount", "likeCount", "digg_count"], (v) => Math.max(0, toInt(v))],
      ["user_digged", ["userDigged", "user_digged"], (v) => toBoolInt(v, 0)],
      ["is_author_digged", ["isAuthorDigged", "is_author_digged"], (v) => toBoolInt(v, 0)],
      ["reply_count", ["replyCount", "reply_count"], (v) => Math.max(0, toInt(v))],
      ["replied_by_author", ["repliedByAuthor", "replied_by_author", "replied"], (v) => toBoolInt(v, 0)],
      ["is_top", ["isTop", "is_top"], (v) => toBoolInt(v, 0)],
      ["is_delete", ["isDelete", "is_delete"], (v) => toBoolInt(v, 0)],
    ];

    for (const [col, keys, convert] of updatableFields) {
      const val = pickDefined(patch, keys, undefined);
      if (val !== undefined) {
        sets.push(`${col} = ?`);
        params.push(convert(val));
      }
    }

    if (sets.length > 0) {
      sets.push("synced_at = ?");
      params.push(this._nowIso(), cleanUid, cleanCommentId);
      this._run(`UPDATE comments SET ${sets.join(", ")} WHERE uid = ? AND comment_id = ?`, ...params);
    }

    return this.getComment(cleanUid, cleanCommentId);
  }

  listComments({
    uid,
    uids,
    postId,
    startDate,
    endDate,
    replyState = "all",
    keyword,
    includeAuthor = false,
    includeDeleted = false,
    page = 1,
    pageSize = 20,
  } = {}) {
    const where = [];
    const params = [];

    const uidList = [
      ...new Set(
        [...(Array.isArray(uids) ? uids : []), ...(uid ? [uid] : [])]
          .map((x) => String(x || "").trim())
          .filter(Boolean)
      ),
    ];
    if (uidList.length === 1) {
      where.push("c.uid = ?");
      params.push(uidList[0]);
    } else if (uidList.length > 1) {
      where.push(`c.uid IN (${uidList.map(() => "?").join(", ")})`);
      params.push(...uidList);
    }

    if (postId && String(postId).trim()) {
      where.push("c.post_id = ?");
      params.push(String(postId).trim());
    }
    if (!includeDeleted) {
      where.push("c.is_delete = 0");
    }
    if (!includeAuthor) {
      where.push("c.is_author = 0");
    }

    const normalizedReplyState = String(replyState || "all").trim().toLowerCase();
    if (normalizedReplyState === "unreply") {
      where.push("c.replied_by_author = 0");
    } else if (normalizedReplyState === "replied") {
      where.push("c.replied_by_author = 1");
    }

    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(startDate).trim())) {
      const startBounds = getDayBounds(String(startDate).trim(), this.timezone);
      where.push("c.create_ts >= ?");
      params.push(Math.trunc(startBounds.startMs / 1000));
    }
    if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(String(endDate).trim())) {
      const endBounds = getDayBounds(String(endDate).trim(), this.timezone);
      where.push("c.create_ts < ?");
      params.push(Math.trunc(endBounds.endMs / 1000));
    }

    if (keyword && String(keyword).trim()) {
      const pattern = `%${String(keyword).trim()}%`;
      where.push("(c.text LIKE ? OR c.author_nickname LIKE ?)");
      params.push(pattern, pattern);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const { limit, offset } = clampPage(page, pageSize, 20);
    const rows = this._all(
      `SELECT c.*, p.title AS post_title
       FROM comments c
       LEFT JOIN posts p ON p.uid = c.uid AND p.post_id = c.post_id
       ${whereSql}
       ORDER BY c.is_top DESC, c.create_ts DESC, c.comment_id DESC
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    );
    const totalRow = this._get(`SELECT COUNT(*) AS cnt FROM comments c ${whereSql}`, ...params);
    return {
      list: rows.map(formatComment),
      total: toInt(totalRow?.cnt),
    };
  }

  getCommentSummary({ uids, refDate = new Date(), timeZone = this.timezone } = {}) {
    const bounds = getDayBounds(refDate, timeZone);
    const startSec = Math.trunc(bounds.startMs / 1000);
    const endSec = Math.trunc(bounds.endMs / 1000);

    const uidList = [...new Set((Array.isArray(uids) ? uids : []).map((x) => String(x || "").trim()).filter(Boolean))];
    const where = ["is_delete = 0", "is_author = 0"];
    const params = [];
    if (uidList.length > 0) {
      where.push(`uid IN (${uidList.map(() => "?").join(", ")})`);
      params.push(...uidList);
    }

    const rows = this._all(
      `SELECT
         uid,
         COUNT(*) AS total_cnt,
         SUM(CASE WHEN replied_by_author = 0 THEN 1 ELSE 0 END) AS unreply_cnt,
         SUM(CASE WHEN create_ts >= ? AND create_ts < ? THEN 1 ELSE 0 END) AS today_new,
         SUM(CASE WHEN create_ts >= ? AND create_ts < ? AND replied_by_author = 0 THEN 1 ELSE 0 END) AS today_unreply
       FROM comments
       WHERE ${where.join(" AND ")}
       GROUP BY uid`,
      startSec,
      endSec,
      startSec,
      endSec,
      ...params
    );

    const byAccount = {};
    let totalCount = 0;
    let unrepliedCount = 0;
    let todayNewCount = 0;
    let todayUnrepliedCount = 0;

    for (const row of rows) {
      const entry = {
        totalCount: toInt(row.total_cnt),
        unrepliedCount: toInt(row.unreply_cnt),
        todayNewCount: toInt(row.today_new),
        todayUnrepliedCount: toInt(row.today_unreply),
      };
      byAccount[String(row.uid)] = entry;
      totalCount += entry.totalCount;
      unrepliedCount += entry.unrepliedCount;
      todayNewCount += entry.todayNewCount;
      todayUnrepliedCount += entry.todayUnrepliedCount;
    }

    return {
      dateStr: bounds.dateStr,
      windowStart: bounds.startIso,
      windowEnd: bounds.endIso,
      todayNewCount,
      todayUnrepliedCount,
      totalCount,
      unrepliedCount,
      byAccount,
    };
  }

  // -------------------------------------------------------------------------
  // Publish tasks & queue management
  // -------------------------------------------------------------------------

  createPublishTask(payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("createPublishTask requires a payload object");
    }

    const resolvedAccount = this.getAccount(payload.uid || payload.account || payload.accountKey || payload.account_key);
    const uid = String(payload.uid || resolvedAccount?.uid || "").trim();
    if (!uid) {
      throw new Error("createPublishTask requires uid or a registered account alias");
    }

    const batchName = String(pick(payload, ["batchName", "batch_name", "batchSource", "batch_source"], "")).trim();
    const batchSource = String(pick(payload, ["batchSource", "batch_source"], batchName)).trim();
    const accountKey = String(pick(payload, ["accountKey", "account_key"], resolvedAccount?.accountKey || "")).trim();
    const { status, statusCode } = normalizePublishStatus(payload.status, payload.statusCode ?? payload.status_code);

    return this._inTransaction(() => {
      if (batchName) {
        const pausedClause = statusCode === "3" ? " OR status_code = '3'" : "";
        const existing = this._get(
          `SELECT * FROM publish_tasks
           WHERE uid = ?
             AND (batch_name = ? OR batch_source = ?)
             AND (${DEDUP_CONDITION_SQL}${pausedClause})
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
          uid,
          batchName,
          batchName
        );
        if (existing) {
          return {
            localId: String(existing.local_id),
            task: formatPublishTask(existing),
            deduplicated: true,
          };
        }
      }

      if (statusCode === "0") {
        const queueState = this.getAccountQueueState(uid);
        if (queueState.frozen) {
          throw new Error(
            `ACCOUNT_FROZEN: 账号 ${accountKey || uid} 当前处于冻结状态（${queueState.freezeReason || "原因未记"}），拒绝新建发布任务；请先处理并解冻后再提交`
          );
        }
      }

      const localId =
        String(pick(payload, ["localId", "local_id"], "")).trim() ||
        `pub-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
      const nowIso = this._nowIso(payload.createdAt || new Date());
      const rawAnchor = pickDefined(payload, ["anchorVerified", "anchor_verified"], undefined);
      const metaInput = pickDefined(payload, ["meta", "dyHubMeta", "meta_json", "dy_hub_meta_json"], {});
      const platformOptionsInput = pickDefined(payload, ["platformOptions", "platform_options_json"], {});

      this._run(
        buildInsertSql("publish_tasks", PUBLISH_COLUMNS),
        localId,
        uid,
        accountKey,
        batchSource,
        batchName,
        String(pick(payload, ["videoPath", "video_path"], "")),
        String(payload.title ?? ""),
        String(pick(payload, ["desc", "desc_text"], "")),
        JSON.stringify(Array.isArray(payload.tags) ? payload.tags : safeJson(payload.tags_json, [])),
        String(pick(payload, ["cover", "coverPath", "cover_path"], "")),
        String(pick(payload, ["cover2", "cover2Path", "cover2_path"], "")),
        String(pick(payload, ["scheduleType", "schedule_type"], "now")),
        String(pick(payload, ["scheduleTime", "schedule_time"], "")),
        toJsonString(platformOptionsInput),
        toJsonString(metaInput),
        status,
        statusCode,
        toInt(pick(payload, ["retryCount", "retryTimes", "retry_count"], 0)),
        toInt(pick(payload, ["maxRetries", "max_retries"], 2), 2),
        String(pick(payload, ["nextRetryAt", "next_retry_at"], "")),
        String(pick(payload, ["postId", "post_id"], "")),
        rawAnchor == null ? null : toBoolInt(rawAnchor, 0),
        String(pick(payload, ["failReason", "fail_reason"], "")),
        String(pick(payload, ["errorCategory", "error_category"], "")),
        String(pick(payload, ["handoffSpaceName", "handoff_space_name"], "")),
        nowIso,
        nowIso,
        String(pick(payload, ["postEndTime", "post_end_time"], "")),
        JSON.stringify(payload.rawResult ?? {})
      );

      const created = this._get("SELECT * FROM publish_tasks WHERE local_id = ?", localId);
      return {
        localId,
        task: formatPublishTask(created),
        deduplicated: false,
      };
    });
  }

  listPublishTasks({ uid, status, batchSource, keyword, page = 1, pageSize = 100 } = {}) {
    const where = [];
    const params = [];

    if (uid && String(uid).trim()) {
      where.push("uid = ?");
      params.push(String(uid).trim());
    }
    if (status && String(status).trim()) {
      const st = String(status).trim();
      where.push("(status = ? OR status_code = ?)");
      params.push(st, STATUS_TO_CODE[st] ?? st);
    }
    if (batchSource && String(batchSource).trim()) {
      const bs = String(batchSource).trim();
      where.push("(batch_source = ? OR batch_name = ? OR batch_source LIKE ? OR batch_name LIKE ?)");
      params.push(bs, bs, `%${bs}%`, `%${bs}%`);
    }
    if (keyword && String(keyword).trim()) {
      const kw = `%${String(keyword).trim()}%`;
      where.push("(title LIKE ? OR desc_text LIKE ? OR batch_source LIKE ? OR batch_name LIKE ? OR video_path LIKE ? OR post_id LIKE ?)");
      params.push(kw, kw, kw, kw, kw, kw);
    }

    return this._queryPage(
      "publish_tasks",
      where,
      params,
      "created_at DESC, rowid DESC",
      page,
      pageSize,
      100,
      formatPublishTask,
      false
    );
  }

  _isRetryReady(row, nowMs) {
    const nextRetryAt = String(row?.next_retry_at || "").trim();
    if (!nextRetryAt) {
      return true;
    }
    const targetMs = parseTimestampMs(nextRetryAt, this.timezone);
    return targetMs === null || targetMs <= nowMs;
  }

  /**
   * Lists waiting task UIDs in priority order (fresh tasks before retried tasks, then FIFO).
   * When `readyOnly` is true (default), excludes tasks still in retry cooldown (`next_retry_at > nowMs`).
   */
  listWaitingUids({ readyOnly = true, nowMs = Date.now() } = {}) {
    const rows = this._all(
      `SELECT uid, retry_count, next_retry_at
       FROM publish_tasks
       WHERE status_code = '0'
       ORDER BY CASE WHEN retry_count > 0 THEN 1 ELSE 0 END ASC,
                COALESCE(NULLIF(next_retry_at, ''), created_at) ASC,
                created_at ASC,
                rowid ASC`
    );
    return rows
      .filter((row) => !readyOnly || this._isRetryReady(row, nowMs))
      .map((row) => String(row.uid));
  }

  /**
   * Returns the earliest future retry timestamp (epoch ms) among waiting tasks in cooldown, or null.
   */
  getNextRetryDueMs({ nowMs = Date.now(), excludeUids = [] } = {}) {
    const excludedSet = new Set((Array.isArray(excludeUids) ? excludeUids : []).map((u) => String(u || "").trim()));
    const rows = this._all(
      `SELECT p.uid, p.next_retry_at
       FROM publish_tasks p
       LEFT JOIN account_queue_state q ON q.uid = p.uid
       WHERE p.status_code = '0'
         AND p.next_retry_at != ''
         AND COALESCE(q.frozen, 0) = 0`
    );
    let earliest = null;
    for (const row of rows) {
      if (excludedSet.has(String(row.uid || ""))) {
        continue;
      }
      const ms = parseTimestampMs(row.next_retry_at, this.timezone);
      if (ms !== null && ms > nowMs && (earliest === null || ms < earliest)) {
        earliest = ms;
      }
    }
    return earliest;
  }

  getPublishTask(localId) {
    if (!localId) {
      return null;
    }
    const row = this._get("SELECT * FROM publish_tasks WHERE local_id = ?", String(localId).trim());
    return row ? formatPublishTask(row) : null;
  }

  /**
   * Atomically claims up to `maxPerAccount` ready waiting publish tasks for a single unfrozen account.
   * Respects retry cooldown (`next_retry_at`), `excludeUids` (for multi-slot concurrency),
   * `interleaveAccounts` + `lastUid`, and atomic `sentinelPathOf` persistence.
   */
  claimNextPublishBatch({
    maxPerAccount = 5,
    uid,
    excludeUids = [],
    interleaveAccounts = false,
    lastUid = "",
    sentinelPathOf = null,
    nowMs = Date.now(),
  } = {}) {
    const limit = Math.max(1, Math.min(50, toInt(maxPerAccount, 5)));
    const excludedList = [
      ...new Set((Array.isArray(excludeUids) ? excludeUids : []).map((u) => String(u || "").trim()).filter(Boolean)),
    ];
    const excludedSet = new Set(excludedList);
    const cleanLastUid = String(lastUid || "").trim();

    return this._inTransaction(() => {
      let targetUid = uid ? String(uid).trim() : "";

      if (targetUid) {
        if (excludedSet.has(targetUid)) {
          return null;
        }
        const queueState = this._get("SELECT frozen FROM account_queue_state WHERE uid = ?", targetUid);
        if (Number(queueState?.frozen)) {
          return null;
        }
      } else {
        const readyRows = this._all(
          `SELECT p.uid, p.retry_count, p.next_retry_at
           FROM publish_tasks p
           LEFT JOIN account_queue_state q ON q.uid = p.uid
           WHERE p.status_code = '0'
             AND COALESCE(q.frozen, 0) = 0
           ORDER BY CASE WHEN p.retry_count > 0 THEN 1 ELSE 0 END ASC,
                    COALESCE(NULLIF(p.next_retry_at, ''), p.created_at) ASC,
                    p.created_at ASC,
                    p.rowid ASC`
        ).filter((row) => !excludedSet.has(String(row.uid)) && this._isRetryReady(row, nowMs));

        if (readyRows.length === 0) {
          return null;
        }
        if (interleaveAccounts && cleanLastUid && !excludedSet.has(cleanLastUid)) {
          const other = readyRows.find((row) => String(row.uid) !== cleanLastUid);
          targetUid = String((other || readyRows[0]).uid);
        } else {
          targetUid = String(readyRows[0].uid);
        }
      }

      const candidates = this._all(
        `SELECT *
         FROM publish_tasks
         WHERE uid = ? AND status_code = '0'
         ORDER BY CASE WHEN retry_count > 0 THEN 1 ELSE 0 END ASC,
                  COALESCE(NULLIF(next_retry_at, ''), created_at) ASC,
                  created_at ASC,
                  rowid ASC`,
        targetUid
      )
        .filter((row) => this._isRetryReady(row, nowMs))
        .slice(0, limit);

      if (candidates.length === 0) {
        return null;
      }

      const nowIso = this._nowIso(nowMs);
      const markClaimed = this.sqlite.prepare(
        "UPDATE publish_tasks SET status = '发布中', status_code = '1', next_retry_at = '', updated_at = ? WHERE local_id = ?"
      );
      for (const candidate of candidates) {
        markClaimed.run(nowIso, candidate.local_id);
      }

      const ids = candidates.map((row) => row.local_id);
      const placeholders = ids.map(() => "?").join(", ");
      const claimedRows = this._all(
        `SELECT * FROM publish_tasks WHERE local_id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
        ...ids
      );

      const acctRow = this._get("SELECT * FROM accounts WHERE uid = ?", targetUid);
      const accountKey = acctRow?.account_key || "";
      const displayName = acctRow?.display_name || acctRow?.nickname || "";
      const douyinId = acctRow?.douyin_id || "";
      const egoProfile = acctRow?.ego_profile || "";
      const egoProfileName = acctRow?.ego_profile_name || "";
      const cartDailyMax = toInt(acctRow?.cart_daily_max, this.cartDailyMaxDefault);

      const result = {
        uid: targetUid,
        account: {
          uid: targetUid,
          key: accountKey,
          accountKey,
          display_name: displayName,
          displayName,
          douyin_id: douyinId,
          douyinId,
          ego_profile: egoProfile,
          egoProfile,
          ego_profile_name: egoProfileName,
          egoProfileName,
          cart_daily_max: cartDailyMax,
          cartDailyMax,
        },
        tasks: claimedRows.map(formatPublishTask),
      };

      if (typeof sentinelPathOf === "function") {
        const saveSentinel = this.sqlite.prepare("UPDATE publish_tasks SET raw_result_json = ? WHERE local_id = ?");
        claimedRows.forEach((row, index) => {
          const sentinelPath = path.resolve(sentinelPathOf(result.tasks[index], result));
          const updatedRaw = {
            ...safeJson(row.raw_result_json, {}),
            submittingSentinelPath: sentinelPath,
          };
          saveSentinel.run(JSON.stringify(updatedRaw), row.local_id);
        });
      }

      return result;
    });
  }

  /**
   * Updates a publish task. When `onlyPublishing: true`, writes atomically ONLY if the task
   * is still in "publishing" status (returning `false` if modified externally).
   */
  updatePublishTask(localId, patch = {}, { onlyPublishing = false } = {}) {
    if (!localId) {
      throw new Error("updatePublishTask requires localId");
    }
    const id = String(localId).trim();
    const existing = this._get("SELECT * FROM publish_tasks WHERE local_id = ?", id);
    if (!existing) {
      return null;
    }

    const { status, statusCode } = normalizePublishStatus(
      patch.status,
      patch.statusCode ?? patch.status_code,
      existing.status,
      existing.status_code
    );

    const existingRaw = safeJson(existing.raw_result_json, {});
    const mergedRaw = { ...(existingRaw && typeof existingRaw === "object" ? existingRaw : {}) };

    const rawInput = pickDefined(patch, ["rawResult", "raw_result", "raw_result_json"], undefined);
    if (rawInput !== undefined) {
      const parsed = safeJson(rawInput, {});
      if (parsed && typeof parsed === "object") {
        Object.assign(mergedRaw, parsed);
      }
    }

    const shopDraftId = pickDefined(patch, ["shopDraftId", "shop_draft_id"], undefined);
    if (shopDraftId !== undefined) {
      mergedRaw.shopDraftId = String(shopDraftId || "");
    }

    const nowIso = this._nowIso();
    const rawAnchor = pickDefined(patch, ["anchorVerified", "anchor_verified"], undefined);
    const anchorVerified =
      rawAnchor !== undefined ? (rawAnchor === null ? null : toBoolInt(rawAnchor, 0)) : existing.anchor_verified;
    if (rawAnchor !== undefined) {
      mergedRaw.anchorVerified = rawAnchor === null ? null : Boolean(anchorVerified);
    }

    let postEndTime = String(pick(patch, ["postEndTime", "post_end_time"], existing.post_end_time || ""));
    if (!postEndTime && statusCode === "2") {
      postEndTime = nowIso;
    }
    if (statusCode === "4" && !mergedRaw.failTime) {
      mergedRaw.failTime = nowIso;
    }

    const nextRetryAt = String(pick(patch, ["nextRetryAt", "next_retry_at"], existing.next_retry_at || ""));

    const whereClause = onlyPublishing ? `${PUBLISHING_CONDITION_SQL} AND local_id` : "local_id";
    const { changes } = this._run(
      buildUpdateSql(
        "publish_tasks",
        [
          "status",
          "status_code",
          "retry_count",
          "max_retries",
          "next_retry_at",
          "post_id",
          "anchor_verified",
          "fail_reason",
          "error_category",
          "handoff_space_name",
          "updated_at",
          "post_end_time",
          "raw_result_json",
        ],
        whereClause
      ),
      status,
      statusCode,
      toInt(pick(patch, ["retryCount", "retryTimes", "retry_count"], existing.retry_count), existing.retry_count),
      toInt(pick(patch, ["maxRetries", "max_retries"], existing.max_retries), existing.max_retries),
      nextRetryAt,
      String(pick(patch, ["postId", "post_id", "awemeId"], existing.post_id || "")),
      anchorVerified,
      String(pick(patch, ["failReason", "fail_reason", "errorMessage"], existing.fail_reason || "")),
      String(pick(patch, ["errorCategory", "error_category"], existing.error_category || "")),
      String(pick(patch, ["handoffSpaceName", "handoff_space_name"], existing.handoff_space_name || "")),
      String(pick(patch, ["updatedAt", "updated_at"], nowIso)),
      postEndTime,
      JSON.stringify(mergedRaw),
      id
    );

    if (onlyPublishing && !changes) {
      return false;
    }
    return this.getPublishTask(id);
  }

  /**
   * Fails closed on any tasks left in "publishing" status after a daemon crash/restart.
   * When a pre-submit sentinel file exists, marks the task `EGO_SUBMIT_STATE_UNKNOWN`
   * and freezes that account's queue so a human can verify before resuming.
   */
  recoverOrphanPublishingTasks({
    workDir = this.dbPath === ":memory:" ? null : path.dirname(this.dbPath),
  } = {}) {
    return this._inTransaction(() => {
      const orphans = this._all(
        `SELECT local_id, uid, max_retries, raw_result_json, meta_json
         FROM publish_tasks
         WHERE status_code = '1'
            OR status IN ('发布中', '正在发布', '上传中', 'publishing')`
      );

      if (orphans.length === 0) {
        return { recoveredCount: 0, localIds: [], submitUnknownIds: [], frozenUids: [] };
      }

      const nowIso = this._nowIso();
      const updateStmt = this.sqlite.prepare(
        `UPDATE publish_tasks
         SET status = '发布失败',
             status_code = '4',
             retry_count = ?,
             fail_reason = ?,
             error_category = ?,
             updated_at = ?,
             raw_result_json = ?
         WHERE local_id = ?`
      );

      const localIds = [];
      const submitUnknownIds = [];
      const frozenUids = [];

      for (const row of orphans) {
        const localId = String(row.local_id);
        const uid = String(row.uid);
        const prevRaw = safeJson(row.raw_result_json, {});
        const meta = safeJson(row.meta_json, {});
        const sentinel = findSubmitSentinel(workDir, localId, [
          prevRaw?.submittingSentinelPath,
          meta?.submittingSentinelPath,
        ]);

        const failReason = sentinel
          ? `${SUBMIT_UNKNOWN}: 提交哨兵已存在但进程重启，作品可能已发出，请先核对后再解冻（${ORPHAN_REASON}）`
          : ORPHAN_REASON;
        const errorCategory = sentinel ? SUBMIT_UNKNOWN : "UNKNOWN";

        const nextRaw = {
          ...(prevRaw && typeof prevRaw === "object" ? prevRaw : {}),
          failTime: nowIso,
          orphanRecoveredAt: nowIso,
          orphanRecovered: true,
          sentinelPresent: sentinel ? true : null,
          ...(sentinel ? { submittingSentinelPath: sentinel } : {}),
        };

        updateStmt.run(toInt(row.max_retries, 2), failReason, errorCategory, nowIso, JSON.stringify(nextRaw), localId);
        localIds.push(localId);

        if (sentinel) {
          submitUnknownIds.push(localId);
          if (!this.getAccountQueueState(uid).frozen) {
            this.freezeAccountQueue(uid, { reason: `${failReason} localId=${localId}` });
            frozenUids.push(uid);
          }
        }
      }

      return {
        recoveredCount: localIds.length,
        localIds,
        submitUnknownIds,
        frozenUids,
      };
    });
  }

  /**
   * Cancels waiting, paused, or failed tasks atomically.
   * Refuses succeeded tasks and in-flight publishing tasks (the browser may already have submitted).
   */
  cancelPublishTask(localId) {
    if (!localId) {
      return { ok: false, error: "missing_local_id" };
    }
    const id = String(localId).trim();
    return this._inTransaction(() => {
      const existing = this._get(
        `SELECT *, ${PUBLISHING_CONDITION_SQL} AS is_publishing FROM publish_tasks WHERE local_id = ?`,
        id
      );
      if (!existing) {
        return { ok: false, error: "task_not_found", localId: id };
      }
      if (String(existing.status_code) === "2" || existing.status === "发布成功") {
        return {
          ok: false,
          error: "cannot_cancel_succeeded_task",
          localId: id,
          task: formatPublishTask(existing),
        };
      }
      if (existing.is_publishing) {
        return {
          ok: false,
          error: "publishing_in_progress",
          message: "任务正在发布中，禁止取消，请等本次执行出结果后再处理",
          localId: id,
          task: formatPublishTask(existing),
        };
      }

      this._run(
        "UPDATE publish_tasks SET status = '已取消', status_code = '5', next_retry_at = '', updated_at = ? WHERE local_id = ?",
        this._nowIso(),
        id
      );
      return {
        ok: true,
        localId: id,
        task: this.getPublishTask(id),
      };
    });
  }

  /**
   * Requeues failed tasks back to waiting (`待发布`).
   * By default ONLY requeues tasks where `sentinelPresent === false` (confirmed not submitted)
   * and skips frozen accounts, preventing accidental double-publishing.
   */
  requeueFailedTasks({ uid = "", localIds = null, includeUnknownSentinel = false } = {}) {
    const cleanUid = String(uid || "").trim();
    const idFilter = Array.isArray(localIds) && localIds.length > 0
      ? new Set(localIds.map((x) => String(x || "").trim()).filter(Boolean))
      : null;

    return this._inTransaction(() => {
      const where = ["status_code = '4'"];
      const params = [];
      if (cleanUid) {
        where.push("uid = ?");
        params.push(cleanUid);
      }
      const rows = this._all(`SELECT * FROM publish_tasks WHERE ${where.join(" AND ")} ORDER BY created_at ASC, rowid ASC`, ...params);
      const nowIso = this._nowIso();
      const requeued = [];
      const skipped = [];

      const updateStmt = this.sqlite.prepare(
        `UPDATE publish_tasks
         SET status = '待发布',
             status_code = '0',
             retry_count = 0,
             next_retry_at = '',
             fail_reason = '',
             error_category = '',
             handoff_space_name = '',
             updated_at = ?
         WHERE local_id = ?`
      );

      for (const row of rows) {
        const lid = String(row.local_id);
        if (idFilter && !idFilter.has(lid)) {
          continue;
        }
        const task = formatPublishTask(row);
        const qState = this.getAccountQueueState(task.uid);
        if (qState.frozen) {
          skipped.push({ localId: lid, uid: task.uid, reason: "account_frozen" });
          continue;
        }
        if (task.postId) {
          skipped.push({ localId: lid, uid: task.uid, reason: "has_post_id" });
          continue;
        }
        if (task.errorCategory === "PUBLISHED_WITHOUT_ANCHOR") {
          skipped.push({ localId: lid, uid: task.uid, reason: "published_without_anchor" });
          continue;
        }
        if (!includeUnknownSentinel && task.sentinelPresent !== false) {
          skipped.push({
            localId: lid,
            uid: task.uid,
            reason: task.sentinelPresent === true ? "sentinel_present" : "sentinel_unknown",
          });
          continue;
        }
        updateStmt.run(nowIso, lid);
        requeued.push(lid);
      }

      return { ok: true, requeuedCount: requeued.length, requeuedIds: requeued, skipped };
    });
  }

  // -------------------------------------------------------------------------
  // Account queue freeze state
  // -------------------------------------------------------------------------

  _setQueueState(uid, frozen, reason = "", handoffSpaceName = "") {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) {
      throw new Error("uid is required");
    }
    const nowIso = this._nowIso();
    this._run(
      buildUpsertSql(
        "account_queue_state",
        ["uid", "frozen", "freeze_reason", "handoff_space_name", "frozen_at", "updated_at"],
        ["uid"]
      ),
      cleanUid,
      frozen ? 1 : 0,
      frozen ? String(reason || "") : "",
      frozen ? String(handoffSpaceName || "") : "",
      frozen ? nowIso : "",
      nowIso
    );
    return formatQueueState(this._get("SELECT * FROM account_queue_state WHERE uid = ?", cleanUid));
  }

  freezeAccountQueue(uid, { reason = "", handoffSpaceName = "" } = {}) {
    return this._setQueueState(uid, true, reason, handoffSpaceName);
  }

  resumeAccountQueue(uid) {
    return { ok: true, ...this._setQueueState(uid, false) };
  }

  getAccountQueueStates() {
    return this._all("SELECT * FROM account_queue_state ORDER BY uid ASC").map(formatQueueState);
  }

  getAccountQueueState(uid) {
    if (!uid) {
      return null;
    }
    const cleanUid = String(uid).trim();
    const row = this._get("SELECT * FROM account_queue_state WHERE uid = ?", cleanUid);
    if (row) {
      return formatQueueState(row);
    }
    return {
      uid: cleanUid,
      frozen: false,
      freezeReason: "",
      handoffSpaceName: "",
      frozenAt: "",
      updatedAt: "",
    };
  }

  // -------------------------------------------------------------------------
  // Batch tasks & per-item records
  // -------------------------------------------------------------------------

  createBatchTask({ kind = "update_visible", uid = "", name = "", postIds = [], detail = {} } = {}) {
    const nowIso = this._nowIso();
    const cleanIds = Array.isArray(postIds) ? postIds.map((id) => String(id).trim()).filter(Boolean) : [];
    const detailJson = JSON.stringify({
      ...(detail && typeof detail === "object" ? detail : {}),
      postIds: cleanIds,
    });
    const res = this._run(
      `INSERT INTO batch_tasks
         (kind, uid, name, status, status_code, total_count, success_count, fail_count, created_at, updated_at, detail_json)
       VALUES (?, ?, ?, '执行中', 1, ?, 0, 0, ?, ?, ?)`,
      String(kind || "update_visible"),
      String(uid || ""),
      String(name || ""),
      cleanIds.length,
      nowIso,
      nowIso,
      detailJson
    );
    return Number(res.lastInsertRowid);
  }

  updateBatchTask(taskId, patch = {}) {
    const id = toInt(taskId);
    if (id <= 0) {
      throw new Error("updateBatchTask requires a positive integer taskId");
    }
    const existing = this._get("SELECT * FROM batch_tasks WHERE task_id = ?", id);
    if (!existing) {
      return null;
    }

    const detailIn = pickDefined(patch, ["detail", "detail_json"], undefined);
    const detailJson =
      detailIn !== undefined
        ? JSON.stringify({ ...safeJson(existing.detail_json, {}), ...safeJson(detailIn, {}) })
        : existing.detail_json;

    this._run(
      buildUpdateSql(
        "batch_tasks",
        ["name", "status", "status_code", "total_count", "success_count", "fail_count", "updated_at", "detail_json"],
        "task_id"
      ),
      String(patch.name ?? existing.name),
      String(patch.status ?? existing.status),
      toInt(pick(patch, ["statusCode", "status_code"], existing.status_code), existing.status_code),
      toInt(pick(patch, ["totalCount", "total_count"], existing.total_count), existing.total_count),
      toInt(pick(patch, ["successCount", "success_count"], existing.success_count), existing.success_count),
      toInt(pick(patch, ["failCount", "fail_count"], existing.fail_count), existing.fail_count),
      this._nowIso(),
      detailJson,
      id
    );

    return this.getBatchTask(id);
  }

  upsertBatchTaskRecord(record = {}) {
    const taskId = toInt(pick(record, ["taskId", "task_id"], 0));
    const uid = String(record.uid || "").trim();
    const postId = String(pick(record, ["postId", "post_id"], "")).trim();
    if (taskId <= 0 || !uid) {
      throw new Error("upsertBatchTaskRecord requires taskId and uid");
    }

    const result = String(record.result ?? "");
    const statusCode = toInt(pick(record, ["statusCode", "status_code"], result === "成功" ? 1 : 0));
    const errorMsg = String(pick(record, ["errorMsg", "error_msg", "error"], ""));
    const nowIso = this._nowIso();

    const existing = this._get(
      "SELECT id FROM batch_task_records WHERE task_id = ? AND uid = ? AND post_id = ?",
      taskId,
      uid,
      postId
    );

    let rowId;
    if (existing) {
      this._run(
        "UPDATE batch_task_records SET result = ?, status_code = ?, error_msg = ?, updated_at = ? WHERE id = ?",
        result,
        statusCode,
        errorMsg,
        nowIso,
        existing.id
      );
      rowId = existing.id;
    } else {
      const inserted = this._run(
        `INSERT INTO batch_task_records (task_id, uid, post_id, result, status_code, error_msg, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        taskId,
        uid,
        postId,
        result,
        statusCode,
        errorMsg,
        nowIso
      );
      rowId = Number(inserted.lastInsertRowid);
    }

    return formatBatchRecord(this._get("SELECT * FROM batch_task_records WHERE id = ?", rowId));
  }

  getBatchTask(taskId, { errorLimit = 5 } = {}) {
    const id = toInt(taskId);
    const row = id > 0 ? this._get("SELECT * FROM batch_tasks WHERE task_id = ?", id) : null;
    if (!row) {
      return null;
    }

    const clampedLimit = Math.max(0, Math.min(100, toInt(errorLimit, 5)));
    const errors =
      clampedLimit > 0
        ? this._all(
            "SELECT * FROM batch_task_records WHERE task_id = ? AND (status_code = 0 OR error_msg != '') ORDER BY id ASC LIMIT ?",
            id,
            clampedLimit
          )
        : [];

    return {
      taskId: Number(row.task_id),
      kind: String(row.kind || ""),
      uid: String(row.uid || ""),
      name: String(row.name || ""),
      status: String(row.status || ""),
      statusCode: Number(row.status_code ?? 1),
      totalCount: Number(row.total_count ?? 0),
      successCount: Number(row.success_count ?? 0),
      failCount: Number(row.fail_count ?? 0),
      createdAt: String(row.created_at || ""),
      updatedAt: String(row.updated_at || ""),
      detail: safeJson(row.detail_json, {}),
      errors: errors.map(formatBatchRecord),
    };
  }

  listBatchTaskRecords({ taskId, uid, page = 1, pageSize = 10 } = {}) {
    const where = [];
    const params = [];
    if (taskId != null && String(taskId).trim() !== "") {
      where.push("task_id = ?");
      params.push(toInt(taskId));
    }
    if (uid && String(uid).trim()) {
      where.push("uid = ?");
      params.push(String(uid).trim());
    }
    return this._queryPage("batch_task_records", where, params, "id ASC", page, pageSize, 10, formatBatchRecord);
  }

  // -------------------------------------------------------------------------
  // Sync state
  // -------------------------------------------------------------------------

  _writeSyncState(looping, text, lastSuccess, uidsJson, errorMsg, updatedAt, runId) {
    this._run(
      buildUpsertSql(
        "sync_state",
        ["key", "looping", "looping_text", "last_success_at", "uids_json", "last_error", "updated_at", "sync_run_id", "sync_owner_pid"],
        ["key"]
      ),
      "default",
      looping,
      text,
      lastSuccess,
      uidsJson,
      errorMsg,
      updatedAt,
      runId,
      looping ? process.pid : 0
    );
    return this.getSyncState();
  }

  getSyncState() {
    const row = this._get("SELECT * FROM sync_state WHERE key = 'default'");
    const dead = row && Number(row.looping) ? deadSyncReason(row, this.timezone) : "";
    const looping = row && Number(row.looping) && !dead ? 1 : 0;
    const postsCount = toInt(this._get("SELECT COUNT(*) AS cnt FROM posts")?.cnt);
    return {
      looping,
      loopingText: row && !dead ? String(row.looping_text || (looping ? "同步中" : "空闲")) : "空闲",
      localCount: { posts: postsCount },
      task: {
        lastSuccess: row ? String(row.last_success_at || "") : "",
        uids: row && !dead ? safeJson(row.uids_json, []) : [],
      },
      lastError: dead || (row ? String(row.last_error || "") : ""),
      updatedAt: row ? String(row.updated_at || "") : "",
      syncRunId: row ? String(row.sync_run_id || "") : "",
    };
  }

  setSyncRunning(uids = [], { runId = crypto.randomUUID() } = {}) {
    const cleanUids = [...new Set((uids || []).map((u) => String(u || "").trim()).filter(Boolean))];
    OWN_SYNC_RUNS.set(String(runId), "");
    return this._inTransaction(() => {
      const prev = this._get("SELECT last_success_at FROM sync_state WHERE key = 'default'");
      return this._writeSyncState(
        1,
        "同步中",
        String(prev?.last_success_at || ""),
        JSON.stringify(cleanUids),
        "",
        this._nowIso(),
        String(runId)
      );
    });
  }

  touchSync(runId) {
    this._run(
      "UPDATE sync_state SET updated_at = ? WHERE key = 'default' AND looping = 1 AND sync_run_id = ?",
      this._nowIso(),
      String(runId)
    );
  }

  markSyncUnsettled(runId, error) {
    OWN_SYNC_RUNS.set(String(runId), String(error || "SYNC_SETTLE_FAILED"));
  }

  /**
   * Finalizes sync state atomically. When `runId` is provided, refuses to overwrite state
   * if a newer sync run has already superseded it (returning `{ ...state, superseded: true }`).
   */
  setSyncFinished(uids = [], opts = {}) {
    const out = this._inTransaction(() => {
      const { ok = true, error = "", succeededUids = null, lastSuccess, runId } = opts;
      const dedupe = (arr) => [...new Set((arr || []).map((u) => String(u || "").trim()).filter(Boolean))];
      const existing = this._get("SELECT last_success_at, uids_json, sync_run_id FROM sync_state WHERE key = 'default'");
      const prevLastSuccess = String(existing?.last_success_at || "");

      if (runId && String(existing?.sync_run_id || "") !== String(runId)) {
        return { ...this.getSyncState(), superseded: true };
      }

      const now = new Date();
      const nowIso = this._nowIso(now);
      let nextLastSuccess = prevLastSuccess;

      if (ok === true) {
        nextLastSuccess = String(lastSuccess || "").trim() || nowIso;
        if (prevLastSuccess && nextLastSuccess === prevLastSuccess) {
          const prevMs = parseTimestampMs(prevLastSuccess, this.timezone) ?? now.getTime();
          nextLastSuccess = this._nowIso(Math.max(now.getTime(), prevMs) + 1000);
        }
      }

      const cleanUids = dedupe(uids);
      const uidsJson = Array.isArray(succeededUids)
        ? JSON.stringify(dedupe(succeededUids))
        : ok === true && cleanUids.length > 0
          ? JSON.stringify(cleanUids)
          : String(existing?.uids_json || "[]");

      return this._writeSyncState(
        0,
        "空闲",
        nextLastSuccess,
        uidsJson,
        ok === true ? "" : String(error || "sync_failed"),
        nowIso,
        String(existing?.sync_run_id || "")
      );
    });
    OWN_SYNC_RUNS.delete(String(opts.runId || out.syncRunId));
    return out;
  }

  // -------------------------------------------------------------------------
  // Daily cart slot counting & global stats
  // -------------------------------------------------------------------------

  countDailyCartSlots(uid, { refDate = new Date(), cartOnly = true, timeZone = this.timezone } = {}) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) {
      throw new Error("countDailyCartSlots requires uid");
    }

    const bounds = getDayBounds(refDate, timeZone);
    const account = this._get("SELECT account_key, cart_daily_max FROM accounts WHERE uid = ?", cleanUid);
    const dailyMax = Math.max(1, toInt(account?.cart_daily_max, this.cartDailyMaxDefault));
    const countedKeys = new Set();

    let activeCount = 0;
    let successCount = 0;
    let retryPendingCount = 0;

    const rows = this._all("SELECT * FROM publish_tasks WHERE uid = ?", cleanUid);
    for (const row of rows) {
      if (cartOnly && !isCartTaskRow(row)) {
        continue;
      }

      const code = String(row.status_code || "");
      const isSuccess = code === "2" || row.status === "发布成功";
      const isActive = code === "0" || code === "1" || row.status === "待发布" || row.status === "发布中";
      const isRetryPending =
        (code === "4" || row.status === "发布失败") && toInt(row.retry_count) < toInt(row.max_retries, 2);

      if (!isSuccess && !isActive && !isRetryPending) {
        continue;
      }

      const tsMs =
        parseTimestampMs(row.post_end_time, timeZone) ??
        parseTimestampMs(row.updated_at, timeZone) ??
        parseTimestampMs(row.created_at, timeZone);

      if (tsMs === null || tsMs < bounds.startMs || tsMs >= bounds.endMs) {
        continue;
      }

      const slotKey = deriveCartSlotKey(row);
      if (!countedKeys.has(slotKey)) {
        countedKeys.add(slotKey);
        if (isSuccess) {
          successCount += 1;
        } else if (isActive) {
          activeCount += 1;
        } else {
          retryPendingCount += 1;
        }
      }
    }

    return {
      uid: cleanUid,
      accountKey: String(account?.account_key || ""),
      dateStr: bounds.dateStr,
      windowStart: bounds.startIso,
      windowEnd: bounds.endIso,
      used: countedKeys.size,
      dailyMax,
      remaining: Math.max(0, dailyMax - countedKeys.size),
      activeCount,
      successCount,
      retryPendingCount,
      countedKeys: [...countedKeys],
    };
  }

  getCartSlotStats({ refDate = new Date(), cartOnly = true, timeZone = this.timezone } = {}) {
    const uids = new Set(
      [
        ...this._all("SELECT uid FROM accounts"),
        ...this._all("SELECT DISTINCT uid FROM publish_tasks"),
      ]
        .map((row) => String(row.uid || ""))
        .filter(Boolean)
    );

    const stats = {};
    for (const uid of uids) {
      stats[uid] = this.countDailyCartSlots(uid, { refDate, cartOnly, timeZone });
    }
    return stats;
  }

  getStats() {
    const countOf = (sql) => toInt(this._get(sql)?.cnt);
    const byCode = {};
    for (const row of this._all("SELECT status_code, COUNT(*) AS cnt FROM publish_tasks GROUP BY status_code")) {
      byCode[String(row.status_code)] = toInt(row.cnt);
    }

    const waiting = byCode["0"] || 0;
    const publishing = byCode["1"] || 0;
    const succeeded = byCode["2"] || 0;
    const paused = byCode["3"] || 0;
    const failed = byCode["4"] || 0;
    const canceled = byCode["5"] || 0;

    return {
      accountsCount: countOf("SELECT COUNT(*) AS cnt FROM accounts"),
      validAccountsCount: countOf("SELECT COUNT(*) AS cnt FROM accounts WHERE login_status = '登录有效'"),
      postsCount: countOf("SELECT COUNT(*) AS cnt FROM posts"),
      commentsCount: countOf("SELECT COUNT(*) AS cnt FROM comments WHERE is_delete = 0"),
      queueStats: {
        waiting,
        publishing,
        succeeded,
        paused,
        failed,
        canceled,
        total: waiting + publishing + succeeded + paused + failed + canceled,
        frozenAccounts: countOf("SELECT COUNT(*) AS cnt FROM account_queue_state WHERE frozen = 1"),
      },
      syncStatus: this.getSyncState(),
      cartSlotsToday: this.getCartSlotStats(),
    };
  }
}

// ---------------------------------------------------------------------------
// Database initialization & idempotent migrations
// ---------------------------------------------------------------------------

function ensureColumn(sqlite, table, columnName, columnDef) {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((col) => col.name === columnName)) {
    return;
  }
  try {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${columnName} ${columnDef};`);
  } catch (err) {
    if (!/duplicate column name/i.test(String(err?.message))) {
      throw err;
    }
  }
}

export function openDb(dbPath = getDbPath(), opts = {}) {
  const target = dbPath === ":memory:" ? ":memory:" : path.resolve(String(dbPath));
  if (target !== ":memory:") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }

  const sqlite = new DatabaseSync(target);
  if (target !== ":memory:") {
    sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA journal_size_limit = 67108864;");
  }
  sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA cache_size = -32768;");
  sqlite.exec(SCHEMA_SQL);

  // Idempotent migrations for databases upgraded from earlier schemas.
  ensureColumn(sqlite, "accounts", "ego_profile_name", "TEXT DEFAULT ''");
  ensureColumn(sqlite, "accounts", "cart_daily_max", "INTEGER DEFAULT 10");
  ensureColumn(sqlite, "posts", "with_goods", "INTEGER");
  ensureColumn(sqlite, "publish_tasks", "next_retry_at", "TEXT DEFAULT ''");
  ensureColumn(sqlite, "sync_state", "sync_run_id", "TEXT DEFAULT ''");
  ensureColumn(sqlite, "sync_state", "sync_owner_pid", "INTEGER DEFAULT 0");

  if (target !== ":memory:") {
    try {
      sqlite.exec("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // Non-blocking best-effort checkpoint on startup.
    }
  }

  return new DouyinHubDb(target, sqlite, opts);
}
