// Read-only projections shared by the browser and the CommonJS MCP bridge.
function scopeOf(entry, todo) {
  return entry.phaseId ? todo.phases?.find(p => p.id === entry.phaseId) : todo;
}

function deliveryStage(receipt, entry, todo) {
  const state = receipt?.deliveryState ?? receipt?.state ?? receipt?.status;
  switch (state) {
    case "saved":
    case "pending": return "saved";
    case "sending": return "sending";
    case "queued": return "queued";
    case "sent":
    case "accepted": {
      const activity = entry && todo ? scopeOf(entry, todo)?.activity : null;
      const linked = activity?.requestId && activity.requestId === receipt.requestId && activity.handoffId === entry.id;
      const turn = receipt.result?.turnId ?? receipt.turnId ?? (linked ? activity.turnId : null);
      return typeof turn === "string" && turn.trim() ? "turn_linked" : "unknown";
    }
    case "uncertain": return "uncertain";
    case "dismissed": return "dismissed";
    default: return "unknown";
  }
}

function handoffStage(entry, todo) {
  switch (entry?.state) {
    case "working": {
      const scope = scopeOf(entry, todo);
      if (scope?.handoffId && scope.handoffId !== entry.id) return "assigned";
      return scope?.execution?.turnId && scope.execution.agentId === entry.workerId && entry.workerId
        ? "executing" : "assigned";
    }
    case "review": return "submitted";
    case "accepted": return "manager_accepted";
    case "recalled": return "recalled";
    default: return "unknown";
  }
}

module.exports = { deliveryStage, handoffStage };
