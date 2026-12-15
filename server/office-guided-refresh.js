"use strict";
const { CodexMaintenanceRefresh } = require("./codex-maintenance-refresh");

// Preserve the guided route and its selection policy without a second reset path.
class OfficeGuidedRefresh {
  constructor(options) {
    this.maintenance = options.maintenance || new CodexMaintenanceRefresh(options);
  }
  held(id) { return this.maintenance.held(id); }
  request({ actorId, threadId = actorId, requestId }) {
    return this.maintenance.request({
      threadId, actorId: actorId || threadId, requestId, mode: "include-busy",
      refreshPolicy: { replaceEmpty: true, keepTerminal: true, continueScheduled: true },
    }, true);
  }
}
module.exports = { OfficeGuidedRefresh };
