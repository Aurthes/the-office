"use strict";

const crypto = require("node:crypto");

const RETRY_DELAY_MS = 15000;
const MAX_AUTO_RETRIES = 3;
const CONTINUE_PROMPT = "Continue where you left off.";
const NON_RETRYABLE_MODEL_PHASES = Object.freeze(["rate_limited", "action_required"]);
const NON_RETRYABLE_MODEL_CODES = Object.freeze(["invalid_argument", "request_rejected"]);

function isRecoverableTurnStatus(turnStatus) {
  return turnStatus === "failed" || turnStatus === "interrupted";
}

function isNonRetryableModelIssue(modelIssue) {
  return Boolean(
    modelIssue &&
    modelIssue.willRetry === false &&
    (NON_RETRYABLE_MODEL_PHASES.includes(modelIssue.phase) || NON_RETRYABLE_MODEL_CODES.includes(modelIssue.code))
  );
}

function sessionStatus({ active = false, retrying = false, turnStatus = null } = {}) {
  if (active || retrying) return "running";
  if (isRecoverableTurnStatus(turnStatus)) return "error";
  return "idle";
}

function recoverySnapshot({ turnStatus = null, retry = null, recovery = null, maxAttempts = MAX_AUTO_RETRIES } = {}) {
  const attempts = Number.isSafeInteger(recovery?.attempts) && recovery.attempts >= 0 ? recovery.attempts : 0;
  const stopped = Boolean(recovery?.stopped);
  const modelRecovery = recovery?.modelIssue || null;
  return {
    retryAt: retry?.at ?? null,
    retrying: Boolean(retry?.dispatching),
    retryAttempt: retry?.attempt ?? attempts,
    retryMaxAttempts: maxAttempts,
    retryStopped: stopped,
    modelRecovery,
    retryExhausted: Boolean(!retry && !stopped && attempts >= maxAttempts && isRecoverableTurnStatus(turnStatus)),
  };
}

class OfficeAutoRetryScheduler {
  constructor({
    delayMs = RETRY_DELAY_MS,
    maxAttempts = MAX_AUTO_RETRIES,
    prompt = CONTINUE_PROMPT,
    readRecovery,
    saveRecovery,
    maintenanceHeld = () => false,
    isBlocked = () => false,
    canRetry = null,
    getLatestTurn = () => null,
    dispatch,
    onError = () => {},
    onChanged = () => {},
  }) {
    this.delayMs = delayMs;
    this.maxAttempts = maxAttempts;
    this.prompt = prompt;
    this.readRecovery = readRecovery;
    this.saveRecovery = saveRecovery;
    this.maintenanceHeld = maintenanceHeld;
    this.isBlocked = isBlocked;
    this.canRetry = canRetry;
    this.getLatestTurn = getLatestTurn;
    this.dispatch = dispatch;
    this.onError = onError;
    this.onChanged = onChanged;
    this.retries = new Map();
    this.handledTurns = new Map();
    this.closed = false;
  }

  getRetry(id) {
    return this.retries.get(id) || null;
  }

  clearHandled(id) {
    this.handledTurns.delete(id);
  }

  cancelRetry(id, { notify = true } = {}) {
    const retry = this.retries.get(id);
    if (!retry) return false;
    clearTimeout(retry.timer);
    this.retries.delete(id);
    if (notify) this.onChanged(id);
    return true;
  }

  scheduleRetry(id, turn) {
    if (this.closed || !turn?.id || !isRecoverableTurnStatus(turn.status)) return false;
    if (this.maintenanceHeld(id) || this.isBlocked(id)) return false;
    const recovery = this.readRecovery(id) || {};
    const attempts = Number.isSafeInteger(recovery.attempts) && recovery.attempts >= 0 ? recovery.attempts : 0;
    if (recovery.stopped || attempts >= this.maxAttempts || isNonRetryableModelIssue(recovery.modelIssue)) return false;
    if (this.handledTurns.get(id) === turn.id) return false;

    this.cancelRetry(id, { notify: false });
    const retry = {
      turnId: turn.id,
      attempt: attempts + 1,
      at: Date.now() + this.delayMs,
      dispatching: false,
      failed: false,
      timer: null,
    };
    this.handledTurns.set(id, turn.id);
    this.retries.set(id, retry);
    retry.timer = setTimeout(() => {
      if (this.closed || this.retries.get(id) !== retry) return;
      retry.dispatching = true;
      this.onChanged(id);
      const releaseHandled = () => {
        if (this.handledTurns.get(id) === retry.turnId) this.handledTurns.delete(id);
      };
      void Promise.resolve().then(async () => {
        if (this.closed || this.retries.get(id) !== retry) return;
        if (this.maintenanceHeld(id)) {
          releaseHandled();
          return;
        }
        const current = this.readRecovery(id) || {};
        const currentAttempts = Number.isSafeInteger(current.attempts) && current.attempts >= 0 ? current.attempts : 0;
        if (current.stopped || currentAttempts >= this.maxAttempts || isNonRetryableModelIssue(current.modelIssue)) return;
        const latest = this.getLatestTurn(id);
        if (latest && (latest.active || (latest.id && latest.id !== retry.turnId) || !isRecoverableTurnStatus(latest.status))) return;
        if (this.isBlocked(id)) {
          releaseHandled();
          return;
        }
        if (this.canRetry) {
          const allowed = await this.canRetry(id);
          if (this.closed || this.retries.get(id) !== retry) return;
          if (!allowed) {
            releaseHandled();
            return;
          }
        }
        if (this.closed || this.retries.get(id) !== retry) return;
        if (this.maintenanceHeld(id)) {
          releaseHandled();
          return;
        }
        const afterCheck = this.readRecovery(id) || {};
        const afterAttempts = Number.isSafeInteger(afterCheck.attempts) && afterCheck.attempts >= 0 ? afterCheck.attempts : 0;
        if (afterCheck.stopped || afterAttempts >= this.maxAttempts || isNonRetryableModelIssue(afterCheck.modelIssue)) return;
        const rechecked = this.getLatestTurn(id);
        if (rechecked && (rechecked.active || (rechecked.id && rechecked.id !== retry.turnId) || !isRecoverableTurnStatus(rechecked.status))) return;
        if (this.isBlocked(id)) {
          releaseHandled();
          return;
        }
        // Count before dispatch so a restart cannot reset the budget.
        this.saveRecovery(id, { attempts: afterAttempts + 1 });
        return await this.dispatch(id, {
          message: this.prompt,
          requestId: `retry-${crypto.randomUUID()}`,
          retry,
          turnId: retry.turnId,
        });
      }).catch(error => {
        if (this.retries.get(id) === retry) {
          this.onError(id, error);
          retry.failed = true;
        }
      }).finally(() => {
        if (this.retries.get(id) !== retry) return;
        this.cancelRetry(id);
        if (retry.failed && !this.closed) {
          releaseHandled();
          const latest = this.getLatestTurn(id);
          if (latest && !latest.active) {
            this.scheduleRetry(id, { id: latest.id || retry.turnId, status: latest.status });
          }
        }
      });
    }, this.delayMs);
    retry.timer.unref?.();
    this.onChanged(id);
    return true;
  }

  close() {
    this.closed = true;
    for (const id of [...this.retries.keys()]) {
      this.cancelRetry(id, { notify: false });
    }
    this.handledTurns.clear();
  }
}

module.exports = {
  RETRY_DELAY_MS,
  MAX_AUTO_RETRIES,
  CONTINUE_PROMPT,
  NON_RETRYABLE_MODEL_PHASES,
  NON_RETRYABLE_MODEL_CODES,
  isRecoverableTurnStatus,
  isNonRetryableModelIssue,
  sessionStatus,
  recoverySnapshot,
  OfficeAutoRetryScheduler,
};
