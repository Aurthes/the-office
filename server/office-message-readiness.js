"use strict";
// Ordinary message readiness intentionally excludes Workspace shell lifetime.
// Broader mutation, refresh and deployment busy checks remain with their owners.
function messageWaitReasons({ refresh, userSends, reservation, stopping, native, store, controls, voice }, id) {
  const state = controls.state(id), reasons = [];
  if (refresh?.held(id)) reasons.push("refresh-held");
  if (userSends.blocked(id)) reasons.push("user-input-unconfirmed");
  if (reservation.held) reasons.push("backend-reserved");
  if (stopping) reasons.push("gateway-stopping");
  if (!native.ready) reasons.push("native-not-ready");
  if (state.activeTurnId) reasons.push("active-turn");
  if (voice.active?.threadId === id) reasons.push("active-voice");
  if (store.starting.has(id)) reasons.push("turn-starting");
  if (state.retry) reasons.push("retry");
  if (state.recovery.stopped) reasons.push("stopped");
  if (store.pendingQuestions(id).length) reasons.push("pending-question");
  if (controls.approvalCount(id)) reasons.push("approval");
  if (controls.questions(id).some(q => !q.submitted)) reasons.push("user-input-required");
  return reasons;
}
module.exports = { messageWaitReasons };
