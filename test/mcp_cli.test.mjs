/**
 * End-to-end tests for MCP transports (stdio + HTTP), pure-Node CLI,
 * composition root (`src/runtime.mjs`), and full-repository sanitization gate.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpHttpServer } from "../src/mcp/http_transport.mjs";
import { startStdioMcpServer } from "../src/mcp/stdio_transport.mjs";
import {
  CORE_TOOL_DEFINITIONS,
  MCP_PROTOCOL_VERSION,
  VCAT_COMPAT_TOOL_DEFINITIONS,
  getToolDefinitions,
} from "../src/mcp/tools.mjs";
import { createRuntime } from "../src/runtime.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "bin", "cli.mjs");

function makeTempDir(prefix = "douyin-mcp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

function runCliProcess(args, { workDir, stdinData = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      DOUYIN_MCP_PORT: "59997",
      ...(workDir ? { DOUYIN_MCP_WORK_DIR: workDir } : {}),
    };
    delete env.DOUYIN_MCP_CONFIG;
    delete env.DOUYIN_MCP_VCAT_COMPAT;

    const child = spawn(
      process.execPath,
      ["--no-warnings", CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const outChunks = [];
    const errChunks = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(" ")}`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => outChunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (stdinData !== null) {
      child.stdin.write(stdinData, "utf8");
    }
    child.stdin.end();
  });
}

describe("MCP stdio transport & runtime end-to-end", () => {
  it("completes full JSON-RPC stdio round-trip with zero stray stdout lines", async () => {
    const workDir = makeTempDir("douyin-mcp-stdio-");
    let nudgeCount = 0;

    const mockAccountService = {
      resolveAccount: (q) => (
        q === "DemoAccount" || q === "100000000001"
          ? { uid: "100000000001", accountKey: "DemoAccount", displayName: "Demo Account", egoProfile: "Profile 1" }
          : null
      ),
      listAccounts: () => ({
        list: [
          {
            uid: "100000000001",
            accountKey: "DemoAccount",
            displayName: "Demo Account",
            egoProfile: "Profile 1",
            loginStatus: "登录有效",
            frozen: false,
          },
        ],
        queueStates: [],
        cartSlotsToday: {},
      }),
      scanEgoProfiles: async ({ save }) => ({
        ok: true,
        scannedCount: 2,
        loggedInCount: 1,
        savedCount: save ? 1 : 0,
        loggedIn: [
          {
            uid: "100000000001",
            nickname: "Demo Account",
            egoProfile: "Profile 1",
          },
        ],
        unauthenticated: [{ profileId: "Profile 2", status: "NOT_LOGGED_IN" }],
      }),
    };

    const mockWorker = {
      start: async () => {},
      stop: async () => {},
      nudge: () => {
        nudgeCount += 1;
      },
      getStatus: () => ({ running: false }),
    };

    const runtime = await createRuntime({
      configOverrides: { workDir },
      quiet: true,
      accountService: mockAccountService,
      publishWorker: mockWorker,
    });

    try {
      runtime.db.upsertAccount({
        uid: "100000000001",
        accountKey: "DemoAccount",
        displayName: "Demo Account",
        egoProfile: "Profile 1",
      });
      runtime.db.upsertComments("100000000001", [
        {
          commentId: "7100000000000000001",
          postId: "7000000000000000001",
          text: "这条视频讲得很清楚",
          authorUid: "200000000001",
          authorNickname: "TesterA",
          isAuthor: false,
          diggCount: 5,
          repliedByAuthor: false,
        },
      ]);

      const input = new PassThrough();
      const output = new PassThrough();
      const outputChunks = [];
      output.on("data", (chunk) => outputChunks.push(chunk));

      const stdio = startStdioMcpServer({
        handler: runtime.mcpHandler,
        input,
        output,
        logger: runtime.log,
      });

      const frames = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "test" } } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        "{invalid json frame",
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dy_health", arguments: {} } }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "dy_scan_ego_profiles", arguments: { save: true } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dy_list_accounts", arguments: {} } }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "dy_create_publish_task",
            arguments: {
              account: "DemoAccount",
              videoPath: "/tmp/demo-video.mp4",
              title: "测试发布标题",
              visibility: 1,
              productUrl: "https://example.com/shop/item/1000000000000000001",
              shortTitle: "示例好物",
              dryRun: true,
              batchName: "stdio-test-batch-1",
            },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "dy_list_comments", arguments: { account: "DemoAccount" } },
        }),
      ];

      input.end(`${frames.join("\n")}\n`);
      await stdio.closed;

      const rawStdout = Buffer.concat(outputChunks).toString("utf8");
      const lines = rawStdout.split("\n").filter((line) => line.length > 0);

      // Every non-empty line MUST parse cleanly as JSON-RPC 2.0 (8 replies; notification produces 0 lines).
      assert.equal(lines.length, 8);
      const replies = lines.map((line) => JSON.parse(line));
      for (const reply of replies) {
        assert.equal(reply.jsonrpc, "2.0");
      }

      const byId = new Map(replies.filter((r) => r.id !== null).map((r) => [r.id, r]));
      const parseErr = replies.find((r) => r.id === null);
      assert.equal(parseErr?.error?.code, -32700);

      assert.equal(byId.get(1).result.protocolVersion, MCP_PROTOCOL_VERSION);
      assert.equal(byId.get(1).result.serverInfo.name, "douyin-creator-mcp");

      const listedTools = byId.get(2).result.tools;
      assert.equal(listedTools.length, CORE_TOOL_DEFINITIONS.length);
      assert.equal(listedTools.length, 30);
      assert.equal(listedTools.every((t) => t.name.startsWith("dy_")), true);

      const healthData = JSON.parse(byId.get(3).result.content[0].text);
      assert.equal(healthData.ok, true);
      assert.equal(healthData.accountsCount, 1);

      const scanData = JSON.parse(byId.get(4).result.content[0].text);
      assert.equal(scanData.ok, true);
      assert.equal(scanData.loggedInCount, 1);

      const accountsData = JSON.parse(byId.get(5).result.content[0].text);
      assert.equal(accountsData.list.length, 1);
      assert.equal(accountsData.list[0].uid, "100000000001");

      const pubData = JSON.parse(byId.get(6).result.content[0].text);
      assert.equal(pubData.ok, true);
      assert.equal(pubData.deduplicated, false);
      assert.equal(pubData.task.platformOptions.visibility_type, 1);
      assert.equal(pubData.task.platformOptions.CAT_linkType, "shop");
      assert.equal(pubData.task.dyHubMeta.dryRunStopBeforePublish, true);
      assert.equal(nudgeCount, 1);

      const commentsData = JSON.parse(byId.get(7).result.content[0].text);
      assert.equal(commentsData.list.length, 1);
      assert.equal(commentsData.list[0].commentId, "7100000000000000001");
    } finally {
      await runtime.close("TEST_DONE");
      removeTempDir(workDir);
    }
  });

  it("runs `bin/cli.mjs mcp` subprocess with clean JSON-RPC-only stdout", async () => {
    const workDir = makeTempDir("douyin-mcp-stdio-proc-");
    try {
      const payload = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dy_health", arguments: {} } }),
      ].join("\n") + "\n";

      const res = await runCliProcess(["mcp"], { workDir, stdinData: payload });
      assert.equal(res.code, 0, `stderr: ${res.stderr}`);

      const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 3, `Unexpected stdout lines: ${res.stdout}`);

      const parsed = lines.map((line) => JSON.parse(line));
      assert.equal(parsed[0].result.protocolVersion, MCP_PROTOCOL_VERSION);
      assert.equal(parsed[1].result.tools.length, CORE_TOOL_DEFINITIONS.length);
      const health = JSON.parse(parsed[2].result.content[0].text);
      assert.equal(health.ok, true);
    } finally {
      removeTempDir(workDir);
    }
  });
});

describe("MCP Streamable HTTP transport", () => {
  it("enforces Bearer auth, manages sessions & LRU eviction, supports /health & /admin/shutdown, and toggles vcatCompat", async () => {
    const workDir = makeTempDir("douyin-mcp-http-");
    const token = "test-secret-token-123456";
    let shutdownReason = null;

    const runtimeDefault = await createRuntime({
      configOverrides: { workDir, server: { vcatCompat: false } },
      quiet: true,
    });
    const httpDefault = createMcpHttpServer({
      handler: runtimeDefault.mcpHandler,
      token,
      host: "127.0.0.1",
      port: 0,
      maxSessions: 2,
      onShutdown: (reason) => {
        shutdownReason = reason;
      },
    });

    const runtimeCompat = await createRuntime({
      configOverrides: { workDir, server: { vcatCompat: true } },
      quiet: true,
    });
    const httpCompat = createMcpHttpServer({
      handler: runtimeCompat.mcpHandler,
      token,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const bound = await httpDefault.listen();
      const base = `http://${bound.host}:${bound.port}`;

      // 1. Read-only /health and /api/status require no auth.
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.port, bound.port);

      const statusRes = await fetch(`${base}/api/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.ok, true);

      // 2. /mcp rejects missing or invalid Bearer token with 401.
      const unauthRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(unauthRes.status, 401);
      const unauthJson = await unauthRes.json();
      assert.equal(unauthJson.error.code, -32001);

      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      };

      // 3. Session lifecycle: initialize -> notification (202) -> tools/list -> DELETE (204) -> 404.
      const init1 = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(init1.status, 200);
      const sid1 = init1.headers.get("mcp-session-id");
      assert.ok(sid1);

      const notifRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...authHeaders, "Mcp-Session-Id": sid1 },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notifRes.status, 202);

      const listDefaultRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...authHeaders, "Mcp-Session-Id": sid1 },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listDefaultJson = await listDefaultRes.json();
      assert.equal(listDefaultJson.result.tools.length, CORE_TOOL_DEFINITIONS.length);
      assert.equal(listDefaultJson.result.tools.some((t) => t.name.startsWith("vcat_")), false);

      // Calling a vcat_* tool when vcatCompat=false must fail with -32601.
      const blockedVcatRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...authHeaders, "Mcp-Session-Id": sid1 },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "vcat_list_accounts", arguments: {} },
        }),
      });
      const blockedVcatJson = await blockedVcatRes.json();
      assert.equal(blockedVcatJson.error.code, -32601);

      // LRU eviction check (maxSessions=2): init2 + init3 should evict sid1.
      const init2 = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: {} }),
      });
      const sid2 = init2.headers.get("mcp-session-id");
      const init3 = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize", params: {} }),
      });
      const sid3 = init3.headers.get("mcp-session-id");
      assert.ok(sid2 && sid3);
      assert.equal(httpDefault.getSessionsCount(), 2);

      const evictedRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { ...authHeaders, "Mcp-Session-Id": sid1 },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }),
      });
      assert.equal(evictedRes.status, 404);

      const delRes = await fetch(`${base}/mcp`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, "Mcp-Session-Id": sid2 },
      });
      assert.equal(delRes.status, 204);

      // 4. /admin/shutdown auth + trigger.
      const shutdownUnauth = await fetch(`${base}/admin/shutdown`, { method: "POST" });
      assert.equal(shutdownUnauth.status, 401);

      const shutdownOk = await fetch(`${base}/admin/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(shutdownOk.status, 200);
      const shutdownJson = await shutdownOk.json();
      assert.equal(shutdownJson.shuttingDown, true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(shutdownReason, "ADMIN_SHUTDOWN");

      // 5. vcatCompat: true exposes both dy_* and vcat_* tools and dispatches vcat_list_accounts.
      const boundCompat = await httpCompat.listen();
      const compatUrl = `http://${boundCompat.host}:${boundCompat.port}/mcp`;
      const listCompatRes = await fetch(compatUrl, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      });
      const listCompatJson = await listCompatRes.json();
      assert.equal(
        listCompatJson.result.tools.length,
        getToolDefinitions({ vcatCompat: true }).length,
      );
      assert.equal(
        listCompatJson.result.tools.length,
        CORE_TOOL_DEFINITIONS.length + VCAT_COMPAT_TOOL_DEFINITIONS.length,
      );

      const callVcatRes = await fetch(compatUrl, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "vcat_list_accounts", arguments: {} },
        }),
      });
      const callVcatJson = await callVcatRes.json();
      assert.equal(callVcatJson.result.isError, false);
      const vcatAccounts = JSON.parse(callVcatJson.result.content[0].text);
      assert.ok(Array.isArray(vcatAccounts.list));
    } finally {
      await httpDefault.close();
      await httpCompat.close();
      await runtimeDefault.close("TEST_DONE");
      await runtimeCompat.close("TEST_DONE");
      removeTempDir(workDir);
    }
  });
});

describe("Pure-Node CLI end-to-end", () => {
  it("supports --help, init --no-scan, status, accounts add/list/remove, and publish/tasks/cancel", async () => {
    const workDir = makeTempDir("douyin-mcp-cli-");
    try {
      // --help
      const helpRes = await runCliProcess(["--help"], { workDir });
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.stdout, /douyin-creator-mcp/);
      assert.match(helpRes.stdout, /accounts scan/);

      // init --no-scan --json
      const initRes = await runCliProcess(["init", "--no-scan", "--json"], { workDir });
      assert.equal(initRes.code, 0, `stderr: ${initRes.stderr}`);
      const initJson = JSON.parse(initRes.stdout);
      assert.equal(initJson.ok, true);
      assert.equal(initJson.configCreated, true);
      assert.equal(fs.existsSync(initJson.configPath), true);
      assert.ok(initJson.mcpConfigs.stdio.mcpServers["douyin-creator"]);
      assert.ok(initJson.mcpConfigs.http.mcpServers["douyin-creator"].url.includes("127.0.0.1"));

      // status --json
      const statusRes = await runCliProcess(["status", "--json"], { workDir });
      assert.equal(statusRes.code, 0, `stderr: ${statusRes.stderr}`);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.mode, "local");

      // accounts add --json
      const addRes = await runCliProcess(
        [
          "accounts",
          "add",
          "--uid",
          "100000000001",
          "--profile",
          "Profile 1",
          "--key",
          "DemoAccount",
          "--name",
          "演示创作者",
          "--json",
        ],
        { workDir },
      );
      assert.equal(addRes.code, 0, `stderr: ${addRes.stderr}`);
      const addJson = JSON.parse(addRes.stdout);
      assert.equal(addJson.ok, true);
      assert.equal(addJson.account.uid, "100000000001");

      // accounts list --json
      const listRes = await runCliProcess(["accounts", "list", "--json"], { workDir });
      assert.equal(listRes.code, 0);
      const listJson = JSON.parse(listRes.stdout);
      assert.equal(listJson.list.length, 1);
      assert.equal(listJson.list[0].accountKey, "DemoAccount");

      // publish + tasks + cancel
      const pubRes = await runCliProcess(
        [
          "publish",
          "--account",
          "DemoAccount",
          "--video",
          "./demo-clip.mp4",
          "--title",
          "CLI 测试视频",
          "--visibility",
          "1",
          "--dry-run",
          "--json",
        ],
        { workDir },
      );
      assert.equal(pubRes.code, 0, `stderr: ${pubRes.stderr}`);
      const pubJson = JSON.parse(pubRes.stdout);
      assert.equal(pubJson.ok, true);
      assert.ok(pubJson.localId);

      const tasksRes = await runCliProcess(["tasks", "--account", "DemoAccount", "--json"], { workDir });
      assert.equal(tasksRes.code, 0);
      const tasksJson = JSON.parse(tasksRes.stdout);
      assert.equal(tasksJson.list.length, 1);
      assert.equal(tasksJson.list[0].localId, pubJson.localId);

      const cancelRes = await runCliProcess(["cancel", pubJson.localId, "--json"], { workDir });
      assert.equal(cancelRes.code, 0);
      const cancelJson = JSON.parse(cancelRes.stdout);
      assert.equal(cancelJson.ok, true);

      // accounts remove --json
      const rmRes = await runCliProcess(["accounts", "remove", "DemoAccount", "--json"], { workDir });
      assert.equal(rmRes.code, 0, `stderr: ${rmRes.stderr}`);
      const rmJson = JSON.parse(rmRes.stdout);
      assert.equal(rmJson.ok, true);
      assert.equal(rmJson.deleted, true);

      const afterRmRes = await runCliProcess(["accounts", "list", "--json"], { workDir });
      assert.equal(afterRmRes.code, 0);
      assert.equal(JSON.parse(afterRmRes.stdout).list.length, 0);
    } finally {
      removeTempDir(workDir);
    }
  });

  it("propagates config overrides in createRuntime and handles dy_remove_account fallback cleanly", async () => {
    const workDir = makeTempDir("douyin-mcp-cfg-prop-");
    const runtime = await createRuntime({
      configOverrides: {
        workDir,
        publish: { cartDailyMaxDefault: 25 },
        sync: { defaultLimit: 12 },
        comments: { defaultLimitPerPost: 7, maxPostsPerAccount: 9 },
      },
      quiet: true,
      accountService: null,
      syncService: {
        startPostSync: async (opts) => ({ ok: true, captured: opts }),
      },
      commentService: {
        syncComments: async (opts) => ({ ok: true, totalFetched: 0, totalUpserted: 0, captured: opts }),
      },
    });

    try {
      // cartDailyMaxDefault flows from config into openDb -> countDailyCartSlots
      const slots = runtime.db.countDailyCartSlots("100000000099");
      assert.equal(slots.dailyMax, 25);

      // dy_remove_account fallback without accountService reports false when missing
      const missingRes = await runtime.dispatchTool("dy_remove_account", { uid: "100000000099" });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.deleted, false);

      // And reports true when account exists
      runtime.db.upsertAccount({ uid: "100000000099", egoProfile: "Profile 9" });
      const deletedRes = await runtime.dispatchTool("dy_remove_account", { uid: "100000000099" });
      assert.equal(deletedRes.ok, true);
      assert.equal(deletedRes.deleted, true);

      // Config defaults apply when sync/comment limits are omitted
      const syncRes = await runtime.dispatchTool("dy_sync_posts", {});
      assert.equal(syncRes.captured.limit, 12);

      const cmtRes = await runtime.dispatchTool("dy_sync_comments", {});
      assert.equal(cmtRes.captured.limitPerPost, 7);
      assert.equal(cmtRes.captured.maxPostsPerAccount, 9);

      // Global queue pause / resume / retry-failed MCP tools
      const paused = await runtime.dispatchTool("dy_pause_publish_queue", { reason: "test-hold" });
      assert.equal(paused.ok, true);
      assert.equal(paused.pause.paused, true);
      assert.equal(paused.pause.reason, "test-hold");

      const healthPaused = await runtime.dispatchTool("dy_health", {});
      assert.equal(healthPaused.publishPause.paused, true);

      const resumed = await runtime.dispatchTool("dy_resume_publish_queue", {});
      assert.equal(resumed.ok, true);
      assert.equal(resumed.pause.paused, false);

      runtime.db.upsertAccount({ uid: "100000000099", egoProfile: "Profile 9" });
      const failedTask = runtime.db.createPublishTask({
        uid: "100000000099",
        batchName: "retry-mcp-1",
        videoPath: "/tmp/retry-mcp.mp4",
        status: "发布失败",
        statusCode: "4",
        rawResult: { sentinelPresent: false },
      });
      const retried = await runtime.dispatchTool("dy_retry_failed_tasks", { uid: "100000000099" });
      assert.equal(retried.ok, true);
      assert.equal(retried.requeuedCount, 1);
      assert.deepEqual(retried.requeuedIds, [failedTask.localId]);
    } finally {
      await runtime.close("TEST_DONE");
      removeTempDir(workDir);
    }
  });

  it("enforces OS-level single-instance worker lock across two runtimes and supports pause/resume-queue/retry-failed CLI commands", async () => {
    const workDir = makeTempDir("douyin-mcp-lock-cli-");
    const rt1 = await createRuntime({
      configOverrides: { workDir, publish: { pollMs: 60000 } },
      startWorker: true,
      quiet: true,
    });
    const rt2 = await createRuntime({
      configOverrides: { workDir, publish: { pollMs: 60000 } },
      startWorker: true,
      quiet: true,
    });

    try {
      assert.equal(rt1.isWorkerLockHeld(), true);
      assert.equal(rt1.getHealth().workerLockHeld, true);
      assert.equal(rt2.isWorkerLockHeld(), false);
      assert.equal(rt2.getHealth().workerLockHeld, false);
      assert.match(rt2.serviceErrors.publishWorker || "", /WORKER_LOCK_HELD/);

      // CLI pause -> resume-queue -> retry-failed
      const pauseRes = await runCliProcess(["pause", "--reason", "cli-test-pause", "--json"], { workDir });
      assert.equal(pauseRes.code, 0, `stderr: ${pauseRes.stderr}`);
      assert.equal(JSON.parse(pauseRes.stdout).pause.paused, true);

      const resumeRes = await runCliProcess(["resume-queue", "--json"], { workDir });
      assert.equal(resumeRes.code, 0, `stderr: ${resumeRes.stderr}`);
      assert.equal(JSON.parse(resumeRes.stdout).pause.paused, false);

      const retryRes = await runCliProcess(["retry-failed", "--json"], { workDir });
      assert.equal(retryRes.code, 0, `stderr: ${retryRes.stderr}`);
      assert.equal(JSON.parse(retryRes.stdout).ok, true);
    } finally {
      await rt2.close("TEST_DONE");
      await rt1.close("TEST_DONE");
      removeTempDir(workDir);
    }
  });
});

describe("Full-repository automated public-release hygiene gate", () => {
  const PUBLIC_HYGIENE_RULES = [
    { label: "windows-user-path", regex: /[A-Za-z]:\\Users\\[^\s"'`<>]+/ },
    { label: "macos-user-path", regex: /\/Users\/[A-Za-z0-9._-]+\// },
    { label: "private-key-header", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
    { label: "github-pat-token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { label: "openai-api-key", regex: /\bsk-[A-Za-z0-9]{20,}\b/ },
  ];

  function collectRepoFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectRepoFiles(fullPath, out);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
    return out;
  }

  it("finds zero leaked host paths, private tokens, or extra forbidden literals across the repository", () => {
    const extraLiterals = String(process.env.DOUYIN_MCP_EXTRA_FORBIDDEN || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((literal, idx) => ({
        label: `extra-${idx + 1}`,
        regex: new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
      }));
    const rules = [...PUBLIC_HYGIENE_RULES, ...extraLiterals];

    const files = collectRepoFiles(REPO_ROOT);
    assert.ok(files.length > 0, "Expected repository files to scan");

    const violations = [];
    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const content = fs.readFileSync(filePath, "utf8");
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        for (const { label, regex } of rules) {
          // Skip the regex definitions inside this test file itself.
          if (rel === "test/mcp_cli.test.mjs" && line.includes("PUBLIC_HYGIENE_RULES")) {
            continue;
          }
          if (regex.test(line)) {
            violations.push(`${rel}:${i + 1} matched hygiene rule [${label}]`);
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Public hygiene gate failed with ${violations.length} violation(s):\n${violations.join("\n")}`,
    );
  });
});
