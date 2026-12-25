/**
 * Zero-dependency Streamable HTTP MCP transport.
 *
 * Security defaults:
 * - Binds strictly to loopback (`127.0.0.1`) unless explicitly overridden.
 * - Requires constant-time Bearer token auth on `/mcp` and `/admin/shutdown`.
 * - Read-only `/health` and `/api/status` endpoints are exposed locally.
 * - Enforces bounded session map with TTL expiry and LRU eviction.
 */
import crypto from "node:crypto";
import http from "node:http";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 256;

function tokenMatches(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) {
    return false;
  }
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function extractBearerToken(authHeader) {
  if (typeof authHeader !== "string") {
    return "";
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function writeJsonResponse(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        const err = new Error("Request body too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (parseErr) {
        const err = new Error(`Invalid JSON body: ${parseErr.message}`);
        err.statusCode = 400;
        err.rpcCode = -32700;
        reject(err);
      }
    });

    req.on("error", reject);
  });
}

export function createMcpHttpServer({
  handler,
  token,
  host = "127.0.0.1",
  port = 3200,
  onShutdown = null,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
} = {}) {
  if (!handler || typeof handler.handleRpcMessage !== "function") {
    throw new Error("createMcpHttpServer requires a handler with handleRpcMessage()");
  }
  if (!token || typeof token !== "string") {
    throw new Error("createMcpHttpServer requires a non-empty Bearer token");
  }

  const resolvedHost = String(host || "127.0.0.1").trim() || "127.0.0.1";
  let boundPort = Number(port) || 0;
  const ttlMs = Math.max(1, Number(sessionTtlMs) || DEFAULT_SESSION_TTL_MS);
  const sessionCap = Math.max(1, Math.trunc(Number(maxSessions) || DEFAULT_MAX_SESSIONS));
  const sessions = new Map();

  function pruneExpiredSessions(now = Date.now()) {
    for (const [sid, session] of sessions) {
      if (now - session.lastSeenAt > ttlMs) {
        sessions.delete(sid);
      }
    }
    while (sessions.size > sessionCap) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
  }

  function touchSession(sid, now = Date.now()) {
    const existing = sessions.get(sid);
    if (!existing || now - existing.lastSeenAt > ttlMs) {
      sessions.delete(sid);
      return null;
    }
    existing.lastSeenAt = now;
    // Refresh insertion order to keep Map ordered from least-recent to most-recent.
    sessions.delete(sid);
    sessions.set(sid, existing);
    return existing;
  }

  function rejectUnauthorized(res, isJsonRpc = false) {
    const body = isJsonRpc
      ? {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: "Unauthorized: invalid or missing Bearer token",
          },
        }
      : {
          ok: false,
          error: "Unauthorized: invalid or missing Bearer token",
        };
    writeJsonResponse(res, 401, body, {
      "WWW-Authenticate": 'Bearer realm="douyin-creator-mcp"',
    });
  }

  function buildHealth() {
    const base = typeof handler.buildHealthPayload === "function"
      ? handler.buildHealthPayload()
      : { ok: true, pid: process.pid };
    return {
      ...base,
      host: resolvedHost,
      port: boundPort || base.port || 0,
    };
  }

  function buildStatus() {
    const base = typeof handler.buildStatusPayload === "function"
      ? handler.buildStatusPayload()
      : buildHealth();
    return {
      ...base,
      host: resolvedHost,
      port: boundPort || base.port || 0,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || "/", `http://${resolvedHost}`).pathname;

      if (req.method === "GET" && pathname === "/health") {
        writeJsonResponse(res, 200, buildHealth());
        return;
      }

      if (req.method === "GET" && pathname === "/api/status") {
        writeJsonResponse(res, 200, buildStatus());
        return;
      }

      if (pathname === "/admin/shutdown") {
        if (req.method !== "POST") {
          writeJsonResponse(res, 405, { ok: false, error: "Method Not Allowed" }, { Allow: "POST" });
          return;
        }
        if (!tokenMatches(extractBearerToken(req.headers.authorization), token)) {
          rejectUnauthorized(res, false);
          return;
        }
        if (typeof onShutdown !== "function") {
          writeJsonResponse(res, 501, { ok: false, error: "Shutdown handler is not configured" });
          return;
        }
        let triggered = false;
        res.once("finish", () => {
          setImmediate(() => {
            if (!triggered) {
              triggered = true;
              Promise.resolve(onShutdown("ADMIN_SHUTDOWN")).catch(() => {});
            }
          });
        });
        writeJsonResponse(res, 200, {
          ok: true,
          shuttingDown: true,
          pid: process.pid,
        });
        return;
      }

      if (pathname === "/mcp") {
        if (!tokenMatches(extractBearerToken(req.headers.authorization), token)) {
          rejectUnauthorized(res, true);
          return;
        }

        const headerSid = typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"].trim()
          : "";

        if (req.method === "DELETE") {
          if (headerSid) {
            sessions.delete(headerSid);
          }
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method !== "POST") {
          writeJsonResponse(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "POST, DELETE" },
          );
          return;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          writeJsonResponse(res, err.statusCode || 400, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: err.rpcCode || -32700,
              message: err.message,
            },
          });
          return;
        }

        let responseHeaders = headerSid ? { "Mcp-Session-Id": headerSid } : {};
        const isInitialize = Boolean(
          body && typeof body === "object" && !Array.isArray(body) && body.method === "initialize",
        );

        if (isInitialize) {
          const now = Date.now();
          pruneExpiredSessions(now);
          while (sessions.size >= sessionCap) {
            const oldestKey = sessions.keys().next().value;
            sessions.delete(oldestKey);
          }
          const newSid = crypto.randomUUID();
          sessions.set(newSid, {
            createdAt: now,
            lastSeenAt: now,
            clientInfo: body.params?.clientInfo || null,
          });
          responseHeaders = { "Mcp-Session-Id": newSid };
        } else if (headerSid && !touchSession(headerSid)) {
          writeJsonResponse(res, 404, {
            jsonrpc: "2.0",
            id: body?.id ?? null,
            error: {
              code: -32000,
              message: "Unknown or expired Mcp-Session-Id",
            },
          });
          return;
        }

        const reply = await handler.handleRpcMessage(body);
        if (reply === null || reply === undefined) {
          res.writeHead(202, responseHeaders);
          res.end();
          return;
        }

        const statusCode = reply.error?.code === -32600 ? 400 : 200;
        writeJsonResponse(res, statusCode, reply, responseHeaders);
        return;
      }

      writeJsonResponse(res, 404, { ok: false, error: `Not Found: ${pathname}` });
    } catch (err) {
      writeJsonResponse(res, 500, {
        ok: false,
        error: err?.message || String(err),
      });
    }
  });

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        if (addr && typeof addr === "object" && typeof addr.port === "number") {
          boundPort = addr.port;
        }
        resolve({
          host: resolvedHost,
          port: boundPort,
          url: `http://${resolvedHost}:${boundPort}/mcp`,
        });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(boundPort, resolvedHost);
    });
  }

  function close() {
    return new Promise((resolve) => {
      sessions.clear();
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }

  return {
    server,
    handler,
    listen,
    close,
    getHost: () => resolvedHost,
    getPort: () => boundPort,
    getSessionsCount: () => sessions.size,
  };
}
