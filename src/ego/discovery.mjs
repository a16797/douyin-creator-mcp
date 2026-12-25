/**
 * EGO Browser profile auto-discovery & guided Douyin login driver (`src/ego/discovery.mjs`).
 *
 * Actions supported by `runEgoDiscoveryAction`:
 *   - `list_profiles` : enumerate EGO browser profiles via `profiles()`
 *   - `scan_profiles` : serially probe selected/all profiles against Douyin Creator Center
 *                       to detect logged-in accounts without aborting on unauthenticated profiles
 *   - `open_login`    : open Douyin Creator Center in a profile and hand control to the user
 *                       for QR-code login
 *
 * Zero external npm dependencies.
 */

import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runEgoModuleSubprocess } from "./subprocess.mjs";
import {
  CREATOR_ORIGIN,
  MANAGE_URL,
  ensureDouyinPermissionsOn,
  inPageFetchUserIdentity,
} from "./creator_api.mjs";

const __filename = fileURLToPath(import.meta.url);

export const LOGIN_URL = "https://creator.douyin.com/";
const AUTH_URL_RE = /(?:^|\/|\.)(login|passport|sso)(?:\/|\.|[?#]|$)/i;
const DEFAULT_HANDOFF_MESSAGE =
  "请在浏览器窗口中扫码登录抖音创作者中心，完成后回到命令行重新执行 accounts scan";

const DEFAULT_REQUEST_TIMEOUT_MS = 12000;
const DEFAULT_GOTO_TIMEOUT_MS = 30000;
const DEFAULT_FINISH_TIMEOUT_MS = 5000;

function uniqueDiscoverySpaceName(action, tag = "profile") {
  const clean = (s, max, fallback) =>
    String(s || fallback)
      .replace(/[^a-zA-Z0-9_-]+/g, "")
      .slice(0, max) || fallback;
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(2).toString("hex");
  return `dy-discovery-${clean(action, 14, "scan")}-${clean(tag, 20, "profile")}-${stamp}-${rand}`;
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

function resolveProfilesFn(sdk) {
  if (typeof sdk?.profiles === "function") return sdk.profiles;
  if (typeof globalThis.profiles === "function") return globalThis.profiles;
  return null;
}

function resolveOpenSpaceFn(sdk) {
  if (typeof sdk?.createTaskSpace === "function") return sdk.createTaskSpace;
  if (typeof sdk?.taskSpace === "function") return sdk.taskSpace;
  if (typeof globalThis.createTaskSpace === "function") return globalThis.createTaskSpace;
  if (typeof globalThis.taskSpace === "function") return globalThis.taskSpace;
  return null;
}

function normalizeProfileList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const normalized = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const id = String(entry.id ?? "").trim();
    if (!id) continue;
    normalized.push({
      id,
      name: String(entry.name || id).trim(),
      isDefault: Boolean(entry.isDefault),
    });
  }
  return normalized;
}

function normalizeFilterIds(profileIds) {
  if (Array.isArray(profileIds)) {
    return profileIds.map((x) => String(x || "").trim()).filter(Boolean);
  }
  if (typeof profileIds === "string" && profileIds.trim()) {
    return profileIds
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

async function handleListProfiles(sdk) {
  const profilesFn = resolveProfilesFn(sdk);
  if (!profilesFn) {
    return {
      ok: false,
      status: "EGO_PROFILES_API_UNAVAILABLE",
      error: "当前 EGO SDK 未提供 profiles() 方法，请确认 ego-browser 版本或检查驱动环境",
      profiles: [],
    };
  }
  try {
    const raw = await profilesFn();
    const profiles = normalizeProfileList(raw);
    return { ok: true, profiles };
  } catch (err) {
    return {
      ok: false,
      status: "LIST_PROFILES_FAILED",
      error: String(err?.message || err),
      profiles: [],
    };
  }
}

async function scanSingleProfile(profile, openSpace, { requestTimeoutMs, gotoTimeoutMs }) {
  const spaceName = uniqueDiscoverySpaceName("scan", profile.id);
  let task = null;

  try {
    task = await openSpace(spaceName, { profileId: profile.id });
    const page = task.page("p1");

    await ensureDouyinPermissionsOn(page, CREATOR_ORIGIN);

    try {
      await page.goto(MANAGE_URL, {
        timeout: gotoTimeoutMs,
        waitUntil: "domcontentloaded",
      });
    } catch (err) {
      const curUrl = typeof page.url === "function" ? String((await page.url().catch(() => "")) || "") : "";
      if (!/navigation committed/i.test(String(err?.message || err || "")) && !curUrl.startsWith(CREATOR_ORIGIN)) {
        throw err;
      }
    }

    const liveUrl = typeof page.url === "function" ? String((await page.url().catch(() => "")) || "") : "";
    if (liveUrl && (AUTH_URL_RE.test(liveUrl) || !liveUrl.startsWith(CREATOR_ORIGIN))) {
      return {
        profileId: profile.id,
        profileName: profile.name,
        isDefault: profile.isDefault,
        loggedIn: false,
        status: "NOT_LOGGED_IN",
        account: null,
        error: null,
      };
    }

    const idRes = await page.evaluate(inPageFetchUserIdentity, { requestTimeoutMs });
    if (idRes?.ok && idRes?.account?.uid) {
      const acct = idRes.account;
      return {
        profileId: profile.id,
        profileName: profile.name,
        isDefault: profile.isDefault,
        loggedIn: true,
        status: "LOGGED_IN",
        account: {
          uid: String(acct.uid).trim(),
          nickname: String(acct.nickname || "").trim(),
          douyinId: String(acct.douyinId || "").trim(),
          followerCount: Number(acct.followerCount || 0) || 0,
          followingCount: Number(acct.followingCount || 0) || 0,
          totalFavorited: Number(acct.totalFavorited || 0) || 0,
          awemeCount: Number(acct.awemeCount || 0) || 0,
          loginStatus: String(acct.loginStatus || "登录有效"),
        },
        error: null,
      };
    }

    return {
      profileId: profile.id,
      profileName: profile.name,
      isDefault: profile.isDefault,
      loggedIn: false,
      status: "NOT_LOGGED_IN",
      account: null,
      error: idRes?.error ? String(idRes.error) : null,
    };
  } catch (err) {
    return {
      profileId: profile.id,
      profileName: profile.name,
      isDefault: profile.isDefault,
      loggedIn: false,
      status: "SCAN_ERROR",
      account: null,
      error: String(err?.message || err),
    };
  } finally {
    if (task && typeof task.finish === "function") {
      await withTimeout(task.finish({ keep: [] }).catch(() => {}), DEFAULT_FINISH_TIMEOUT_MS);
    }
  }
}

async function handleScanProfiles(payload, sdk) {
  const listRes = await handleListProfiles(sdk);
  if (!listRes.ok) {
    return {
      ok: false,
      status: listRes.status,
      error: listRes.error,
      scannedCount: 0,
      loggedInCount: 0,
      profiles: [],
    };
  }

  const openSpace = resolveOpenSpaceFn(sdk);
  if (!openSpace) {
    return {
      ok: false,
      status: "EGO_SDK_UNAVAILABLE",
      error: "EGO SDK 缺少 taskSpace / createTaskSpace 方法",
      scannedCount: 0,
      loggedInCount: 0,
      profiles: [],
    };
  }

  const filterList = normalizeFilterIds(payload?.profileIds);
  const filterSet = filterList.length ? new Set(filterList.map((s) => s.toLowerCase())) : null;
  const targets = filterSet
    ? listRes.profiles.filter(
        (p) => filterSet.has(p.id.toLowerCase()) || filterSet.has(p.name.toLowerCase()),
      )
    : listRes.profiles;

  const requestTimeoutMs = Math.max(3000, Number(payload?.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS));
  const gotoTimeoutMs = Math.max(5000, Number(payload?.gotoTimeoutMs || DEFAULT_GOTO_TIMEOUT_MS));

  const results = [];
  let loggedInCount = 0;

  for (const profile of targets) {
    const item = await scanSingleProfile(profile, openSpace, { requestTimeoutMs, gotoTimeoutMs });
    if (item.loggedIn) loggedInCount += 1;
    results.push(item);
  }

  return {
    ok: true,
    scannedCount: results.length,
    loggedInCount,
    profiles: results,
  };
}

async function handleOpenLogin(payload, sdk) {
  const openSpace = resolveOpenSpaceFn(sdk);
  if (!openSpace) {
    return {
      ok: false,
      status: "EGO_SDK_UNAVAILABLE",
      handedOff: false,
      error: "EGO SDK 缺少 taskSpace / createTaskSpace 方法",
    };
  }

  let profileId = String(payload?.profileId || "").trim();
  if (!profileId) {
    const profilesFn = resolveProfilesFn(sdk);
    if (profilesFn) {
      try {
        const list = normalizeProfileList(await profilesFn());
        const preferred = list.find((p) => p.isDefault) || list[0] || null;
        if (preferred) profileId = preferred.id;
      } catch {
        // Proceed with EGO's implicit default profile when listing fails.
      }
    }
  }

  const spaceName = String(payload?.spaceName || uniqueDiscoverySpaceName("login", profileId || "default"));
  const gotoTimeoutMs = Math.max(5000, Number(payload?.gotoTimeoutMs || DEFAULT_GOTO_TIMEOUT_MS));
  const handOffMessage = String(payload?.message || DEFAULT_HANDOFF_MESSAGE);
  let task = null;
  let handedOff = false;

  try {
    const spaceOpts = profileId ? { profileId } : {};
    task = await openSpace(spaceName, spaceOpts);
    const page = task.page("p1");

    await ensureDouyinPermissionsOn(page, CREATOR_ORIGIN);

    try {
      await page.goto(LOGIN_URL, { timeout: gotoTimeoutMs, waitUntil: "domcontentloaded" });
    } catch (err) {
      const curUrl = typeof page.url === "function" ? String((await page.url().catch(() => "")) || "") : "";
      if (!/navigation committed/i.test(String(err?.message || err || "")) && !curUrl.startsWith(CREATOR_ORIGIN)) {
        throw err;
      }
    }

    if (typeof task.handOff === "function") {
      try {
        await task.handOff(handOffMessage);
      } catch (err) {
        if (/arg|param|expected|invalid/i.test(String(err?.message || err))) {
          await task.handOff();
        } else {
          throw err;
        }
      }
      handedOff = true;
    }

    return {
      ok: true,
      handedOff,
      profileId,
      spaceName,
      url: LOGIN_URL,
    };
  } catch (err) {
    if (task && !handedOff && typeof task.finish === "function") {
      await withTimeout(task.finish({ keep: [] }).catch(() => {}), DEFAULT_FINISH_TIMEOUT_MS);
    }
    return {
      ok: false,
      status: "OPEN_LOGIN_FAILED",
      handedOff,
      profileId,
      spaceName,
      url: LOGIN_URL,
      error: String(err?.message || err),
    };
  }
}

export async function runEgoDiscoveryAction(payload, sdk) {
  const action = String(payload?.action || "").trim();
  if (action === "list_profiles") return handleListProfiles(sdk);
  if (action === "scan_profiles") return handleScanProfiles(payload, sdk);
  if (action === "open_login") return handleOpenLogin(payload, sdk);
  return {
    ok: false,
    status: "UNKNOWN_ACTION",
    error: `不支持的 discovery action：${action}`,
  };
}

// ---------------------------------------------------------------------------
// EGO Subprocess Wrapper
// ---------------------------------------------------------------------------

function defaultTimeoutForDiscovery(action) {
  if (action === "list_profiles") return 30000;
  if (action === "open_login") return 60000;
  return 300000;
}

export async function execEgoDiscovery(payload, opts = {}) {
  const action = String(payload?.action || "scan_profiles").replace(/[^a-zA-Z0-9_-]+/g, "") || "scan_profiles";
  const timeoutMs = Math.max(
    5000,
    Number(opts.timeoutMs || payload?.timeoutMs || defaultTimeoutForDiscovery(action)),
  );

  const result = await runEgoModuleSubprocess({
    modulePath: __filename,
    exportName: "runEgoDiscoveryAction",
    payload,
    runDir: opts.runDir || null,
    tmpPrefix: `dy-discovery-${action}-`,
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
      error: `ego-browser discovery 超过 ${Math.round(timeoutMs / 1000)}s 未返回`,
    };
  }
  return {
    ok: false,
    status: "EGO_CLI_ERROR",
    action,
    error: `ego-browser exit=${result.code}: ${(result.stderr || result.stdout || "").trim().slice(-400)}`,
  };
}
