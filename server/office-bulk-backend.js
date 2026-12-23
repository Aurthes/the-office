// The browser drives one guarded request per row so a large roster does not
// share one RPC timeout. A preview never attaches or resumes a conversation.
function bulkBackend({ runtime, store, controls, voice, delivery, choices, update }) {
  function checkTarget({ provider, targetRevision }) {
    const target = runtime.settingsTarget(provider);
    if (!provider || !target.ready || !targetRevision || target.revision !== targetRevision)
      throw Error("Backend unavailable or changed. Review again.");
  }

  function preview(params) {
    checkTarget(params);
    return store.list().map(({ id, name }) => ({ threadId: id, name, routeRevision: runtime.revision(id) }));
  }

  async function apply({ threadId: id, provider, targetRevision, routeRevision }) {
    const route = { threadId: id, provider, targetRevision, routeRevision };
    checkTarget(route);
    // get() excludes archived rows, including chats archived since preview.
    store.get(id);
    if (runtime.inputProvider(id) === provider) return { status: "already" };
    const skip = message => { throw Object.assign(Error(message), { skipped: true }); };
    function guard() {
      checkTarget(route);
      const row = store.get(id);
      if (runtime.revision(id) !== routeRevision) throw Error("Route changed. Review again.");
      if (row.runtimeHandoff || runtime.inflight.has(id)) skip("Handoff pending");
      const state = controls.states.get(id);
      if (state?.edit || state?.editCommit || state?.editUncertain) skip("Edit pending");
      if (voice.active?.threadId === id) skip("Voice call active");
      if (delivery.hasNativeInput(id) || store.nativeQueueOutstanding(id)) skip("Queued input");
      if (store.pendingQuestions(id).length) skip("Approval or reply pending");
      if (row.status === "running") skip("Active turn");
      if (!runtime.supportsAccess(id, provider)) skip("Read-only access unsupported");
    }
    try {
      guard();
      if (runtime.editing.has(id)) skip("Settings update pending");
      runtime.assertIdle(id);
      const options = await choices(route);
      guard();
      if (runtime.editing.has(id)) skip("Settings update pending");
      const { model, effort } = options.defaults ?? {};
      const option = options.models?.find(item => item.id === model);
      if (!options.ready || !options.modelAvailable || !model || !option ||
          (effort && !option.efforts?.includes(effort))) throw Error("Role default unavailable");
      await update({ ...route, settings: { model, ...(effort ? { effort } : {}) } }, guard);
      return { status: "switched" };
    } catch (error) {
      if (error.skipped) return { status: "skipped", reason: error.message };
      if (error.nativeDispatchPrevented && runtime.revision(id) === routeRevision) {
        checkTarget(route);
        const owner = runtime.forId(id);
        const state = owner.ready() ? owner.state(id) : {};
        const reason = state.approvalCount || state.waitingForInput ? "Approval or reply pending"
          : state.activeTurnId || state.starting || state.retrying ? "Active turn"
          : owner.queueOutstanding?.(id) || delivery.hasNativeInput(id) ? "Queued input"
          : "Turn, approval or input pending";
        return { status: "skipped", reason };
      }
      throw error;
    }
  }
  return { preview, apply };
}

module.exports = { bulkBackend };
