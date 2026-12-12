"use strict";

const accessModes = {
  ":read-only": { name: "Read only", approvalPolicy: "on-request" },
  ":workspace": { name: "Default permissions", approvalPolicy: "on-request" },
  ":danger-full-access": { name: "Full access", approvalPolicy: "never" },
};

const QUEUE_MODES = Object.freeze([
  Object.freeze({ id: "steer", name: "Steer", allowed: true }),
  Object.freeze({ id: "queue", name: "Queue", allowed: true }),
]);

function normalizeQueueMode(value) {
  return value === "steer" || value === "queue" ? value : null;
}

function sessionSettings(value) {
  if (typeof value?.model !== "string") return null;
  const profile = value.activePermissionProfile?.id;
  const accessMode = profile && (!accessModes[profile] || value.approvalPolicy === accessModes[profile].approvalPolicy) ? profile : "custom";
  const queueMode = normalizeQueueMode(value.queueMode ?? value.followUpQueueMode);
  return { model: value.model, effort: value.effort ?? value.reasoningEffort ?? null, accessMode, ...(queueMode ? { queueMode } : {}) };
}

// A saved opt-in needs fresh capability evidence after an app-server restart.
const fastCatalogs = new WeakMap();
function fastModels(client) {
  const catalog = fastCatalogs.get(client);
  return catalog?.generation === client?.scopeGeneration ? catalog?.models : undefined;
}
async function modelChoices(client) {
  const generation = client.scopeGeneration;
  const models = await client.call("model/list", { includeHidden: false });
  const choices = models.data.filter(model => !model.hidden).map(model => ({
    id: model.model, name: model.displayName, ...(model.isDefault ? { isDefault: true } : {}),
    ...(model.serviceTiers?.some(tier => tier.id === "priority") ? { fastSupported: true } : {}),
    efforts: model.supportedReasoningEfforts.map(option => option.reasoningEffort), defaultEffort: model.defaultReasoningEffort,
  }));
  fastCatalogs.set(client, { generation, models: new Set(choices.filter(model => model.fastSupported).map(model => model.id)) });
  return choices;
}

async function sessionChoices(client, cwd) {
  const [models, permissions] = await Promise.all([modelChoices(client), client.call("permissionProfile/list", { cwd })]);
  return {
    models,
    accessModes: permissions.data.map(profile => ({ id: profile.id, name: accessModes[profile.id]?.name || profile.id, description: profile.description, allowed: profile.allowed })),
    queueModes: QUEUE_MODES.map(mode => ({ ...mode })),
    queueModeAvailable: true,
  };
}

function settingsPatch(input, current, choices) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["model", "effort", "accessMode", "confirmFullAccess", "queueMode"].includes(key))) throw new Error("不支持的会话设置");
  const patch = {};
  if (input.model !== undefined || input.effort !== undefined) {
    const model = choices.models.find(model => model.id === (input.model ?? current.model));
    if (!model) throw new Error("此模型不在后台可选列表中");
    if (input.model !== undefined) patch.model = model.id;
    if (input.effort !== undefined) {
      if (!model.efforts.includes(input.effort)) throw new Error("此模型不支持这个推理强度");
      patch.effort = input.effort;
    } else if (input.model !== undefined && current.effort && !model.efforts.includes(current.effort)) patch.effort = model.defaultEffort;
  }
  if (input.accessMode !== undefined) {
    const profile = choices.accessModes.find(profile => profile.id === input.accessMode);
    if (!profile?.allowed) throw new Error("此权限模式不可选");
    if (profile.id === ":danger-full-access" && current.accessMode !== profile.id && input.confirmFullAccess !== true) throw new Error("请先确认 Full access 权限范围");
    patch.permissions = profile.id;
    if (accessModes[profile.id]) patch.approvalPolicy = accessModes[profile.id].approvalPolicy;
  }
  if (input.queueMode !== undefined) {
    const modes = Array.isArray(choices.queueModes) ? choices.queueModes : QUEUE_MODES;
    const mode = modes.find(option => option.id === input.queueMode);
    if (!mode?.allowed) throw new Error("此排队模式不可选");
    patch.queueMode = mode.id;
  }
  if (!Object.keys(patch).length) throw new Error("未选择要更改的设置");
  return patch;
}

module.exports = { QUEUE_MODES, normalizeQueueMode, sessionSettings, fastModels, modelChoices, sessionChoices, settingsPatch };
