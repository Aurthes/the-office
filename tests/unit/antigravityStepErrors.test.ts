// @vitest-environment node
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const {
  STEP_TYPE_PLANNER_RESPONSE,
  STEP_TYPE_ERROR_MESSAGE,
  STEP_STATUS_ERROR,
  classifyCanonicalError,
  readLatestAgyStepIndex,
  inspectAgyTurnOutcome,
} = require("../../server/antigravity-step-errors");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0);
  return Buffer.from(bytes);
}

function protoVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function protoBytes(field: number, payload: Buffer | string): Buffer {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

function buildErrorStepPayload(fields: {
  f1?: string;
  f2?: string;
  f5?: string;
  f7?: number;
  f9?: string;
  f10?: string[];
}): Buffer {
  const parts: Buffer[] = [];
  if (fields.f1 !== undefined) parts.push(protoBytes(1, fields.f1));
  if (fields.f2 !== undefined) parts.push(protoBytes(2, fields.f2));
  if (fields.f5 !== undefined) parts.push(protoBytes(5, fields.f5));
  if (fields.f7 !== undefined) parts.push(protoVarint(7, fields.f7));
  if (fields.f9 !== undefined) parts.push(protoBytes(9, fields.f9));
  for (const detail of fields.f10 || []) parts.push(protoBytes(10, detail));
  const agentError = Buffer.concat(parts);
  const f24 = protoBytes(3, agentError);
  return protoBytes(24, f24);
}

function buildErrorDetailsBlob(message: string): Buffer {
  return protoBytes(2, message);
}

function createConvDb(conversationsDir: string, nativeId: string) {
  mkdirSync(conversationsDir, { recursive: true });
  const dbPath = join(conversationsDir, `${nativeId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      error_details BLOB,
      step_payload BLOB
    )
  `);
  const insert = db.prepare(
    "INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)"
  );
  return {
    dbPath,
    insertStep(
      idx: number,
      stepType: number,
      status: number,
      errorDetails: Buffer | null = null,
      stepPayload: Buffer | null = null
    ) {
      insert.run(idx, stepType, status, errorDetails, stepPayload);
    },
    close() {
      db.close();
    },
  };
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  vi.useRealTimers();
});

describe("antigravity-step-errors structured SQLite inspection", () => {
  it("decodes step_type=17 protobuf errors (400, 404, 429+QUOTA_EXHAUSTED, 401, 403, 422, 503, uncoded EOF) and step_type=15 status=7", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-step-errors-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // 1. HTTP 400 INVALID_ARGUMENT
    const db400 = createConvDb(dir, "conv-400");
    db400.insertStep(0, 1, 3);
    db400.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f1: "Request contains an invalid argument.",
        f2: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
        f5: JSON.stringify({ error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } }),
        f7: 400,
      })
    );
    db400.close();
    expect(readLatestAgyStepIndex("conv-400", { conversationsDir: dir })).toBe(1);
    expect(inspectAgyTurnOutcome("conv-400", 0, { conversationsDir: dir })).toMatchObject({
      known: true,
      stepIdx: 1,
      error: {
        phase: "action_required",
        code: "invalid_argument",
        source: "agy-db",
        message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
        additionalDetails: "Refresh this session or switch models before retrying.",
      },
    });

    // 2. HTTP 404 NOT_FOUND (retryable failed)
    const db404 = createConvDb(dir, "conv-404");
    db404.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: "NOT_FOUND (code 404): Requested entity was not found.",
        f5: JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }),
        f7: 404,
      })
    );
    db404.close();
    expect(inspectAgyTurnOutcome("conv-404", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "failed", code: "not_found", source: "agy-db" },
    });

    // 3. HTTP 429 + ErrorInfo(QUOTA_EXHAUSTED) -> rate_limited / quota_exceeded
    const db429 = createConvDb(dir, "conv-429");
    db429.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f1: "Individual quota reached. Please upgrade your subscription.",
        f2: "RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
        f5: JSON.stringify({ error: { code: 429, message: "Quota exhausted", status: "RESOURCE_EXHAUSTED" } }),
        f7: 429,
        f10: [JSON.stringify({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" })],
      })
    );
    db429.close();
    expect(inspectAgyTurnOutcome("conv-429", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "rate_limited", code: "quota_exceeded", source: "agy-db" },
    });

    // 4. HTTP 401 UNAUTHENTICATED -> action_required / auth_required
    const db401 = createConvDb(dir, "conv-401");
    db401.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: "UNAUTHENTICATED (code 401): Credentials expired.",
        f5: JSON.stringify({ error: { code: 401, message: "Credentials expired.", status: "UNAUTHENTICATED" } }),
        f7: 401,
      })
    );
    db401.close();
    expect(inspectAgyTurnOutcome("conv-401", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "action_required", code: "auth_required", source: "agy-db" },
    });

    // 5. HTTP 403 PERMISSION_DENIED -> action_required / permission_denied
    const db403 = createConvDb(dir, "conv-403");
    db403.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: "PERMISSION_DENIED (code 403): Location unsupported.",
        f5: JSON.stringify({ error: { code: 403, message: "Location unsupported.", status: "PERMISSION_DENIED" } }),
        f7: 403,
        f10: [JSON.stringify({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "UNSUPPORTED_LOCATION" })],
      })
    );
    db403.close();
    expect(inspectAgyTurnOutcome("conv-403", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "action_required", code: "permission_denied", source: "agy-db" },
    });

    // 6. Other client 4xx (422 UNIMPLEMENTED) -> action_required / request_rejected + hint
    const db422 = createConvDb(dir, "conv-422");
    db422.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: "UNIMPLEMENTED (code 422): Unsupported parameter.",
        f5: JSON.stringify({ error: { code: 422, message: "Unsupported parameter.", status: "UNIMPLEMENTED" } }),
        f7: 422,
      })
    );
    db422.close();
    expect(inspectAgyTurnOutcome("conv-422", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: {
        phase: "action_required",
        code: "request_rejected",
        source: "agy-db",
        additionalDetails: "Check the request or refresh this session before retrying.",
      },
    });

    // 7. HTTP 503 UNAVAILABLE -> failed / unavailable (retryable)
    const db503 = createConvDb(dir, "conv-503");
    db503.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: "UNAVAILABLE (code 503): Service unavailable.",
        f5: JSON.stringify({ error: { code: 503, message: "Service unavailable.", status: "UNAVAILABLE" } }),
        f7: 503,
      })
    );
    db503.close();
    expect(inspectAgyTurnOutcome("conv-503", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "failed", code: "unavailable", source: "agy-db" },
    });

    // 8. Uncoded EOF step_type=17 -> failed / transport_error (retryable)
    const dbEof = createConvDb(dir, "conv-eof");
    dbEof.insertStep(
      1,
      STEP_TYPE_ERROR_MESSAGE,
      3,
      null,
      buildErrorStepPayload({
        f2: 'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
      })
    );
    dbEof.close();
    expect(inspectAgyTurnOutcome("conv-eof", null, { conversationsDir: dir })).toMatchObject({
      known: true,
      error: { phase: "failed", code: "transport_error", source: "agy-db" },
    });

    // 9. step_type=15 (PLANNER_RESPONSE) with status=7 (ERROR) -> error_details.f2
    const dbPlannerErr = createConvDb(dir, "conv-planner-err");
    dbPlannerErr.insertStep(
      2,
      STEP_TYPE_PLANNER_RESPONSE,
      STEP_STATUS_ERROR,
      buildErrorDetailsBlob("response exceeded the output token limit"),
      null
    );
    dbPlannerErr.close();
    expect(inspectAgyTurnOutcome("conv-planner-err", 1, { conversationsDir: dir })).toMatchObject({
      known: true,
      stepIdx: 2,
      error: {
        phase: "failed",
        code: "step_error",
        message: "response exceeded the output token limit",
        source: "agy-db",
      },
    });

    // 10. Stale prior error (idx <= stepBefore) returns { known: false }
    expect(inspectAgyTurnOutcome("conv-400", 1, { conversationsDir: dir })).toEqual({ known: false });
    expect(inspectAgyTurnOutcome("conv-400", 5, { conversationsDir: dir })).toEqual({ known: false });

    // 11. Invalid nativeId (path traversal) or missing DB returns null / { known: false }
    expect(readLatestAgyStepIndex("../escape", { conversationsDir: dir })).toBeNull();
    expect(inspectAgyTurnOutcome("../escape", null, { conversationsDir: dir })).toEqual({ known: false });
    expect(readLatestAgyStepIndex("missing-conv", { conversationsDir: dir })).toBeNull();
    expect(inspectAgyTurnOutcome("missing-conv", null, { conversationsDir: dir })).toEqual({ known: false });

    // 12. Direct canonical classifier check for capacity reason
    expect(classifyCanonicalError({ reason: "MODEL_CAPACITY_EXHAUSTED", message: "Capacity full" })).toEqual({
      phase: "rate_limited",
      code: "capacity_exceeded",
      message: "Capacity full",
    });
  });

  it("trusts SQLite authoritatively on AntigravitySessionRuntime: clean turn quoting ⚠ 400 succeeds, DB 400/429 fails without retry or prompt-hash commit, DB 503 retries 15s x 3, and missing DB falls back cleanly", async () => {
    vi.useFakeTimers();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-db-runtime-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const conversationsDir = join(root, "conversations");
    mkdirSync(join(root, "antigravity"), { recursive: true });
    mkdirSync(conversationsDir, { recursive: true });

    function makeRuntimeHarness(nativeId: string, promptImpl: (rt: InstanceType<typeof AntigravitySessionRuntime>, wire: Record<string, unknown>, callNum: number) => Promise<{ stopReason: string }>) {
      const binding = `binding-${nativeId}`;
      const row = { id: `chat-${nativeId}`, workspace: root, agyBinding: binding, runtimeProvider: "antigravity" };
      const persistedPath = join(root, "antigravity", `${binding}.json`);
      const prompts: unknown[] = [];
      let callNum = 0;
      const ref: { rt?: InstanceType<typeof AntigravitySessionRuntime> } = {};
      const wire: Record<string, unknown> = {
        failure: null,
        call: vi.fn(async (method: string, params: Record<string, unknown>) => {
          if (method === "session/new") return { sessionId: nativeId, configOptions: [] };
          if (method === "session/resume") return { sessionId: params.sessionId, configOptions: [] };
          if (method === "session/prompt") {
            callNum++;
            prompts.push(params);
            return promptImpl(ref.rt!, wire, callNum);
          }
          return {};
        }),
        notify: vi.fn(),
        answer: vi.fn(),
        reject: vi.fn(),
      };
      const capabilities = { sessionCapabilities: { resume: true } };
      const rt = new AntigravitySessionRuntime({
        directory: root,
        agyConversationsDir: conversationsDir,
        instructions: "Static workflow",
        publish: vi.fn(),
        store: { get: () => row, list: () => [row], contextPacket: () => ({ contextText: "Ctx", questionText: "Q" }) },
        replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
        taskScope: () => ({}),
        mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
      });
      ref.rt = rt;
      Object.assign(rt, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });
      cleanups.push(() => rt.close());
      return { row, rt, wire, prompts, persistedPath };
    }

    // Case A: Clean turn (step_type=15, status=3) whose assistant reply quotes "⚠ INVALID_ARGUMENT (code 400)" -> NOT failed!
    const dbClean = createConvDb(conversationsDir, "native-clean");
    dbClean.insertStep(0, 1, 3);
    const hClean = makeRuntimeHarness("native-clean", async (rt, wire) => {
      dbClean.insertStep(1, STEP_TYPE_PLANNER_RESPONSE, 3);
      rt.frame({
        method: "session/update",
        params: {
          sessionId: "native-clean",
          update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument." } },
        },
      }, wire);
      return { stopReason: "end_turn" };
    });
    await hClean.rt.send(hClean.row.id, "Quote the exact error string", "req-clean", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    dbClean.close();
    expect(hClean.rt.snapshot(hClean.row.id, 0)).toMatchObject({
      turnStatus: "completed",
      error: null,
      modelRecovery: null,
    });
    expect(hClean.rt.state(hClean.row.id)).toMatchObject({ status: "idle", retrying: false });
    expect(JSON.parse(readFileSync(hClean.persistedPath, "utf8")).instructionsHash).toBeTruthy();

    // Case B: SQLite step_type=17 HTTP 400 INVALID_ARGUMENT -> failed, source="agy-db", non-retryable, NO prompt hash commit
    const db400 = createConvDb(conversationsDir, "native-db400");
    const h400 = makeRuntimeHarness("native-db400", async (rt, wire) => {
      db400.insertStep(0, 1, 3);
      db400.insertStep(
        1,
        STEP_TYPE_ERROR_MESSAGE,
        3,
        null,
        buildErrorStepPayload({
          f2: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
          f5: JSON.stringify({ error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } }),
          f7: 400,
        })
      );
      rt.frame({
        method: "session/update",
        params: { sessionId: "native-db400", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n" } } },
      }, wire);
      return { stopReason: "end_turn" };
    });
    await h400.rt.send(h400.row.id, "Run query", "req-db400", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    db400.close();
    expect(h400.rt.state(h400.row.id)).toMatchObject({ status: "error", retrying: false });
    expect(h400.rt.snapshot(h400.row.id, 0)).toMatchObject({
      turnStatus: "failed",
      retryAt: null,
      modelRecovery: {
        phase: "action_required",
        code: "invalid_argument",
        source: "agy-db",
        willRetry: false,
        additionalDetails: "Refresh this session or switch models before retrying.",
      },
    });
    expect(JSON.parse(readFileSync(h400.persistedPath, "utf8")).instructionsHash).toBeNull();
    await vi.advanceTimersByTimeAsync(60000);
    expect(h400.prompts).toHaveLength(1);

    // Case C: SQLite step_type=17 HTTP 503 UNAVAILABLE -> failed, source="agy-db", retries after 15s and recovers on clean step
    const db503 = createConvDb(conversationsDir, "native-db503");
    const h503 = makeRuntimeHarness("native-db503", async (_rt, _wire, callNum) => {
      if (callNum === 1) {
        db503.insertStep(0, 1, 3);
        db503.insertStep(
          1,
          STEP_TYPE_ERROR_MESSAGE,
          3,
          null,
          buildErrorStepPayload({
            f2: "UNAVAILABLE (code 503): Service unavailable.",
            f5: JSON.stringify({ error: { code: 503, message: "Service unavailable.", status: "UNAVAILABLE" } }),
            f7: 503,
          })
        );
      } else {
        db503.insertStep(2, 1, 3);
        db503.insertStep(3, STEP_TYPE_PLANNER_RESPONSE, 3);
      }
      return { stopReason: "end_turn" };
    });
    await h503.rt.send(h503.row.id, "Do work", "req-db503", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(h503.rt.state(h503.row.id)).toMatchObject({ status: "running", retrying: true });
    expect(h503.rt.snapshot(h503.row.id, 0)).toMatchObject({
      turnStatus: "failed",
      retryAttempt: 1,
      modelRecovery: { phase: "failed", code: "unavailable", source: "agy-db", willRetry: false },
    });
    await vi.advanceTimersByTimeAsync(15000);
    db503.close();
    expect(h503.prompts).toHaveLength(2);
    expect(h503.rt.snapshot(h503.row.id, 0)).toMatchObject({ turnStatus: "completed", error: null, modelRecovery: null, retryAttempt: 0 });
    expect(h503.rt.state(h503.row.id)).toMatchObject({ status: "idle", retrying: false });

    // Case D: Missing DB falls back to canonical-code-only classifyAntigravityWarning (source="acp-warning")
    const hFallback = makeRuntimeHarness("native-missing-db", async (rt, wire) => {
      rt.frame({
        method: "session/update",
        params: { sessionId: "native-missing-db", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "⚠ INVALID_ARGUMENT (code 400): Fallback error." } } },
      }, wire);
      return { stopReason: "end_turn" };
    });
    await hFallback.rt.send(hFallback.row.id, "Run fallback", "req-fallback", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(hFallback.rt.snapshot(hFallback.row.id, 0)).toMatchObject({
      turnStatus: "failed",
      modelRecovery: { phase: "action_required", code: "invalid_argument", source: "acp-warning", willRetry: false },
    });
  });
});
