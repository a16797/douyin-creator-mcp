/**
 * Composition root for douyin-creator-mcp.
 *
 * Loads layered configuration, ensures workDir, opens SQLite WAL database,
 * recovers orphan in-flight publishing tasks, wires all domain services and
 * the MCP handler, and manages worker lifecycle and graceful shutdown.
 */
import fs from "node:fs";
import path from "node:path";
import {
  createKeyedMutex,
  ensureWorkDir,
  formatIsoInTimezone,
  getDbPath,
  getServerLogPath,
  loadConfig,
} from "./config.mjs";
import { openDb } from "./db.mjs";
import { createMcpHandler } from "./mcp/tools.mjs";
import { createAccountService } from "./services/account_service.mjs";
import { createCommentService } from "./services/comment_service.mjs";
import { createPublishWorker } from "./services/publish_worker.mjs";
import { createSyncService } from "./services/sync_service.mjs";
import { createVisibilityService } from "./services/visibility_service.mjs";
import { acquireWorkerLock, readWorkerLockHolder } from "./worker_lock.mjs";

function buildLogger(logPath, { quiet = false, logger = null, timezone = "Asia/Shanghai" } = {}) {
  if (typeof logger === "function") {
    return logger;
  }
  if (logger && typeof logger.info === "function") {
    return (level, message, extra) => {
      const fn = logger[String(level || "info").toLowerCase()] || logger.info;
      fn.call(logger, message, extra ?? "");
    };
  }
  return (level, message, extra = null) => {
    const ts = formatIsoInTimezone(new Date(), timezone);
    const suffix = extra ? ` ${JSON.stringify(extra)}` : "";
    const line = `[${ts}] [${level}] ${message}${suffix}`;
    if (logPath) {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, `${line}\n`, "utf8");
      } catch {
        // Ignore file-system write failures for diagnostic log lines.
      }
    }
    // Always write runtime logs to stderr (NEVER stdout) so stdio MCP frames
    // and CLI `--json` output remain uncorrupted.
    if (!quiet) {
      process.stderr.write(`${line}\n`);
    }
  };
}

function wireService(name, mocks, factory, serviceErrors, log) {
  if (Object.prototype.hasOwnProperty.call(mocks, name)) {
    return mocks[name];
  }
  try {
    return factory();
  } catch (err) {
    const msg = err?.message || String(err);
    serviceErrors[name] = msg;
    log("ERROR", `Failed initializing ${name}: ${msg}`);
    return null;
  }
}

export async function createRuntime({
  configPath,
  configOverrides,
  startWorker = false,
  logger,
  quiet = false,
  ...serviceMocks
} = {}) {
  const config = loadConfig({
    configPath,
    overrides: configOverrides,
  });

  const workDir = ensureWorkDir(config.workDir);
  const logPath = getServerLogPath(workDir);
  const dbPath = serviceMocks.dbPath || getDbPath(workDir);
  const log = buildLogger(logPath, {
    quiet: Boolean(quiet),
    logger,
    timezone: config.timezone,
  });

  const startedAtMs = Date.now();
  const startedAt = formatIsoInTimezone(startedAtMs, config.timezone);

  const ownsDb = !Object.prototype.hasOwnProperty.call(serviceMocks, "db");
  const db = ownsDb
    ? openDb(dbPath, {
        timezone: config.timezone,
        cartDailyMaxDefault: config.publish?.cartDailyMaxDefault,
      })
    : serviceMocks.db;

  log("INFO", "Opened douyin-creator-mcp SQLite database", {
    dbPath,
    accounts: db.listAccounts({ pageSize: 500 }).list.length,
  });

  let orphanRecovery = {
    recoveredCount: 0,
    localIds: [],
    submitUnknownIds: [],
    frozenUids: [],
  };

  const egoLock = serviceMocks.egoLock || createKeyedMutex();
  const serviceErrors = {};

  const accountService = wireService(
    "accountService",
    serviceMocks,
    () => createAccountService({ db, config, egoLock }),
    serviceErrors,
    log,
  );

  const syncService = wireService(
    "syncService",
    serviceMocks,
    () => createSyncService({ db, config, accountService, egoLock }),
    serviceErrors,
    log,
  );

  const visibilityService = wireService(
    "visibilityService",
    serviceMocks,
    () => createVisibilityService({ db, config, accountService, egoLock }),
    serviceErrors,
    log,
  );

  const commentService = wireService(
    "commentService",
    serviceMocks,
    () => createCommentService({ db, config, accountService, egoLock }),
    serviceErrors,
    log,
  );

  const publishWorker = wireService(
    "publishWorker",
    serviceMocks,
    () => createPublishWorker({ db, config, accountService, egoLock }),
    serviceErrors,
    log,
  );

  let boundPort = Number(serviceMocks.port ?? config.server?.port ?? 0);
  let closed = false;
  let workerStarted = false;
  let workerLock = null;
  let orphanRecoveryRan = false;

  const mcpHandler = createMcpHandler({
    db,
    config,
    accountService,
    syncService,
    visibilityService,
    commentService,
    publishWorker,
    serviceErrors,
    startedAt,
    startedAtMs,
    dbPath,
    getPort: typeof serviceMocks.getPort === "function"
      ? serviceMocks.getPort
      : () => boundPort,
    isLockHeld: () => Boolean(workerLock),
    vcatCompat: Boolean(config.server?.vcatCompat),
  });

  async function startWorkerNow() {
    if (closed || workerStarted) {
      return false;
    }
    if (!publishWorker || typeof publishWorker.start !== "function") {
      return false;
    }

    if (!serviceMocks.skipWorkerLock && !workerLock) {
      try {
        workerLock = acquireWorkerLock(workDir, { timezone: config.timezone });
      } catch (err) {
        const msg = err?.message || String(err);
        serviceErrors.publishWorker = `WORKER_LOCK_ERROR: ${msg}`;
        log("ERROR", `Failed to acquire publish worker lock: ${msg}`);
        return false;
      }
      if (!workerLock) {
        const holder = readWorkerLockHolder(workDir);
        const holderDesc = holder?.pid
          ? `PID=${holder.pid} (since ${holder.acquiredAt || "unknown"})`
          : "another process";
        serviceErrors.publishWorker = `WORKER_LOCK_HELD: 已有发布 worker 正在运行 (${holderDesc})，本进程不重复拉起`;
        log("WARN", serviceErrors.publishWorker);
        return false;
      }
    }

    // Recover orphaned in-flight publishing tasks ONLY after acquiring the single-instance lock
    // so read-only CLI invocations or duplicate server instances never disturb a live worker.
    if (
      !orphanRecoveryRan
      && !serviceMocks.skipOrphanRecovery
      && typeof db.recoverOrphanPublishingTasks === "function"
    ) {
      orphanRecoveryRan = true;
      orphanRecovery = db.recoverOrphanPublishingTasks({ workDir });
      if (orphanRecovery.recoveredCount > 0) {
        log("WARN", "Recovered orphan publishing tasks (fail-closed)", orphanRecovery);
      }
    }

    try {
      await publishWorker.start();
      workerStarted = true;
      delete serviceErrors.publishWorker;
      log("INFO", "Publish worker started");
      return true;
    } catch (err) {
      const msg = err?.message || String(err);
      serviceErrors.publishWorker = msg;
      log("ERROR", `Failed to start publish worker: ${msg}`);
      try {
        workerLock?.release();
      } catch {
        // Ignore lock release failure during startup rollback.
      }
      workerLock = null;
      return false;
    }
  }

  if (startWorker) {
    await startWorkerNow();
  }

  async function close(signal = "STOP") {
    if (closed) {
      return;
    }
    closed = true;
    log("INFO", `Shutting down douyin-creator-mcp (${signal})`);

    let workerStoppedCleanly = true;
    if (publishWorker && typeof publishWorker.stop === "function") {
      try {
        await publishWorker.stop();
      } catch (err) {
        workerStoppedCleanly = false;
        log("WARN", `publishWorker.stop() error: ${err?.message || err}`);
      }
    }
    workerStarted = false;

    if (workerLock && workerStoppedCleanly) {
      try {
        workerLock.release();
      } catch (err) {
        log("WARN", `workerLock.release() error: ${err?.message || err}`);
      }
      workerLock = null;
    }

    if (ownsDb && typeof db?.close === "function") {
      try {
        db.close();
      } catch (err) {
        log("WARN", `DB close error: ${err?.message || err}`);
      }
    }
  }

  return {
    config,
    workDir,
    dbPath,
    logPath,
    db,
    egoLock,
    get orphanRecovery() {
      return orphanRecovery;
    },
    isWorkerLockHeld: () => Boolean(workerLock),
    accountService,
    syncService,
    visibilityService,
    commentService,
    publishWorker,
    serviceErrors,
    mcpHandler,
    handleRpcMessage: mcpHandler.handleRpcMessage,
    tools: mcpHandler.tools,
    dispatchTool: mcpHandler.dispatchTool,
    startedAt,
    startedAtMs,
    log,
    setBoundPort(port) {
      boundPort = Number(port) || 0;
    },
    startWorkerNow,
    getHealth: mcpHandler.buildHealthPayload,
    getStatus: mcpHandler.buildStatusPayload,
    close,
  };
}
