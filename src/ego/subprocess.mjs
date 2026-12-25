/**
 * Cross-platform (Windows & macOS/Linux) EGO Browser subprocess runner.
 * Spawns `ego-browser nodejs -e ...` with shell: false, timeout + process-tree termination,
 * JSON result-file primary parsing, and prefixed stdout/stderr fallback parsing.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_EGO_BIN = "ego-browser";
const DEFAULT_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 5000;
const DEFAULT_RESULT_PREFIX = "DOUYIN_MCP_EGO_RESULT:";

function toPosixPath(filePath) {
  return String(path.resolve(filePath)).replace(/\\/g, "/");
}

/**
 * Terminates a spawned subprocess and its entire child process tree safely on Windows and POSIX.
 */
function killProcessTree(child) {
  if (!child?.pid) {
    return;
  }
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process may have already exited.
    }
  }
}

/**
 * Generates the self-contained ESM wrapper script executed inside `ego-browser nodejs`.
 * Exposes EGO runtime globals (`taskSpace`, `createTaskSpace`, `profiles`) via the `sdk` argument.
 */
function buildRunnerScript({ modulePath, exportName, payloadPath, resultPath, resultPrefix }) {
  const moduleHref = pathToFileURL(path.resolve(modulePath)).href;
  return [
    'import fs from "node:fs";',
    `import { ${exportName} } from ${JSON.stringify(moduleHref)};`,
    `const payload = JSON.parse(fs.readFileSync(${JSON.stringify(toPosixPath(payloadPath))}, "utf8"));`,
    "const sdk = {",
    '  taskSpace: typeof taskSpace === "function" ? taskSpace : undefined,',
    "  createTaskSpace:",
    '    typeof createTaskSpace === "function"',
    "      ? createTaskSpace",
    '      : (typeof taskSpace === "function" ? taskSpace : undefined),',
    '  profiles: typeof profiles === "function" ? profiles : undefined,',
    "};",
    `const res = await ${exportName}(payload, sdk);`,
    `fs.writeFileSync(${JSON.stringify(toPosixPath(resultPath))}, JSON.stringify(res, null, 2), "utf8");`,
    `console.log(${JSON.stringify(resultPrefix)} + JSON.stringify(res));`,
    "",
  ].join("\n");
}

/**
 * Runs an exported async function from `modulePath` inside an EGO Browser Node.js subprocess.
 *
 * Returns:
 * - `{ parsed: true, data }` when the result JSON was captured cleanly
 * - `{ parsed: false, timedOut, code, stdout, stderr, spawnErr }` otherwise
 */
export async function runEgoModuleSubprocess({
  modulePath,
  exportName,
  payload,
  runDir = null,
  tmpPrefix = "douyin-mcp-ego-",
  resultPrefix = DEFAULT_RESULT_PREFIX,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  egoBin = DEFAULT_EGO_BIN,
  keepDir = false,
  writeStdioLog = false,
  filePrefix = "",
} = {}) {
  if (!modulePath) {
    throw new Error("runEgoModuleSubprocess requires modulePath");
  }
  if (!exportName) {
    throw new Error("runEgoModuleSubprocess requires exportName");
  }

  let workingDir;
  if (runDir) {
    fs.mkdirSync(runDir, { recursive: true });
    workingDir = runDir;
  } else {
    workingDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  }

  const prefix = String(filePrefix || "");
  const payloadPath = path.join(workingDir, `${prefix}payload.json`);
  const resultPath = path.join(workingDir, `${prefix}result.json`);
  const runnerPath = path.join(workingDir, `${prefix}runner.mjs`);
  const logPath = path.join(workingDir, `${prefix}stdio.log`);

  fs.writeFileSync(payloadPath, JSON.stringify(payload ?? null, null, 2), "utf8");
  fs.writeFileSync(
    runnerPath,
    buildRunnerScript({ modulePath, exportName, payloadPath, resultPath, resultPrefix }),
    "utf8"
  );

  const effectiveTimeoutMs = Math.max(MIN_TIMEOUT_MS, Number(timeoutMs || DEFAULT_TIMEOUT_MS));
  const runnerHref = pathToFileURL(path.resolve(runnerPath)).href;
  const executable = String(egoBin || DEFAULT_EGO_BIN).trim() || DEFAULT_EGO_BIN;

  try {
    const execResult = await new Promise((resolve) => {
      const child = spawn(
        executable,
        ["nodejs", "-e", `await import(${JSON.stringify(runnerHref)})`],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
          detached: process.platform !== "win32",
        }
      );

      const stdoutChunks = [];
      const stderrChunks = [];
      let finished = false;

      const finish = (outcome) => {
        if (finished) {
          return;
        }
        finished = true;
        clearTimeout(timer);
        resolve(outcome);
      };

      const timer = setTimeout(() => {
        killProcessTree(child);
        finish({
          code: -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut: true,
          spawnErr: null,
        });
      }, effectiveTimeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

      child.on("error", (err) => {
        finish({
          code: -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: String(err?.message || err),
          timedOut: false,
          spawnErr: err,
        });
      });

      child.on("close", (exitCode) => {
        finish({
          code: exitCode ?? -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut: false,
          spawnErr: null,
        });
      });
    });

    const { code, stdout, stderr, timedOut, spawnErr } = execResult;

    if (writeStdioLog) {
      try {
        fs.writeFileSync(logPath, `${stdout}\n--- STDERR ---\n${stderr}`, "utf8");
      } catch {
        // Non-fatal: diagnostic log write failed.
      }
    }

    if (!timedOut && fs.existsSync(resultPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(resultPath, "utf8"));
        return { parsed: true, data };
      } catch {
        // Fall through to prefixed stdout/stderr parsing.
      }
    }

    if (!timedOut) {
      const lines = `${stdout}\n${stderr}`.split(/\r?\n/).reverse();
      for (const line of lines) {
        if (line.startsWith(resultPrefix)) {
          try {
            const data = JSON.parse(line.slice(resultPrefix.length));
            return { parsed: true, data };
          } catch {
            // Continue searching earlier matching lines.
          }
        }
      }
    }

    return { parsed: false, timedOut, code, stdout, stderr, spawnErr };
  } finally {
    if (!keepDir && !runDir) {
      try {
        fs.rmSync(workingDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp directory cleanup.
      }
    }
  }
}

/**
 * Checks whether the configured EGO Browser CLI binary is installed and callable.
 * Runs `<egoBin> --version` with `shell: false`.
 */
export async function checkEgoCli(egoBin = DEFAULT_EGO_BIN, { timeoutMs = 10000 } = {}) {
  const executable = String(egoBin || DEFAULT_EGO_BIN).trim() || DEFAULT_EGO_BIN;
  const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs || 10000));

  return new Promise((resolve) => {
    const child = spawn(executable, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let finished = false;

    const finish = (outcome) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({
        available: false,
        version: null,
        error: `Timed out after ${effectiveTimeoutMs}ms checking ${executable} --version`,
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      finish({
        available: false,
        version: null,
        error: String(err?.message || err),
      });
    });

    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code === 0) {
        const output = stdout || stderr;
        const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
        finish({
          available: true,
          version: firstLine,
          error: null,
        });
      } else {
        finish({
          available: false,
          version: null,
          error: stderr || stdout || `${executable} exited with code ${code}`,
        });
      }
    });
  });
}
