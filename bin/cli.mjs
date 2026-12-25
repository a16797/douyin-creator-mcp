#!/usr/bin/env node
/**
 * Pure-Node CLI for douyin-creator-mcp (zero external dependencies).
 *
 * Commands:
 *   init        Guided setup wizard (Node/EGO checks, config.json, EGO scan, MCP snippets)
 *   mcp         Start MCP over stdio (default for AI clients)
 *   serve       Start Streamable HTTP MCP server + publish worker
 *   health      Check running local daemon or print local DB/config health
 *   status      Inspect running daemon or local accounts/queue summary
 *   accounts    Manage accounts (list | scan | login | add | remove | verify)
 *   sync        Sync account posts and retention metrics
 *   posts       List locally synced posts
 *   publish       Enqueue a Douyin video publish task (supports cart & dry-run)
 *   tasks         List publish tasks
 *   cancel        Cancel a queued/unfinished publish task
 *   resume        Unfreeze a paused/frozen account publish queue
 *   pause         Pause the global publish queue (writes publish_pause.json)
 *   resume-queue  Resume the global publish queue / clear circuit breaker
 *   retry-failed  Safely requeue failed tasks (sentinelPresent=false only by default)
 *   visibility    Update visibility of a published post
 *   comments      Manage comments (list | sync | summary | post | reply | like | delete)
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  ensureCredentials,
  ensureWorkDir,
  getConfigPath,
  getCredentialPath,
  getServerPidPath,
  loadConfig,
  readJsonSafe,
  saveConfig,
} from "../src/config.mjs";
import { checkEgoCli } from "../src/ego/subprocess.mjs";
import { createMcpHttpServer } from "../src/mcp/http_transport.mjs";
import { startStdioMcpServer } from "../src/mcp/stdio_transport.mjs";
import { createRuntime } from "../src/runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function readPackageVersion() {
  const pkg = readJsonSafe(path.join(REPO_ROOT, "package.json"), null);
  return pkg?.version || "1.0.0";
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "h",
  "version",
  "v",
  "scan",
  "no-scan",
  "force",
  "stdio",
  "worker",
  "no-worker",
  "vcat-compat",
  "no-save",
  "save",
  "wait",
  "no-wait",
  "goods-only",
  "punish-only",
  "dry-run",
  "pause",
  "allow-cart-hide",
  "include-author",
  "live",
  "cancel",
  "need-block",
  "daemon-only",
  "include-unknown-sentinel",
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-v") {
      flags.version = true;
      continue;
    }
    if (token.startsWith("--")) {
      const raw = token.slice(2);
      const eqIdx = raw.indexOf("=");
      if (eqIdx !== -1) {
        const key = raw.slice(0, eqIdx);
        const value = raw.slice(eqIdx + 1);
        appendFlag(flags, key, value);
        continue;
      }
      if (BOOLEAN_FLAGS.has(raw)) {
        if (raw.startsWith("no-")) {
          flags[raw.slice(3)] = false;
          flags[raw] = true;
        } else {
          flags[raw] = true;
        }
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        appendFlag(flags, raw, next);
        i += 1;
      } else {
        flags[raw] = true;
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

function appendFlag(flags, key, value) {
  if (Object.prototype.hasOwnProperty.call(flags, key)) {
    if (Array.isArray(flags[key])) {
      flags[key].push(value);
    } else {
      flags[key] = [flags[key], value];
    }
  } else {
    flags[key] = value;
  }
}

function getStringFlag(flags, ...names) {
  for (const name of names) {
    const val = flags[name];
    if (val === undefined || val === null || typeof val === "boolean") {
      continue;
    }
    const item = Array.isArray(val) ? val[val.length - 1] : val;
    const str = String(item).trim();
    if (str !== "") {
      return str;
    }
  }
  return undefined;
}

function getListFlag(flags, ...names) {
  const out = [];
  for (const name of names) {
    const val = flags[name];
    if (val === undefined || val === null || typeof val === "boolean") {
      continue;
    }
    const items = Array.isArray(val) ? val : [val];
    for (const item of items) {
      for (const part of String(item).split(",")) {
        const clean = part.trim();
        if (clean) {
          out.push(clean);
        }
      }
    }
  }
  return [...new Set(out)];
}

function getNumberFlag(flags, name, fallback = undefined) {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`参数 --${name} 必须为数字：${raw}`);
  }
  return num;
}

function printOutput(data, asJson, humanLines = null) {
  if (asJson || humanLines === null) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  const text = Array.isArray(humanLines) ? humanLines.join("\n") : String(humanLines);
  process.stdout.write(`${text}\n`);
}

function probeLocalHttp(urlString, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (err) {
      resolve({ ok: false, url: urlString, error: err.message });
      return;
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: { Accept: "application/json" },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          let body = {};
          let parsedJson = false;
          try {
            body = text ? JSON.parse(text) : {};
            parsedJson = Boolean(body && typeof body === "object" && !Array.isArray(body));
          } catch {
            body = { raw: text };
          }
          const ok =
            res.statusCode === 200
            && parsedJson
            && body.ok === true
            && typeof body.pid === "number"
            && typeof body.uptimeSec === "number";
          resolve({
            ok,
            url: urlString,
            httpStatus: res.statusCode,
            data: body,
          });
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      resolve({
        ok: false,
        url: urlString,
        error: err?.message || String(err),
        refused: err?.code === "ECONNREFUSED",
      });
    });
    req.end();
  });
}

function resolveDaemonBaseUrl(config) {
  const credPath = getCredentialPath(config.workDir);
  const cred = readJsonSafe(credPath, null);
  if (cred?.url) {
    try {
      const parsed = new URL(cred.url);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // Fall back to configured host and port.
    }
  }
  const host = config.server?.host || "127.0.0.1";
  const port = config.server?.port || 3200;
  return `http://${host}:${port}`;
}

function buildMcpSnippets({ cliPath, configPath, explicitConfig, httpUrl, httpToken }) {
  const stdioArgs = ["--no-warnings", cliPath, "mcp"];
  if (explicitConfig && configPath) {
    stdioArgs.push("--config", configPath);
  }
  return {
    stdio: {
      mcpServers: {
        "douyin-creator": {
          command: "node",
          args: stdioArgs,
        },
      },
    },
    http: {
      mcpServers: {
        "douyin-creator": {
          type: "http",
          url: httpUrl,
          headers: {
            Authorization: `Bearer ${httpToken}`,
          },
        },
      },
    },
  };
}

function printHelp() {
  const text = `douyin-creator-mcp v${readPackageVersion()}
纯粹抖音创作者本地中台 + 标准 MCP Server（纯 Node.js 24，零外部依赖）

用法:
  douyin-mcp <command> [options]

核心命令:
  init        初始化向导：检查 Node 24+ 与 EGO、生成 config.json、自动扫号并打印 MCP 配置
              选项: --scan | --no-scan | --force
  mcp         启动标准 stdio MCP Server（推荐给 Claude Desktop / Cursor / Codex / Antigravity）
              选项: --stdio | --worker | --vcat-compat
  serve       启动 Streamable HTTP MCP 服务 + 发布队列 Worker
              选项: --host 127.0.0.1 | --port 3200 | --no-worker | --vcat-compat
  health      探测本地 HTTP 守护服务健康状态，未运行时回退输出本地库摘要
  status      查看本地守护服务或本地账号/队列/同步状态汇总

账号与同步:
  accounts list
  accounts scan [--profiles "Profile 1,Profile 2"] [--no-save]
  accounts login [--profile "Profile 1"]
  accounts add --uid <uid> --profile <egoProfile> [--key <alias>] [--name <name>] [--douyin-id <id>]
  accounts remove <uid|alias>
  accounts verify [account...]
  sync [--accounts <a,b>] [--limit 40] [--no-wait]
  posts [--account <alias|uid>] [--limit 20] [--page 1] [--goods-only] [--punish-only] [--keyword <text>]

发布与队列:
  publish --account <alias|uid> --video <path> --title <text>
          [--desc ...] [--tags a,b] [--cover ...] [--cover2 ...]
          [--product-url ...] [--product-id ...] [--short-title ...] [--expected-price ...] [--tier-prices p1,p2]
          [--visibility 0|1|2] [--schedule-time ...] [--batch-name ...] [--pause] [--dry-run]
  tasks [--account <alias|uid>] [--status <status>] [--keyword <text>] [--page 1] [--limit 30]
  cancel <localId>
  resume <account|uid>
  pause [--reason <text>]
  resume-queue
  retry-failed [--account <alias|uid>] [--ids <id1,id2>] [--include-unknown-sentinel]
  visibility --account <alias|uid> --post-id <id> --visible <1|2|3> [--allow-cart-hide]

评论管理:
  comments list [--account <alias|uid>] [--post-id <id>] [--reply-state all|unreply|replied] [--keyword <text>] [--live]
  comments sync [--account <alias|uid>] [--post-id <id>] [--limit 20]
  comments summary [--account <alias|uid>] [--live]
  comments post --account <alias|uid> --post-id <id> --content <text>
  comments reply --account <alias|uid> --comment-id <id> --content <text> [--post-id <id>]
  comments like --account <alias|uid> --comment-id <id> [--post-id <id>] [--cancel]
  comments delete --account <alias|uid> --comment-id <id> [--post-id <id>] [--need-block]

全局选项:
  --config <path>   指定 config.json 路径
  --json            以 JSON 格式输出结果
  -h, --help        显示帮助信息
  -v, --version     显示版本号
`;
  process.stdout.write(text);
}

async function withLocalRuntime({ configPath, configOverrides, quiet = true }, fn) {
  const runtime = await createRuntime({
    configPath,
    configOverrides,
    startWorker: false,
    quiet,
  });
  try {
    return await fn(runtime);
  } finally {
    await runtime.close("CLI_DONE");
  }
}

async function cmdInit(flags, configPath) {
  const asJson = Boolean(flags.json);
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0], 10);
  const nodeOk = Number.isInteger(nodeMajor) && nodeMajor >= 24;

  const config = loadConfig({ configPath });
  const workDir = ensureWorkDir(config.workDir);
  const targetConfigPath = configPath ? path.resolve(configPath) : getConfigPath(workDir);
  const existed = fs.existsSync(targetConfigPath);
  let configCreated = false;

  if (!existed || flags.force === true) {
    const initialConfig = {
      ...DEFAULT_CONFIG,
      workDir,
    };
    saveConfig(initialConfig, targetConfigPath);
    configCreated = true;
  }

  const egoCli = await checkEgoCli(config.browser?.egoBin || "ego-browser");
  const creds = ensureCredentials({
    workDir,
    host: config.server?.host || "127.0.0.1",
    port: config.server?.port ?? 3200,
  });

  let shouldScan = false;
  if (flags["no-scan"] === true || flags.scan === false) {
    shouldScan = false;
  } else if (flags.scan === true) {
    shouldScan = true;
  } else if (!asJson && process.stdin.isTTY && process.stdout.isTTY && egoCli.available) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(
        "是否立即扫描 EGO 浏览器 Profile 自动发现已登录的抖音创作者账号？[Y/n] ",
      );
      shouldScan = !/^n(o)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  }

  let scanResult = null;
  if (shouldScan) {
    if (!egoCli.available) {
      scanResult = {
        ok: false,
        skipped: true,
        error: egoCli.error || "ego-browser 不可用，已跳过自动扫号",
      };
    } else {
      scanResult = await withLocalRuntime({ configPath: targetConfigPath, quiet: true }, async (rt) => {
        if (!rt.accountService?.scanEgoProfiles) {
          return { ok: false, error: "accountService.scanEgoProfiles 不可用" };
        }
        return rt.accountService.scanEgoProfiles({ save: true });
      });
    }
  }

  const mcpConfigs = buildMcpSnippets({
    cliPath: __filename,
    configPath: targetConfigPath,
    explicitConfig: Boolean(configPath),
    httpUrl: creds.url,
    httpToken: creds.token,
  });

  const payload = {
    ok: nodeOk,
    nodeVersion,
    nodeOk,
    egoCli,
    workDir,
    configPath: targetConfigPath,
    configCreated,
    credentialPath: getCredentialPath(workDir),
    scan: scanResult,
    mcpConfigs,
  };

  if (asJson) {
    printOutput(payload, true);
    return nodeOk ? 0 : 1;
  }

  const lines = [
    `=== douyin-creator-mcp 初始化向导 ===`,
    `1. Node.js 版本: v${nodeVersion} (${nodeOk ? "OK" : "需要 >= 24.0.0"})`,
    `2. EGO Browser CLI: ${egoCli.available ? `可用 (${egoCli.version || "detected"})` : `未检测到 (${egoCli.error || "请先安装 ego-browser"})`}`,
    `3. 工作目录: ${workDir}`,
    `4. 配置文件: ${targetConfigPath} (${configCreated ? "已生成默认配置" : "已保留现有配置"})`,
    `5. HTTP 凭据: ${getCredentialPath(workDir)} (${creds.url})`,
  ];

  if (scanResult) {
    if (scanResult.ok) {
      lines.push(
        `6. EGO 自动扫号: 共扫描 ${scanResult.scannedCount ?? 0} 个 Profile，发现 ${scanResult.loggedInCount ?? 0} 个已登录抖音号，已入库 ${scanResult.savedCount ?? 0} 个。`,
      );
      for (const entry of scanResult.loggedIn || []) {
        const acct = entry.account || entry;
        lines.push(`   - ${acct.nickname || acct.displayName || acct.uid} (uid=${acct.uid}, profile=${acct.egoProfile || entry.profileId || "-"})`);
      }
    } else {
      lines.push(`6. EGO 自动扫号未完成: ${scanResult.error || "未知错误"}`);
    }
  } else {
    lines.push("6. EGO 自动扫号: 已跳过（稍后可运行 `node --no-warnings bin/cli.mjs accounts scan`）");
  }

  lines.push(
    "",
    "--- MCP 配置片段（方式 A：stdio，推荐直接粘贴到 Claude Desktop / Cursor / Codex / Antigravity）---",
    JSON.stringify(mcpConfigs.stdio, null, 2),
    "",
    "--- MCP 配置片段（方式 B：Streamable HTTP，配合 `node --no-warnings bin/cli.mjs serve` 使用）---",
    JSON.stringify(mcpConfigs.http, null, 2),
  );

  printOutput(payload, false, lines);
  return nodeOk ? 0 : 1;
}

async function cmdMcp(flags, configPath) {
  const configOverrides = {};
  if (flags["vcat-compat"] === true) {
    configOverrides.server = { vcatCompat: true };
  }

  // CRITICAL: quiet=true guarantees zero non-JSON-RPC text ever reaches stdout.
  const runtime = await createRuntime({
    configPath,
    configOverrides,
    startWorker: Boolean(flags.worker),
    quiet: true,
  });

  const stdioServer = startStdioMcpServer({
    handler: runtime.mcpHandler,
    input: process.stdin,
    output: process.stdout,
    logger: runtime.log,
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await stdioServer.close();
    await runtime.close(signal);
  };

  process.once("SIGINT", () => {
    shutdown("SIGINT").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM").finally(() => process.exit(0));
  });

  await stdioServer.closed;
  await shutdown("STDIN_EOF");
  return 0;
}

async function cmdServe(flags, configPath) {
  const asJson = Boolean(flags.json);
  const hostOverride = getStringFlag(flags, "host");
  const portOverride = getNumberFlag(flags, "port");
  const tokenOverride = getStringFlag(flags, "token");
  const vcatCompat = flags["vcat-compat"] === true ? true : undefined;

  const configOverrides = {};
  if (hostOverride || portOverride !== undefined || vcatCompat !== undefined) {
    configOverrides.server = {
      ...(hostOverride ? { host: hostOverride } : {}),
      ...(portOverride !== undefined ? { port: portOverride } : {}),
      ...(vcatCompat !== undefined ? { vcatCompat } : {}),
    };
  }

  const runtime = await createRuntime({
    configPath,
    configOverrides,
    startWorker: false,
    quiet: asJson,
  });

  const host = hostOverride || runtime.config.server?.host || "127.0.0.1";
  const desiredPort = portOverride !== undefined
    ? portOverride
    : (runtime.config.server?.port ?? 3200);

  const creds = ensureCredentials({
    workDir: runtime.workDir,
    host,
    port: desiredPort,
    ...(tokenOverride ? { token: tokenOverride } : {}),
  });

  const pidPath = getServerPidPath(runtime.workDir);
  let stopping = false;
  let httpServer = null;

  const stopAll = async (signal = "STOP") => {
    if (stopping) {
      return;
    }
    stopping = true;
    try {
      await httpServer?.close();
    } catch (err) {
      runtime.log("WARN", `HTTP close error: ${err?.message || err}`);
    }
    await runtime.close(signal);
    try {
      if (fs.existsSync(pidPath) && fs.readFileSync(pidPath, "utf8").trim() === String(process.pid)) {
        fs.unlinkSync(pidPath);
      }
    } catch {
      // Ignore PID file cleanup errors.
    }
  };

  httpServer = createMcpHttpServer({
    handler: runtime.mcpHandler,
    token: creds.token,
    host,
    port: creds.port,
    sessionTtlMs: runtime.config.server?.sessionTtlMs,
    maxSessions: runtime.config.server?.maxSessions,
    onShutdown: async (reason) => {
      await stopAll(reason);
      process.exit(0);
    },
  });

  const bound = await httpServer.listen();
  runtime.setBoundPort(bound.port);

  if (creds.port === 0 && bound.port > 0) {
    ensureCredentials({
      workDir: runtime.workDir,
      host: bound.host,
      port: bound.port,
      token: creds.token,
    });
  }

  fs.writeFileSync(pidPath, `${process.pid}\n`, "utf8");
  runtime.log("INFO", "Streamable HTTP MCP server listening", {
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    url: bound.url,
    workDir: runtime.workDir,
  });

  const startWorker = flags["no-worker"] !== true && flags.worker !== false;
  if (startWorker) {
    await runtime.startWorkerNow();
  }

  if (asJson) {
    printOutput({
      ok: true,
      pid: process.pid,
      host: bound.host,
      port: bound.port,
      url: bound.url,
      workDir: runtime.workDir,
      workerStarted: startWorker,
    }, true);
  } else {
    process.stderr.write(
      `douyin-creator-mcp HTTP 服务已启动: ${bound.url} (PID=${process.pid}, worker=${startWorker ? "on" : "off"})\n`,
    );
  }

  await new Promise((resolve) => {
    const onSignal = (sig) => {
      stopAll(sig).finally(() => resolve());
    };
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
  });

  return 0;
}

async function cmdHealthOrStatus(mode, flags, configPath) {
  const asJson = Boolean(flags.json);
  const config = loadConfig({ configPath });
  const baseUrl = resolveDaemonBaseUrl(config);
  const endpoint = mode === "health" ? `${baseUrl}/health` : `${baseUrl}/api/status`;
  const probe = await probeLocalHttp(endpoint, 2000);

  if (probe.ok) {
    const out = {
      ok: true,
      mode: "daemon",
      daemonRunning: true,
      url: endpoint,
      workDir: config.workDir,
      ...probe.data,
    };
    const lines = mode === "health"
      ? `守护服务健康: ${endpoint} | PID=${out.pid} | accounts=${out.accountsCount ?? 0} | worker=${out.workerRunning ? "运行中" : "未运行"}`
      : [
          `=== douyin-creator-mcp 状态（守护服务运行中 | ${endpoint}）===`,
          `工作目录: ${config.workDir}`,
          `账号数: ${(out.accounts || []).length} | Worker: ${out.workerRunning ? "运行中" : "未运行"} | 运行时长: ${out.uptimeSec ?? 0}s`,
          ...(out.accounts || []).map(
            (a) => `  - ${a.accountKey || a.displayName || a.uid} | uid=${a.uid} | profile=${a.egoProfile || "-"} | ${a.loginStatus}`,
          ),
        ];
    printOutput(out, asJson, lines);
    return 0;
  }

  if (flags["daemon-only"]) {
    const errOut = {
      ok: false,
      mode: "daemon",
      daemonRunning: false,
      url: endpoint,
      error: probe.error || `HTTP ${probe.httpStatus}`,
    };
    printOutput(errOut, asJson, `本地守护服务不可达 (${endpoint}): ${errOut.error}`);
    return 1;
  }

  const localData = await withLocalRuntime({ configPath, quiet: true }, (rt) => (
    mode === "health" ? rt.getHealth() : rt.getStatus()
  ));

  const out = {
    ok: true,
    mode: "local",
    daemonRunning: false,
    daemonProbeUrl: endpoint,
    workDir: config.workDir,
    configPath: config.configPath,
    credentialExists: fs.existsSync(getCredentialPath(config.workDir)),
    ...localData,
  };

  const lines = mode === "health"
    ? `本地库正常（HTTP 守护未启动）: workDir=${config.workDir} | accounts=${out.accountsCount ?? 0}`
    : [
        `=== douyin-creator-mcp 状态（本地模式，HTTP 守护未启动）===`,
        `配置文件: ${config.configPath}`,
        `工作目录: ${config.workDir}`,
        `已登记账号: ${(out.accounts || []).length}`,
        ...(out.accounts || []).map(
          (a) => `  - ${a.accountKey || a.displayName || a.uid} | uid=${a.uid} | profile=${a.egoProfile || "-"} | ${a.loginStatus}`,
        ),
      ];
  printOutput(out, asJson, lines);
  return 0;
}

async function cmdAccounts(subArgs, flags, configPath) {
  const asJson = Boolean(flags.json);
  const subCmd = subArgs[0] || "list";

  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    if (subCmd === "list") {
      const res = await rt.dispatchTool("dy_list_accounts", {
        pageSize: getNumberFlag(flags, "limit", 100),
      });
      const list = res.list || [];
      printOutput(res, asJson, [
        `共 ${list.length} 个抖音账号:`,
        ...list.map(
          (a) => `  - ${a.accountKey || a.displayName || a.uid} | uid=${a.uid} | profile=${a.egoProfile || "-"} | ${a.loginStatus} | 粉丝=${a.followerCount ?? 0}${a.frozen ? " [已冻结]" : ""}`,
        ),
      ]);
      return 0;
    }

    if (subCmd === "scan") {
      const profileIds = getListFlag(flags, "profiles", "profile");
      const save = flags["no-save"] !== true && flags.save !== false;
      const res = await rt.dispatchTool("dy_scan_ego_profiles", {
        ...(profileIds.length > 0 ? { profileIds } : {}),
        save,
      });
      const loggedIn = res.loggedIn || [];
      const unauth = res.unauthenticated || [];
      printOutput(res, asJson, [
        `EGO 扫号完成: 扫描 ${res.scannedCount ?? 0} 个 Profile，已登录 ${res.loggedInCount ?? loggedIn.length} 个，未登录 ${unauth.length} 个${save ? `（已保存 ${res.savedCount ?? 0} 个）` : "（--no-save 未写库）"}`,
        ...loggedIn.map((entry) => {
          const acct = entry.account || entry;
          return `  [已登录] ${acct.nickname || acct.displayName || acct.uid} | uid=${acct.uid} | profile=${acct.egoProfile || entry.profileId || "-"}`;
        }),
        ...unauth.map(
          (u) => `  [未登录] profile=${u.profileId || u.id} (${u.status || "NOT_LOGGED_IN"})`,
        ),
      ]);
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "login") {
      const profileId = getStringFlag(flags, "profile", "profile-id") || subArgs[1];
      const res = await rt.dispatchTool("dy_login_account", {
        ...(profileId ? { profileId } : {}),
      });
      printOutput(
        res,
        asJson,
        res.ok
          ? `已打开抖音创作者中心登录页 (profile=${res.profileId || "默认"})，请在浏览器窗口中扫码登录，完成后运行 accounts scan。`
          : `打开登录页失败: ${res.error || "未知错误"}`,
      );
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "add") {
      const uid = getStringFlag(flags, "uid");
      const egoProfile = getStringFlag(flags, "profile", "ego-profile");
      if (!uid || !egoProfile) {
        throw new Error("accounts add 需要提供 --uid 与 --profile 参数");
      }
      const res = await rt.dispatchTool("dy_add_account", {
        uid,
        egoProfile,
        accountKey: getStringFlag(flags, "key", "alias") || "",
        displayName: getStringFlag(flags, "name", "display-name") || "",
        douyinId: getStringFlag(flags, "douyin-id") || "",
        egoProfileName: getStringFlag(flags, "profile-name") || "",
        cartDailyMax: getNumberFlag(flags, "cart-daily-max"),
      });
      const acct = res.account || res;
      printOutput(
        res,
        asJson,
        `已保存账号: ${acct.accountKey || acct.displayName || acct.uid} (uid=${acct.uid}, profile=${acct.egoProfile})`,
      );
      return 0;
    }

    if (subCmd === "remove" || subCmd === "rm" || subCmd === "delete") {
      const target = subArgs[1] || getStringFlag(flags, "uid", "account");
      if (!target) {
        throw new Error("accounts remove 需要指定 <uid|alias>");
      }
      const res = await rt.dispatchTool("dy_remove_account", { account: target });
      printOutput(
        res,
        asJson,
        res.deleted
          ? `已移除账号: ${res.uid || target}`
          : `未找到需要移除的账号: ${target}`,
      );
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "verify") {
      const targets = [
        ...subArgs.slice(1),
        ...getListFlag(flags, "accounts", "account", "uids", "uid"),
      ];
      const res = await rt.dispatchTool("dy_verify_accounts", {
        ...(targets.length > 0 ? { accounts: targets } : {}),
      });
      printOutput(res, asJson, `账号核验完成: ${JSON.stringify(res)}`);
      return res.ok === false ? 1 : 0;
    }

    throw new Error(`不支持的 accounts 子命令: ${subCmd}（支持 list / scan / login / add / remove / verify）`);
  });
}

async function cmdSync(flags, configPath) {
  const asJson = Boolean(flags.json);
  const accounts = getListFlag(flags, "accounts", "account");
  const uids = getListFlag(flags, "uids", "uid");
  const limit = getNumberFlag(flags, "limit");
  const wait = flags["no-wait"] !== true;

  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_sync_posts", {
      ...(accounts.length > 0 ? { accounts } : {}),
      ...(uids.length > 0 ? { uids } : {}),
      ...(limit !== undefined ? { limit } : {}),
      wait,
    });
    printOutput(
      res,
      asJson,
      `作品同步完成: ok=${Boolean(res.ok)} totalPosts=${res.totalPosts ?? "-"}`,
    );
    return res.ok === false ? 1 : 0;
  });
}

async function cmdPosts(flags, configPath) {
  const asJson = Boolean(flags.json);
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_list_posts", {
      account: getStringFlag(flags, "account"),
      uid: getStringFlag(flags, "uid"),
      page: getNumberFlag(flags, "page", 1),
      pageSize: getNumberFlag(flags, "limit", 20),
      sortBy: getStringFlag(flags, "sort") || "postTime",
      sortOrder: getStringFlag(flags, "order") || "desc",
      ...(flags["goods-only"] ? { onlyGoods: true } : {}),
      ...(flags["punish-only"] ? { onlyPunish: true } : {}),
      keyword: getStringFlag(flags, "keyword"),
    });
    const list = res.list || [];
    printOutput(res, asJson, [
      `作品列表（本页 ${list.length} / 总计 ${res.total ?? list.length} 条）:`,
      ...list.map(
        (p) => `  - ${p.postId} | ${p.postTime || "-"} | ${p.statusText || "-"} | ${p.hasGoods ? "挂车" : "无车"} | 播=${p.view ?? 0} 2s=${p.view2s ?? "-"}% 5s=${p.view5s ?? "-"}% | ${String(p.title || p.desc || "").slice(0, 30)}`,
      ),
    ]);
    return 0;
  });
}

async function cmdPublish(flags, configPath) {
  const asJson = Boolean(flags.json);
  const account = getStringFlag(flags, "account", "uid");
  const videoPath = getStringFlag(flags, "video", "video-path");
  const title = getStringFlag(flags, "title");

  if (!account) {
    throw new Error("publish 需要提供 --account <alias|uid>");
  }
  if (!videoPath) {
    throw new Error("publish 需要提供 --video <path>");
  }

  const tags = getListFlag(flags, "tags", "tag");
  const tierPrices = getListFlag(flags, "tier-prices", "allowed-prices")
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  const visibility = getNumberFlag(flags, "visibility");
  const scheduleTime = getStringFlag(flags, "schedule-time");

  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_create_publish_task", {
      account,
      videoPath: path.resolve(videoPath),
      title: title || "",
      desc: getStringFlag(flags, "desc") || "",
      tags,
      cover: getStringFlag(flags, "cover") ? path.resolve(getStringFlag(flags, "cover")) : "",
      cover2: getStringFlag(flags, "cover2") ? path.resolve(getStringFlag(flags, "cover2")) : "",
      productUrl: getStringFlag(flags, "product-url") || "",
      productId: getStringFlag(flags, "product-id") || "",
      shortTitle: getStringFlag(flags, "short-title") || "",
      expectedPrice: getStringFlag(flags, "expected-price") || "",
      ...(tierPrices.length > 0 ? { tierPrices } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
      ...(scheduleTime ? { scheduleType: "timing", scheduleTime } : { scheduleType: "now" }),
      batchName: getStringFlag(flags, "batch-name") || "",
      start: !flags.pause,
      dryRun: Boolean(flags["dry-run"]),
    });
    printOutput(
      res,
      asJson,
      `已创建发布任务: localId=${res.localId} | status=${res.task?.status || "待发布"}${res.deduplicated ? " (幂等复用已有任务)" : ""}${flags["dry-run"] ? " [干跑模式]" : ""}`,
    );
    return 0;
  });
}

async function cmdTasks(flags, configPath) {
  const asJson = Boolean(flags.json);
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_list_publish_tasks", {
      account: getStringFlag(flags, "account"),
      uid: getStringFlag(flags, "uid"),
      status: getStringFlag(flags, "status"),
      keyword: getStringFlag(flags, "keyword"),
      page: getNumberFlag(flags, "page", 1),
      pageSize: getNumberFlag(flags, "limit", 30),
    });
    const list = res.list || [];
    printOutput(res, asJson, [
      `发布任务（${list.length} 条）:`,
      ...list.map(
        (t) => `  - ${t.localId} | uid=${t.uid} | ${t.status} | postId=${t.postId || "-"} | ${t.title || path.basename(t.videoPath || "")}${t.failReason ? ` | 错误: ${t.failReason}` : ""}`,
      ),
    ]);
    return 0;
  });
}

async function cmdCancel(subArgs, flags, configPath) {
  const asJson = Boolean(flags.json);
  const localId = subArgs[0] || getStringFlag(flags, "local-id");
  if (!localId) {
    throw new Error("cancel 需要提供 <localId>");
  }
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_cancel_publish_task", { localId });
    printOutput(res, asJson, `已取消发布任务: ${localId}`);
    return 0;
  });
}

async function cmdResume(subArgs, flags, configPath) {
  const asJson = Boolean(flags.json);
  const account = subArgs[0] || getStringFlag(flags, "account", "uid");
  if (!account) {
    throw new Error("resume 需要提供 <account|uid>");
  }
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_resume_account_queue", { account });
    printOutput(res, asJson, `已解除账号队列冻结: ${res.uid || account}`);
    return 0;
  });
}

async function cmdPause(flags, configPath) {
  const asJson = Boolean(flags.json);
  const reason = getStringFlag(flags, "reason") || "";
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_pause_publish_queue", { reason });
    printOutput(res, asJson, `已全局暂停发布队列: ${res.pause?.reason || reason || "手动暂停"}`);
    return 0;
  });
}

async function cmdResumeQueue(flags, configPath) {
  const asJson = Boolean(flags.json);
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_resume_publish_queue", {});
    printOutput(res, asJson, "已解除发布队列全局暂停/熔断状态。");
    return 0;
  });
}

async function cmdRetryFailed(flags, configPath) {
  const asJson = Boolean(flags.json);
  const account = getStringFlag(flags, "account");
  const uid = getStringFlag(flags, "uid");
  const localIds = getListFlag(flags, "ids", "local-ids", "id");
  const includeUnknownSentinel = Boolean(flags["include-unknown-sentinel"]);
  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_retry_failed_tasks", {
      ...(account ? { account } : {}),
      ...(uid ? { uid } : {}),
      ...(localIds.length > 0 ? { localIds } : {}),
      includeUnknownSentinel,
    });
    const skipped = res.skipped || [];
    printOutput(res, asJson, [
      `失败任务重排完成: 已重新入队 ${res.requeuedCount ?? 0} 条，跳过 ${skipped.length} 条${res.paused ? "（注意：当前全局队列处于暂停状态，请执行 resume-queue 恢复）" : ""}`,
      ...skipped.map((s) => `  [跳过] ${s.localId} (uid=${s.uid}): ${s.reason}`),
    ]);
    return 0;
  });
}

async function cmdVisibility(flags, configPath) {
  const asJson = Boolean(flags.json);
  const account = getStringFlag(flags, "account", "uid");
  const postId = getStringFlag(flags, "post-id");
  const visible = getNumberFlag(flags, "visible");

  if (!account || !postId || visible === undefined) {
    throw new Error("visibility 需要提供 --account <alias|uid> --post-id <id> --visible <1|2|3>");
  }

  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    const res = await rt.dispatchTool("dy_set_post_visibility", {
      account,
      postId,
      visible,
      ...(flags["allow-cart-hide"] ? { allowCartHide: true } : {}),
    });
    printOutput(
      res,
      asJson,
      res.ok
        ? `作品 ${postId} 可见性已更新为 ${res.statusText || visible}`
        : `修改作品可见性失败: ${res.error || "未知错误"}`,
    );
    return res.ok === false ? 1 : 0;
  });
}

async function cmdComments(subArgs, flags, configPath) {
  const asJson = Boolean(flags.json);
  const subCmd = subArgs[0] || "list";

  return withLocalRuntime({ configPath, quiet: true }, async (rt) => {
    if (subCmd === "list") {
      const accounts = getListFlag(flags, "accounts");
      const res = await rt.dispatchTool("dy_list_comments", {
        account: getStringFlag(flags, "account"),
        uid: getStringFlag(flags, "uid"),
        ...(accounts.length > 0 ? { accounts } : {}),
        postId: getStringFlag(flags, "post-id"),
        replyState: getStringFlag(flags, "reply-state") || "all",
        keyword: getStringFlag(flags, "keyword"),
        startDate: getStringFlag(flags, "start-date"),
        endDate: getStringFlag(flags, "end-date"),
        includeAuthor: Boolean(flags["include-author"]),
        live: Boolean(flags.live),
        page: getNumberFlag(flags, "page", 1),
        pageSize: getNumberFlag(flags, "limit", 20),
      });
      const list = res.list || [];
      printOutput(res, asJson, [
        `评论列表（本页 ${list.length} / 总计 ${res.total ?? list.length} 条）:`,
        ...list.map(
          (c) => `  - ${c.commentId} | post=${c.postId} | ${c.isTop ? "[置顶] " : ""}${c.replied ? "已回" : "未回"} | 赞=${c.diggCount ?? 0} | ${c.authorName || ""}: ${String(c.content || "").slice(0, 40)}`,
        ),
      ]);
      return 0;
    }

    if (subCmd === "sync") {
      const accounts = getListFlag(flags, "accounts", "account");
      const postIds = getListFlag(flags, "post-id", "post-ids");
      const limitPerPost = getNumberFlag(flags, "limit");
      const maxPostsPerAccount = getNumberFlag(flags, "max-posts");
      const res = await rt.dispatchTool("dy_sync_comments", {
        ...(accounts.length > 0 ? { accounts } : {}),
        ...(postIds.length > 0 ? { postIds } : {}),
        ...(limitPerPost !== undefined ? { limitPerPost } : {}),
        ...(maxPostsPerAccount !== undefined ? { maxPostsPerAccount } : {}),
      });
      printOutput(
        res,
        asJson,
        `评论同步完成: fetched=${res.totalFetched ?? 0} upserted=${res.totalUpserted ?? 0}`,
      );
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "summary") {
      const accounts = getListFlag(flags, "accounts");
      const res = await rt.dispatchTool("dy_comment_summary", {
        account: getStringFlag(flags, "account"),
        uid: getStringFlag(flags, "uid"),
        ...(accounts.length > 0 ? { accounts } : {}),
        live: Boolean(flags.live),
      });
      printOutput(
        res,
        asJson,
        `评论概况 (${res.dateStr || res.dateE8 || "今日"}): 今日新增=${res.todayNewCount ?? 0} | 今日未回=${res.todayUnrepliedCount ?? 0} | 累计=${res.totalCount ?? 0} | 累计未回=${res.unrepliedCount ?? 0}`,
      );
      return 0;
    }

    if (subCmd === "post") {
      const res = await rt.dispatchTool("dy_post_comment", {
        account: getStringFlag(flags, "account", "uid"),
        postId: getStringFlag(flags, "post-id"),
        content: getStringFlag(flags, "content"),
      });
      printOutput(res, asJson, res.ok ? `评论已发表: commentId=${res.commentId || "-"}` : `发表失败: ${res.error}`);
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "reply") {
      const res = await rt.dispatchTool("dy_reply_comment", {
        account: getStringFlag(flags, "account", "uid"),
        commentId: getStringFlag(flags, "comment-id"),
        postId: getStringFlag(flags, "post-id"),
        content: getStringFlag(flags, "content"),
      });
      printOutput(res, asJson, res.ok ? `回复已发表: replyCommentId=${res.replyCommentId || "-"}` : `回复失败: ${res.error}`);
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "like") {
      const res = await rt.dispatchTool("dy_like_comment", {
        account: getStringFlag(flags, "account", "uid"),
        commentId: getStringFlag(flags, "comment-id"),
        postId: getStringFlag(flags, "post-id"),
        cancel: Boolean(flags.cancel),
      });
      printOutput(res, asJson, res.ok ? (flags.cancel ? "已取消点赞" : "已点赞") : `操作失败: ${res.error}`);
      return res.ok === false ? 1 : 0;
    }

    if (subCmd === "delete") {
      const res = await rt.dispatchTool("dy_delete_comment", {
        account: getStringFlag(flags, "account", "uid"),
        commentId: getStringFlag(flags, "comment-id"),
        postId: getStringFlag(flags, "post-id"),
        needBlock: Boolean(flags["need-block"]),
      });
      printOutput(res, asJson, res.ok ? "评论已删除" : `删除失败: ${res.error}`);
      return res.ok === false ? 1 : 0;
    }

    throw new Error(`不支持的 comments 子命令: ${subCmd}（支持 list / sync / summary / post / reply / like / delete）`);
  });
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);

  if (flags.version && positionals.length === 0) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  if (flags.help || positionals.length === 0) {
    printHelp();
    return 0;
  }

  const command = positionals[0];
  const subArgs = positionals.slice(1);
  const configPath = getStringFlag(flags, "config");

  try {
    switch (command) {
      case "init":
        return await cmdInit(flags, configPath);
      case "mcp":
        return await cmdMcp(flags, configPath);
      case "serve":
        return await cmdServe(flags, configPath);
      case "health":
        return await cmdHealthOrStatus("health", flags, configPath);
      case "status":
        return await cmdHealthOrStatus("status", flags, configPath);
      case "accounts":
        return await cmdAccounts(subArgs, flags, configPath);
      case "sync":
        return await cmdSync(flags, configPath);
      case "posts":
        return await cmdPosts(flags, configPath);
      case "publish":
        return await cmdPublish(flags, configPath);
      case "tasks":
        return await cmdTasks(flags, configPath);
      case "cancel":
        return await cmdCancel(subArgs, flags, configPath);
      case "resume":
        return await cmdResume(subArgs, flags, configPath);
      case "pause":
        return await cmdPause(flags, configPath);
      case "resume-queue":
        return await cmdResumeQueue(flags, configPath);
      case "retry-failed":
        return await cmdRetryFailed(flags, configPath);
      case "visibility":
        return await cmdVisibility(flags, configPath);
      case "comments":
        return await cmdComments(subArgs, flags, configPath);
      default:
        throw new Error(`未知命令: ${command}（使用 --help 查看全部命令）`);
    }
  } catch (err) {
    const message = err?.message || String(err);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    } else {
      process.stderr.write(`错误: ${message}\n`);
    }
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
