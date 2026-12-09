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

  it("classifies terminal non-retryable rate_limited, action_required, and invalid_argument/request_rejected model issues as non-retryable", () => {
    expect(isNonRetryableModelIssue(null)).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "rate_limited", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "action_required", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "action_required", code: "invalid_argument", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "failed", code: "invalid_argument", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "failed", code: "request_rejected", willRetry: false })).toBe(true);
    expect(isNonRetryableModelIssue({ phase: "rate_limited", willRetry: true })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "failed", willRetry: false })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "failed", code: "upstream_error", willRetry: false })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "failed", code: "timeout", willRetry: false })).toBe(false);
    expect(isNonRetryableModelIssue({ phase: "failed", code: "transport_error", willRetry: false })).toBe(false);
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

  it("clears handledTurns on transient isBlocked deferral so the same turn can retry once unblocked", async () => {
    let blocked = false;
    const f = createFixture({ isBlocked: () => blocked });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "interrupted" })).toBe(true);

    // Transient blocker appears before the 15s timer fires
    blocked = true;
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.dispatches).toHaveLength(0);
    expect(f.getRecovery().attempts).toBe(0);
    expect(f.scheduler.getRetry("s1")).toBeNull();

    // Once unblocked, re-arming the same interrupted turn succeeds and dispatches once
    blocked = false;
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "interrupted" })).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.dispatches).toHaveLength(1);
    expect(f.dispatches[0]).toMatchObject({ id: "s1", turnId: "turn-1", message: "Continue where you left off." });
    expect(f.getRecovery().attempts).toBe(1);

    // After dispatch, the same turnId cannot be double-dispatched
    f.setLatest({ id: "turn-1", status: "interrupted", active: false });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "interrupted" })).toBe(false);
  });

  it("clears handledTurns on transient canRetry === false deferral without losing recovery or clobbering newer retries", async () => {
    let allowRetry = false;
    const f = createFixture({ canRetry: vi.fn(async () => allowRetry) });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);

    // Timer fires while canRetry transiently returns false (e.g. agy not ready / busy / pendingQuestions)
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.dispatches).toHaveLength(0);
    expect(f.getRecovery().attempts).toBe(0);
    expect(f.scheduler.getRetry("s1")).toBeNull();

    // Once canRetry turns true, re-arming the same turn succeeds and dispatches
    allowRetry = true;
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.dispatches).toHaveLength(1);
    expect(f.getRecovery().attempts).toBe(1);

    // If a superseded async canRetry resolves false after a newer turn is scheduled, it must not clear the newer turn
    let resolveStaleCanRetry!: (ok: boolean) => void;
    let calls = 0;
    const f2 = createFixture({
      canRetry: () => ++calls === 1
        ? new Promise<boolean>(resolve => { resolveStaleCanRetry = resolve; })
        : Promise.resolve(true),
    });
    expect(f2.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    f2.scheduler.cancelRetry("s1");
    f2.setLatest({ id: "turn-2", status: "failed", active: false });
    expect(f2.scheduler.scheduleRetry("s1", { id: "turn-2", status: "failed" })).toBe(true);
    resolveStaleCanRetry(false);
    await vi.advanceTimersByTimeAsync(0);
    // Newer turn-2 must still be deduplicated and armed
    expect(f2.scheduler.scheduleRetry("s1", { id: "turn-2", status: "failed" })).toBe(false);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f2.dispatches).toHaveLength(1);
    expect(f2.dispatches[0].turnId).toBe("turn-2");
  });

  it("defers safely if maintenanceHeld or isBlocked flips during async canRetry, while never double-dispatching stopped, active, exhausted, or non-retryable turns", async () => {
    let blocked = false;
    let resolveCanRetry!: (ok: boolean) => void;
    const f = createFixture({
      isBlocked: () => blocked,
      canRetry: () => new Promise<boolean>(resolve => { resolveCanRetry = resolve; }),
    });
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    blocked = true;
    resolveCanRetry(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dispatches).toHaveLength(0);
    expect(f.getRecovery().attempts).toBe(0);
    blocked = false;
    expect(f.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" })).toBe(true);
    f.scheduler.cancelRetry("s1");

    // Non-transient states keep turn blocked from re-dispatch
    for (const scenario of [
      { name: "active", setup: (fx: ReturnType<typeof createFixture>) => fx.setLatest({ id: "turn-1", status: "inProgress", active: true }) },
      { name: "stopped", setup: (fx: ReturnType<typeof createFixture>) => fx.setRecovery({ stopped: true }) },
      { name: "exhausted", setup: (fx: ReturnType<typeof createFixture>) => fx.setRecovery({ attempts: MAX_AUTO_RETRIES }) },
      { name: "non-retryable", setup: (fx: ReturnType<typeof createFixture>) => fx.setRecovery({ modelIssue: { phase: "rate_limited", willRetry: false } }) },
    ]) {
      let fxBlocked = true;
      const fx = createFixture({ isBlocked: () => fxBlocked });
      fxBlocked = false;
      expect(fx.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" }), scenario.name).toBe(true);
      scenario.setup(fx);
      fxBlocked = true;
      await vi.advanceTimersByTimeAsync(15000);
      expect(fx.dispatches, scenario.name).toHaveLength(0);
      fxBlocked = false;
      expect(fx.scheduler.scheduleRetry("s1", { id: "turn-1", status: "failed" }), scenario.name).toBe(false);
    }
  });
});
