/**
 * MCP tool definitions and JSON-RPC 2.0 router for douyin-creator-mcp.
 *
 * Exposes 30 concise, Agent-friendly native `dy_*` tools by default.
 * Optionally exposes legacy `vcat_*` aliases pointing to the exact same
 * Douyin handlers when `vcatCompat: true` is enabled.
 */
import {
  clearPublishPause,
  formatIsoInTimezone,
  readPublishPause,
  writePublishPause,
} from "../config.mjs";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export class RpcParamError extends Error {
  constructor(message, code = -32602) {
    super(message);
    this.name = "RpcParamError";
    this.rpcCode = code;
  }
}

const SCHEMA_TYPES = Object.freeze({
  s: "string",
  i: "integer",
  n: "number",
  b: "boolean",
  o: "object",
});

function buildPropertySchema(spec) {
  if (spec === "sa") {
    return { type: "array", items: { type: "string" } };
  }
  if (typeof spec === "string") {
    return { type: SCHEMA_TYPES[spec] };
  }
  if (Array.isArray(spec)) {
    const [typeCode, defaultVal, enumValues, description] = spec;
    const out = typeCode === "sa"
      ? { type: "array", items: { type: "string" } }
      : { type: SCHEMA_TYPES[typeCode] };
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      out.enum = enumValues;
    }
    if (defaultVal !== undefined) {
      out.default = defaultVal;
    }
    if (description) {
      out.description = description;
    }
    return out;
  }
  return spec;
}

function defineTool(name, description, props = {}, required = []) {
  const properties = {};
  for (const [key, spec] of Object.entries(props)) {
    properties[key] = buildPropertySchema(spec);
  }
  const inputSchema = {
    type: "object",
    properties,
  };
  if (required.length > 0) {
    inputSchema.required = required;
  }
  return Object.freeze({
    name,
    description,
    inputSchema,
  });
}

const SORT_ORDER_SPEC = ["s", "desc", ["asc", "desc"]];
const REPLY_STATE_SPEC = ["s", "all", ["all", "unreply", "replied"]];
const RANGE_TYPE_SPEC = ["s", "all", ["all", "range", "before", "filter"]];
const VISIBILITY_UPLOAD_SPEC = ["i", 0, [0, 1, 2], "0=公开, 1=仅自己可见, 2=好友可见"];

const PUBLISH_START_NOTE =
  "start=false 仅登记为「已暂停」不会发出；需要发出时传 start=true 按同一 batchName 重建。";

const CORE_PUBLISH_PROPS = {
  uid: "s",
  account: "s",
  videoPath: "s",
  title: "s",
  desc: "s",
  tags: "sa",
  cover: "s",
  cover2: "s",
  scheduleType: ["s", "now", ["now", "timing", "schedule"]],
  scheduleTime: "s",
  batchName: "s",
  batchSource: "s",
  start: ["b", true],
  visibility: VISIBILITY_UPLOAD_SPEC,
  visibilityType: VISIBILITY_UPLOAD_SPEC,
  productUrl: "s",
  productId: "s",
  shortTitle: "s",
  expectedPrice: "s",
  tierPrices: { type: "array", items: { type: "number" } },
  productKeywords: "sa",
  maxRetries: "i",
  dryRun: ["b", false],
  platformOptions: "o",
  dyHubMeta: "o",
};

const COMMENT_BATCH_PROPS = {
  uids: "sa",
  accounts: "sa",
  rangeType: RANGE_TYPE_SPEC,
  comments: "sa",
  interval: ["i", 30],
  startTime: "s",
  endTime: "s",
  beforeTime: "s",
  keyword: "s",
  viewGreaterThan: "i",
  viewLessThan: "i",
  name: "s",
  wait: ["b", false],
};

export const CORE_TOOL_DEFINITIONS = Object.freeze([
  // --- System & Accounts (7) ---
  defineTool(
    "dy_health",
    "查看本地中台健康状态、账号概览、发布队列统计、同步状态与当日挂车车位。",
  ),
  defineTool(
    "dy_list_accounts",
    "列出已管理的抖音创作者账号、EGO Profile 绑定、队列冻结状态与当日挂车车位。",
    { pageSize: ["i", 100] },
  ),
  defineTool(
    "dy_scan_ego_profiles",
    "自动扫描本机 EGO 浏览器 Profile，识别已登录抖音创作者中心的账号并默认入库。",
    {
      profileIds: "sa",
      save: ["b", true],
    },
  ),
  defineTool(
    "dy_login_account",
    "打开指定 EGO 浏览器 Profile 的抖音创作者中心登录页，并交接给用户扫码登录。",
    { profileId: "s" },
  ),
  defineTool(
    "dy_add_account",
    "手动新增或更新一个抖音账号与 EGO Profile 的映射配置。",
    {
      uid: "s",
      accountKey: "s",
      displayName: "s",
      douyinId: "s",
      egoProfile: "s",
      egoProfileName: "s",
      cartDailyMax: ["i", 10],
    },
    ["uid", "egoProfile"],
  ),
  defineTool(
    "dy_remove_account",
    "从本地数据库移除一个已登记的抖音账号（不会删除浏览器 Profile 数据）。",
    {
      uid: "s",
      account: "s",
    },
  ),
  defineTool(
    "dy_verify_accounts",
    "在线核验指定（或全部）抖音账号登录态并刷新粉丝数与作品数。",
    {
      uids: "sa",
      accounts: "sa",
    },
  ),

  // --- Publishing (7) ---
  defineTool(
    "dy_create_publish_task",
    `创建抖音视频发布任务（支持普通片、挂车片、多档售价核对、上传页可见性与干跑，含 uid + batchName 幂等保护）。${PUBLISH_START_NOTE}`,
    CORE_PUBLISH_PROPS,
    ["videoPath"],
  ),
  defineTool(
    "dy_list_publish_tasks",
    "分页查询抖音发布任务队列（支持按账号别名、状态、批次与关键词筛选）。",
    {
      uid: "s",
      account: "s",
      status: "s",
      batchSource: "s",
      keyword: "s",
      page: ["i", 1],
      pageSize: ["i", 100],
    },
  ),
  defineTool(
    "dy_cancel_publish_task",
    "取消指定 localId 的待发或未完成发布任务（发布中任务禁止取消以防重复发片）。",
    { localId: "s" },
    ["localId"],
  ),
  defineTool(
    "dy_resume_account_queue",
    "解除指定抖音账号的发布队列冻结状态，并立即唤醒发布 worker。",
    {
      uid: "s",
      account: "s",
    },
  ),
  defineTool(
    "dy_pause_publish_queue",
    "全局暂停发布队列（写入 publish_pause.json；正在执行的批次会自然收尾，不再领取新任务）。",
    {
      reason: "s",
    },
  ),
  defineTool(
    "dy_resume_publish_queue",
    "解除发布队列全局暂停或自动熔断状态，重置连续失败计数并立即唤醒发布 worker。",
  ),
  defineTool(
    "dy_retry_failed_tasks",
    "将发布失败的任务安全重新入队（默认仅重排已确认未点发布 sentinelPresent=false 且账号未冻结的任务，防止重复发片）。",
    {
      uid: "s",
      account: "s",
      localIds: "sa",
      includeUnknownSentinel: ["b", false],
    },
  ),

  // --- Posts & Visibility (5) ---
  defineTool(
    "dy_sync_posts",
    "同步抖音账号作品列表与留存指标（wait=true 时阻塞等待完成）。",
    {
      uids: "sa",
      accounts: "sa",
      limit: ["i", 40],
      postRangeType: ["s", "latest"],
      wait: ["b", false],
    },
  ),
  defineTool(
    "dy_list_posts",
    "分页查询本地已同步的抖音作品与留存指标（支持账号别名、挂车、违规、关键词筛选）。",
    {
      uid: "s",
      account: "s",
      page: ["i", 1],
      pageSize: ["i", 50],
      sortBy: ["s", "postTime"],
      sortOrder: SORT_ORDER_SPEC,
      onlyGoods: "b",
      onlyPunish: "b",
      keyword: "s",
    },
  ),
  defineTool(
    "dy_get_post",
    "查询单条抖音作品详情（优先读取本地缓存，live=true 时在线拉取最新指标）。",
    {
      uid: "s",
      account: "s",
      postId: "s",
      live: ["b", false],
    },
    ["postId"],
  ),
  defineTool(
    "dy_check_cart_goods",
    "核查近期发布作品线上实际带车状态（with_goods）。",
    {
      uids: "sa",
      accounts: "sa",
      postIds: "sa",
      hours: ["n", 24],
      forceSync: ["b", false],
    },
  ),
  defineTool(
    "dy_set_post_visibility",
    "修改抖音单条作品可见性并回读确认（visible: 1公开/2好友/3仅自己可见，默认保护挂车作品）。",
    {
      uid: "s",
      account: "s",
      postId: "s",
      visible: "i",
      visibility: "i",
      allowCartHide: ["b", false],
    },
    ["postId"],
  ),

  // --- Comments & Batch Tasks (11) ---
  defineTool(
    "dy_sync_comments",
    "在线同步抖音账号有评论作品的评论列表并写入本地 SQLite。",
    {
      uids: "sa",
      accounts: "sa",
      postIds: "sa",
      limitPerPost: ["i", 20],
      maxPostsPerAccount: ["i", 20],
      includeReplies: ["b", true],
    },
  ),
  defineTool(
    "dy_list_comments",
    "查询本地已同步的抖音作品评论（支持账号、作品、回复状态、关键词、日期筛选与 live 实时同步）。",
    {
      uid: "s",
      account: "s",
      uids: "sa",
      accounts: "sa",
      postId: "s",
      startDate: "s",
      endDate: "s",
      replyState: REPLY_STATE_SPEC,
      keyword: "s",
      includeAuthor: ["b", false],
      live: ["b", false],
      page: ["i", 1],
      pageSize: ["i", 20],
    },
  ),
  defineTool(
    "dy_comment_summary",
    "获取当日评论概况：今日新增评论数、今日未回复评论数及累计未回复数。",
    {
      uid: "s",
      account: "s",
      uids: "sa",
      accounts: "sa",
      live: ["b", false],
    },
  ),
  defineTool(
    "dy_post_comment",
    "以抖音账号身份在指定作品下发表一级评论。",
    {
      uid: "s",
      account: "s",
      postId: "s",
      content: "s",
      text: "s",
    },
    ["postId"],
  ),
  defineTool(
    "dy_reply_comment",
    "以抖音账号身份回复一条评论（postId 可省略，自动从本地评论缓存反查）。",
    {
      uid: "s",
      account: "s",
      commentId: "s",
      content: "s",
      text: "s",
      postId: "s",
    },
    ["commentId"],
  ),
  defineTool(
    "dy_like_comment",
    "以抖音账号身份给评论点赞或取消点赞（cancel=true 取消点赞）。",
    {
      uid: "s",
      account: "s",
      commentId: "s",
      cancel: ["b", false],
      postId: "s",
    },
    ["commentId"],
  ),
  defineTool(
    "dy_delete_comment",
    "以抖音账号身份删除指定评论。",
    {
      uid: "s",
      account: "s",
      commentId: "s",
      postId: "s",
      needBlock: ["b", false],
    },
    ["commentId"],
  ),
  defineTool(
    "dy_create_post_comment_task",
    "创建批量发表评论任务（按 interval 节流串行执行，支持 skipHasTop 跳过已有置顶评论作品）。",
    {
      ...COMMENT_BATCH_PROPS,
      skipHasTop: ["b", false],
    },
    ["rangeType", "comments"],
  ),
  defineTool(
    "dy_create_reply_comment_task",
    "创建批量回复一级评论任务（按 interval 节流串行执行，默认只回复作者未回复过的评论）。",
    {
      ...COMMENT_BATCH_PROPS,
      unrepliedOnly: ["b", true],
      commentKeyword: "s",
    },
    ["rangeType", "comments"],
  ),
  defineTool(
    "dy_get_batch_task",
    "按正整数 taskId 查询批量任务执行状态与统计。",
    {
      taskId: "i",
      errorLimit: ["i", 5],
    },
    ["taskId"],
  ),
  defineTool(
    "dy_list_batch_task_records",
    "分页查询批量任务的逐条执行记录。",
    {
      taskId: "i",
      uid: "s",
      account: "s",
      page: ["i", 1],
      pageSize: ["i", 20],
    },
    ["taskId"],
  ),
]);

const VCAT_PUBLISH_PROPS = {
  uid: "s",
  videoPath: "s",
  title: "s",
  desc: "s",
  tags: "sa",
  cover: "s",
  cover2: "s",
  scheduleType: ["s", "now"],
  scheduleTime: "s",
  batchName: "s",
  batchSource: "s",
  start: ["b", true],
  platformOptions: "o",
  dyHubMeta: "o",
};

export const VCAT_COMPAT_TOOL_DEFINITIONS = Object.freeze([
  defineTool(
    "vcat_list_accounts",
    "[Vcat 兼容] 列出抖音账号及登录状态。",
    { platform: "s", pageSize: ["i", 100] },
  ),
  defineTool(
    "vcat_list_posts",
    "[Vcat 兼容] 按 uid 分页查询本地同步的抖音作品与留存指标。",
    { uid: "s", page: ["i", 1], pageSize: ["i", 50], sortBy: ["s", "postTime"], sortOrder: SORT_ORDER_SPEC },
    ["uid"],
  ),
  defineTool(
    "vcat_get_post",
    "[Vcat 兼容] 查询单条抖音作品详情（支持 live 拉取）。",
    { uid: "s", postId: "s", live: ["b", false] },
    ["uid", "postId"],
  ),
  defineTool(
    "vcat_get_post_sync",
    "[Vcat 兼容] 读取当前抖音作品同步状态与最近一次成功同步时间。",
  ),
  defineTool(
    "vcat_start_post_sync",
    "[Vcat 兼容] 触发指定抖音账号的后台异步作品同步。",
    { uids: "sa", postRangeType: ["s", "latest"], limit: ["i", 25], daily: ["b", false], maxRun: ["i", 1], errorNotice: ["b", false] },
  ),
  defineTool(
    "vcat_list_publish_tasks",
    "[Vcat 兼容] 查询抖音发布任务列表。",
    { uid: "s", platform: "s", status: "s", batchSource: "s", keyword: "s", page: ["i", 1], pageSize: ["i", 100] },
  ),
  defineTool(
    "vcat_create_publish_task",
    `[Vcat 兼容] 创建抖音发布任务。${PUBLISH_START_NOTE}`,
    VCAT_PUBLISH_PROPS,
    ["uid", "videoPath"],
  ),
  defineTool(
    "vcat_cancel_publish_task",
    "[Vcat 兼容] 取消尚未发布成功的抖音任务。",
    { localId: "s" },
    ["localId"],
  ),
  defineTool(
    "vcat_create_update_visible_single_task",
    "[Vcat 兼容] 创建抖音作品可见性修改批量任务（visible: 1公开/2好友/3仅自己可见，默认保护挂车作品）。",
    { uid: "s", postIds: "sa", visible: ["i", 3], interval: ["i", 10], name: "s", notice: ["b", false], allowCartHide: ["b", false] },
    ["uid", "postIds"],
  ),
  defineTool(
    "vcat_get_batch_task",
    "[Vcat 兼容] 按正整数 taskId 查询批量任务执行状态。",
    { taskId: "i", errorLimit: ["i", 5] },
    ["taskId"],
  ),
  defineTool(
    "vcat_list_batch_task_records",
    "[Vcat 兼容] 查询批量任务的逐条执行记录。",
    { taskId: "i", uid: "s", page: ["i", 1], pageSize: ["i", 10] },
    ["taskId"],
  ),
  defineTool(
    "vcat_set_post_visibility",
    "[Vcat 兼容] 直接修改单条抖音作品可见性并回读确认。",
    { uid: "s", postId: "s", visibility: "i", visible: "i", platform: "s", allowCartHide: ["b", false] },
    ["uid", "postId"],
  ),
  defineTool(
    "vcat_verify_accounts",
    "[Vcat 兼容] 核验指定抖音账号登录态并刷新资料。",
    { uids: "sa" },
  ),
  defineTool(
    "vcat_list_punish_feeds",
    "[Vcat 兼容] 查询本地已标记违规或限流的抖音作品列表。",
    { uid: "s", platform: "s", onlyUndeleted: ["b", true], page: ["i", 1], pageSize: ["i", 100] },
  ),
  defineTool(
    "vcat_list_comments",
    "[Vcat 兼容] 查询本机已同步的抖音作品评论。",
    { uids: "sa", postId: "s", startDate: "s", endDate: "s", replyState: REPLY_STATE_SPEC, keyword: "s", includeAuthor: ["b", false], live: ["b", false], page: ["i", 1], pageSize: ["i", 20] },
  ),
  defineTool(
    "vcat_get_comment_summary",
    "[Vcat 兼容] 获取当日抖音评论概况。",
    { uids: "sa", live: ["b", false] },
  ),
  defineTool(
    "vcat_reply_comment",
    "[Vcat 兼容] 以抖音账号身份回复一条评论。",
    { uid: "s", commentId: "s", content: "s", postId: "s" },
    ["uid", "commentId", "content"],
  ),
  defineTool(
    "vcat_like_comment",
    "[Vcat 兼容] 以抖音账号身份给评论点赞或取消点赞。",
    { uid: "s", commentId: "s", cancel: ["b", false], postId: "s" },
    ["uid", "commentId"],
  ),
  defineTool(
    "vcat_set_top_comment",
    "[Vcat 兼容] 置顶评论（抖音网页端暂未开放置顶写接口，返回明确说明）。",
    { uid: "s", commentId: "s", postId: "s" },
    ["uid", "commentId"],
  ),
  defineTool(
    "vcat_create_post_comment_task",
    "[Vcat 兼容] 创建批量发表评论任务。",
    { ...COMMENT_BATCH_PROPS, isTop: ["b", false], skipHasTop: ["b", false] },
    ["uids", "rangeType", "comments"],
  ),
  defineTool(
    "vcat_create_reply_comment_task",
    "[Vcat 兼容] 创建批量回复一级评论任务。",
    { ...COMMENT_BATCH_PROPS, unrepliedOnly: ["b", true], commentKeyword: "s" },
    ["uids", "rangeType", "comments"],
  ),
]);

export function getToolDefinitions({ vcatCompat = false } = {}) {
  return vcatCompat
    ? Object.freeze([...CORE_TOOL_DEFINITIONS, ...VCAT_COMPAT_TOOL_DEFINITIONS])
    : CORE_TOOL_DEFINITIONS;
}

function requireStringParam(value, fieldName) {
  const str = String(value ?? "").trim();
  if (!str) {
    throw new RpcParamError(`Missing required parameter: ${fieldName}`);
  }
  return str;
}

function requirePositiveTaskId(args) {
  const id = Number(args.taskId ?? args.task_id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new RpcParamError("Missing or invalid required parameter: taskId");
  }
  return id;
}

function lookupAccountFallback(db, needle) {
  const clean = String(needle ?? "").trim();
  if (!clean || !db || typeof db.listAccounts !== "function") {
    return null;
  }
  const rows = db.listAccounts({ pageSize: 500 })?.list || [];
  const lower = clean.toLowerCase();
  const exact = rows.find((item) => [
    item.uid,
    item.accountKey,
    item.displayName,
    item.nickname,
    item.douyinId,
    item.egoProfile,
  ].some((val) => val != null && String(val).trim() === clean));
  if (exact) {
    return exact;
  }
  return rows.find((item) => [
    item.accountKey,
    item.displayName,
    item.nickname,
    item.douyinId,
    item.egoProfile,
  ].some((val) => val != null && String(val).trim().toLowerCase() === lower)) || null;
}

function normalizePublishOptions(args) {
  const platformOptions = args.platformOptions && typeof args.platformOptions === "object"
    ? { ...args.platformOptions }
    : {};
  const dyHubMeta = args.dyHubMeta && typeof args.dyHubMeta === "object"
    ? { ...args.dyHubMeta }
    : {};

  const visRaw = args.visibility ?? args.visibilityType;
  if (visRaw !== undefined && visRaw !== null && visRaw !== "") {
    const vis = Number(visRaw);
    if (![0, 1, 2].includes(vis)) {
      throw new RpcParamError("Invalid visibility value: expected 0 (public), 1 (private), or 2 (friends)");
    }
    if (platformOptions.visibility_type === undefined) {
      platformOptions.visibility_type = vis;
    }
  }

  const productUrl = String(args.productUrl ?? "").trim();
  const productId = String(args.productId ?? "").trim();
  const shortTitle = String(args.shortTitle ?? "").trim();
  const expectedPrice = args.expectedPrice != null && String(args.expectedPrice).trim() !== ""
    ? String(args.expectedPrice).trim()
    : "";
  const productKeywords = Array.isArray(args.productKeywords)
    ? args.productKeywords.map((kw) => String(kw || "").trim()).filter(Boolean)
    : [];
  const tierPrices = Array.isArray(args.tierPrices)
    ? args.tierPrices.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0)
    : [];

  if (productUrl && !dyHubMeta.productUrl) {
    dyHubMeta.productUrl = productUrl;
  }
  if (productId && !dyHubMeta.productId) {
    dyHubMeta.productId = productId;
  }
  if (shortTitle && !dyHubMeta.shortTitle) {
    dyHubMeta.shortTitle = shortTitle;
  }
  if (expectedPrice && !dyHubMeta.expectedPrice) {
    dyHubMeta.expectedPrice = expectedPrice;
  }
  if (tierPrices.length > 0 && !Array.isArray(dyHubMeta.tierPrices)) {
    dyHubMeta.tierPrices = tierPrices;
  }
  if (productKeywords.length > 0 && !Array.isArray(dyHubMeta.productKeywords)) {
    dyHubMeta.productKeywords = productKeywords;
  }

  if ((productUrl || productId) && !platformOptions.CAT_linkType) {
    platformOptions.CAT_linkType = "shop";
    if (!platformOptions.CAT_shop || typeof platformOptions.CAT_shop !== "object") {
      platformOptions.CAT_shop = {
        promotions: [
          {
            ...(productId ? { productId } : {}),
            ...(productUrl ? { link: productUrl, url: productUrl } : {}),
            ...(shortTitle ? { shortTitle } : {}),
          },
        ],
      };
    }
  }

  if (args.dryRun === true && dyHubMeta.dryRunStopBeforePublish === undefined) {
    dyHubMeta.dryRunStopBeforePublish = true;
  }

  return { platformOptions, dyHubMeta };
}

export function createToolRouter({
  db,
  config = null,
  accountService = null,
  syncService = null,
  visibilityService = null,
  commentService = null,
  publishWorker = null,
  serviceErrors = {},
  startedAt = formatIsoInTimezone(new Date(), config?.timezone || "Asia/Shanghai"),
  startedAtMs = Date.now(),
  getPort = () => 0,
  isLockHeld = null,
  dbPath = "",
  getHealth = null,
  vcatCompat = Boolean(config?.server?.vcatCompat),
} = {}) {
  if (!db) {
    throw new Error("createToolRouter requires db");
  }

  const tools = getToolDefinitions({ vcatCompat: Boolean(vcatCompat) });
  const allowedToolNames = new Set(tools.map((t) => t.name));

  function requireService(service, name, methodName) {
    if (!service || (methodName && typeof service[methodName] !== "function")) {
      const detail = serviceErrors?.[name] ? ` (${serviceErrors[name]})` : "";
      throw new Error(`Service "${name}"${methodName ? `.${methodName}` : ""} is not available${detail}`);
    }
    return service;
  }

  function resolveAccountRecord(raw) {
    const query = String(raw ?? "").trim();
    if (!query) {
      return null;
    }
    if (typeof accountService?.resolveAccount === "function") {
      const hit = accountService.resolveAccount(query);
      if (hit) {
        return hit;
      }
    }
    return lookupAccountFallback(db, query);
  }

  function resolveUidOrThrow(raw, fieldName = "uid") {
    const query = String(raw ?? "").trim();
    if (!query) {
      throw new RpcParamError(`Missing required parameter: ${fieldName}`);
    }
    const found = resolveAccountRecord(query);
    return found?.uid || query;
  }

  function resolveOptionalUid(uid, account) {
    const query = String(uid || account || "").trim();
    if (!query) {
      return undefined;
    }
    const found = resolveAccountRecord(query);
    return found?.uid || query;
  }

  function resolveUidList(uids, accounts) {
    const inputs = [
      ...(Array.isArray(uids) ? uids : []),
      ...(Array.isArray(accounts) ? accounts : []),
    ]
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);

    if (inputs.length > 0) {
      const resolved = [];
      for (const item of inputs) {
        if (item.toLowerCase() === "all") {
          for (const acct of db.listAccounts({ pageSize: 500 }).list) {
            if (acct.uid) {
              resolved.push(acct.uid);
            }
          }
          continue;
        }
        const hit = resolveAccountRecord(item);
        resolved.push(hit?.uid || item);
      }
      return [...new Set(resolved)];
    }

    return db.listAccounts({ pageSize: 500 }).list.map((acct) => acct.uid).filter(Boolean);
  }

  function tryNudgeWorker() {
    if (typeof publishWorker?.nudge !== "function") {
      return false;
    }
    try {
      publishWorker.nudge();
      return true;
    } catch {
      return false;
    }
  }

  function buildHealthPayload() {
    if (typeof getHealth === "function") {
      return getHealth();
    }
    const stats = typeof db.getStats === "function" ? db.getStats() : {};
    const workerStatus = typeof publishWorker?.getStatus === "function"
      ? publishWorker.getStatus()
      : null;
    const publishPause = workerStatus?.publishPause !== undefined
      ? workerStatus.publishPause
      : (config?.workDir ? readPublishPause(config.workDir) : null);
    return {
      ok: true,
      pid: process.pid,
      port: Number(getPort?.() || 0),
      startedAt,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      dbPath: dbPath || db.dbPath || "",
      timezone: config?.timezone || "Asia/Shanghai",
      vcatCompat: Boolean(vcatCompat),
      accountsCount: stats.accountsCount ?? 0,
      queueStats: stats.queueStats ?? {},
      syncStatus: stats.syncStatus ?? null,
      workerRunning: Boolean(workerStatus?.running),
      workerLockHeld: typeof isLockHeld === "function" ? Boolean(isLockHeld()) : null,
      publishPause,
      workerStatus,
      serviceErrors: { ...(serviceErrors || {}) },
    };
  }

  function buildStatusPayload() {
    const stats = typeof db.getStats === "function" ? db.getStats() : {};
    const accounts = db.listAccounts({ pageSize: 500 }).list;
    const queueStates = typeof db.getAccountQueueStates === "function"
      ? db.getAccountQueueStates()
      : [];
    const cartSlotsToday = stats.cartSlotsToday
      ?? stats.cartSlotsTodayE8
      ?? (typeof db.getCartSlotStats === "function" ? db.getCartSlotStats() : {});
    return {
      ...buildHealthPayload(),
      accounts,
      queueStates,
      cartSlotsToday,
      servicesLoaded: {
        accountService: Boolean(accountService),
        syncService: Boolean(syncService),
        visibilityService: Boolean(visibilityService),
        commentService: Boolean(commentService),
        publishWorker: Boolean(publishWorker),
      },
    };
  }

  function handleListAccounts(args) {
    if (typeof accountService?.listAccounts === "function") {
      return accountService.listAccounts({ pageSize: args.pageSize ?? 100 });
    }
    const list = db.listAccounts({ pageSize: args.pageSize ?? 100 }).list;
    const queueStates = typeof db.getAccountQueueStates === "function"
      ? db.getAccountQueueStates()
      : [];
    const byUid = new Map(queueStates.map((q) => [q.uid, q]));
    const cartSlotsToday = typeof db.getCartSlotStats === "function" ? db.getCartSlotStats() : {};
    return {
      list: list.map((item) => {
        const q = byUid.get(item.uid);
        return {
          ...item,
          frozen: Boolean(q?.frozen),
          freezeReason: q?.freezeReason || "",
          handoffSpaceName: q?.handoffSpaceName || "",
          cartSlotsToday: cartSlotsToday[item.uid] || null,
        };
      }),
      queueStates,
      cartSlotsToday,
    };
  }

  function handleCreatePublishTask(args) {
    const rawAcct = args.uid || args.account || args.accountKey;
    const resolvedAcct = resolveAccountRecord(rawAcct);
    const uid = resolveUidOrThrow(rawAcct, "uid or account");
    const videoPath = requireStringParam(args.videoPath ?? args.video_path, "videoPath");
    const hold = /^(false|0)$/i.test(String(args.start ?? "").trim());
    const { platformOptions, dyHubMeta } = normalizePublishOptions(args);

    const defaultMaxRetries = config?.publish?.maxRetries;
    const payload = {
      ...args,
      uid,
      accountKey: args.accountKey || resolvedAcct?.accountKey || "",
      videoPath,
      platformOptions,
      dyHubMeta,
      ...(args.maxRetries !== undefined
        ? { maxRetries: args.maxRetries }
        : defaultMaxRetries !== undefined
          ? { maxRetries: defaultMaxRetries }
          : {}),
      ...(hold ? { status: "已暂停", statusCode: "3" } : {}),
    };

    const created = db.createPublishTask(payload);
    if (!hold && !created.deduplicated) {
      tryNudgeWorker();
    }
    return {
      ok: true,
      localId: created.localId,
      deduplicated: Boolean(created.deduplicated),
      task: created.task,
    };
  }

  function handleListPublishTasks(args, checkPlatform = false) {
    if (
      checkPlatform
      && args.platform
      && !["douyin", "抖音", "dy", "all"].includes(String(args.platform).trim().toLowerCase())
    ) {
      return { list: [], total: 0 };
    }
    return db.listPublishTasks({
      uid: resolveOptionalUid(args.uid, args.account),
      status: args.status,
      batchSource: args.batchSource ?? args.batchName,
      keyword: args.keyword,
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 100,
    });
  }

  function handleCancelPublishTask(args, allowTaskId = false) {
    const localId = requireStringParam(
      args.localId ?? args.local_id ?? (allowTaskId ? args.taskId : ""),
      "localId",
    );
    const result = db.cancelPublishTask(localId);
    if (!result.ok) {
      throw new Error(result.error || "cancel_failed");
    }
    return result;
  }

  function handleSetVisibility(args, allowAlias = true) {
    const svc = requireService(visibilityService, "visibilityService", "setPostVisibility");
    const uid = resolveUidOrThrow(
      allowAlias ? (args.uid || args.account) : args.uid,
      allowAlias ? "uid or account" : "uid",
    );
    const postId = requireStringParam(args.postId ?? args.post_id, "postId");
    const visible = args.visible ?? args.visibility ?? 3;
    return svc.setPostVisibility({
      ...args,
      uid,
      postId,
      visible,
      visibility: visible,
    });
  }

  function handleListComments(args, allowAlias = true) {
    const singleUid = allowAlias ? resolveOptionalUid(args.uid, args.account) : undefined;
    const hasList = (Array.isArray(args.uids) && args.uids.length > 0)
      || (Array.isArray(args.accounts) && args.accounts.length > 0);
    const uids = hasList
      ? resolveUidList(args.uids, args.accounts)
      : (singleUid ? [singleUid] : undefined);

    const query = {
      uids,
      postId: args.postId,
      startDate: args.startDate,
      endDate: args.endDate,
      replyState: args.replyState ?? "all",
      keyword: args.keyword,
      includeAuthor: Boolean(args.includeAuthor),
      live: Boolean(args.live),
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 20,
    };

    if (args.live) {
      return requireService(commentService, "commentService", "listComments").listComments(query);
    }
    return db.listComments(query);
  }

  function handleCommentSummary(args, allowAlias = true) {
    const singleUid = allowAlias ? resolveOptionalUid(args.uid, args.account) : undefined;
    const hasList = (Array.isArray(args.uids) && args.uids.length > 0)
      || (Array.isArray(args.accounts) && args.accounts.length > 0);
    const uids = hasList
      ? resolveUidList(args.uids, args.accounts)
      : (singleUid ? [singleUid] : undefined);

    if (args.live) {
      return requireService(commentService, "commentService", "getCommentSummary").getCommentSummary({
        uids,
        live: true,
      });
    }
    if (typeof commentService?.getCommentSummary === "function") {
      return commentService.getCommentSummary({ uids, live: false });
    }
    return db.getCommentSummary({ uids });
  }

  function handleBatchCommentTask(methodName, args) {
    const hasExplicit = (Array.isArray(args.uids) && args.uids.length > 0)
      || (Array.isArray(args.accounts) && args.accounts.length > 0);
    if (!hasExplicit) {
      throw new RpcParamError("Missing required parameter: uids or accounts (non-empty array)");
    }
    const uids = resolveUidList(args.uids, args.accounts);
    if (uids.length === 0) {
      throw new RpcParamError("No valid target accounts resolved for batch comment task");
    }
    return requireService(commentService, "commentService", methodName)[methodName]({
      ...args,
      uids,
    });
  }

  function handleGetPost(args, allowAlias = true) {
    const uid = resolveUidOrThrow(
      allowAlias ? (args.uid || args.account) : args.uid,
      allowAlias ? "uid or account" : "uid",
    );
    const postId = requireStringParam(args.postId ?? args.post_id, "postId");
    if (args.live) {
      return requireService(syncService, "syncService", "getPostLive").getPostLive(uid, postId);
    }
    const cached = db.getPost(uid, postId);
    if (cached) {
      return cached;
    }
    if (typeof syncService?.getPostLive === "function") {
      return syncService.getPostLive(uid, postId);
    }
    return { ok: false, found: false, uid, postId, error: "post_not_found" };
  }

  function handleVerifyAccounts(args) {
    const targets = resolveUidList(args.uids, args.accounts);
    if (typeof accountService?.verifyAccounts === "function") {
      return accountService.verifyAccounts(targets);
    }
    return requireService(syncService, "syncService", "verifyAccounts").verifyAccounts(targets);
  }

  function handleGetBatchTask(args) {
    const taskId = requirePositiveTaskId(args);
    const errorLimit = args.errorLimit ?? 5;
    if (typeof visibilityService?.getBatchTask === "function") {
      return visibilityService.getBatchTask({ taskId, errorLimit });
    }
    const task = db.getBatchTask(taskId, { errorLimit });
    if (!task) {
      throw new Error(`batch_task_not_found: ${taskId}`);
    }
    return task;
  }

  function handleListBatchTaskRecords(args) {
    const query = {
      taskId: requirePositiveTaskId(args),
      uid: resolveOptionalUid(args.uid, args.account),
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 20,
    };
    if (typeof visibilityService?.listBatchTaskRecords === "function") {
      return visibilityService.listBatchTaskRecords(query);
    }
    return db.listBatchTaskRecords(query);
  }

  const handlers = {
    // --- Core dy_* handlers ---
    dy_health: () => buildStatusPayload(),
    dy_list_accounts: (args) => handleListAccounts(args),
    dy_scan_ego_profiles: (args) => requireService(accountService, "accountService", "scanEgoProfiles")
      .scanEgoProfiles({
        profileIds: Array.isArray(args.profileIds) ? args.profileIds : undefined,
        save: args.save !== false,
      }),
    dy_login_account: (args) => requireService(accountService, "accountService", "openAccountLogin")
      .openAccountLogin({
        profileId: args.profileId ? String(args.profileId).trim() : undefined,
      }),
    dy_add_account: (args) => {
      const uid = requireStringParam(args.uid, "uid");
      const egoProfile = requireStringParam(args.egoProfile ?? args.profile, "egoProfile");
      if (typeof accountService?.addAccount === "function") {
        return accountService.addAccount({
          uid,
          accountKey: args.accountKey,
          displayName: args.displayName,
          douyinId: args.douyinId,
          egoProfile,
          egoProfileName: args.egoProfileName,
          cartDailyMax: args.cartDailyMax,
        });
      }
      return {
        ok: true,
        account: db.upsertAccount({
          uid,
          accountKey: args.accountKey,
          displayName: args.displayName,
          douyinId: args.douyinId,
          egoProfile,
          egoProfileName: args.egoProfileName,
          cartDailyMax: args.cartDailyMax,
        }),
      };
    },
    dy_remove_account: (args) => {
      const target = requireStringParam(args.uid || args.account, "uid or account");
      if (typeof accountService?.removeAccount === "function") {
        return accountService.removeAccount(target);
      }
      const resolvedUid = resolveUidOrThrow(target, "uid or account");
      const result = typeof db.deleteAccount === "function" ? db.deleteAccount(resolvedUid) : false;
      if (result && typeof result === "object") {
        return {
          ...result,
          ok: Boolean(result.ok ?? result.deleted),
          uid: result.uid || resolvedUid,
          deleted: Boolean(result.deleted),
        };
      }
      return { ok: Boolean(result), uid: resolvedUid, deleted: Boolean(result) };
    },
    dy_verify_accounts: (args) => handleVerifyAccounts(args),

    dy_create_publish_task: (args) => handleCreatePublishTask(args),
    dy_list_publish_tasks: (args) => handleListPublishTasks(args, false),
    dy_cancel_publish_task: (args) => handleCancelPublishTask(args, false),
    dy_resume_account_queue: (args) => {
      const uid = resolveUidOrThrow(args.uid || args.account, "uid or account");
      return {
        ...db.resumeAccountQueue(uid),
        nudged: tryNudgeWorker(),
      };
    },
    dy_pause_publish_queue: (args) => {
      const reason = String(args.reason || "").trim();
      if (typeof publishWorker?.pauseQueue === "function") {
        return publishWorker.pauseQueue(reason);
      }
      const pause = writePublishPause(config?.workDir, {
        paused: true,
        by: "user",
        reason: reason || "手动暂停发布队列",
        timezone: config?.timezone || "Asia/Shanghai",
      });
      return { ok: true, pause };
    },
    dy_resume_publish_queue: () => {
      if (typeof publishWorker?.resumeQueue === "function") {
        return publishWorker.resumeQueue();
      }
      const pause = clearPublishPause(config?.workDir, {
        by: "user",
        timezone: config?.timezone || "Asia/Shanghai",
      });
      return { ok: true, pause, nudged: tryNudgeWorker() };
    },
    dy_retry_failed_tasks: (args) => {
      const uid = resolveOptionalUid(args.uid, args.account) || "";
      const localIds = Array.isArray(args.localIds) && args.localIds.length > 0
        ? args.localIds.map((x) => String(x || "").trim()).filter(Boolean)
        : null;
      const includeUnknownSentinel = Boolean(args.includeUnknownSentinel);
      if (typeof publishWorker?.retryFailedTasks === "function") {
        return publishWorker.retryFailedTasks({ uid, localIds, includeUnknownSentinel });
      }
      const res = db.requeueFailedTasks({ uid, localIds, includeUnknownSentinel });
      const pause = config?.workDir ? readPublishPause(config.workDir) : null;
      const nudged = res.requeuedCount > 0 && !pause?.paused ? tryNudgeWorker() : false;
      return { ...res, paused: Boolean(pause?.paused), nudged };
    },

    dy_sync_posts: (args) => {
      const svc = requireService(syncService, "syncService");
      const uids = resolveUidList(args.uids, args.accounts);
      const limit = args.limit ?? config?.sync?.defaultLimit ?? 40;
      const postRangeType = args.postRangeType ?? "latest";
      if (args.wait) {
        return requireService(svc, "syncService", "syncAccountsNow").syncAccountsNow(uids, {
          limit,
          postRangeType,
        });
      }
      return requireService(svc, "syncService", "startPostSync").startPostSync({
        uids,
        limit,
        postRangeType,
      });
    },
    dy_list_posts: (args) => db.listPosts({
      uid: resolveOptionalUid(args.uid, args.account),
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 50,
      sortBy: args.sortBy ?? "postTime",
      sortOrder: args.sortOrder ?? "desc",
      onlyGoods: args.onlyGoods,
      onlyPunish: args.onlyPunish,
      keyword: args.keyword,
    }),
    dy_get_post: (args) => handleGetPost(args, true),
    dy_check_cart_goods: (args) => requireService(syncService, "syncService", "checkCartGoods")
      .checkCartGoods({
        uids: args.uids || args.accounts ? resolveUidList(args.uids, args.accounts) : undefined,
        postIds: args.postIds,
        hours: args.hours,
        forceSync: Boolean(args.forceSync),
      }),
    dy_set_post_visibility: (args) => handleSetVisibility(args, true),

    dy_sync_comments: (args) => requireService(commentService, "commentService", "syncComments")
      .syncComments({
        uids: args.uids || args.accounts ? resolveUidList(args.uids, args.accounts) : undefined,
        postIds: args.postIds,
        limitPerPost: args.limitPerPost ?? config?.comments?.defaultLimitPerPost ?? 20,
        maxPostsPerAccount: args.maxPostsPerAccount ?? config?.comments?.maxPostsPerAccount ?? 20,
        includeReplies: args.includeReplies !== false,
      }),
    dy_list_comments: (args) => handleListComments(args, true),
    dy_comment_summary: (args) => handleCommentSummary(args, true),
    dy_post_comment: (args) => requireService(commentService, "commentService", "postComment")
      .postComment({
        uid: resolveUidOrThrow(args.uid || args.account, "uid or account"),
        postId: requireStringParam(args.postId, "postId"),
        content: requireStringParam(args.content ?? args.text, "content"),
      }),
    dy_reply_comment: (args) => requireService(commentService, "commentService", "replyComment")
      .replyComment({
        uid: resolveUidOrThrow(args.uid || args.account, "uid or account"),
        commentId: requireStringParam(args.commentId, "commentId"),
        content: requireStringParam(args.content ?? args.text, "content"),
        postId: args.postId,
      }),
    dy_like_comment: (args) => requireService(commentService, "commentService", "likeComment")
      .likeComment({
        uid: resolveUidOrThrow(args.uid || args.account, "uid or account"),
        commentId: requireStringParam(args.commentId, "commentId"),
        cancel: Boolean(args.cancel),
        postId: args.postId,
      }),
    dy_delete_comment: (args) => requireService(commentService, "commentService", "deleteComment")
      .deleteComment({
        uid: resolveUidOrThrow(args.uid || args.account, "uid or account"),
        commentId: requireStringParam(args.commentId, "commentId"),
        postId: args.postId,
        needBlock: Boolean(args.needBlock),
      }),
    dy_create_post_comment_task: (args) => handleBatchCommentTask("createPostCommentTask", args),
    dy_create_reply_comment_task: (args) => handleBatchCommentTask("createReplyCommentTask", args),
    dy_get_batch_task: (args) => handleGetBatchTask(args),
    dy_list_batch_task_records: (args) => handleListBatchTaskRecords(args),

    // --- Optional Vcat compatibility aliases (active only when vcatCompat: true) ---
    vcat_list_accounts: (args) => db.listAccounts({ platform: args.platform, pageSize: args.pageSize ?? 100 }),
    vcat_list_posts: (args) => db.listPosts({
      uid: resolveUidOrThrow(args.uid, "uid"),
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 50,
      sortBy: args.sortBy ?? "postTime",
      sortOrder: args.sortOrder ?? "desc",
    }),
    vcat_get_post: (args) => handleGetPost(args, false),
    vcat_get_post_sync: () => (
      typeof syncService?.getPostSync === "function"
        ? syncService.getPostSync()
        : db.getSyncState()
    ),
    vcat_start_post_sync: (args) => requireService(syncService, "syncService", "startPostSync")
      .startPostSync({
        uids: resolveUidList(args.uids, args.accounts),
        postRangeType: args.postRangeType ?? "latest",
        limit: args.limit ?? 25,
        daily: Boolean(args.daily),
        maxRun: args.maxRun ?? 1,
        errorNotice: Boolean(args.errorNotice),
      }),
    vcat_list_publish_tasks: (args) => handleListPublishTasks(args, true),
    vcat_create_publish_task: (args) => handleCreatePublishTask(args),
    vcat_cancel_publish_task: (args) => handleCancelPublishTask(args, true),
    vcat_create_update_visible_single_task: (args) => {
      const svc = requireService(visibilityService, "visibilityService", "createUpdateVisibleSingleTask");
      const uid = resolveUidOrThrow(args.uid, "uid");
      if (!Array.isArray(args.postIds) || args.postIds.length === 0) {
        throw new RpcParamError("Missing required parameter: postIds (non-empty array)");
      }
      return svc.createUpdateVisibleSingleTask({ ...args, uid });
    },
    vcat_get_batch_task: (args) => handleGetBatchTask(args),
    vcat_list_batch_task_records: (args) => handleListBatchTaskRecords({
      ...args,
      pageSize: args.pageSize ?? 10,
    }),
    vcat_set_post_visibility: (args) => handleSetVisibility(args, false),
    vcat_verify_accounts: (args) => handleVerifyAccounts(args),
    vcat_list_punish_feeds: (args) => db.listPunishFeeds({
      uid: resolveOptionalUid(args.uid, args.account),
      platform: args.platform,
      onlyUndeleted: args.onlyUndeleted !== false,
      page: args.page ?? 1,
      pageSize: args.pageSize ?? 100,
    }),
    vcat_list_comments: (args) => handleListComments(args, false),
    vcat_get_comment_summary: (args) => handleCommentSummary(args, false),
    vcat_reply_comment: (args) => requireService(commentService, "commentService", "replyComment")
      .replyComment({
        uid: resolveUidOrThrow(args.uid, "uid"),
        commentId: requireStringParam(args.commentId, "commentId"),
        content: requireStringParam(args.content ?? args.text, "content"),
        postId: args.postId,
      }),
    vcat_like_comment: (args) => requireService(commentService, "commentService", "likeComment")
      .likeComment({
        uid: resolveUidOrThrow(args.uid, "uid"),
        commentId: requireStringParam(args.commentId, "commentId"),
        cancel: Boolean(args.cancel),
        postId: args.postId,
      }),
    vcat_set_top_comment: (args) => requireService(commentService, "commentService", "setTopComment")
      .setTopComment({
        uid: resolveUidOrThrow(args.uid, "uid"),
        commentId: requireStringParam(args.commentId, "commentId"),
        postId: args.postId,
      }),
    vcat_create_post_comment_task: (args) => handleBatchCommentTask("createPostCommentTask", args),
    vcat_create_reply_comment_task: (args) => handleBatchCommentTask("createReplyCommentTask", args),
  };

  async function callTool(name, rawArgs = {}) {
    if (!allowedToolNames.has(name) || typeof handlers[name] !== "function") {
      throw new RpcParamError(`Unknown tool: ${name}`, -32601);
    }
    const cleanArgs = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? rawArgs
      : {};
    return handlers[name](cleanArgs);
  }

  return {
    callTool,
    buildHealthPayload,
    buildStatusPayload,
    tools,
    vcatCompat: Boolean(vcatCompat),
  };
}

export function createMcpHandler(opts = {}) {
  const router = createToolRouter(opts);
  const serverVersion = opts.serverVersion || "1.0.0";

  async function handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      };
    }

    const { id = null, method, params } = msg;
    const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined;

    if (typeof method !== "string" || !method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Missing method" },
      };
    }

    if (method === "notifications/initialized" || (isNotification && method.startsWith("notifications/"))) {
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "douyin-creator-mcp",
            version: serverVersion,
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: router.tools },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      if (typeof toolName !== "string" || !toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing params.name" },
        };
      }
      try {
        const data = await router.callTool(toolName, params?.arguments ?? {});
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data) }],
            isError: false,
          },
        };
      } catch (err) {
        if (err instanceof RpcParamError) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: err.rpcCode, message: err.message },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: String(err?.message || err),
                }),
              },
            ],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return {
    handleRpcMessage,
    tools: router.tools,
    dispatchTool: router.callTool,
    router,
    buildHealthPayload: router.buildHealthPayload,
    buildStatusPayload: router.buildStatusPayload,
    onShutdown: opts.onShutdown || null,
  };
}
