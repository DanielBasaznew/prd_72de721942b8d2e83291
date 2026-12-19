import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseVirtualNow } from "./clock.js";
import { ALLOWED_KINDS, MAX_SUMMARY_LENGTH, loadConfig } from "./config.js";
import { DefinitiveError, OutageError, ValidationError } from "./errors.js";
import { createHandlers, dispatchDelivery } from "./handlers/index.js";
import { truncateText } from "./normalize.js";
import { createStore } from "./store.js";
import { createWorldClient } from "./worldClient.js";

const VALID_RESULT_STATUSES = new Set(["handled", "deferred", "rejected"]);
const MAX_BODY_BYTES = 1024 * 1024;

function redactSecrets(text, secretValues) {
  let clean = String(text ?? "");
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 4) {
      clean = clean.split(secret).join("[redacted]");
    }
  }
  return clean;
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ValidationError("body_too_large", "Request body exceeds maximum size"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        reject(new ValidationError("invalid_json", "Request body is empty"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new ValidationError("invalid_json", "Request body must be valid JSON"));
      }
    });
    req.on("error", () => {
      reject(new ValidationError("read_error", "Failed reading request body"));
    });
  });
}

function normalizeResult(result, secretValues) {
  const status = VALID_RESULT_STATUSES.has(result?.status) ? result.status : "rejected";
  const summary = truncateText(redactSecrets(result?.summary ?? "", secretValues), MAX_SUMMARY_LENGTH);
  return { status, summary };
}

export function createApp({
  config = loadConfig(),
  store = createStore(config.stateDir),
  world = createWorldClient({ store }),
  handlers = undefined,
} = {}) {
  const activeHandlers = createHandlers(handlers);
  const secretValues = config.worldGatewayToken ? [config.worldGatewayToken] : [];

  async function handleDeliver(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 200, normalizeResult({
        status: "rejected",
        summary: `Invalid delivery payload: ${err.message} (FR-1, SEC-5).`,
      }, secretValues));
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 200, normalizeResult({
        status: "rejected",
        summary: "Invalid delivery envelope: JSON object required (FR-1, SEC-5).",
      }, secretValues));
    }

    const { request_id: requestId, kind, virtual_now: virtualNow, payload, attempt } = body;

    // Allowlist check runs before any state write or tool call (FR-1, CON-1, SEC-5, AC-1).
    if (typeof kind !== "string" || !ALLOWED_KINDS.has(kind)) {
      const label = typeof kind === "string" ? kind : String(kind);
      return sendJson(res, 200, normalizeResult({
        status: "rejected",
        summary: `Unknown delivery kind '${label}' rejected with no state changes (FR-1, CON-1, SEC-5).`,
      }, secretValues));
    }

    if (typeof requestId !== "string" || requestId.trim().length === 0) {
      return sendJson(res, 200, normalizeResult({
        status: "rejected",
        summary: "Invalid delivery envelope: request_id is required (FR-1, NFR-1).",
      }, secretValues));
    }

    try {
      parseVirtualNow(virtualNow);
    } catch {
      return sendJson(res, 200, normalizeResult({
        status: "rejected",
        summary: "Invalid delivery envelope: valid ISO-8601 virtual_now is required (FR-1, NFR-3).",
      }, secretValues));
    }

    // Level-1 idempotency: exact request_id replay returns the exact first response.
    const prior = store.getRequestResponse(requestId);
    if (prior) {
      return sendJson(res, 200, prior);
    }

    const envelope = {
      request_id: requestId,
      kind,
      virtual_now: virtualNow,
      payload: payload && typeof payload === "object" ? payload : {},
      attempt: attempt ?? 1,
    };

    try {
      const rawResult = await dispatchDelivery({
        envelope,
        store,
        world,
        config,
        handlers: activeHandlers,
      });
      const result = normalizeResult(rawResult, secretValues);
      store.saveRequestResponse({
        requestId,
        kind,
        status: result.status,
        summary: result.summary,
        createdAt: virtualNow,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof DefinitiveError) {
        const result = normalizeResult({
          status: "rejected",
          summary: `Delivery rejected: ${err.code} (FR-1, NFR-2).`,
        }, secretValues);
        store.saveRequestResponse({
          requestId,
          kind,
          status: result.status,
          summary: result.summary,
          createdAt: virtualNow,
        });
        return sendJson(res, 200, result);
      }

      // Sustained outage or unknown mutation outcome: persist NO final answer, return 503.
      const code = err instanceof OutageError ? err.code : "unknown_outcome";
      const summary = truncateText(
        redactSecrets(`Upstream service unavailable (${code}); please retry delivery (NFR-2).`, secretValues),
        MAX_SUMMARY_LENGTH,
      );
      return sendJson(res, 503, { error: "service_unavailable", summary });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${config.host}`);

    if (url.pathname === "/health" && req.method === "GET") {
      return sendJson(res, 200, { status: "ok", version: config.version });
    }

    if (url.pathname === "/deliver" && req.method === "POST") {
      handleDeliver(req, res).catch(() => {
        sendJson(res, 503, {
          error: "service_unavailable",
          summary: "Unexpected failure while handling delivery; please retry (NFR-2).",
        });
      });
      return;
    }

    if (url.pathname === "/health" || url.pathname === "/deliver") {
      return sendJson(res, 405, { error: "method_not_allowed" });
    }

    return sendJson(res, 404, { error: "not_found" });
  });

  return {
    server,
    store,
    world,
    config,
    async listen(port = config.port) {
      await new Promise((resolve) => server.listen(port, config.host, resolve));
      const address = server.address();
      return typeof address === "object" && address ? address.port : port;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}

export async function startServer() {
  const config = loadConfig();
  const app = createApp({ config });
  await app.listen(config.port);
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch(() => {
    process.exit(1);
  });
}
