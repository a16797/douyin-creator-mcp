/**
 * Config-driven multi-slot Douyin publish worker.
 *
 * Features:
 *   - Configurable queue concurrency (`maxConcurrency: 1..3`, default `1`):
 *     parallel across DIFFERENT accounts, strictly serialized per account/EGO profile
 *   - Round-robin account interleaving + configurable pacing throttle with jitter
 *   - 3-bucket failure classification:
 *       A) Account blocker (auth/captcha/cart_blocked/anchor/sentinel) -> freeze account only
 *       B) Permanent item error (missing file, PRODUCT_CLOSED, CART_PRICE_MISMATCH) -> skip item, no retry/freeze/breaker
 *       C) Safe pre-submit transient error (confirmed `sentinelPresent === false` & no awemeId)
 *          -> exponential backoff auto-retry (`retryDelaySec * retryBackoffFactor^n`), requeued behind fresh tasks
 *   - Global consecutive-failure circuit breaker (`pauseAfterFailures` -> `publish_pause.json`)
 *   - Atomic `onlyPublishing` write-back, real-time `progress.jsonl` tailing, CDP anchor proof,
 *     sentinel crash protection, and dry-run safety.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  clearPublishPause,
  formatIsoInTimezone,
  readPublishPause,
  safeJson,
  writePublishPause,
} from "../config.mjs";
import { PUBLISHER_MODULE_PATH } from "../ego/publisher.mjs";
import { runEgoModuleSubprocess } from "../ego/subprocess.mjs";

export const PUBLISH_RUNS_DIR = "publish-runs";
export const SUBMIT_SENTINEL_NAME = "submitting-sentinel.json";
export const DEFAULT_PUBLISH_RUNS_RETENTION_DAYS = 7;
export const DEFAULT_PUBLISH_RUNS_KEEP_MIN = 20;
const PRUNE_INTERVAL_MS = 6 * 3600 * 1000;

/**
 * Prune expired `publish-runs/<runDir>` directories to bound long-running disk usage.
 * Always keeps the newest `keepMinDirs` directories, anything within `retentionDays`,
 * currently active run directories, and any directory holding a sentinel for a protected task.
 */
export function pruneOldPublishRuns(
  runsDir,
  {
    retentionDays = DEFAULT_PUBLISH_RUNS_RETENTION_DAYS,
    keepMinDirs = DEFAULT_PUBLISH_RUNS_KEEP_MIN,
    protectedLocalIds = new Set(),
    activeDirNames = new Set(),
    nowMs = Date.now(),
  } = {},
) {
  const result = { scanned: 0, removed: 0, skippedProtected: 0, kept: 0 };
  if (!runsDir || !fs.existsSync(runsDir) || !(retentionDays > 0)) return result;
  const cutoffMs = nowMs - retentionDays * 24 * 3600 * 1000;
  let entries;
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return result;
  }
  const dirs = [];
  for (const e of entries) {
    const full = path.join(runsDir, e.name);
    try {
      dirs.push({ name: e.name, full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // ignore vanished directory
    }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  result.scanned = dirs.length;

  const prot = protectedLocalIds instanceof Set ? protectedLocalIds : new Set(protectedLocalIds || []);
  const active = activeDirNames instanceof Set ? activeDirNames : new Set(activeDirNames || []);

  const hasProtectedSentinel = (dirPath) => {
    try {
      for (const sub of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        if (fs.existsSync(path.join(dirPath, sub.name, SUBMIT_SENTINEL_NAME)) && prot.has(sub.name)) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  };

  for (let i = 0; i < dirs.length; i += 1) {
    const d = dirs[i];
    if (i < keepMinDirs || d.mtimeMs >= cutoffMs || active.has(d.name)) {
      result.kept += 1;
      continue;
    }
    if (hasProtectedSentinel(d.full)) {
      result.skippedProtected += 1;
      continue;
    }
    try {
      fs.rmSync(d.full, { recursive: true, force: true });
      result.removed += 1;
    } catch {
      result.skippedProtected += 1;
    }
  }
  return result;
}

const RESULT_PREFIX = "DOUYIN_MCP_EGO_RESULT:";
const AWEME_ID_RE = /^\d{15,22}$/;

const FREEZE_STATUSES = new Set([
  "PUBLISHED_WITHOUT_ANCHOR",
  "NEEDS_HUMAN",
  "CART_BLOCKED",
  "STOPPED_DIRTY_DRAFT_FROM_PREV_ITEM",
  "EGO_SUBMIT_STATE_UNKNOWN",
  "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
]);

const FREEZE_STAGES = new Set([
  "home_auth",
  "home_identity",
  "manage_auth",
  "batch_manage_auth",
  "draft_auth",
  "draft_exists",
  "dirty_draft_from_prev_item",
  "upload_select_auth",
  "upload_form_auth",
  "cart_blocked",
  "post_submit_auth",
  "post_submit_manage_auth",
  "post_submit_manage_auth_retry",
  "post_submit_unconfirmed",
  "post_submit_exception",
  "published_without_anchor",
  "post_submit_cart_blocked",
]);

const PERMANENT_ITEM_STATUSES = new Set([
  "PRODUCT_CLOSED",
  "CART_PRICE_MISMATCH",
]);

const PERMANENT_ITEM_STAGES = new Set([
  "pre_validate",
  "cart_product_closed",
  "cart_price_mismatch",
]);

function toCleanString(value, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function safeSlug(input) {
  const cleaned = String(input || "item")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 48);
  return cleaned || "item";
}

function getTaskLocalId(task) {
  return toCleanString(task?.localId ?? task?.local_id);
}

function getTaskRetryCount(task) {
  const num = Number(task?.retryCount ?? task?.retryTimes ?? task?.retry_count);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

function getTaskMaxRetries(task, fallback = DEFAULT_CONFIG.publish?.maxRetries ?? 2) {
  const raw = task?.maxRetries ?? task?.max_retries;
  if (raw !== undefined && raw !== null && raw !== "") {
    const num = Number(raw);
    if (Number.isFinite(num) && num >= 0) {
      return Math.trunc(num);
    }
  }
  const fb = Number(fallback);
  return Number.isFinite(fb) && fb >= 0 ? Math.trunc(fb) : 2;
}

function extractUrlProductId(rawUrl) {
  try {
    const params = new URL(toCleanString(rawUrl)).searchParams;
    return params.get("id") || params.get("product_id") || "";
  } catch {
    return "";
  }
}

function safeFormatIso(value, timezone) {
  try {
    return formatIsoInTimezone(value, timezone);
  } catch {
    return formatIsoInTimezone(new Date(), timezone);
  }
}

function normalizeAccountMeta(uid, account) {
  const raw = account && typeof account === "object" ? account : {};
  const cleanUid = toCleanString(uid || raw.uid);
  const profileId = toCleanString(raw.egoProfile ?? raw.ego_profile ?? raw.profileId);
  const douyinId = toCleanString(raw.douyinId ?? raw.douyin_id);
  const accountName = toCleanString(
    raw.accountKey ?? raw.account_key ?? raw.displayName ?? raw.display_name ?? raw.nickname,
    cleanUid || "account",
  );
  const slug = safeSlug(raw.slug || accountName || cleanUid || "acct");

  return {
    uid: cleanUid,
    accountName,
    douyinId,
    profileId,
    slug,
  };
}

/**
 * Normalize a DB publish task row into an item descriptor consumed by
 * `runDouyinPublisher` (`batch_publish`).
 */
export function mapTaskToEgoItem(task, runDir = null) {
  const localId = getTaskLocalId(task);
  const source = task?._source && typeof task._source === "object" ? task._source : {};
  const platformOptions =
    safeJson(task?.platformOptions ?? task?.platform_options_json ?? source.formData, {}) || {};
  const meta =
    safeJson(task?.meta ?? task?.dyHubMeta ?? task?.meta_json ?? task?.dy_hub_meta_json, {}) || {};
  const tags = safeJson(task?.tags ?? task?.tags_json, []);
  const promo0 = Array.isArray(platformOptions?.CAT_shop?.promotions)
    ? platformOptions.CAT_shop.promotions[0] || {}
    : {};

  const videoPath = toCleanString(task?.videoPath ?? task?.video_path ?? source.videoPath);
  const productUrl = toCleanString(meta.productUrl ?? promo0.link ?? promo0.url);
  const hasCatShop = Boolean(
    platformOptions?.CAT_shop &&
      (typeof platformOptions.CAT_shop !== "object" ||
        Object.keys(platformOptions.CAT_shop).length > 0),
  );
  const rawVis = Number(
    platformOptions?.visibility_type ??
      platformOptions?.visibilityType ??
      meta.visibilityType ??
      0,
  );
  const scheduleType = toCleanString(task?.scheduleType ?? task?.schedule_type, "now").toLowerCase();
  const rawScheduleTime = task?.scheduleTime ?? task?.schedule_time ?? meta.scheduleTime ?? null;

  const itemDir = runDir ? path.join(runDir, safeSlug(localId || "item")) : null;
  const resolveShot = (metaKey, filename) =>
    meta[metaKey] || (itemDir ? path.join(itemDir, filename) : null);

  const packageName = toCleanString(
    meta.packageName ??
      task?.batchName ??
      task?.batch_name ??
      task?.batchSource ??
      task?.batch_source ??
      localId,
  );

  const coverVertical =
    meta.coverVerticalPath ??
    task?.coverPath ??
    task?.cover_path ??
    task?.cover ??
    platformOptions?.CAT_cover ??
    null;
  const coverHorizontal =
    meta.coverHorizontalPath ??
    task?.cover2Path ??
    task?.cover2_path ??
    task?.cover2 ??
    platformOptions?.CAT_cover2 ??
    null;

  const requireCart =
    meta.requireCart !== undefined
      ? Boolean(meta.requireCart)
      : (platformOptions?.CAT_linkType === "shop" && hasCatShop) || Boolean(productUrl);

  const rawTiers = Array.isArray(meta.tierPrices)
    ? meta.tierPrices
    : Array.isArray(meta.allowedPrices)
      ? meta.allowedPrices
      : [];
  const tierPrices = rawTiers.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);

  return {
    localId,
    packageName,
    videoPath,
    productUrl,
    key: String(
      meta.key ??
        meta.submitKey ??
        (videoPath ? `${packageName}#${path.basename(videoPath)}` : localId),
    ),
    title: toCleanString(task?.title ?? platformOptions?.item_title),
    desc: toCleanString(task?.desc ?? task?.desc_text ?? platformOptions?.text),
    topics: Array.isArray(tags) ? tags : [],
    coverVerticalPath: coverVertical ? String(coverVertical) : null,
    coverHorizontalPath: coverHorizontal ? String(coverHorizontal) : null,
    requireCart,
    visibilityType: rawVis === 1 || rawVis === 2 ? rawVis : 0,
    productUrlFallback: meta.productUrlFallback ? toCleanString(meta.productUrlFallback) : null,
    productId: toCleanString(meta.productId ?? promo0.productId ?? extractUrlProductId(productUrl)),
    expectedPrice: meta.expectedPrice !== undefined ? meta.expectedPrice : null,
    ...(tierPrices.length ? { tierPrices } : {}),
    productKeywords: Array.isArray(meta.productKeywords) ? meta.productKeywords : [],
    shortTitle: toCleanString(meta.shortTitle ?? promo0.shortTitle ?? platformOptions?.CAT_shortTitle),
    scheduleTime:
      scheduleType === "schedule" || scheduleType === "timing" || Boolean(rawScheduleTime)
        ? rawScheduleTime || null
        : null,
    dryRunStopBeforePublish: Boolean(meta.dryRunStopBeforePublish),
    keepSpaceOnDryRun: Boolean(meta.keepSpaceOnDryRun),
    beforePublishScreenshot: resolveShot("beforePublishScreenshot", "before-publish.png"),
    verifyScreenshot: resolveShot("verifyScreenshot", "verify-manage.png"),
    errorScreenshot: resolveShot("errorScreenshot", "error.png"),
    submittingSentinelPath: resolveShot("submittingSentinelPath", SUBMIT_SENTINEL_NAME),
  };
}

/**
 * Build the full `batch_publish` payload passed to `runDouyinPublisher`.
 */
export function buildEgoBatchPayload({
  uid,
  account,
  tasks,
  progressFile,
  runDir = null,
  minItemCycleMs = 0,
  itemJitterMs = 0,
}) {
  const acct = normalizeAccountMeta(uid, account);
  const items = (tasks || []).map((task) => mapTaskToEgoItem(task, runDir));
  const firstMeta =
    safeJson(
      tasks?.[0]?.meta ??
        tasks?.[0]?.dyHubMeta ??
        tasks?.[0]?.meta_json ??
        tasks?.[0]?.dy_hub_meta_json,
      {},
    ) || {};
  const accountName = acct.accountName || toCleanString(firstMeta.accountKey) || acct.uid;
  const suffix = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;

  return {
    action: "batch_publish",
    uid: acct.uid,
    accountName,
    douyinId: acct.douyinId || toCleanString(firstMeta.douyinId),
    profileId: acct.profileId || toCleanString(firstMeta.egoProfile),
    progressFile,
    items,
    spaceName: `douyin-publish-${safeSlug(accountName)}-${items.length}items-${suffix}`,
    errorScreenshot: runDir ? path.join(runDir, "batch-error.png") : null,
    paceFromFinish: true,
    minItemCycleMs: Math.max(0, Number(minItemCycleMs) || 0),
    itemJitterMs: Math.max(0, Number(itemJitterMs) || 0),
  };
}

/**
 * Classify a single publish item result into a DB patch + freeze/retry/breaker directive.
 *
 * Strict 3-bucket failure policy:
 *   - Bucket A (Account Blocker: auth/captcha/cart_blocked/anchor/sentinelPresent===true):
 *       terminal fail + freeze ONLY this account + count toward global breaker
 *   - Bucket B (Permanent Item Error: pre_validate, PRODUCT_CLOSED, non-handoff CART_PRICE_MISMATCH):
 *       terminal fail + 0 auto-retry + NO freeze + NO global breaker increment
 *   - Bucket C (Safe Pre-Submit Transient Failure: strictly `sentinelPresent === false && !awemeId`):
 *       if `retryCount < maxRetries` -> requeue as `待发布` with exponential backoff `nextRetryAt`;
 *       once retries exhausted -> terminal `FAILED_ITEM` + count toward global breaker
 */
export function classifyPublishOutcome(
  itemRes,
  task,
  {
    timezone = DEFAULT_CONFIG.timezone || "Asia/Shanghai",
    nowMs = Date.now(),
    nowIso = formatIsoInTimezone(new Date(nowMs), timezone),
    requireCart = true,
    sentinelPresent = null,
    submittingSentinelPath = null,
    defaultMaxRetries = DEFAULT_CONFIG.publish?.maxRetries ?? 2,
    retryDelaySec = DEFAULT_CONFIG.publish?.retryDelaySec ?? 60,
    retryBackoffFactor = DEFAULT_CONFIG.publish?.retryBackoffFactor ?? 2,
  } = {},
) {
  const currentRetry = getTaskRetryCount(task);
  const maxRetries = getTaskMaxRetries(task, defaultMaxRetries);
  const status = toCleanString(itemRes?.status);
  const stage = toCleanString(itemRes?.stage);

  const candidateIds = [
    ...(Array.isArray(itemRes?.douyinItemIds) ? itemRes.douyinItemIds : []),
    itemRes?.postId,
    itemRes?.awemeId,
    itemRes?.itemId,
  ];
  const awemeId =
    candidateIds.map((id) => toCleanString(id)).find((id) => AWEME_ID_RE.test(id)) || null;

  const anchor =
    itemRes?.anchorVerified === true
      ? true
      : itemRes?.anchorVerified === false
        ? false
        : null;

  const shopDraftId = itemRes?.shopDraftId ?? null;
  const spaceName = itemRes?.spaceName ?? null;
  const handedOff = Boolean(itemRes?.handedOff);
  const rawError = toCleanString(itemRes?.error || itemRes?.reason);

  const sentinelMeta = {
    ...(sentinelPresent !== null ? { sentinelPresent } : {}),
    ...(submittingSentinelPath ? { submittingSentinelPath } : {}),
  };

  const makeDecision = (
    outcome,
    freeze,
    freezeReason,
    handoffSpaceName,
    countsTowardBreaker,
    patch,
    raw,
  ) => ({
    outcome,
    freeze,
    freezeReason,
    handoffSpaceName,
    countsTowardBreaker: Boolean(countsTowardBreaker),
    patch: {
      ...patch,
      updatedAt: nowIso,
      rawResult: raw,
      rawResultJson: JSON.stringify(raw),
    },
  });

  const makeFailure = (
    outcome,
    errorCategory,
    reason,
    freeze,
    freezeReason,
    handoffSpaceName,
    postId,
    anchorValue,
    countsTowardBreaker,
  ) => {
    const finalRetry = Math.max(currentRetry, maxRetries);
    return makeDecision(
      outcome,
      freeze,
      freezeReason,
      handoffSpaceName,
      countsTowardBreaker,
      {
        status: "发布失败",
        statusCode: "4",
        postId: postId || "",
        anchorVerified: anchorValue,
        anchor_verified: anchorValue,
        shopDraftId: shopDraftId || "",
        retryCount: finalRetry,
        retryTimes: finalRetry,
        nextRetryAt: "",
        failReason: reason,
        errorCategory,
        handoffSpaceName: handoffSpaceName || "",
      },
      {
        ...itemRes,
        ...sentinelMeta,
        postId: postId ?? null,
        anchorVerified: anchorValue,
        shopDraftId,
        handoffSpaceName,
        retryTimes: finalRetry,
        errorMessage: reason,
      },
    );
  };

  if (status === "SKIPPED_ACCOUNT_FROZEN") {
    const reason = itemRes?.freezeReason || rawError || "account_frozen";
    const handoffSpace = handedOff ? spaceName : null;
    return makeDecision(
      "REQUEUED_FROZEN",
      true,
      reason,
      handoffSpace,
      false,
      {
        status: "待发布",
        statusCode: "0",
        nextRetryAt: "",
        failReason: "",
        errorCategory: "ACCOUNT_FROZEN",
        handoffSpaceName: handoffSpace || "",
      },
      { ...itemRes, requeuedAfterFreeze: true },
    );
  }

  if (status === "DRY_RUN_STOPPED_BEFORE_PUBLISH" || itemRes?.dryRun === true) {
    return makeDecision(
      "DRY_RUN",
      false,
      null,
      null,
      false,
      {
        status: "已取消",
        statusCode: "5",
        postId: "",
        anchorVerified: null,
        anchor_verified: null,
        shopDraftId: shopDraftId || "",
        retryCount: 0,
        retryTimes: 0,
        nextRetryAt: "",
        failReason: "DRY_RUN_STOPPED_BEFORE_PUBLISH",
        errorCategory: "DRY_RUN",
        handoffSpaceName: handedOff ? spaceName || "" : "",
      },
      { ...itemRes, dryRun: true },
    );
  }

  if (status === "PUBLISHED_WITHOUT_ANCHOR" || (itemRes?.ok && requireCart && anchor === false)) {
    const reason = `PUBLISHED_WITHOUT_ANCHOR: ${rawError || "作品已发布但未携带有效商品锚点"}`;
    return makeFailure(
      "PUBLISHED_WITHOUT_ANCHOR",
      "PUBLISHED_WITHOUT_ANCHOR",
      reason,
      true,
      reason,
      spaceName,
      awemeId,
      false,
      true,
    );
  }

  if (itemRes?.ok && (!requireCart || anchor !== false) && awemeId) {
    const publishedIso = itemRes?.publishedAt
      ? safeFormatIso(itemRes.publishedAt, timezone)
      : nowIso;
    return makeDecision(
      "SUCCESS",
      false,
      null,
      null,
      false,
      {
        status: "发布成功",
        statusCode: "2",
        postId: awemeId,
        anchorVerified: anchor,
        anchor_verified: anchor,
        shopDraftId: shopDraftId || "",
        nextRetryAt: "",
        failReason: "",
        errorCategory: "",
        handoffSpaceName: "",
        postEndTime: publishedIso,
      },
      {
        ...itemRes,
        postId: awemeId,
        anchorVerified: anchor,
        shopDraftId,
        postEndTime: publishedIso,
      },
    );
  }

  if (itemRes?.ok && !awemeId) {
    const reason = `MISSING_AWEME_ID: 发布返回 ok 但未拿到有效作品 ID (${status || "unknown"})`;
    return makeFailure(
      "MISSING_AWEME_ID",
      "MISSING_AWEME_ID",
      reason,
      true,
      reason,
      handedOff ? spaceName : null,
      "",
      null,
      true,
    );
  }

  const category = status || stage || "PUBLISH_FAILED";
  const reason = rawError ? `${category}: ${rawError}` : category;

  // Bucket A: Account blocker (including confirmed sentinel presence after failure)
  const shouldFreeze = Boolean(
    itemRes?.frozen ||
      handedOff ||
      sentinelPresent === true ||
      FREEZE_STATUSES.has(status) ||
      FREEZE_STAGES.has(stage),
  );
  if (shouldFreeze) {
    return makeFailure(
      "FAILED_FREEZE",
      category,
      reason,
      true,
      itemRes?.freezeReason || reason,
      handedOff ? spaceName : null,
      awemeId,
      anchor,
      true,
    );
  }

  // Bucket B: Permanent single-item error (never auto-retry, never freeze, never trip breaker)
  const isPermanentItem = Boolean(
    itemRes?.preValidateFailed ||
      PERMANENT_ITEM_STATUSES.has(status) ||
      PERMANENT_ITEM_STAGES.has(stage),
  );
  if (isPermanentItem) {
    return makeFailure(
      "FAILED_PERMANENT",
      category,
      reason,
      false,
      null,
      null,
      awemeId,
      anchor,
      false,
    );
  }

  // Bucket C: Confirmed pre-submit transient error -> auto-retry with exponential backoff
  if (sentinelPresent === false && !awemeId && currentRetry < maxRetries) {
    const nextRetryCount = currentRetry + 1;
    const baseDelay = Math.max(0, Number(retryDelaySec) || 0);
    const factor = Math.max(1, Number(retryBackoffFactor) || 1);
    const computedDelaySec = Math.round(baseDelay * Math.pow(factor, currentRetry));
    const nextRetryAt =
      computedDelaySec > 0
        ? formatIsoInTimezone(new Date(nowMs + computedDelaySec * 1000), timezone)
        : "";
    return makeDecision(
      "RETRY_SCHEDULED",
      false,
      null,
      null,
      false,
      {
        status: "待发布",
        statusCode: "0",
        postId: "",
        anchorVerified: null,
        anchor_verified: null,
        shopDraftId: shopDraftId || "",
        retryCount: nextRetryCount,
        retryTimes: nextRetryCount,
        nextRetryAt,
        failReason: reason,
        errorCategory: category,
        handoffSpaceName: "",
      },
      {
        ...itemRes,
        ...sentinelMeta,
        sentinelPresent: false,
        retryScheduled: true,
        retryCount: nextRetryCount,
        maxRetries,
        retryDelaySec: computedDelaySec,
        nextRetryAt,
        errorMessage: reason,
      },
    );
  }

  // Exhausted retries (or sentinel status unknown -> fail-closed without auto-retry)
  return makeFailure(
    "FAILED_ITEM",
    category,
    reason,
    false,
    null,
    null,
    awemeId,
    anchor,
    true,
  );
}

/**
 * Spawn `ego-browser nodejs` subprocess invoking `runDouyinPublisher`.
 */
export async function runEgoBatchSubprocess(
  payload,
  {
    runDir,
    publisherModulePath = PUBLISHER_MODULE_PATH,
    egoBin = "ego-browser",
    timeoutMs,
  } = {},
) {
  const defaultBase = DEFAULT_CONFIG.publish?.egoBaseTimeoutSec ?? 180;
  const defaultPerItem = DEFAULT_CONFIG.publish?.egoPerItemTimeoutSec ?? 180;
  const effectiveTimeoutMs =
    timeoutMs ?? (defaultBase + (payload?.items?.length || 1) * defaultPerItem) * 1000;

  const targetDir =
    runDir ||
    (payload?.progressFile ? path.dirname(payload.progressFile) : null) ||
    path.join(process.cwd(), PUBLISH_RUNS_DIR, `run-${Date.now()}`);

  const result = await runEgoModuleSubprocess({
    modulePath: publisherModulePath,
    exportName: "runDouyinPublisher",
    payload,
    runDir: targetDir,
    resultPrefix: RESULT_PREFIX,
    timeoutMs: effectiveTimeoutMs,
    egoBin,
    keepDir: true,
    writeStdioLog: true,
    filePrefix: "ego-batch-",
  });

  if (result.parsed) {
    return result.data;
  }

  return {
    ok: false,
    status: result.timedOut ? "EGO_BATCH_TIMEOUT" : "EGO_SUBPROCESS_FAILED",
    stage: result.timedOut ? "subprocess_timeout" : "subprocess_exit",
    error: result.timedOut
      ? `ego-browser batch_publish 超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`
      : result.spawnErr
        ? String(result.spawnErr?.message || result.spawnErr)
        : `ego-browser exit=${result.code}: ${(result.stderr || result.stdout || "").slice(-500)}`,
    handedOff: false,
    frozen: false,
    freezeReason: null,
    items: [],
  };
}

export function createPublishWorker({
  db,
  config = DEFAULT_CONFIG,
  accountService = null,
  egoLock = null,
  runEgoBatch = runEgoBatchSubprocess,
  workDir = undefined,
  maxConcurrency = undefined,
  pollMs = undefined,
  warmChunkSize = undefined,
  minIntervalSec = undefined,
  intervalJitterSec = undefined,
  interleaveAccounts = undefined,
  maxRetries = undefined,
  retryDelaySec = undefined,
  retryBackoffFactor = undefined,
  pauseAfterFailures = undefined,
  slotStaggerMs = undefined,
  egoBaseTimeoutSec = undefined,
  egoPerItemTimeoutSec = undefined,
  progressPollMs = undefined,
  nowMsFn = () => Date.now(),
  randFn = () => Math.random(),
} = {}) {
  if (!db) {
    throw new Error("createPublishWorker requires { db }");
  }

  const lock =
    egoLock && typeof egoLock.withLock === "function"
      ? egoLock
      : { withLock: (_key, fn) => fn() };

  const timezone = toCleanString(config?.timezone, DEFAULT_CONFIG.timezone || "Asia/Shanghai");
  const egoBin = toCleanString(
    config?.browser?.egoBin,
    DEFAULT_CONFIG.browser?.egoBin || "ego-browser",
  );
  const resolvedWorkDir =
    workDir || config?.workDir || DEFAULT_CONFIG.workDir || process.cwd();

  const publishDefaults = DEFAULT_CONFIG.publish || {};
  const publishCfg = config?.publish || {};

  const resolvedMinIntervalSec = Math.max(
    0,
    Number(minIntervalSec ?? publishCfg.minIntervalSec ?? publishDefaults.minIntervalSec ?? 60),
  );

  const resolvedConfig = {
    maxConcurrency: Math.max(
      1,
      Math.min(
        3,
        Math.trunc(
          Number(
            maxConcurrency ??
              publishCfg.maxConcurrency ??
              publishDefaults.maxConcurrency ??
              1,
          ),
        ),
      ),
    ),
    pollMs: Math.max(
      20,
      Number(pollMs ?? publishCfg.pollMs ?? publishDefaults.pollMs ?? 3000),
    ),
    warmChunkSize: Math.max(
      1,
      Math.trunc(
        Number(warmChunkSize ?? publishCfg.warmChunkSize ?? publishDefaults.warmChunkSize ?? 1),
      ),
    ),
    minIntervalSec: resolvedMinIntervalSec,
    intervalJitterSec: Math.max(
      0,
      Number(
        intervalJitterSec ??
          publishCfg.intervalJitterSec ??
          publishDefaults.intervalJitterSec ??
          15,
      ),
    ),
    interleaveAccounts: Boolean(
      interleaveAccounts ??
        publishCfg.interleaveAccounts ??
        publishDefaults.interleaveAccounts ??
        true,
    ),
    maxRetries: Math.max(
      0,
      Math.min(
        10,
        Math.trunc(
          Number(maxRetries ?? publishCfg.maxRetries ?? publishDefaults.maxRetries ?? 2),
        ),
      ),
    ),
    retryDelaySec: Math.max(
      0,
      Number(retryDelaySec ?? publishCfg.retryDelaySec ?? publishDefaults.retryDelaySec ?? 60),
    ),
    retryBackoffFactor: Math.max(
      1,
      Number(
        retryBackoffFactor ??
          publishCfg.retryBackoffFactor ??
          publishDefaults.retryBackoffFactor ??
          2,
      ),
    ),
    pauseAfterFailures: Math.max(
      0,
      Math.trunc(
        Number(
          pauseAfterFailures ??
            publishCfg.pauseAfterFailures ??
            publishDefaults.pauseAfterFailures ??
            3,
        ),
      ),
    ),
    slotStaggerMs:
      slotStaggerMs !== undefined
        ? Math.max(0, Number(slotStaggerMs) || 0)
        : publishCfg.slotStaggerMs !== undefined
          ? Math.max(0, Number(publishCfg.slotStaggerMs) || 0)
          : resolvedMinIntervalSec === 0
            ? 0
            : 5000,
    egoBaseTimeoutSec: Math.max(
      10,
      Number(
        egoBaseTimeoutSec ??
          publishCfg.egoBaseTimeoutSec ??
          publishDefaults.egoBaseTimeoutSec ??
          180,
      ),
    ),
    egoPerItemTimeoutSec: Math.max(
      10,
      Number(
        egoPerItemTimeoutSec ??
          publishCfg.egoPerItemTimeoutSec ??
          publishDefaults.egoPerItemTimeoutSec ??
          180,
      ),
    ),
    progressPollMs: Math.max(
      0,
      Number(
        progressPollMs ?? publishCfg.progressPollMs ?? publishDefaults.progressPollMs ?? 250,
      ),
    ),
  };

  let running = false;
  let pollTimer = null;
  let nudgePending = false;
  let slotSeq = 0;
  let lastPublishCompletedAt = 0;
  let globalJitterRatio = 0;
  let lastSlotLaunchedAt = 0;
  let lastAccountUid = "";
  let claimChain = Promise.resolve();

  const activeSlots = new Map();
  const activeUids = new Set();
  const activeBatches = new Map();
  const sleepCancels = new Set();
  const lastPublishCompletedAtByUid = new Map();
  const jitterRatioByUid = new Map();
  let failStreak = [];

  const stats = {
    batchesRun: 0,
    itemsSucceeded: 0,
    itemsFailed: 0,
    itemsRetried: 0,
    itemsRequeuedFrozen: 0,
    itemsDryRun: 0,
    accountsFrozen: 0,
    circuitBreakerTrips: 0,
    lastBatchAt: null,
    lastError: null,
  };

  function sampleJitterRatio() {
    const rawRand = Number(randFn());
    return Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0;
  }

  function getNextAllowedAtForUid(uid = "") {
    if (resolvedConfig.minIntervalSec <= 0) {
      return 0;
    }
    if (resolvedConfig.maxConcurrency <= 1 || !uid) {
      if (!lastPublishCompletedAt) return 0;
      const waitSec =
        resolvedConfig.minIntervalSec + globalJitterRatio * resolvedConfig.intervalJitterSec;
      return lastPublishCompletedAt + Math.round(waitSec * 1000);
    }
    const lastUidAt = lastPublishCompletedAtByUid.get(uid) || 0;
    if (!lastUidAt) return 0;
    const ratio = jitterRatioByUid.get(uid) ?? 0;
    const waitSec = resolvedConfig.minIntervalSec + ratio * resolvedConfig.intervalJitterSec;
    return lastUidAt + Math.round(waitSec * 1000);
  }

  function getPacingRemainingMsForUid(uid = "") {
    const nextAt = getNextAllowedAtForUid(uid);
    return nextAt > 0 ? Math.max(0, nextAt - nowMsFn()) : 0;
  }

  function markPublishCompleted(uid = "") {
    const now = nowMsFn();
    const ratio = sampleJitterRatio();
    lastPublishCompletedAt = now;
    globalJitterRatio = ratio;
    if (uid) {
      lastPublishCompletedAtByUid.set(uid, now);
      jitterRatioByUid.set(uid, ratio);
    }
  }

  function cancellableSleep(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (completed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sleepCancels.delete(cancel);
        resolve(completed);
      };
      const cancel = () => finish(false);
      sleepCancels.add(cancel);
      const timer = setTimeout(() => finish(true), ms);
      timer.unref?.();
    });
  }

  async function waitForPacing(uid = "") {
    for (;;) {
      const remaining = getPacingRemainingMsForUid(uid);
      if (remaining <= 0) return true;
      const nap = Math.min(remaining, Math.max(20, resolvedConfig.pollMs));
      const completed = await cancellableSleep(nap);
      if (!completed) return false;
    }
  }

  function runClaimSerialized(fn) {
    const next = claimChain.then(fn, fn);
    claimChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async function resolveAccountMeta(uid, claimedAccount) {
    const cleanUid = toCleanString(uid || claimedAccount?.uid);
    let base = normalizeAccountMeta(cleanUid, claimedAccount);

    if (!base.profileId || !base.douyinId || base.accountName === cleanUid) {
      let lookup = null;
      if (accountService && typeof accountService.resolveAccount === "function") {
        lookup = await accountService.resolveAccount(cleanUid);
      } else if (typeof db.getAccount === "function") {
        lookup = db.getAccount(cleanUid);
      } else if (typeof db.listAccounts === "function") {
        const list = db.listAccounts({ pageSize: 500 })?.list || [];
        lookup = list.find((acct) => toCleanString(acct.uid) === cleanUid) || null;
      }

      if (lookup) {
        const enriched = normalizeAccountMeta(cleanUid, lookup);
        base = {
          uid: base.uid || enriched.uid,
          accountName:
            base.accountName && base.accountName !== cleanUid
              ? base.accountName
              : enriched.accountName,
          douyinId: base.douyinId || enriched.douyinId,
          profileId: base.profileId || enriched.profileId,
          slug: base.slug || enriched.slug,
        };
      }
    }

    return base;
  }

  function createRunDirAllocator() {
    const batchId = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    let allocatedDir = null;
    return (claimed) => {
      if (!allocatedDir) {
        const meta = normalizeAccountMeta(claimed?.uid, claimed?.account);
        allocatedDir = path.join(
          resolvedWorkDir,
          PUBLISH_RUNS_DIR,
          `${batchId}-${safeSlug(meta.slug)}`,
        );
      }
      return allocatedDir;
    };
  }

  function pickNextInRotation(eligibleUids) {
    if (!eligibleUids.length) return null;

    const knownUids = (db.listAccounts?.({ pageSize: 500 })?.list || [])
      .map((acct) => toCleanString(acct.uid))
      .filter(Boolean);

    const extras = [...new Set([...eligibleUids, lastAccountUid].filter(Boolean))].sort();
    const order = [...new Set([...knownUids, ...extras])].filter(Boolean);
    const startIdx = order.indexOf(lastAccountUid) + 1;
    const rotated = [...order.slice(startIdx), ...order.slice(0, startIdx)];

    return rotated.find((uid) => eligibleUids.includes(uid)) ?? eligibleUids[0];
  }

  async function inspectWaitingAccounts() {
    const nowMs = nowMsFn();
    const queueStates = (await db.getAccountQueueStates?.()) || [];
    const frozenUids = new Set(
      queueStates.filter((state) => state?.frozen).map((state) => String(state.uid)),
    );
    const blocked = new Set([...frozenUids, ...activeUids]);
    const waitingRaw = await db.listWaitingUids({ readyOnly: true, nowMs });
    const waiting = waitingRaw.filter((uid) => uid && !blocked.has(String(uid)));
    const eligible = [...new Set(waiting)];
    return { waiting, eligible, blocked, nowMs };
  }

  async function claimEligibleBatch(getRunDir, { blockingPacing = true } = {}) {
    const sentinelPathOf = (task, claimed) =>
      mapTaskToEgoItem(task, getRunDir(claimed)).submittingSentinelPath;

    if (typeof db.listWaitingUids === "function") {
      const selectFromPool = (waiting, eligible) => {
        if (!eligible.length) {
          return { uid: null, limit: resolvedConfig.warmChunkSize };
        }
        if (resolvedConfig.interleaveAccounts) {
          return {
            uid: pickNextInRotation(eligible),
            limit: resolvedConfig.warmChunkSize,
          };
        }
        const headUid = waiting.find((u) => eligible.includes(u)) || eligible[0];
        const firstIdx = waiting.indexOf(headUid);
        let consecutiveCount = 0;
        for (let i = firstIdx; i < waiting.length; i += 1) {
          if (waiting[i] === headUid) consecutiveCount += 1;
          else break;
        }
        return {
          uid: headUid,
          limit: Math.min(resolvedConfig.warmChunkSize, Math.max(1, consecutiveCount)),
        };
      };

      const pickAndClaim = async () => {
        const { waiting, eligible, nowMs } = await inspectWaitingAccounts();
        if (!eligible.length) {
          return { idle: true };
        }

        const readyEligible = eligible.filter((uid) => getPacingRemainingMsForUid(uid) <= 0);
        if (readyEligible.length > 0) {
          const candidate = selectFromPool(waiting, readyEligible);
          const claimed = await db.claimNextPublishBatch({
            maxPerAccount: candidate.limit,
            uid: candidate.uid,
            excludeUids: [...activeUids],
            sentinelPathOf,
            nowMs,
          });
          if (claimed?.tasks?.length) {
            const claimedUid = toCleanString(claimed.uid || claimed.account?.uid);
            activeUids.add(claimedUid);
            lastAccountUid = claimedUid;
            return { claimed };
          }
          return { idle: true };
        }

        // All eligible accounts are currently inside their pacing cooldown window.
        let soonestUid = eligible[0];
        let soonestRem = getPacingRemainingMsForUid(soonestUid);
        for (const uid of eligible.slice(1)) {
          const rem = getPacingRemainingMsForUid(uid);
          if (rem < soonestRem) {
            soonestRem = rem;
            soonestUid = uid;
          }
        }
        return { waitingPacing: true, uid: soonestUid, waitMs: soonestRem };
      };

      let step = await runClaimSerialized(pickAndClaim);
      if (step.waitingPacing) {
        if (!blockingPacing) {
          return { idle: true, waitMs: step.waitMs };
        }
        const waited = await waitForPacing(step.uid);
        if (!waited) return { interrupted: true };
        step = await runClaimSerialized(pickAndClaim);
      }

      if (step.claimed) {
        return { claimed: step.claimed };
      }
      return { idle: true, waitMs: step.waitMs || 0 };
    }

    // Fallback path for lightweight mock DBs without `listWaitingUids`.
    const remMs = getPacingRemainingMsForUid("");
    if (remMs > 0) {
      if (!blockingPacing) {
        return { idle: true, waitMs: remMs };
      }
      const waited = await waitForPacing("");
      if (!waited) return { interrupted: true };
    }

    return runClaimSerialized(async () => {
      const nowMs = nowMsFn();
      const baseExclude = [...activeUids];
      let claimed = null;
      if (resolvedConfig.interleaveAccounts && lastAccountUid && !activeUids.has(lastAccountUid)) {
        claimed = await db.claimNextPublishBatch({
          maxPerAccount: resolvedConfig.warmChunkSize,
          excludeUids: [...baseExclude, lastAccountUid],
          sentinelPathOf,
          nowMs,
        });
      }
      if (!claimed?.tasks?.length) {
        claimed = await db.claimNextPublishBatch({
          maxPerAccount: resolvedConfig.warmChunkSize,
          excludeUids: baseExclude,
          sentinelPathOf,
          nowMs,
        });
      }
      if (!claimed?.tasks?.length) {
        return { idle: true };
      }
      const claimedUid = toCleanString(claimed.uid || claimed.account?.uid);
      activeUids.add(claimedUid);
      lastAccountUid = claimedUid;
      return { claimed };
    });
  }

  function recordBreakerOutcome(decision, lid, uid, nowIso) {
    if (decision.outcome === "SUCCESS") {
      failStreak = [];
      return;
    }
    if (!decision.countsTowardBreaker || resolvedConfig.pauseAfterFailures <= 0) {
      return;
    }
    failStreak.push({
      localId: lid,
      uid,
      category: decision.patch?.errorCategory || decision.outcome,
      reason: decision.patch?.failReason || decision.outcome,
      at: nowIso,
    });
    if (failStreak.length >= resolvedConfig.pauseAfterFailures) {
      const failuresSnapshot = failStreak.slice(-resolvedConfig.pauseAfterFailures);
      writePublishPause(resolvedWorkDir, {
        paused: true,
        by: "worker_circuit_breaker",
        reason: `连续 ${failStreak.length} 条任务发布失败，已触发自动熔断暂停；排查后请调用 resumeQueue 恢复`,
        failures: failuresSnapshot,
        timezone,
      });
      stats.circuitBreakerTrips += 1;
    }
  }

  async function executeSlot(slotId, { blockingPacing = true } = {}) {
    let progressTimer = null;
    let claimedUid = "";
    let activeRunDirName = "";

    try {
      const pause = readPublishPause(resolvedWorkDir);
      if (pause?.paused) {
        return { ran: false, paused: true, pause };
      }

      const getRunDir = createRunDirAllocator();
      const pick = await claimEligibleBatch(getRunDir, { blockingPacing });
      if (pick.interrupted) return { ran: false, interrupted: true };
      if (pick.idle || !pick.claimed) {
        return { ran: false, idle: true, ...(pick.waitMs ? { waitMs: pick.waitMs } : {}) };
      }

      const { claimed } = pick;
      const tasks = claimed.tasks;
      const uid = toCleanString(claimed.uid || claimed.account?.uid);
      claimedUid = uid;

      const acct = await resolveAccountMeta(uid, claimed.account);
      const nowIso = formatIsoInTimezone(new Date(nowMsFn()), timezone);

      const writeBack = async (lid, patch) => {
        const res = await db.updatePublishTask(lid, patch, { onlyPublishing: true });
        return res !== false;
      };

      for (const task of tasks) {
        const lid = getTaskLocalId(task);
        const alreadyPublishing =
          String(task.status || "") === "发布中" ||
          String(task.statusCode ?? task.status_code ?? "") === "1";
        if (lid && !alreadyPublishing) {
          await db.updatePublishTask(lid, {
            status: "发布中",
            statusCode: "1",
            updatedAt: nowIso,
          });
        }
      }

      if (!acct.profileId) {
        const reason = `ACCOUNT_EGO_PROFILE_NOT_CONFIGURED: uid=${uid} 缺少 egoProfile 配置`;
        for (const task of tasks) {
          const lid = getTaskLocalId(task);
          if (!lid) continue;
          const maxR = getTaskMaxRetries(task, resolvedConfig.maxRetries);
          const raw = {
            ok: false,
            status: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
            error: reason,
            retryTimes: maxR,
            sentinelPresent: false,
          };
          const wrote = await writeBack(lid, {
            status: "发布失败",
            statusCode: "4",
            retryCount: maxR,
            retryTimes: maxR,
            nextRetryAt: "",
            failReason: reason,
            errorCategory: "CONFIG_ERROR",
            updatedAt: nowIso,
            rawResult: raw,
            rawResultJson: JSON.stringify(raw),
          });
          if (wrote) stats.itemsFailed += 1;
        }
        await db.freezeAccountQueue?.(uid, { reason, handoffSpaceName: null });
        stats.accountsFrozen += 1;
        stats.batchesRun += 1;
        stats.lastBatchAt = nowIso;
        stats.lastError = reason;
        return {
          ran: true,
          uid,
          batchSize: tasks.length,
          ok: false,
          status: "ACCOUNT_EGO_PROFILE_NOT_CONFIGURED",
          frozen: true,
        };
      }

      const runDir = getRunDir(claimed);
      activeRunDirName = path.basename(runDir);
      activeRunDirNames.add(activeRunDirName);
      fs.mkdirSync(runDir, { recursive: true });
      const progressFile = path.join(runDir, "progress.jsonl");
      fs.writeFileSync(progressFile, "", "utf8");

      const payload = buildEgoBatchPayload({
        uid,
        account: acct,
        tasks,
        progressFile,
        runDir,
        minItemCycleMs: resolvedConfig.minIntervalSec * 1000,
        itemJitterMs: resolvedConfig.intervalJitterSec * 1000,
      });

      const taskById = new Map(tasks.map((task) => [getTaskLocalId(task), task]));
      const egoById = new Map(payload.items.map((item) => [String(item.localId), item]));
      const appliedIds = new Set();

      let freezeApplied = false;
      let frozenWithSpace = false;
      let byteOffset = 0;
      let lineBuffer = "";
      let draining = false;

      const batchInfo = {
        slotId,
        uid,
        accountName: acct.accountName,
        spaceName: payload.spaceName,
        total: tasks.length,
        completed: 0,
        startedAt: nowIso,
      };
      activeBatches.set(slotId, batchInfo);

      const applyFreeze = async (reason, handoffSpaceName) => {
        if (!reason) return;
        if (!freezeApplied || (handoffSpaceName && !frozenWithSpace)) {
          const isNewFreeze = !freezeApplied;
          freezeApplied = true;
          if (handoffSpaceName) frozenWithSpace = true;
          if (isNewFreeze) stats.accountsFrozen += 1;
          await db.freezeAccountQueue?.(uid, {
            reason,
            handoffSpaceName: handoffSpaceName || null,
          });
        }
      };

      const sentinelPresentOf = (lid, ev) => {
        if (ev?.submitted === true || String(ev?.stage || "").startsWith("post_submit_")) {
          return true;
        }
        const sp = egoById.get(lid)?.submittingSentinelPath;
        if (!sp) {
          return typeof ev?.sentinelPresent === "boolean" ? ev.sentinelPresent : null;
        }
        try {
          fs.statSync(sp);
          return true;
        } catch (err) {
          if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
            return false;
          }
          return null;
        }
      };

      const applyOutcome = async (event) => {
        const lid = toCleanString(event?.localId);
        if (!lid || !taskById.has(lid) || appliedIds.has(lid)) return;
        appliedIds.add(lid);

        const egoItem = egoById.get(lid);
        const evNowMs = nowMsFn();
        const evNowIso = formatIsoInTimezone(new Date(evNowMs), timezone);
        const sentinelPresent = event?.ok ? null : sentinelPresentOf(lid, event);

        const decision = classifyPublishOutcome(event, taskById.get(lid), {
          timezone,
          nowMs: evNowMs,
          nowIso: evNowIso,
          requireCart: egoItem ? egoItem.requireCart !== false : true,
          sentinelPresent,
          submittingSentinelPath: egoItem?.submittingSentinelPath || null,
          defaultMaxRetries: resolvedConfig.maxRetries,
          retryDelaySec: resolvedConfig.retryDelaySec,
          retryBackoffFactor: resolvedConfig.retryBackoffFactor,
        });

        const wrote = await writeBack(lid, decision.patch);
        if (!wrote) {
          return;
        }

        if (decision.outcome === "SUCCESS") {
          stats.itemsSucceeded += 1;
        } else if (decision.outcome === "RETRY_SCHEDULED") {
          stats.itemsRetried += 1;
        } else if (decision.outcome === "REQUEUED_FROZEN") {
          stats.itemsRequeuedFrozen += 1;
        } else if (decision.outcome === "DRY_RUN") {
          stats.itemsDryRun += 1;
        } else {
          stats.itemsFailed += 1;
        }

        recordBreakerOutcome(decision, lid, uid, evNowIso);

        if (
          (decision.outcome === "SUCCESS" && !event?.alreadyExists) ||
          decision.outcome === "PUBLISHED_WITHOUT_ANCHOR"
        ) {
          markPublishCompleted(uid);
        }

        batchInfo.completed = appliedIds.size;

        if (decision.freeze) {
          await applyFreeze(decision.freezeReason, decision.handoffSpaceName);
        }
      };

      const drainProgress = async (flush = false) => {
        try {
          const buf = fs.readFileSync(progressFile);
          if (buf.length > byteOffset) {
            lineBuffer += buf.subarray(byteOffset).toString("utf8");
            byteOffset = buf.length;
          }
        } catch {
          return;
        }

        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = flush ? "" : lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            await applyOutcome(JSON.parse(trimmed));
          } catch {
            // Ignore partial or malformed progress lines
          }
        }
      };

      let batchResult = null;
      let runnerError = null;

      await lock.withLock(acct.profileId || uid, async () => {
        if (resolvedConfig.progressPollMs > 0) {
          progressTimer = setInterval(() => {
            if (draining) return;
            draining = true;
            drainProgress(false)
              .catch(() => {})
              .finally(() => {
                draining = false;
              });
          }, resolvedConfig.progressPollMs);
          progressTimer.unref?.();
        }

        try {
          const perItemSec = Math.ceil(
            resolvedConfig.egoPerItemTimeoutSec +
              resolvedConfig.minIntervalSec +
              resolvedConfig.intervalJitterSec,
          );
          const timeoutMs =
            (resolvedConfig.egoBaseTimeoutSec + payload.items.length * perItemSec) * 1000;

          batchResult = await runEgoBatch(payload, {
            runDir,
            progressFile,
            egoBin,
            timeoutMs,
          });
        } catch (err) {
          runnerError = err;
          stats.lastError = String(err?.message || err);
        } finally {
          if (progressTimer) {
            clearInterval(progressTimer);
            progressTimer = null;
          }
        }
      });

      await drainProgress(true);

      const finalItems = Array.isArray(batchResult?.items) ? batchResult.items : [];
      for (const itemRes of finalItems) {
        await applyOutcome({
          spaceName: batchResult?.spaceName || payload.spaceName,
          ...itemRes,
        });
      }

      if (batchResult?.frozen || batchResult?.handedOff) {
        await applyFreeze(
          batchResult.freezeReason ||
            batchResult.reason ||
            batchResult.error ||
            batchResult.status ||
            "batch_frozen",
          batchResult.handedOff ? batchResult.spaceName || payload.spaceName : null,
        );
      }

      const crashError = runnerError
        ? String(runnerError?.message || runnerError)
        : String(
            batchResult?.error ||
              batchResult?.reason ||
              batchResult?.status ||
              "batch_runner_aborted",
          );

      for (const task of tasks) {
        const lid = getTaskLocalId(task);
        if (!lid || appliedIds.has(lid)) continue;

        const hasSentinel = sentinelPresentOf(lid, null) === true;

        if (hasSentinel) {
          await applyOutcome({
            localId: lid,
            ok: false,
            status: "EGO_SUBMIT_STATE_UNKNOWN",
            stage: "sentinel_exists_after_crash",
            error: `已写提交哨兵但进程中断，落盘状态不明: ${crashError}`,
            frozen: true,
            freezeReason: `EGO_SUBMIT_STATE_UNKNOWN: ${crashError}`,
            spaceName: payload.spaceName,
          });
        } else if (freezeApplied) {
          await applyOutcome({
            localId: lid,
            ok: false,
            status: "SKIPPED_ACCOUNT_FROZEN",
            stage: "account_frozen",
            frozen: true,
            freezeReason: crashError,
            spaceName: payload.spaceName,
          });
        } else {
          await applyOutcome({
            localId: lid,
            ok: false,
            status: batchResult?.status || "EGO_RUNNER_ERROR",
            stage: batchResult?.stage || "runner_error",
            error: crashError,
            spaceName: payload.spaceName,
          });
        }
      }

      stats.batchesRun += 1;
      stats.lastBatchAt = formatIsoInTimezone(new Date(nowMsFn()), timezone);
      if (stats.batchesRun % 20 === 0) maybePruneRuns(false);
      if (batchResult && !batchResult.ok && !runnerError) {
        stats.lastError =
          batchResult.freezeReason || batchResult.error || batchResult.status || null;
      }

      return {
        ran: true,
        uid,
        accountName: acct.accountName,
        batchSize: tasks.length,
        ok: Boolean(batchResult?.ok) && !runnerError,
        status: runnerError
          ? "EGO_RUNNER_EXCEPTION"
          : batchResult?.status || "BATCH_DONE",
        frozen: freezeApplied,
        summary: batchResult,
      };
    } catch (err) {
      stats.lastError = String(err?.stack || err);
      return { ran: false, error: String(err?.message || err) };
    } finally {
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
      if (activeRunDirName) {
        activeRunDirNames.delete(activeRunDirName);
      }
      activeBatches.delete(slotId);
      if (claimedUid) {
        activeUids.delete(claimedUid);
      }
    }
  }

  function launchSlot({ blockingPacing = true } = {}) {
    if (activeSlots.size >= resolvedConfig.maxConcurrency) {
      return null;
    }
    slotSeq += 1;
    const slotId = slotSeq;
    lastSlotLaunchedAt = nowMsFn();

    const promise = executeSlot(slotId, { blockingPacing }).finally(() => {
      activeSlots.delete(slotId);
      if (running && (nudgePending || activeSlots.size < resolvedConfig.maxConcurrency)) {
        nudgePending = false;
        scheduleNext(20);
      }
    });

    activeSlots.set(slotId, promise);
    return promise;
  }

  function scheduleNext(delayMs) {
    if (!running) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void tick();
    }, Math.max(0, delayMs));
    pollTimer.unref?.();
  }

  async function computeIdleWakeDelayMs(hintWaitMs = 0) {
    let delay = resolvedConfig.pollMs;
    if (hintWaitMs > 0 && hintWaitMs < delay) {
      delay = hintWaitMs;
    }
    if (typeof db.getNextRetryDueMs === "function") {
      const nowMs = nowMsFn();
      const dueMs = db.getNextRetryDueMs({ nowMs, excludeUids: [...activeUids] });
      if (dueMs !== null) {
        const rem = Math.max(20, dueMs - nowMs);
        if (rem < delay) delay = rem;
      }
    }
    return Math.max(20, delay);
  }

  async function tick() {
    if (!running) return;
    if (activeSlots.size >= resolvedConfig.maxConcurrency) {
      nudgePending = true;
      return;
    }

    const pause = readPublishPause(resolvedWorkDir);
    if (pause?.paused) {
      scheduleNext(resolvedConfig.pollMs);
      return;
    }

    let minWaitHint = 0;

    while (running && activeSlots.size < resolvedConfig.maxConcurrency) {
      if (activeSlots.size > 0 && resolvedConfig.slotStaggerMs > 0) {
        const staggerRem = lastSlotLaunchedAt + resolvedConfig.slotStaggerMs - nowMsFn();
        if (staggerRem > 0) {
          minWaitHint = minWaitHint > 0 ? Math.min(minWaitHint, staggerRem) : staggerRem;
          break;
        }
      }

      // Quick non-blocking precheck when listWaitingUids exists to avoid spawning empty slots
      if (typeof db.listWaitingUids === "function") {
        const { eligible } = await inspectWaitingAccounts();
        if (!eligible.length) {
          break;
        }
        const anyReady = eligible.some((u) => getPacingRemainingMsForUid(u) <= 0);
        if (!anyReady) {
          const soonest = Math.min(...eligible.map((u) => getPacingRemainingMsForUid(u)));
          minWaitHint = minWaitHint > 0 ? Math.min(minWaitHint, soonest) : soonest;
          break;
        }
      }

      const promise = launchSlot({ blockingPacing: false });
      if (!promise) break;

      // Single-slot mode awaits the slot directly before rescheduling.
      if (resolvedConfig.maxConcurrency <= 1) {
        const res = await promise;
        if (res?.waitMs && (!minWaitHint || res.waitMs < minWaitHint)) {
          minWaitHint = res.waitMs;
        }
        if (running) {
          scheduleNext(res?.ran || nudgePending ? 20 : await computeIdleWakeDelayMs(minWaitHint));
        }
        return;
      }

      // Multi-slot mode lets the slot claim its UID before checking whether another account can launch.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    if (running) {
      scheduleNext(await computeIdleWakeDelayMs(minWaitHint));
    }
  }

  function getStatus() {
    const batches = [...activeBatches.values()].map((b) => ({ ...b }));
    const nextAllowed = getNextAllowedAtForUid("");
    return {
      running,
      busy: activeSlots.size > 0,
      activeSlotsCount: activeSlots.size,
      activeUids: [...activeUids],
      ...resolvedConfig,
      lastAccountUid: lastAccountUid || null,
      lastPublishCompletedAt: lastPublishCompletedAt || null,
      nextAllowedAt: nextAllowed || null,
      publishPause: readPublishPause(resolvedWorkDir),
      failStreakCount: failStreak.length,
      ...stats,
      activeBatch: batches[0] || null,
      activeBatches: batches,
    };
  }

  function nudge() {
    if (!running) return false;
    if (activeSlots.size >= resolvedConfig.maxConcurrency) {
      nudgePending = true;
      return true;
    }
    scheduleNext(0);
    return true;
  }

  const activeRunDirNames = new Set();
  let lastPruneAtMs = 0;

  function maybePruneRuns(force = false) {
    const now = nowMsFn();
    if (!force && now - lastPruneAtMs < PRUNE_INTERVAL_MS) return;
    lastPruneAtMs = now;
    try {
      const prot = new Set();
      if (typeof db.listPublishTasks === "function") {
        const res = db.listPublishTasks({ page: 1, pageSize: 500 });
        const rows = Array.isArray(res) ? res : res?.items || res?.list || [];
        for (const t of rows) {
          const st = toCleanString(t?.status);
          const sc = toCleanString(t?.statusCode ?? t?.status_code);
          const cat = toCleanString(t?.errorCategory ?? t?.error_category);
          const fr = toCleanString(t?.failReason ?? t?.fail_reason);
          if (
            sc === "1" ||
            st === "发布中" ||
            cat === "EGO_SUBMIT_STATE_UNKNOWN" ||
            fr.includes("EGO_SUBMIT_STATE_UNKNOWN") ||
            fr.includes("DAEMON_RESTART_ORPHAN")
          ) {
            const lid = getTaskLocalId(t);
            if (lid) {
              prot.add(lid);
              prot.add(safeSlug(lid));
            }
          }
        }
      }
      const pr = pruneOldPublishRuns(path.join(resolvedWorkDir, PUBLISH_RUNS_DIR), {
        protectedLocalIds: prot,
        activeDirNames: activeRunDirNames,
        nowMs: now,
      });
      if (pr.removed > 0) log("INFO", `Pruned ${pr.removed} expired publish-runs dir(s)`, pr);
    } catch {
      // Best-effort pruning must never interrupt publishing.
    }
  }

  return {
    start() {
      if (!running) {
        running = true;
        maybePruneRuns(true);
        scheduleNext(0);
      }
      return getStatus();
    },

    async stop() {
      running = false;
      nudgePending = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      for (const cancel of [...sleepCancels]) {
        cancel();
      }
      if (activeSlots.size > 0) {
        await Promise.allSettled([...activeSlots.values()]);
      }
      return getStatus();
    },

    nudge,

    pauseQueue(reason = "") {
      const pause = writePublishPause(resolvedWorkDir, {
        paused: true,
        by: "user",
        reason: String(reason || "手动暂停发布队列"),
        timezone,
      });
      return { ok: true, pause };
    },

    resumeQueue() {
      const pause = clearPublishPause(resolvedWorkDir, { by: "user", timezone });
      failStreak = [];
      const nudged = nudge();
      return { ok: true, pause, nudged };
    },

    retryFailedTasks({ uid = "", localIds = null, includeUnknownSentinel = false } = {}) {
      if (typeof db.requeueFailedTasks !== "function") {
        throw new Error("db.requeueFailedTasks is not available");
      }
      const res = db.requeueFailedTasks({ uid, localIds, includeUnknownSentinel });
      const pause = readPublishPause(resolvedWorkDir);
      const nudged = res.requeuedCount > 0 && !pause?.paused ? nudge() : false;
      return { ...res, paused: Boolean(pause?.paused), nudged };
    },

    async runOnce() {
      const promise = launchSlot({ blockingPacing: true });
      if (!promise) {
        return { ran: false, busy: true };
      }
      return promise;
    },

    getStatus,
  };
}
