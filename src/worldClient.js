import crypto from "node:crypto";
import { ALLOWED_TOOLS, MUTATING_TOOLS } from "./config.js";
import {
  DefinitiveError,
  DisallowedToolError,
  OutageError,
  isDefinitiveErrorCode,
} from "./errors.js";
import { stripChannelHash } from "./normalize.js";
import { callTool as defaultCallTool, listTools as defaultListTools } from "./world.js";

const CHANNEL_TOOLS = new Set(["teamchat_post", "teamchat_request_approval"]);

export function deriveIdempotencyKey(tool, facts) {
  const payload = JSON.stringify({ tool, facts });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function delay(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeArgs(tool, rawArgs = {}) {
  const args = { ...rawArgs };
  // The gateway derives idempotency_key from `facts`; never send it in args.
  delete args.idempotency_key;
  if (CHANNEL_TOOLS.has(tool) && typeof args.channel === "string") {
    args.channel = stripChannelHash(args.channel);
  }
  return args;
}

export function createWorldClient({
  store = null,
  callWorld = defaultCallTool,
  listWorld = defaultListTools,
  maxRetries = 2,
  retryDelayMs = 20,
} = {}) {
  return {
    allowedTools: ALLOWED_TOOLS,

    async listAllowedTools() {
      const tools = await listWorld();
      return (Array.isArray(tools) ? tools : []).filter((t) => ALLOWED_TOOLS.has(t?.name));
    },

    async call(tool, rawArgs = {}, facts = undefined, { createdAt = null } = {}) {
      if (!ALLOWED_TOOLS.has(tool)) {
        throw new DisallowedToolError(tool);
      }

      const isMutating = MUTATING_TOOLS.has(tool);
      if (isMutating && (!Array.isArray(facts) || facts.length === 0)) {
        throw new DefinitiveError("missing_facts", `Mutating tool ${tool} requires non-empty facts`);
      }

      const args = sanitizeArgs(tool, rawArgs);
      const idempotencyKey = isMutating ? deriveIdempotencyKey(tool, facts) : null;
      if (isMutating && store) {
        store.recordIdempotencyKey({ idempotencyKey, tool, facts, createdAt });
      }

      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const result = await callWorld(tool, args, isMutating ? facts : undefined);
          return result;
        } catch (err) {
          lastErr = err;
          const code = typeof err?.code === "string" ? err.code : "unknown_outcome";
          if (isDefinitiveErrorCode(code)) {
            throw new DefinitiveError(code, err?.message ?? `Definitive tool error (${code})`);
          }
          if (attempt < maxRetries) {
            await delay(retryDelayMs * (attempt + 1));
          }
        }
      }

      const finalCode = typeof lastErr?.code === "string" ? lastErr.code : "unknown_outcome";
      throw new OutageError(finalCode, `Tool ${tool} unavailable after retries (${finalCode})`);
    },
  };
}
