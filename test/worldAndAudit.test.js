import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ALLOWED_TOOLS } from "../src/config.js";
import { DefinitiveError, DisallowedToolError, OutageError } from "../src/errors.js";
import { normalizeToolRecord, parseMinorUnits } from "../src/normalize.js";
import { createStore } from "../src/store.js";
import { WorldError } from "../src/world.js";
import { createWorldClient, deriveIdempotencyKey } from "../src/worldClient.js";

function walkJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      results.push(full);
    }
  }
  return results;
}

describe("World client wrapper, retries, normalization, and AC-27 audit", () => {
  const cleanup = [];
  after(() => {
    for (const fn of cleanup.reverse()) fn();
  });

  function makeStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "larkspur-world-"));
    const store = createStore(dir);
    cleanup.push(() => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return store;
  }

  it("allows exactly the 23 operational client tools and blocks all others", async () => {
    const store = makeStore();
    const world = createWorldClient({
      store,
      callWorld: async () => ({ ok: true }),
    });
    assert.equal(ALLOWED_TOOLS.size, 23);

    const blocked = ["ask_person", "view", "practice_reset", "mark_build_complete", "report_change_live", "submit_order", "shell_exec"];
    for (const tool of blocked) {
      await assert.rejects(() => world.call(tool, {}), DisallowedToolError);
    }
  });

  it("strips leading # from teamchat channels, strips idempotency_key from args, and persists deterministic keys", async () => {
    const store = makeStore();
    const seen = [];
    const world = createWorldClient({
      store,
      callWorld: async (tool, args, facts) => {
        seen.push({ tool, args, facts });
        return { ok: true };
      },
    });

    const facts = ["post", "T-1", "accounts"];
    await world.call(
      "teamchat_post",
      { channel: "#accounts", text: "Review needed", idempotency_key: "should-strip" },
      facts,
      { createdAt: "2026-12-20T10:00:00Z" },
    );

    assert.equal(seen.length, 1);
    assert.equal(seen[0].args.channel, "accounts");
    assert.equal("idempotency_key" in seen[0].args, false);
    assert.deepEqual(seen[0].facts, facts);

    const expectedKey = deriveIdempotencyKey("teamchat_post", facts);
    assert.equal(store.getIdempotencyKey(expectedKey)?.tool, "teamchat_post");
  });

  it("retries transient errors with identical facts and succeeds, or throws OutageError when sustained", async () => {
    const store = makeStore();
    let calls = [];
    const recovering = createWorldClient({
      store,
      maxRetries: 2,
      retryDelayMs: 1,
      callWorld: async (tool, args, facts) => {
        calls.push({ tool, args, facts });
        if (calls.length < 3) throw new WorldError("timeout", "temporary timeout");
        return { refund_id: "ref-99" };
      },
    });
    const res = await recovering.call("payments_refund", { order_id: "O-1", amount: 500, reason: "missing" }, ["refund", "T-1", "O-1"]);
    assert.deepEqual(res, { refund_id: "ref-99" });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].facts, calls[2].facts);

    let outageCalls = 0;
    const failing = createWorldClient({
      store,
      maxRetries: 2,
      retryDelayMs: 1,
      callWorld: async () => {
        outageCalls += 1;
        throw new WorldError("unavailable", "service down");
      },
    });
    await assert.rejects(
      () => failing.call("payments_refund", { order_id: "O-1", amount: 500, reason: "missing" }, ["refund", "T-2", "O-1"]),
      OutageError,
    );
    assert.equal(outageCalls, 3);
  });

  it("does not retry definitive errors like not_found", async () => {
    const store = makeStore();
    let calls = 0;
    const world = createWorldClient({
      store,
      maxRetries: 2,
      retryDelayMs: 1,
      callWorld: async () => {
        calls += 1;
        throw new WorldError("not_found", "order does not exist");
      },
    });
    await assert.rejects(() => world.call("orders_get", { order_id: "O-missing" }), DefinitiveError);
    assert.equal(calls, 1);
  });

  it("normalizes flat and wrapped world responses and numeric-string amounts", () => {
    assert.deepEqual(normalizeToolRecord({ order_id: "O-1", total: 1500 }, "order"), {
      order_id: "O-1",
      total: 1500,
    });
    assert.deepEqual(
      normalizeToolRecord({ order: { order_id: "O-1", total: "1500", text: "" }, text: "Missing soup" }, "order"),
      { order_id: "O-1", total: "1500", text: "Missing soup" },
    );
    assert.equal(parseMinorUnits(30000), 30000);
    assert.equal(parseMinorUnits("30000"), 30000);
    assert.equal(parseMinorUnits(-10), null);
    assert.equal(parseMinorUnits("12.34"), null);
    assert.equal(parseMinorUnits(undefined), null);
  });

  it("AC-27: src/ contains no factory tool names, no hardcoded secrets, and no host wall-clock calls", () => {
    const srcFiles = walkJsFiles(path.resolve("src"));
    const forbiddenTools = [
      "ask_person",
      "practice_reset",
      "mark_build_complete",
      "report_change_live",
      "submit_order",
    ];
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const tool of forbiddenTools) {
        assert.equal(content.includes(tool), false, `${file} references forbidden tool ${tool}`);
      }
      assert.equal(/\bDate\.now\s*\(/.test(content), false, `${file} uses Date.now()`);
      assert.equal(/\bnew\s+Date\s*\(\s*\)/.test(content), false, `${file} uses new Date()`);
      assert.equal(/Bearer\s+[A-Za-z0-9._-]{16,}/.test(content), false, `${file} may contain a hardcoded Bearer token`);
    }
  });
});
