// @vitest-environment node
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  RETRY_DELAY_MS,
  MAX_AUTO_RETRIES,
  CONTINUE_PROMPT,
  isNonRetryableModelIssue,
  sessionStatus,
  recoverySnapshot,
  OfficeAutoRetryScheduler,
} = require("../../server/office-session-recovery.js");

const schedulers: Array<{ close: () => void }> = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  while (schedulers.length) schedulers.pop()?.close();
  vi.useRealTimers();
});

describe("shared Office recovery policy helpers", () => {
  it("exports canonical retry timing, cap, and continuation prompt constants", () => {
    expect(RETRY_DELAY_MS).toBe(15000);
    expect(MAX_AUTO_RETRIES).toBe(3);
    expect(CONTINUE_PROMPT).toBe("Continue where you left off.");
  });

  it("derives unified sessionStatus across active, retrying, error, and idle states", () => {
    expect(sessionStatus({ active: true, retrying: false, turnStatus: "inProgress" })).toBe("running");
    expect(sessionStatus({ active: false, retrying: true, turnStatus: "failed" })).toBe("running");
    expect(sessionStatus({ active: false, retrying: true, turnStatus: "interrupted" })).toBe("running");
    expect(sessionStatus({ active: false, retrying: false, turnStatus: "failed" })).toBe("error");
    expect(sessionStatus({ active: false, retrying: false, turnStatus: "interrupted" })).toBe("error");
    expect(sessionStatus({ active: false, retrying: false, turnStatus: "completed" })).toBe("idle");
    expect(sessionStatus({ active: false, retrying: false, turnStatus: null })).toBe("idle");
  });

  it("classifies only terminal non-retryable rate_limited and action_required model issues as non-retryable", () => {
    expect(isNonRetryableModelIssue(null)).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "rate_limited", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "action_required", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "rate_limited", willRetry: true })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "failed", willRetry: false })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "reconnecting", willRetry: true })).toBe(false);
  });

  it("projects unified recoverySnapshot fields matching Codex snapshot semantics", () => {
    expect(recoverySnapshot({ turnStatus: "completed", retry: null, recovery: { attempts: 0, stopped: false, modelIssue: null } })).toEqual({
      retryAt: null,
      retrying: false,
      retryAttempt: 0,
      retryMaxAttempts: 3,
      retryStopped: false,
      modelRecovery: null,
      retryExhausted: false,
    });

    const retry = { turnId: "t1", attempt: 2, at: 123456, dispatching: true };
    expect(recoverySnapshot({ turnStatus: "failed", retry, recovery: { attempts: 1, stopped: false } })).toEqual({
      retryAt: 123456,
      retrying: true,
      retryAttempt: 2,
      retryMaxAttempts: 3,
      retryStopped: false,
      modelRecovery: null,
      retryExhausted: false,
    });

    const issue = { layer: "model", turnId: "t2", phase: "rate_limited", code: "quota_exceeded", message: "Quota", willRetry: false };
    expect(recoverySnapshot({ turnStatus: "failed", retry: null, recovery: { attempts: 3, stopped: false, modelIssue: issue } })).toEqual({
      retryAt: null,
      retrying: false,
      retryAttempt: 3,
      retryMaxAttempts: 3,
      retryStopped: false,
      modelRecovery: issue,
      retryExhausted: true,
    });

    expect(recoverySnapshot({ turnStatus: "interrupted", retry: null, recovery: { attempts: 3, stopped: true } }).retryExhausted).toBe(false);
  });
});

describe("OfficeAutoRetryScheduler", () => {
  function createFixture(overrides: Record<string, unknown> = {}) {
    let recovery: { attempts: number; stopped: boolean; modelIssue: unknown } = { attempts: 0, stopped: false, modelIssue: null };
    let latest: { id: string; status: string; active: boolean } = { id: "turn-1", status: "failed", active: false };
    let held = false;
    const dispatches: Array<{ id: string; message: string; requestId: string; turnId: string }> = [];
    const errors: Array<{ id: string; error: Error }> = [];
    const onChanged = vi.fn();

    const scheduler = new OfficeAutoRetryScheduler({
      readRecovery: () => recovery,
      saveRecovery: (_id: string, patch: Record<string, unknown>) => {
        recovery = { ...recovery, ...patch };
      },
      maintenanceHeld: () => held,
      getLatestTurn: () => latest,
      dispatch: vi.fn(async (id: string, payload: { message: string; requestId: string; turnId: string }) => {
        dispatches.push({ id, ...payload });
        latest = { id: `retry-turn-${dispatches.length}`, status: "inProgress", active: true };
      }),
      onError: (id: string, error: Error) => errors.push({ id, error }),
      onChanged,
      ...overrides,
    });
    schedulers.push(scheduler);

    return {
      scheduler,
      dispatches,
      errors,
      onChanged,
      getRecovery: () => recovery,
      setRecovery: (patch: Partial<typeof recovery>) => { recovery = { ...recovery, ...patch }; },
      setLatest: (next: typeof latest) => { latest = next; },
      setHeld: (value: boolean) => { held = value; },
    };
  }

  it("waits 15s, sends Continue with a fresh retry requestId, deduplicates same turnId, and caps at 3 attempts", async () => {
    const f = createFixture();
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    // Double-scheduling the same turnId is a no-op
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(false);
    expect(f.scheduler.getRetry("s1")).toMatchObject({ turnId: "turn-1", attempt: 1, dispatching: false });

    await vi.advanceTimersByTimeAsync(14999);
    expect(f.dispatches).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(f.dispatches).toHaveLength(1);
    expect(f.dispatches[0]).toMatchObject({ id: "s1", message: "Continue where you left off.", turnId: "turn-1" });
    expect(f.dispatches[0].requestId).toMatch(/^retry-/);
    expect(f.getRecovery().attempts).toBe(1);

    // Fail attempt 1 and attempt 2 -> attempts 2 and 3 dispatch; attempt 4 is refused
    for (let i = 2; i <= 3; i++) {
      f.setLatest({ id: `turn-${i}`, status: "interrupted", active: false });
      expect(f.scheduler.scheduleRetry("s1", { id: `turn-${i}`, status: "interrupted" })).toBe(true);
      await vi.advanceTimersByTimeAsync(15000);
      expect(f.dispatches).toHaveLength(i);
      expect(f.getRecovery().attempts).toBe(i);
    }

    f.setLatest({ id: "turn-4", status: "failed", active: false });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-4", status: "failed" })).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.dispatches).toHaveLength(3);
  });

  it("refuses scheduling when stopped or when a non-retryable rate_limited/action_required modelIssue is present", async () => {
    const f = createFixture();
    f.setRecovery({ stopped: true });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "interrupted" })).toBe(false);

    f.setRecovery({ stopped: false, modelIssue: { phase: "rate_limited", willRetry: false } });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(false);

    f.setRecovery({ stopped: false, modelIssue: { phase: "action_required", willRetry: false } });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(false);

    await vi.advanceTimersByTimeAsync(60000);
    expect(f.dispatches).toHaveLength(0);
  });

  it("defers armed retry during maintenanceHeld without consuming an attempt and cancels cleanly on stop or close", async () => {
    const f = createFixture();
    f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" });
    f.setHeld(true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.dispatches).toHaveLength(0);
    expect(f.getRecovery().attempts).toBe(0);

    // Re-arming same turnId works after maintenance deferral
    f.setHeld(false);
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    f.scheduler.cancelRetry("s1");
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.dispatches).toHaveLength(0);
  });

  it("cancels cleanly if stopped while async canRetry check is in flight", async () => {
    let resolveCanRetry!: (ok: boolean) => void;
    const f = createFixture({
      canRetry: () => new Promise<boolean>(resolve => { resolveCanRetry = resolve; }),
    });
    f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" });
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.scheduler.getRetry("s1")?.dispatching).toBe(true);
    f.setRecovery({ stopped: true });
    f.scheduler.cancelRetry("s1");
    resolveCanRetry(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dispatches).toHaveLength(0);
    expect(f.getRecovery().attempts).toBe(0);
  });

  it("retries up to 3 attempts when dispatch throws synchronously/asynchronously", async () => {
    const dispatch = vi.fn(async () => { throw new Error("ACP unavailable"); });
    const f = createFixture({ dispatch });
    f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" });
    await vi.advanceTimersByTimeAsync(60000);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(f.getRecovery().attempts).toBe(3);
    expect(f.errors).toHaveLength(3);
  });
});
