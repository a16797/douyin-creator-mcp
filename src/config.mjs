/**
 * Configuration loading, path helpers, timezone formatting, atomic JSON I/O,
 * keyed mutex, and serial batch runner for douyin-creator-mcp.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Recursively freezes a plain object/array tree so default config values
 * cannot be mutated accidentally at runtime.
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object") {
    return value;
  }
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

/**
 * Checks whether a value is a plain JSON-like object (not null, not Array).
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deeply merges plain objects from left to right.
 * Undefined properties in later layers are ignored so optional overrides do not erase defaults.
 */
function deepMerge(...sources) {
  const result = {};
  for (const source of sources) {
    if (!isPlainObject(source)) {
      continue;
    }
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) {
        continue;
      }
      if (isPlainObject(value) && isPlainObject(result[key])) {
        result[key] = deepMerge(result[key], value);
      } else if (isPlainObject(value)) {
        result[key] = deepMerge({}, value);
      } else if (Array.isArray(value)) {
        result[key] = [...value];
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

export const DEFAULT_CONFIG = deepFreeze({
  workDir: "~/.douyin-creator-mcp",
  timezone: "Asia/Shanghai",
  browser: {
    engine: "ego",
    egoBin: "ego-browser",
    requestTimeoutMs: 15000,
    budgetMs: 50000,
    subprocessTimeoutMs: 120000,
  },
  server: {
    host: "127.0.0.1",
    port: 3200,
    sessionTtlMs: 21600000,
    maxSessions: 256,
    vcatCompat: false,
  },
  publish: {
    maxConcurrency: 1,
    pollMs: 3000,
    warmChunkSize: 1,
    minIntervalSec: 60,
    intervalJitterSec: 15,
    interleaveAccounts: true,
    maxRetries: 2,
    retryDelaySec: 60,
    retryBackoffFactor: 2,
    pauseAfterFailures: 3,
    egoBaseTimeoutSec: 180,
    egoPerItemTimeoutSec: 180,
    progressPollMs: 250,
    cartDailyMaxDefault: 10,
  },
  sync: {
    defaultLimit: 40,
    settleMinutes: 10,
  },
  visibility: {
    allowCartHideDefault: false,
  },
  comments: {
    defaultLimitPerPost: 20,
    maxPostsPerAccount: 20,
    batchIntervalSec: 30,
  },
});

export const PUBLISH_RUNS_DIR = "publish-runs";
export const SUBMIT_SENTINEL_NAME = "submitting-sentinel.json";
export const PUBLISH_PAUSE_FILE = "publish_pause.json";

const DB_FILENAME = "douyin_hub.sqlite";
const CONFIG_FILENAME = "config.json";
const CREDENTIAL_FILENAME = "credential.json";
const ACCOUNTS_FILENAME = "accounts.json";
const SERVER_PID_FILENAME = "server.pid";
const SERVER_LOG_FILENAME = "server.log";

const TIMEZONE_FORMATTERS = new Map();

/**
 * Expands a leading "~" path segment to the current user's home directory
 * on both POSIX and Windows platforms.
 */
export function expandHome(inputPath) {
  if (inputPath == null) {
    return "";
  }
  const raw = String(inputPath).trim();
  if (!raw) {
    return "";
  }
  if (raw === "~") {
    return os.homedir();
  }
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

/**
 * Resolves a work directory string (with ~ expansion), falling back to
 * DOUYIN_MCP_WORK_DIR or the default ~/.douyin-creator-mcp directory.
 */
function resolveWorkDir(workDir) {
  const explicit = workDir != null ? String(workDir).trim() : "";
  if (explicit) {
    return path.resolve(expandHome(explicit));
  }
  const envWorkDir = process.env.DOUYIN_MCP_WORK_DIR?.trim();
  if (envWorkDir) {
    return path.resolve(expandHome(envWorkDir));
  }
  return getDefaultWorkDir();
}

export function getDefaultWorkDir() {
  return path.resolve(expandHome(DEFAULT_CONFIG.workDir));
}

export function getConfigPath(workDir) {
  return path.join(resolveWorkDir(workDir), CONFIG_FILENAME);
}

export function getDbPath(workDir) {
  return path.join(resolveWorkDir(workDir), DB_FILENAME);
}

export function getCredentialPath(workDir) {
  return path.join(resolveWorkDir(workDir), CREDENTIAL_FILENAME);
}

export function getAccountsFilePath(workDir) {
  return path.join(resolveWorkDir(workDir), ACCOUNTS_FILENAME);
}

export function getServerPidPath(workDir) {
  return path.join(resolveWorkDir(workDir), SERVER_PID_FILENAME);
}

export function getServerLogPath(workDir) {
  return path.join(resolveWorkDir(workDir), SERVER_LOG_FILENAME);
}

export function ensureWorkDir(workDir) {
  const resolved = resolveWorkDir(workDir);
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

/**
 * Parses a JSON string safely. Returns already-parsed objects unchanged,
 * and falls back to `fb` when input is empty or invalid JSON.
 */
export function safeJson(raw, fb = null) {
  if (raw == null || raw === "") {
    return fb;
  }
  if (typeof raw === "object") {
    return raw;
  }
  try {
    return JSON.parse(String(raw));
  } catch {
    return fb;
  }
}

/**
 * Reads and parses a UTF-8 JSON file (stripping optional BOM).
 * Returns `fb` when the file is missing, empty, or malformed.
 */
export function readJsonSafe(filePath, fb = null) {
  if (!filePath) {
    return fb;
  }
  try {
    if (!fs.existsSync(filePath)) {
      return fb;
    }
    const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim();
    if (!text) {
      return fb;
    }
    return JSON.parse(text);
  } catch {
    return fb;
  }
}

/**
 * Atomically writes formatted JSON via a sibling temporary file and rename.
 */
export function atomicWriteJson(filePath, data) {
  const resolved = path.resolve(expandHome(filePath));
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${suffix}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;

  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure after rename error.
    }
    throw err;
  }
  return resolved;
}

function parseOptionalInt(raw, min, max) {
  if (raw == null) {
    return undefined;
  }
  const text = String(raw).trim();
  if (!text || !/^-?\d+$/.test(text)) {
    return undefined;
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return undefined;
  }
  return parsed;
}

function parseOptionalNumber(raw, min, max) {
  if (raw == null) {
    return undefined;
  }
  const text = String(raw).trim();
  if (!text) {
    return undefined;
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return undefined;
  }
  return parsed;
}

function parseOptionalBool(raw) {
  if (raw == null) {
    return undefined;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return undefined;
}

/**
 * Builds a partial config patch from DOUYIN_MCP_* environment variables.
 */
function buildEnvOverrides(env = process.env) {
  const patch = {};

  const workDir = env?.DOUYIN_MCP_WORK_DIR?.trim();
  if (workDir) {
    patch.workDir = workDir;
  }

  const timezone = env?.DOUYIN_MCP_TIMEZONE?.trim();
  if (timezone) {
    patch.timezone = timezone;
  }

  const egoBin = env?.DOUYIN_MCP_EGO_BIN?.trim();
  if (egoBin) {
    patch.browser = { egoBin };
  }

  const serverPatch = {};
  const host = env?.DOUYIN_MCP_HOST?.trim();
  if (host) {
    serverPatch.host = host;
  }
  const port = parseOptionalInt(env?.DOUYIN_MCP_PORT, 0, 65535);
  if (port !== undefined) {
    serverPatch.port = port;
  }
  const vcatCompat = parseOptionalBool(env?.DOUYIN_MCP_VCAT_COMPAT);
  if (vcatCompat !== undefined) {
    serverPatch.vcatCompat = vcatCompat;
  }
  if (Object.keys(serverPatch).length > 0) {
    patch.server = serverPatch;
  }

  const publishPatch = {};
  const maxConcurrency = parseOptionalInt(env?.DOUYIN_MCP_MAX_CONCURRENCY, 1, 3);
  if (maxConcurrency !== undefined) {
    publishPatch.maxConcurrency = maxConcurrency;
  }
  const minIntervalSec = parseOptionalNumber(env?.DOUYIN_MCP_MIN_INTERVAL_SEC, 0, 86400);
  if (minIntervalSec !== undefined) {
    publishPatch.minIntervalSec = minIntervalSec;
  }
  const intervalJitterSec = parseOptionalNumber(env?.DOUYIN_MCP_JITTER_SEC, 0, 86400);
  if (intervalJitterSec !== undefined) {
    publishPatch.intervalJitterSec = intervalJitterSec;
  }
  const maxRetries = parseOptionalInt(env?.DOUYIN_MCP_MAX_RETRIES, 0, 10);
  if (maxRetries !== undefined) {
    publishPatch.maxRetries = maxRetries;
  }
  const pauseAfterFailures = parseOptionalInt(env?.DOUYIN_MCP_PAUSE_AFTER_FAILURES, 0, 20);
  if (pauseAfterFailures !== undefined) {
    publishPatch.pauseAfterFailures = pauseAfterFailures;
  }
  if (Object.keys(publishPatch).length > 0) {
    patch.publish = publishPatch;
  }

  return patch;
}

/**
 * Loads configuration using strict layered precedence:
 *   DEFAULT_CONFIG -> config.json -> DOUYIN_MCP_* env vars -> overrides
 *
 * Returns a resolved configuration object with absolute `workDir` and `configPath`.
 */
export function loadConfig({ configPath, overrides } = {}) {
  const envPatch = buildEnvOverrides(process.env);
  const overrideObj = isPlainObject(overrides) ? overrides : {};

  // Determine which workDir locates the default config.json when no explicit configPath is given.
  const baseWorkDir =
    (typeof overrideObj.workDir === "string" && overrideObj.workDir.trim()) ||
    envPatch.workDir ||
    DEFAULT_CONFIG.workDir;

  const explicitConfigPath =
    (typeof configPath === "string" && configPath.trim()) ||
    process.env.DOUYIN_MCP_CONFIG?.trim() ||
    "";

  const resolvedConfigPath = explicitConfigPath
    ? path.resolve(expandHome(explicitConfigPath))
    : path.join(path.resolve(expandHome(baseWorkDir)), CONFIG_FILENAME);

  const rawFileConfig = readJsonSafe(resolvedConfigPath, null);
  const fileConfig = isPlainObject(rawFileConfig) ? rawFileConfig : {};

  const merged = deepMerge(DEFAULT_CONFIG, fileConfig, envPatch, overrideObj);
  merged.workDir = path.resolve(expandHome(merged.workDir || DEFAULT_CONFIG.workDir));
  merged.configPath = resolvedConfigPath;

  return merged;
}

/**
 * Persists a configuration object atomically to disk, omitting runtime-only `configPath`.
 */
export function saveConfig(cfg, configPath) {
  const source = isPlainObject(cfg) ? cfg : {};
  const { configPath: embeddedConfigPath, ...persisted } = source;
  const targetPath = configPath
    ? path.resolve(expandHome(configPath))
    : embeddedConfigPath
      ? path.resolve(expandHome(embeddedConfigPath))
      : getConfigPath(persisted.workDir);

  atomicWriteJson(targetPath, persisted);
  return {
    ...persisted,
    configPath: targetPath,
  };
}

/**
 * Ensures `<workDir>/credential.json` exists with a loopback MCP URL and Bearer token.
 * Reuses an existing token/port unless overridden via options or environment variables.
 */
export function ensureCredentials({ workDir, host, port, token } = {}) {
  const resolvedDir = ensureWorkDir(workDir);
  const credPath = getCredentialPath(resolvedDir);
  const existing = readJsonSafe(credPath, null);

  let existingHost = null;
  let existingPort = null;
  if (typeof existing?.url === "string" && existing.url.trim()) {
    try {
      const parsedUrl = new URL(existing.url);
      if (parsedUrl.hostname) {
        existingHost = parsedUrl.hostname;
      }
      const urlPort = Number.parseInt(parsedUrl.port, 10);
      if (Number.isInteger(urlPort) && urlPort > 0 && urlPort <= 65535) {
        existingPort = urlPort;
      }
    } catch {
      // Ignore unparseable legacy credential URL and regenerate cleanly.
    }
  }

  const resolvedHost =
    String(host || "").trim() ||
    process.env.DOUYIN_MCP_HOST?.trim() ||
    existingHost ||
    DEFAULT_CONFIG.server.host;

  const explicitPort = parseOptionalInt(port, 0, 65535);
  const envPort = parseOptionalInt(process.env.DOUYIN_MCP_PORT, 0, 65535);
  const resolvedPort = explicitPort ?? envPort ?? existingPort ?? DEFAULT_CONFIG.server.port;

  const resolvedToken =
    String(token || "").trim() ||
    String(process.env.DOUYIN_MCP_TOKEN || "").trim() ||
    (typeof existing?.token === "string" ? existing.token.trim() : "") ||
    crypto.randomBytes(16).toString("hex");

  const url = `http://${resolvedHost}:${resolvedPort}/mcp`;
  if (!existing || existing.url !== url || existing.token !== resolvedToken) {
    atomicWriteJson(credPath, { url, token: resolvedToken });
  }

  return {
    url,
    token: resolvedToken,
    host: resolvedHost,
    port: resolvedPort,
    credentialPath: credPath,
  };
}

// ---------------------------------------------------------------------------
// Timezone & date helpers
// ---------------------------------------------------------------------------

function pad2(num) {
  return String(Math.trunc(num)).padStart(2, "0");
}

function getTimezoneFormatter(timeZone) {
  const tz = String(timeZone || DEFAULT_CONFIG.timezone).trim() || DEFAULT_CONFIG.timezone;
  let formatter = TIMEZONE_FORMATTERS.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    TIMEZONE_FORMATTERS.set(tz, formatter);
  }
  return formatter;
}

function getTimezoneParts(date, timeZone) {
  const formatter = getTimezoneFormatter(timeZone);
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }
  if (parts.hour === "24") {
    parts.hour = "00";
  }
  return parts;
}

function getTimezoneOffsetMinutes(date, timeZone) {
  const p = getTimezoneParts(date, timeZone);
  const localAsUtcMs = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second)
  );
  const epochSecondsMs = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((localAsUtcMs - epochSecondsMs) / 60000);
}

/**
 * Converts a wall-clock date/time in an IANA timezone into UTC epoch milliseconds.
 * Iterates offset convergence so DST boundaries resolve accurately.
 */
function wallTimeToEpochMs(year, month, day, hour, minute, second, timeZone) {
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  let guessMs = targetUtcMs;
  for (let i = 0; i < 3; i += 1) {
    const offsetMin = getTimezoneOffsetMinutes(new Date(guessMs), timeZone);
    guessMs = targetUtcMs - offsetMin * 60000;
  }
  return guessMs;
}

/**
 * Normalizes a Date, Unix timestamp (seconds or milliseconds), or ISO/wall-clock string
 * into a valid Date instance. Throws RangeError on invalid input.
 */
export function toDate(input, timeZone = DEFAULT_CONFIG.timezone) {
  if (input == null || input === "") {
    return new Date();
  }
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new RangeError("Invalid Date passed to toDate");
    }
    return new Date(input.getTime());
  }

  const raw = typeof input === "number" ? "" : String(input).trim();
  const num =
    typeof input === "number"
      ? input
      : /^-?\d+(?:\.\d+)?$/.test(raw)
        ? Number(raw)
        : Number.NaN;

  if (typeof input === "number" || !Number.isNaN(num)) {
    if (!Number.isFinite(num)) {
      throw new RangeError(`Invalid numeric timestamp: ${input}`);
    }
    const ms = Math.abs(num) >= 1e12 ? num : num * 1000;
    return new Date(ms);
  }

  // ISO-8601 string with explicit UTC/offset designator.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const normalized = raw.includes(" ") && !raw.includes("T") ? raw.replace(" ", "T") : raw;
    const parsed = new Date(normalized);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  // Naive wall-clock datetime "YYYY-MM-DD HH:mm[:ss]" interpreted in `timeZone`.
  const dtMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (dtMatch) {
    const ms = wallTimeToEpochMs(
      Number(dtMatch[1]),
      Number(dtMatch[2]),
      Number(dtMatch[3]),
      Number(dtMatch[4]),
      Number(dtMatch[5]),
      Number(dtMatch[6] || 0),
      timeZone
    );
    return new Date(ms);
  }

  // Naive date-only "YYYY-MM-DD" interpreted as local midnight in `timeZone`.
  const dateOnlyMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const ms = wallTimeToEpochMs(
      Number(dateOnlyMatch[1]),
      Number(dateOnlyMatch[2]),
      Number(dateOnlyMatch[3]),
      0,
      0,
      0,
      timeZone
    );
    return new Date(ms);
  }

  const fallback = new Date(raw);
  if (Number.isNaN(fallback.getTime())) {
    throw new RangeError(`Unparseable date value: ${raw}`);
  }
  return fallback;
}

/**
 * Formats a Date or Unix timestamp (seconds or ms) as ISO-8601 with explicit offset
 * in the requested IANA timezone (default: Asia/Shanghai).
 */
export function formatIsoInTimezone(dateOrUnixSec, timeZone = DEFAULT_CONFIG.timezone) {
  const tz = String(timeZone || DEFAULT_CONFIG.timezone).trim() || DEFAULT_CONFIG.timezone;
  const date = toDate(dateOrUnixSec, tz);
  const p = getTimezoneParts(date, tz);
  const offsetMin = getTimezoneOffsetMinutes(date, tz);
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const offsetHours = pad2(Math.floor(absMin / 60));
  const offsetRemainderMin = pad2(absMin % 60);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${offsetHours}:${offsetRemainderMin}`;
}

/**
 * Alias of formatIsoInTimezone for callers that prefer local-time naming.
 */
export function formatLocalIso(dateOrUnixSec, timeZone = DEFAULT_CONFIG.timezone) {
  return formatIsoInTimezone(dateOrUnixSec, timeZone);
}

/**
 * Parses a timestamp input into UTC epoch milliseconds, returning null on invalid/empty input.
 */
export function parseTimestampMs(input, timeZone = DEFAULT_CONFIG.timezone) {
  if (input == null || input === "") {
    return null;
  }
  try {
    const ms = toDate(input, timeZone).getTime();
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

/**
 * Computes the half-open calendar day bounds [startMs, endMs) for `refDate`
 * in the specified IANA timezone (default: Asia/Shanghai).
 */
export function getDayBounds(refDate = new Date(), timeZone = DEFAULT_CONFIG.timezone) {
  const tz = String(timeZone || DEFAULT_CONFIG.timezone).trim() || DEFAULT_CONFIG.timezone;
  const ref = toDate(refDate, tz);
  const parts = getTimezoneParts(ref, tz);
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);

  const startMs = wallTimeToEpochMs(year, month, day, 0, 0, 0, tz);
  const nextCalDay = new Date(Date.UTC(year, month - 1, day + 1));
  const endMs = wallTimeToEpochMs(
    nextCalDay.getUTCFullYear(),
    nextCalDay.getUTCMonth() + 1,
    nextCalDay.getUTCDate(),
    0,
    0,
    0,
    tz
  );

  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    startMs,
    endMs,
    startIso: formatIsoInTimezone(startMs, tz),
    endIso: formatIsoInTimezone(endMs, tz),
  };
}

// ---------------------------------------------------------------------------
// Publish run slug & crash-sentinel lookup helpers
// ---------------------------------------------------------------------------

export function safeSlug(value) {
  const cleaned = String(value || "item")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 48);
  return cleaned || "item";
}

/**
 * Searches for a pre-submit sentinel file written right before clicking publish.
 * Checks recorded paths first, then scans `<workDir>/publish-runs/<runId>/<slug>/submitting-sentinel.json`.
 * Non-ENOENT filesystem errors are rethrown so permission/IO faults are never misread as absent.
 */
export function findSubmitSentinel(workDir, localId, storedPaths = []) {
  for (const candidate of storedPaths) {
    if (!candidate) {
      continue;
    }
    try {
      fs.statSync(String(candidate));
      return String(candidate);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw err;
      }
    }
  }

  if (!workDir) {
    return null;
  }

  const runsRoot = path.join(workDir, PUBLISH_RUNS_DIR);
  let runDirs;
  try {
    runDirs = fs.readdirSync(runsRoot);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }

  const itemSlug = safeSlug(localId);
  for (const runName of runDirs) {
    const sentinelPath = path.join(runsRoot, runName, itemSlug, SUBMIT_SENTINEL_NAME);
    if (fs.existsSync(sentinelPath)) {
      return sentinelPath;
    }
  }
  return null;
}

/**
 * Reads the global publish-queue pause file (`<workDir>/publish_pause.json`).
 * Returns `null` when absent; fails closed (`paused: true`) if the file is unreadable/corrupt.
 */
export function readPublishPause(workDir) {
  const filePath = path.join(resolveWorkDir(workDir), PUBLISH_PAUSE_FILE);
  try {
    const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(text);
    if (typeof parsed?.paused !== "boolean") {
      throw new Error("missing boolean paused field");
    }
    return parsed;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    return {
      paused: true,
      by: "corrupt_file",
      at: null,
      reason: `${PUBLISH_PAUSE_FILE} 无法读取，按暂停处理以防误发：${err?.message || err}`,
      failures: [],
    };
  }
}

export function writePublishPause(workDir, { paused = true, by = "user", reason = "", failures = [], timezone = DEFAULT_CONFIG.timezone } = {}) {
  const filePath = path.join(resolveWorkDir(workDir), PUBLISH_PAUSE_FILE);
  const nowIso = formatIsoInTimezone(new Date(), timezone);
  const payload = paused
    ? {
        paused: true,
        by: String(by || "user"),
        at: nowIso,
        reason: String(reason || "手动暂停发布队列"),
        failures: Array.isArray(failures) ? failures : [],
      }
    : {
        paused: false,
        by: String(by || "user"),
        resumedAt: nowIso,
        lastReason: String(reason || ""),
      };
  atomicWriteJson(filePath, payload);
  return payload;
}

export function clearPublishPause(workDir, { by = "user", timezone = DEFAULT_CONFIG.timezone } = {}) {
  const prev = readPublishPause(workDir);
  return writePublishPause(workDir, {
    paused: false,
    by,
    reason: prev?.reason || prev?.lastReason || "",
    timezone,
  });
}

// ---------------------------------------------------------------------------
// Concurrency primitives: keyed mutex & serial batch runner
// ---------------------------------------------------------------------------

/**
 * Creates a per-key FIFO async mutex so operations targeting the same browser profile
 * run strictly serially while distinct profiles may proceed concurrently.
 */
export function createKeyedMutex() {
  const tails = new Map();
  const normalizeKey = (key) => String(key || "__global__").trim() || "__global__";

  async function withLock(key, fn) {
    const normalized = normalizeKey(key);
    const previous = tails.get(normalized) || Promise.resolve();

    let release;
    const current = previous.then(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    tails.set(normalized, current);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(normalized) === current) {
        tails.delete(normalized);
      }
    }
  }

  return {
    withLock,
    isLocked: (key) => tails.has(normalizeKey(key)),
    activeKeys: () => [...tails.keys()],
  };
}

/**
 * Creates a DB-backed serial background task queue for batch operations
 * (visibility updates, batch comments, batch replies).
 */
export function createSerialBatchRunner(db) {
  const taskPromises = new Map();
  let serialQueue = Promise.resolve();

  async function markTaskFailed(taskId, patch, err) {
    const errorMessage = String(err?.message || err);
    process.stderr.write(`[douyin-creator-mcp] batch task ${taskId} failed: ${err?.stack || errorMessage}\n`);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        db.updateBatchTask?.(taskId, {
          ...patch,
          status: "失败",
          statusCode: 3,
          detail: { ...(patch.detail || {}), error: errorMessage },
        });
        return;
      } catch (dbErr) {
        process.stderr.write(
          `[douyin-creator-mcp] batch task ${taskId} mark-failed attempt ${attempt}/3: ${dbErr?.message || dbErr}\n`
        );
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
  }

  function enqueue({ kind, uid, name, postIds = [], detail = {}, run, wait = false, extraImmediate = {} }) {
    const created = db.createBatchTask({
      kind,
      uid,
      name: String(name || kind).slice(0, 64),
      postIds,
      detail,
    });
    const taskId = typeof created === "number" ? created : Number(created?.taskId ?? created?.task_id);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      throw new Error(`createBatchTask returned invalid taskId: ${JSON.stringify(created)}`);
    }

    db.updateBatchTask?.(taskId, {
      status: "执行中",
      statusCode: 1,
      totalCount: postIds.length,
      successCount: 0,
      failCount: 0,
    });

    const execute = async () => {
      let finalPatch = {};
      try {
        const done = await run(taskId);
        const totalCount = done.totalCount ?? postIds.length;
        const successCount = Number(done.successCount || 0);
        const failCount = Number(done.failCount || 0);
        const status = failCount === 0 || successCount > 0 ? "已完成" : "失败";
        const statusCode = status === "已完成" ? 2 : 3;

        finalPatch = {
          totalCount,
          successCount,
          failCount,
          detail: done.detail ?? detail,
        };
        db.updateBatchTask?.(taskId, { status, statusCode, ...finalPatch });

        return {
          taskId,
          status,
          statusCode,
          ...done,
          totalCount,
          successCount,
          failCount,
        };
      } catch (err) {
        await markTaskFailed(taskId, finalPatch, err);
        throw err;
      }
    };

    const queued = serialQueue.then(execute, execute);
    serialQueue = queued.catch(() => {});
    taskPromises.set(taskId, queued);

    // Swallow rejection on the cleanup chain so background failures never trigger unhandledRejection.
    queued
      .finally(() => {
        if (taskPromises.get(taskId) === queued) {
          taskPromises.delete(taskId);
        }
      })
      .catch(() => {});

    if (wait) {
      return queued.then((result) => ({ ok: result.failCount === 0, ...result }));
    }

    return Promise.resolve({
      taskId,
      ok: true,
      status: "执行中",
      statusCode: 1,
      totalCount: postIds.length,
      ...extraImmediate,
    });
  }

  return {
    enqueue,
    waitForTask: async (taskId) => taskPromises.get(Number(taskId)) || null,
  };
}
