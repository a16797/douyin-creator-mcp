/**
 * Account management & EGO Browser auto-discovery service.
 *
 * Manages Douyin Creator accounts directly in SQLite (with a human-readable,
 * cookie-free snapshot synced to `<workDir>/accounts.json`), supports automatic
 * EGO Browser profile discovery, guided QR login handoff, JSON import/export,
 * and live login verification.
 */

import path from "node:path";
import {
  DEFAULT_CONFIG,
  atomicWriteJson,
  formatIsoInTimezone,
  getAccountsFilePath,
  readJsonSafe,
} from "../config.mjs";
import { execCreatorApiSubprocess } from "../ego/creator_api.mjs";
import { execEgoDiscovery } from "../ego/discovery.mjs";

const DISCOVERY_LOCK_KEY = "__ego_discovery__";

const CONFIRMED_AUTH_FAIL_STATUSES = new Set([
  "AUTH_REQUIRED",
  "ACCOUNT_MISMATCH",
]);

function isConfirmedAuthFailure(result) {
  const status = String(result?.status || "").trim();
  return (
    CONFIRMED_AUTH_FAIL_STATUSES.has(status) ||
    result?.loginStatus === "登录失效" ||
    result?.account?.loginStatus === "登录失效"
  );
}

function toCleanString(value, fallback = "") {
  if (value == null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function toPositiveInt(value, fallback) {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    return Math.trunc(num);
  }
  return fallback;
}

function toNonNegativeInt(value, fallback = 0) {
  const num = Number(value);
  if (Number.isFinite(num) && num >= 0) {
    return Math.trunc(num);
  }
  return fallback;
}

function normalizeAccountRecord(raw, defaultCartDailyMax = 10) {
  if (!raw || typeof raw !== "object") return null;
  const uid = toCleanString(raw.uid);
  if (!uid) return null;

  const nickname = toCleanString(raw.nickname);
  const accountKey = toCleanString(raw.accountKey ?? raw.account_key, nickname || uid);
  const displayName = toCleanString(
    raw.displayName ?? raw.display_name,
    nickname || accountKey || uid
  );

  return {
    uid,
    accountKey,
    displayName,
    nickname: nickname || displayName,
    platform: "Douyin",
    douyinId: toCleanString(raw.douyinId ?? raw.douyin_id),
    egoProfile: toCleanString(raw.egoProfile ?? raw.ego_profile),
    egoProfileName: toCleanString(raw.egoProfileName ?? raw.ego_profile_name),
    cartDailyMax: toPositiveInt(raw.cartDailyMax ?? raw.cart_daily_max, defaultCartDailyMax),
    followerCount: toNonNegativeInt(raw.followerCount ?? raw.follower_count, 0),
    followingCount: toNonNegativeInt(raw.followingCount ?? raw.following_count, 0),
    totalFavorited: toNonNegativeInt(raw.totalFavorited ?? raw.total_favorited, 0),
    awemeCount: toNonNegativeInt(raw.awemeCount ?? raw.aweme_count, 0),
    loginStatus: toCleanString(raw.loginStatus ?? raw.login_status, "登录有效"),
    lastCheckedAt: toCleanString(raw.lastCheckedAt ?? raw.last_checked_at),
  };
}

function toPortableAccountEntry(account) {
  return {
    uid: account.uid,
    accountKey: account.accountKey,
    displayName: account.displayName,
    nickname: account.nickname,
    douyinId: account.douyinId,
    egoProfile: account.egoProfile,
    egoProfileName: account.egoProfileName,
    cartDailyMax: account.cartDailyMax,
    loginStatus: account.loginStatus,
    lastCheckedAt: account.lastCheckedAt,
  };
}

function extractImportEntries(raw) {
  if (!raw || typeof raw !== "object") return [];
  if (Array.isArray(raw)) {
    return raw.filter((item) => item && typeof item === "object");
  }
  if (Array.isArray(raw.accounts)) {
    return raw.accounts.filter((item) => item && typeof item === "object");
  }
  return Object.entries(raw)
    .filter(([, value]) => value && typeof value === "object")
    .map(([key, value]) => ({
      accountKey: value.accountKey ?? value.account_key ?? key,
      ...value,
    }));
}

export function createAccountService({
  db,
  config = DEFAULT_CONFIG,
  egoLock = null,
  runEgoDiscovery = execEgoDiscovery,
  runCreatorApi = execCreatorApiSubprocess,
  nowFn = () => new Date(),
  accountsFilePath = undefined,
} = {}) {
  if (!db) {
    throw new Error("createAccountService requires a db instance");
  }

  const lock =
    egoLock && typeof egoLock.withLock === "function"
      ? egoLock
      : { withLock: (_key, fn) => fn() };

  const timezone = toCleanString(config?.timezone, DEFAULT_CONFIG.timezone || "Asia/Shanghai");
  const cartDailyMaxDefault = toPositiveInt(
    config?.publish?.cartDailyMaxDefault,
    DEFAULT_CONFIG.publish?.cartDailyMaxDefault ?? 10
  );

  function resolveSnapshotPath() {
    if (accountsFilePath === null || accountsFilePath === false) {
      return null;
    }
    if (typeof accountsFilePath === "string" && accountsFilePath.trim()) {
      return path.resolve(accountsFilePath.trim());
    }
    if (config === DEFAULT_CONFIG && db.dbPath === ":memory:") {
      return null;
    }
    if (config?.workDir) {
      return getAccountsFilePath(config.workDir);
    }
    return null;
  }

  function buildDiscoveryOpts(action) {
    const browser = config?.browser || {};
    const configuredSubprocMs =
      browser.subprocessTimeoutMs || DEFAULT_CONFIG.browser?.subprocessTimeoutMs || 120000;
    return {
      egoBin: browser.egoBin || DEFAULT_CONFIG.browser?.egoBin || "ego-browser",
      ...(action === "scan_profiles"
        ? { timeoutMs: Math.max(300000, configuredSubprocMs) }
        : {}),
      requestTimeoutMs:
        browser.requestTimeoutMs || DEFAULT_CONFIG.browser?.requestTimeoutMs || 15000,
      budgetMs: browser.budgetMs || DEFAULT_CONFIG.browser?.budgetMs || 50000,
      timeZone: timezone,
      timezone,
    };
  }

  function buildCreatorApiOpts() {
    const browser = config?.browser || {};
    return {
      egoBin: browser.egoBin || DEFAULT_CONFIG.browser?.egoBin || "ego-browser",
      timeoutMs:
        browser.subprocessTimeoutMs || DEFAULT_CONFIG.browser?.subprocessTimeoutMs || 120000,
      requestTimeoutMs:
        browser.requestTimeoutMs || DEFAULT_CONFIG.browser?.requestTimeoutMs || 15000,
      budgetMs: browser.budgetMs || DEFAULT_CONFIG.browser?.budgetMs || 50000,
      timeZone: timezone,
      timezone,
    };
  }

  function listRawAccounts(pageSize = 500) {
    const res = db.listAccounts?.({ pageSize }) || { list: [] };
    const rows = Array.isArray(res.list) ? res.list : [];
    return rows
      .map((row) => normalizeAccountRecord(row, cartDailyMaxDefault))
      .filter(Boolean);
  }

  function syncAccountsSnapshot() {
    const targetPath = resolveSnapshotPath();
    if (!targetPath) return null;
    const accounts = listRawAccounts(500).map(toPortableAccountEntry);
    atomicWriteJson(targetPath, {
      version: 1,
      updatedAt: formatIsoInTimezone(nowFn(), timezone),
      accounts,
    });
    return targetPath;
  }

  function collectCartSlotsToday(accounts) {
    const refDate = nowFn();
    if (typeof db.getCartSlotStats === "function") {
      return db.getCartSlotStats({ refDate, timeZone: timezone }) || {};
    }
    if (typeof db.countDailyCartSlots === "function") {
      const map = {};
      for (const acct of accounts) {
        map[acct.uid] = db.countDailyCartSlots(acct.uid, { refDate, timeZone: timezone });
      }
      return map;
    }
    return {};
  }

  function resolveAccount(uidOrAlias) {
    const needle = toCleanString(uidOrAlias);
    if (!needle) return null;

    const accounts = listRawAccounts(500);
    const matchFields = [
      "uid",
      "accountKey",
      "displayName",
      "nickname",
      "douyinId",
      "egoProfile",
      "egoProfileName",
    ];

    const exactHit = accounts.find((acct) =>
      matchFields.some((field) => toCleanString(acct[field]) === needle)
    );
    if (exactHit) return exactHit;

    const lowerNeedle = needle.toLowerCase();
    const caseInsensitiveHit = accounts.find((acct) =>
      matchFields.some((field) => toCleanString(acct[field]).toLowerCase() === lowerNeedle)
    );
    if (caseInsensitiveHit) return caseInsensitiveHit;

    if (typeof db.getAccount === "function") {
      const direct = db.getAccount(needle);
      if (direct) return normalizeAccountRecord(direct, cartDailyMaxDefault);
    }

    return null;
  }

  function getAccount(uidOrAlias) {
    return resolveAccount(uidOrAlias);
  }

  function listAccounts({ pageSize = 100 } = {}) {
    const accounts = listRawAccounts(pageSize);
    const queueStates = Array.isArray(db.getAccountQueueStates?.())
      ? db.getAccountQueueStates()
      : [];
    const queueByUid = new Map(queueStates.map((state) => [String(state.uid), state]));
    const cartSlotsToday = collectCartSlotsToday(accounts);

    const list = accounts.map((acct) => {
      const queueState = queueByUid.get(acct.uid) || {
        uid: acct.uid,
        frozen: false,
        freezeReason: "",
        handoffSpaceName: "",
        frozenAt: "",
        updatedAt: "",
      };
      return {
        ...acct,
        frozen: Boolean(queueState.frozen),
        freezeReason: toCleanString(queueState.freezeReason),
        handoffSpaceName: toCleanString(queueState.handoffSpaceName),
        queueState,
        cartSlotsToday: cartSlotsToday[acct.uid] || null,
      };
    });

    return {
      list,
      queueStates,
      cartSlotsToday,
    };
  }

  async function listEgoProfiles() {
    const opts = buildDiscoveryOpts("list_profiles");
    try {
      const res = await runEgoDiscovery({ action: "list_profiles" }, opts);
      if (!res?.ok) {
        return {
          ok: false,
          profiles: [],
          error: toCleanString(res?.error, "获取 EGO 浏览器 Profile 列表失败"),
        };
      }
      return {
        ok: true,
        profiles: Array.isArray(res.profiles) ? res.profiles : [],
      };
    } catch (err) {
      return {
        ok: false,
        profiles: [],
        error: String(err?.message || err),
      };
    }
  }

  async function scanEgoProfiles({ profileIds, save = true } = {}) {
    const cleanIds = Array.isArray(profileIds)
      ? [...new Set(profileIds.map((id) => toCleanString(id)).filter(Boolean))]
      : [];
    const lockKey = cleanIds.length === 1 ? cleanIds[0] : DISCOVERY_LOCK_KEY;
    const opts = buildDiscoveryOpts("scan_profiles");

    let res;
    try {
      res = await lock.withLock(lockKey, () =>
        runEgoDiscovery(
          {
            action: "scan_profiles",
            ...(cleanIds.length ? { profileIds: cleanIds } : {}),
            requestTimeoutMs: opts.requestTimeoutMs,
            budgetMs: opts.budgetMs,
          },
          opts
        )
      );
    } catch (err) {
      return {
        ok: false,
        scannedCount: 0,
        loggedInCount: 0,
        savedCount: 0,
        loggedIn: [],
        unauthenticated: [],
        error: String(err?.message || err),
      };
    }

    const profiles = Array.isArray(res?.profiles) ? res.profiles : [];
    const loggedIn = [];
    const unauthenticated = [];
    const checkedAt = formatIsoInTimezone(nowFn(), timezone);
    let savedCount = 0;

    for (const entry of profiles) {
      if (!entry || typeof entry !== "object") continue;
      const profileId = toCleanString(entry.profileId ?? entry.id);
      const profileName = toCleanString(entry.profileName ?? entry.name);
      const isDefault = Boolean(entry.isDefault);

      if (entry.loggedIn && entry.account && toCleanString(entry.account.uid)) {
        const live = entry.account;
        const uid = toCleanString(live.uid);
        const existing = resolveAccount(uid);
        const nickname = toCleanString(live.nickname, existing?.nickname || "");
        const accountKey =
          existing?.accountKey || nickname || profileName || uid;
        const displayName =
          existing?.displayName || nickname || accountKey || uid;

        const record = {
          uid,
          accountKey,
          displayName,
          nickname: nickname || displayName,
          douyinId: toCleanString(live.douyinId, existing?.douyinId || ""),
          egoProfile: profileId || existing?.egoProfile || "",
          egoProfileName: profileName || existing?.egoProfileName || "",
          cartDailyMax: existing?.cartDailyMax ?? cartDailyMaxDefault,
          followerCount: toNonNegativeInt(live.followerCount, existing?.followerCount ?? 0),
          followingCount: toNonNegativeInt(live.followingCount, existing?.followingCount ?? 0),
          totalFavorited: toNonNegativeInt(live.totalFavorited, existing?.totalFavorited ?? 0),
          awemeCount: toNonNegativeInt(live.awemeCount, existing?.awemeCount ?? 0),
          loginStatus: toCleanString(live.loginStatus, "登录有效"),
          lastCheckedAt: checkedAt,
        };

        let savedRecord = record;
        if (save !== false && typeof db.upsertAccount === "function") {
          const stored = db.upsertAccount(record);
          savedRecord = normalizeAccountRecord(stored || record, cartDailyMaxDefault) || record;
          savedCount += 1;
        }

        loggedIn.push({
          profileId,
          profileName,
          isDefault,
          loggedIn: true,
          status: toCleanString(entry.status, "OK"),
          account: savedRecord,
        });
      } else {
        unauthenticated.push({
          profileId,
          profileName,
          isDefault,
          loggedIn: false,
          status: toCleanString(entry.status, "NOT_LOGGED_IN"),
          account: null,
          error: entry.error ? String(entry.error) : null,
        });
      }
    }

    let snapshotPath = null;
    if (save !== false && savedCount > 0) {
      snapshotPath = syncAccountsSnapshot();
    }

    return {
      ok: Boolean(res?.ok),
      scannedCount: toNonNegativeInt(res?.scannedCount, profiles.length),
      loggedInCount: loggedIn.length,
      savedCount,
      loggedIn,
      unauthenticated,
      ...(snapshotPath ? { accountsFilePath: snapshotPath } : {}),
      ...(!res?.ok ? { error: toCleanString(res?.error, "扫描 EGO 浏览器 Profile 失败") } : {}),
    };
  }

  async function openAccountLogin({ profileId } = {}) {
    const cleanProfileId = toCleanString(profileId);
    const opts = buildDiscoveryOpts("open_login");
    const lockKey = cleanProfileId || DISCOVERY_LOCK_KEY;

    try {
      const res = await lock.withLock(lockKey, () =>
        runEgoDiscovery(
          {
            action: "open_login",
            ...(cleanProfileId ? { profileId: cleanProfileId } : {}),
          },
          opts
        )
      );

      if (!res?.ok) {
        return {
          ok: false,
          handedOff: false,
          profileId: cleanProfileId || null,
          error: toCleanString(res?.error, "打开抖音创作者中心登录页失败"),
        };
      }

      return {
        ok: true,
        handedOff: Boolean(res.handedOff ?? true),
        profileId: toCleanString(res.profileId, cleanProfileId),
        spaceName: toCleanString(res.spaceName),
        url: toCleanString(res.url, "https://creator.douyin.com/"),
      };
    } catch (err) {
      return {
        ok: false,
        handedOff: false,
        profileId: cleanProfileId || null,
        error: String(err?.message || err),
      };
    }
  }

  function addAccount({
    uid,
    accountKey,
    displayName,
    nickname,
    douyinId,
    egoProfile,
    egoProfileName,
    cartDailyMax,
    loginStatus,
  } = {}) {
    const cleanUid = toCleanString(uid);
    if (!cleanUid) {
      throw new Error("addAccount requires a non-empty uid");
    }

    const existing = resolveAccount(cleanUid);
    const cleanNickname = toCleanString(nickname, existing?.nickname || "");
    const cleanKey = toCleanString(
      accountKey,
      existing?.accountKey || cleanNickname || cleanUid
    );
    const cleanDisplay = toCleanString(
      displayName,
      existing?.displayName || cleanNickname || cleanKey
    );

    const record = {
      uid: cleanUid,
      accountKey: cleanKey,
      displayName: cleanDisplay,
      nickname: cleanNickname || cleanDisplay,
      douyinId: toCleanString(douyinId, existing?.douyinId || ""),
      egoProfile: toCleanString(egoProfile, existing?.egoProfile || ""),
      egoProfileName: toCleanString(egoProfileName, existing?.egoProfileName || ""),
      cartDailyMax: toPositiveInt(
        cartDailyMax,
        existing?.cartDailyMax ?? cartDailyMaxDefault
      ),
      followerCount: existing?.followerCount ?? 0,
      followingCount: existing?.followingCount ?? 0,
      totalFavorited: existing?.totalFavorited ?? 0,
      awemeCount: existing?.awemeCount ?? 0,
      loginStatus: toCleanString(loginStatus, existing?.loginStatus || "登录有效"),
      lastCheckedAt: existing?.lastCheckedAt || formatIsoInTimezone(nowFn(), timezone),
    };

    const stored = db.upsertAccount(record);
    const account = normalizeAccountRecord(stored || record, cartDailyMaxDefault) || record;
    const snapshotPath = syncAccountsSnapshot();

    return {
      ok: true,
      created: !existing,
      account,
      ...(snapshotPath ? { accountsFilePath: snapshotPath } : {}),
    };
  }

  function removeAccount(uidOrAlias) {
    const existing = resolveAccount(uidOrAlias);
    if (!existing) {
      return {
        ok: false,
        code: "ACCOUNT_NOT_FOUND",
        error: `未找到账号：${String(uidOrAlias ?? "")}`,
      };
    }
    if (typeof db.deleteAccount !== "function") {
      throw new Error("db.deleteAccount is not implemented");
    }

    const deletedRes = db.deleteAccount(existing.uid);
    const isDeleted =
      deletedRes && typeof deletedRes === "object"
        ? Boolean(deletedRes.ok ?? deletedRes.deleted)
        : Boolean(deletedRes !== false);
    const snapshotPath = syncAccountsSnapshot();

    return {
      ok: isDeleted,
      deleted: isDeleted,
      uid: existing.uid,
      account: existing,
      ...(snapshotPath ? { accountsFilePath: snapshotPath } : {}),
    };
  }

  function exportAccountsJson(filePath) {
    const targetPath = path.resolve(
      toCleanString(filePath, resolveSnapshotPath() || "accounts.json")
    );
    const accounts = listRawAccounts(500).map(toPortableAccountEntry);
    atomicWriteJson(targetPath, {
      version: 1,
      exportedAt: formatIsoInTimezone(nowFn(), timezone),
      accounts,
    });
    return {
      ok: true,
      filePath: targetPath,
      count: accounts.length,
      accounts,
    };
  }

  function importAccountsJson(filePath) {
    const resolvedPath = path.resolve(toCleanString(filePath));
    if (!resolvedPath) {
      throw new Error("importAccountsJson requires a filePath");
    }

    const raw = readJsonSafe(resolvedPath, null);
    if (!raw || typeof raw !== "object") {
      return {
        ok: false,
        filePath: resolvedPath,
        importedCount: 0,
        skippedCount: 0,
        accounts: [],
        error: `无法解析账号文件：${resolvedPath}`,
      };
    }

    const entries = extractImportEntries(raw);
    const imported = [];
    let skippedCount = 0;

    for (const item of entries) {
      const uid = toCleanString(item.uid);
      if (!uid) {
        skippedCount += 1;
        continue;
      }

      const existing = resolveAccount(uid);
      const nickname = toCleanString(item.nickname, existing?.nickname || "");
      const accountKey = toCleanString(
        item.accountKey ?? item.account_key,
        existing?.accountKey || nickname || uid
      );
      const displayName = toCleanString(
        item.displayName ?? item.display_name,
        existing?.displayName || nickname || accountKey
      );

      // Whitelist only non-secret mapping fields; never persist cookies or tokens.
      const cleanRecord = {
        uid,
        accountKey,
        displayName,
        nickname: nickname || displayName,
        douyinId: toCleanString(item.douyinId ?? item.douyin_id, existing?.douyinId || ""),
        egoProfile: toCleanString(item.egoProfile ?? item.ego_profile, existing?.egoProfile || ""),
        egoProfileName: toCleanString(
          item.egoProfileName ?? item.ego_profile_name,
          existing?.egoProfileName || ""
        ),
        cartDailyMax: toPositiveInt(
          item.cartDailyMax ?? item.cart_daily_max,
          existing?.cartDailyMax ?? cartDailyMaxDefault
        ),
        loginStatus: existing?.loginStatus || "登录有效",
        lastCheckedAt: existing?.lastCheckedAt || "",
      };

      const stored = db.upsertAccount(cleanRecord);
      imported.push(normalizeAccountRecord(stored || cleanRecord, cartDailyMaxDefault) || cleanRecord);
    }

    const snapshotPath = imported.length > 0 ? syncAccountsSnapshot() : resolveSnapshotPath();

    return {
      ok: true,
      filePath: resolvedPath,
      importedCount: imported.length,
      skippedCount,
      accounts: imported,
      ...(snapshotPath ? { accountsFilePath: snapshotPath } : {}),
    };
  }

  async function verifyAccounts(uidsOrAliases = null) {
    const queries = Array.isArray(uidsOrAliases)
      ? uidsOrAliases.map((q) => toCleanString(q)).filter(Boolean)
      : toCleanString(uidsOrAliases)
        ? [toCleanString(uidsOrAliases)]
        : [];

    const targets = [];
    const seenUids = new Set();
    const errors = [];

    if (queries.length > 0) {
      for (const query of queries) {
        const acct = resolveAccount(query);
        if (!acct) {
          errors.push(`未找到账号：${query}`);
          continue;
        }
        if (seenUids.has(acct.uid)) continue;
        seenUids.add(acct.uid);
        targets.push(acct);
      }
    } else {
      for (const acct of listRawAccounts(500)) {
        if (seenUids.has(acct.uid)) continue;
        seenUids.add(acct.uid);
        targets.push(acct);
      }
    }

    const opts = buildCreatorApiOpts();
    const accounts = [];
    let dbUpdated = false;

    for (const acct of targets) {
      if (!acct.egoProfile) {
        const errMsg = `账号 ${acct.accountKey || acct.uid} 缺少 egoProfile 配置`;
        errors.push(errMsg);
        accounts.push({
          uid: acct.uid,
          accountKey: acct.accountKey,
          displayName: acct.displayName,
          loginStatus: "登录失效",
          ok: false,
          error: errMsg,
        });
        continue;
      }

      let res;
      try {
        res = await lock.withLock(acct.egoProfile || acct.uid, () =>
          runCreatorApi(
            {
              action: "sync_account",
              verifyOnly: true,
              profileId: acct.egoProfile,
              expectedUid: acct.uid,
              accountKey: acct.accountKey,
              douyinId: acct.douyinId,
              requestTimeoutMs: opts.requestTimeoutMs,
              budgetMs: opts.budgetMs,
              timeZone: timezone,
              timezone,
            },
            opts
          )
        );
      } catch (err) {
        res = { ok: false, status: "EGO_EXCEPTION", error: String(err?.message || err) };
      }

      const live = res?.account || {};
      const checkedAt = formatIsoInTimezone(nowFn(), timezone);
      const loginStatus =
        res?.ok && live.loginStatus === "登录有效"
          ? "登录有效"
          : isConfirmedAuthFailure(res)
            ? "登录失效"
            : toCleanString(res?.loginStatus || live.loginStatus, "验证异常");

      const updatedRecord = {
        uid: toCleanString(live.uid, acct.uid),
        accountKey: acct.accountKey,
        displayName: acct.displayName || toCleanString(live.nickname, acct.accountKey),
        nickname: toCleanString(live.nickname, acct.nickname),
        douyinId: toCleanString(live.douyinId, acct.douyinId),
        egoProfile: acct.egoProfile,
        egoProfileName: acct.egoProfileName,
        cartDailyMax: acct.cartDailyMax,
        followerCount: toNonNegativeInt(live.followerCount, acct.followerCount),
        followingCount: toNonNegativeInt(live.followingCount, acct.followingCount),
        totalFavorited: toNonNegativeInt(live.totalFavorited, acct.totalFavorited),
        awemeCount: toNonNegativeInt(live.awemeCount, acct.awemeCount),
        loginStatus,
        lastCheckedAt: checkedAt,
        raw: live.raw || res || null,
      };

      if (typeof db.upsertAccount === "function" && (res?.ok || isConfirmedAuthFailure(res))) {
        db.upsertAccount(updatedRecord);
        dbUpdated = true;
      }

      if (!res?.ok) {
        errors.push(`${acct.accountKey || acct.uid}: ${toCleanString(res?.error, "验活失败")}`);
      }

      accounts.push({
        uid: updatedRecord.uid,
        accountKey: updatedRecord.accountKey,
        displayName: updatedRecord.displayName,
        nickname: updatedRecord.nickname,
        douyinId: updatedRecord.douyinId,
        egoProfile: updatedRecord.egoProfile,
        followerCount: updatedRecord.followerCount,
        awemeCount: updatedRecord.awemeCount,
        loginStatus: updatedRecord.loginStatus,
        ok: Boolean(res?.ok),
        error: res?.ok ? null : toCleanString(res?.error, "验活失败"),
      });
    }

    if (dbUpdated) {
      syncAccountsSnapshot();
    }

    return {
      ok: errors.length === 0 && accounts.every((item) => item.ok),
      verifiedAt: formatIsoInTimezone(nowFn(), timezone),
      accounts,
      errors,
    };
  }

  return {
    listAccounts,
    getAccount,
    resolveAccount,
    listEgoProfiles,
    scanEgoProfiles,
    openAccountLogin,
    addAccount,
    removeAccount,
    importAccountsJson,
    exportAccountsJson,
    verifyAccounts,
  };
}
