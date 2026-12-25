/**
 * Zero-dependency MCP stdio transport (newline-delimited JSON-RPC 2.0).
 *
 * CRITICAL: In stdio mode, NEVER write diagnostic logs to `output` (stdout).
 * Every line written to `output` must be a valid single-line JSON-RPC message
 * so MCP clients (Claude Desktop, Cursor, Codex, Antigravity) never receive
 * corrupted frames.
 */
import { StringDecoder } from "node:string_decoder";

function formatSingleLineJson(obj) {
  return `${JSON.stringify(obj)}\n`;
}

function logDiagnostic(logger, level, message, extra = null) {
  if (typeof logger === "function") {
    try {
      logger(level, message, extra);
    } catch {
      // Never allow logger failures to break JSON-RPC framing.
    }
    return;
  }
  if (logger && typeof logger[level.toLowerCase()] === "function") {
    try {
      logger[level.toLowerCase()](message, extra ?? "");
    } catch {
      // Ignore logger errors.
    }
  }
}

export function startStdioMcpServer({
  handler,
  input = process.stdin,
  output = process.stdout,
  logger = null,
} = {}) {
  if (!handler || typeof handler.handleRpcMessage !== "function") {
    throw new Error("startStdioMcpServer requires a handler with handleRpcMessage()");
  }

  const decoder = new StringDecoder("utf8");
  const inFlight = new Set();
  let buffer = "";
  let closing = false;
  let inputEnded = false;
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function safeWrite(payload) {
    if (!output || output.destroyed || output.writableEnded) {
      return;
    }
    try {
      output.write(formatSingleLineJson(payload), "utf8");
    } catch (err) {
      logDiagnostic(logger, "WARN", "Failed writing JSON-RPC frame to stdio output", {
        error: err?.message || String(err),
      });
    }
  }

  function maybeFinish() {
    if ((inputEnded || closing) && inFlight.size === 0) {
      resolveClosed();
    }
  }

  function handleLine(rawLine) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (err) {
      safeWrite({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err?.message || "Invalid JSON"}`,
        },
      });
      return;
    }

    const task = Promise.resolve()
      .then(() => handler.handleRpcMessage(message))
      .then((reply) => {
        if (reply !== null && reply !== undefined) {
          safeWrite(reply);
        }
      })
      .catch((err) => {
        logDiagnostic(logger, "ERROR", "Unhandled error while processing stdio RPC message", {
          error: err?.message || String(err),
        });
        safeWrite({
          jsonrpc: "2.0",
          id: message && typeof message === "object" && "id" in message ? message.id : null,
          error: {
            code: -32603,
            message: `Internal error: ${err?.message || String(err)}`,
          },
        });
      })
      .finally(() => {
        inFlight.delete(task);
        maybeFinish();
      });

    inFlight.add(task);
  }

  function drainBuffer(flushAll = false) {
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      handleLine(line);
      newlineIndex = buffer.indexOf("\n");
    }
    if (flushAll && buffer.length > 0) {
      const remaining = buffer;
      buffer = "";
      handleLine(remaining);
    }
  }

  function onData(chunk) {
    if (closing) {
      return;
    }
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!text) {
      return;
    }
    buffer += text;
    drainBuffer(false);
  }

  function onEnd() {
    if (inputEnded) {
      return;
    }
    inputEnded = true;
    const tail = decoder.end();
    if (tail) {
      buffer += tail;
    }
    drainBuffer(true);
    cleanupListeners();
    maybeFinish();
  }

  function onInputError(err) {
    logDiagnostic(logger, "WARN", "stdio input stream error", {
      error: err?.message || String(err),
    });
    inputEnded = true;
    cleanupListeners();
    maybeFinish();
  }

  function onOutputError(err) {
    if (err?.code === "EPIPE") {
      logDiagnostic(logger, "INFO", "stdio output closed by peer (EPIPE)");
    } else {
      logDiagnostic(logger, "WARN", "stdio output stream error", {
        error: err?.message || String(err),
      });
    }
  }

  function cleanupListeners() {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onInputError);
    output.off("error", onOutputError);
  }

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);
  input.on("error", onInputError);
  output.on("error", onOutputError);

  if (typeof input.resume === "function") {
    input.resume();
  }

  async function close() {
    if (closing) {
      return closed;
    }
    closing = true;
    cleanupListeners();
    maybeFinish();
    return closed;
  }

  return {
    close,
    closed,
  };
}
