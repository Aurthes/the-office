"use client";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FastModeToggle } from "./FastModeToggle";
import { ChevronDown } from "lucide-react";
import type { SessionClient } from "./SessionControls";
import { useUiText } from "@/lib/i18n/ui-language";

export type QueueMode = "queue" | "steer";
type ChatSettings = { fastMode?: boolean; model: string | null; effort: string | null; accessMode: string | null; queueMode?: QueueMode | null };
export type SettingsTarget = { provider: string; ready: boolean; revision?: string | number };
type QueueModeOption = { id: QueueMode; name: string; description?: string | null; allowed: boolean };
export type SettingsModel = {
  id: string;
  name: string;
  efforts: string[];
  fastSupported?: boolean;
  effortNames?: Record<string, string>;
  defaultEffort: string | null;
};
export type ChatProvider = { id: string; enabled: boolean; ready: boolean; revision?: string; error?: string };
export function providerLabel(id: string) {
  return id === "deepseek" ? "Claude Code · DeepSeek" : id === "antigravity" ? "Antigravity" : id === "codex" ? "Codex" : id;
}
type Choices = SettingsTarget & { models: SettingsModel[];
  modelOverride?: boolean;
  accessModes: { id: string; name: string; description?: string | null; allowed: boolean }[];
  queueModes?: QueueModeOption[];
  current: ChatSettings; effective: ChatSettings; defaults: Pick<ChatSettings, "fastMode" | "model" | "accessMode" | "queueMode"> & { effort?: string | null };
  modelAvailable: boolean; accessAvailable: boolean; queueModeAvailable?: boolean; nativeMode?: string | null };
const empty: ChatSettings = { model: null, effort: null, accessMode: null, queueMode: null };
const defaultQueueModes: QueueModeOption[] = [
  { id: "queue", name: "Queue", allowed: true },
  { id: "steer", name: "Steer", allowed: true },
];

export function SessionSettings({ client, threadId, target, revision, providers, routeRevision, queueAvailable = true, switchReason, onUpdated, disabled, active, connected = true, onBusyChange, onQueueModeChange, children, initialPanel }: {
  client: SessionClient; threadId: string; target: SettingsTarget; revision?: string | null; disabled: boolean; active: boolean;
  connected?: boolean;
  providers?: ChatProvider[];
  routeRevision?: string;
  switchReason?: string;
  queueAvailable?: boolean;
  onUpdated?: (result: unknown) => void;
  onBusyChange?: (busy: boolean) => void;
  onQueueModeChange?: (mode: QueueMode | null) => void;
  children?: ReactNode;
  initialPanel?: "model" | "permissions";
}) {
  const t = useUiText();
  type Group = { choices?: Choices; error?: string };
  const [loaded, setLoaded] = useState<{ key: string; groups: Record<string, Group> }>({ key: "", groups: {} });
  const [feedback, setFeedback] = useState({ key: "", error: "", notice: "" });
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<{ key: string; mode: string } | null>(null);
  const [modelOpen, setModelOpen] = useState(initialPanel === "model");
  const [permissionsOpen, setPermissionsOpen] = useState(initialPanel === "permissions");
  const [attempt, setAttempt] = useState(0);
  const { provider, ready, revision: targetRevision } = target;
  const backendChoices = provider === "antigravity" || provider === "deepseek";
  const targets = useMemo(() => providers?.filter(item => item.enabled && item.ready).map(item => ({ provider: item.id, revision: item.revision }))
    ?? (ready ? [{ provider, revision: targetRevision }] : []), [providers, provider, ready, targetRevision]);
  const key = JSON.stringify([threadId, provider, targetRevision, ready, routeRevision, targets]);
  const groups = loaded.key === key ? loaded.groups : {};
  const choices = ready ? groups[provider]?.choices : undefined;
  const loadError = groups[provider]?.error || "";
  const saveError = feedback.key === key ? feedback.error : "";
  const error = loadError || saveError;
  const notice = feedback.key === key ? feedback.notice : "";
  useEffect(() => {
    let stopped = false;
    const settle = (id: string, group: Group) => {
      if (!stopped) setLoaded(previous => ({ key, groups: { ...(previous.key === key ? previous.groups : {}), [id]: group } }));
    };
    if (connected) for (const item of targets) {
      void client.call("session.settings.choices", { threadId, provider: item.provider, targetRevision: item.revision }).then(result => {
        const values = result as Choices;
        if (values?.provider === item.provider && values.ready) settle(item.provider, { choices: values });
        else settle(item.provider, { error: "Backend not ready" });
      }).catch(cause => settle(item.provider, { error: cause instanceof Error ? cause.message : "Could not load options" }));
    }
    return () => { stopped = true; };
  }, [client, threadId, connected, key, revision, attempt, targets]);
  const update = async (settings: Partial<ChatSettings> & { confirmFullAccess?: boolean; confirmAcceptEdits?: boolean; resetModelDefaults?: true }, id = provider) => {
    const selected = groups[id]?.choices;
    const destination = targets.find(item => item.provider === id);
    if (!selected || !destination || busy || disabled || (!ready && id === provider) || (id !== provider && (!settings.model || switchReason))) return;
    if ((settings.model !== undefined || settings.effort !== undefined || settings.fastMode !== undefined) && !selected.modelAvailable
      || settings.model !== undefined && !selected.models.some(item => item.id === settings.model)
      || settings.resetModelDefaults && (selected.modelOverride !== true || !connected)
      || settings.accessMode !== undefined && !selected.accessAvailable
      || settings.queueMode !== undefined && !selected.queueModeAvailable) return;
    setBusy(true); onBusyChange?.(true); setFeedback({ key, error: "", notice: "" }); setConfirmation(null);
    try {
      const result = await client.call("session.settings.update", { threadId, provider: id, targetRevision: destination.revision, ...(routeRevision !== undefined ? { routeRevision } : {}), settings });
      if (routeRevision !== undefined) onUpdated?.(result);
      setFeedback({ key, error: "", notice: active && settings.queueMode === undefined ? "Saved for the next turn. The current turn keeps its settings." : "Settings saved." });
    } catch (cause) {
      setFeedback({ key, notice: "", error: cause instanceof Error ? cause.message : "Could not save. Check the current settings before retrying." });
    } finally { setAttempt(n => n + 1); setBusy(false); onBusyChange?.(false); }
  };
  const saved = choices?.current || empty, effective = choices?.effective || empty;
  const supportsInheritance = typeof choices?.modelOverride === "boolean";
  const current = {
    model: saved.model || (supportsInheritance ? choices?.defaults.model : effective.model || choices?.defaults?.model) || "",
    effort: supportsInheritance ? saved.effort : saved.effort || effective.effort,
    accessMode: saved.accessMode || effective.accessMode || choices?.defaults?.accessMode || "",
    queueMode: (saved.queueMode || effective.queueMode || choices?.defaults?.queueMode || null) as QueueMode | null,
  };
  const queueModes = choices?.queueModes?.length ? choices.queueModes : defaultQueueModes;
  const queueModeOption = queueModes.find(mode => mode.id === current.queueMode);
  const activeQueueMode: QueueMode | null = queueAvailable && choices?.queueModeAvailable ? current.queueMode : null;
  const queueModeSettled = !ready || Boolean(choices) || Boolean(error);
  useEffect(() => {
    if (queueModeSettled) onQueueModeChange?.(activeQueueMode);
  }, [queueModeSettled, activeQueueMode, onQueueModeChange]);
  const model = choices?.models.find(model => model.id === current.model);
  const roleDefaultEffort = choices?.defaults?.effort && model?.efforts.includes(choices.defaults.effort) ? choices.defaults.effort : null;
  const modelDefaultEffort = model?.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : null;
  const backendEffort = saved.effort || (choices?.modelOverride
    ? modelDefaultEffort
    : roleDefaultEffort || (effective.model === current.model ? effective.effort : null) || modelDefaultEffort);
  const effort = backendChoices ? (backendEffort && model?.efforts.includes(backendEffort) ? backendEffort : null) : current.effort;
  const effortName = (value: string) => backendChoices ? model?.effortNames?.[value] ?? value : t(value);
  const showEffort = backendChoices ? Boolean(model?.efforts.length) : provider === "codex";
  const effortTitle = backendChoices ? t("Thinking Level") : t("Reasoning effort");
  const access = choices?.accessModes.find(mode => mode.id === current.accessMode);
  const modelPending = (saved.model && saved.model !== effective.model) ||
    (saved.effort && saved.effort !== effective.effort);
  const modelState = !ready ? "Backend not ready" : !choices ? error ? null : connected ? "Loading options…" : null :
    !choices.modelAvailable ? "Unavailable" : null;
  const effortLabel = showEffort && choices?.modelAvailable && effort ? effortName(effort) : null;
  const accessUnavailable = choices && !choices.accessAvailable;
  const accessLabel = choices?.accessAvailable
    ? access ? t(access.name) : current.accessMode === "custom" ? t("Custom permissions") : current.accessMode || t("Permissions")
    : t("Permissions");
  const accessDescription = provider === "deepseek" ? "Claude Code permission mode" : backendChoices ? t("Select Antigravity permission mode") :
    accessUnavailable ? t("Agent Access unavailable") : t("Select session access mode");
  const accessPending = choices?.accessAvailable && saved.accessMode && saved.accessMode !== effective.accessMode;
  const settingsNotice = notice && notice !== "Settings saved." ? notice :
    (modelPending && (!supportsInheritance || active)) || accessPending ? "Saved for next turn" : notice;
  const modelBlocked = disabled || busy || !choices?.modelAvailable;
  const pickerBlocked = providers ? disabled || busy || !targets.some(item =>
    groups[item.provider]?.choices?.modelAvailable && (item.provider === provider ? ready : !switchReason)) : modelBlocked;
  const optionValue = (id: string, model: string) => providers ? JSON.stringify([id, model]) : model;
  const accessBlocked = disabled || busy || !choices?.accessAvailable;
  const queueModeBlocked = disabled || busy || !choices?.queueModeAvailable;
  const queueModeLabel = queueModeOption ? t(queueModeOption.name) : current.queueMode === "queue" ? t("Queue") : current.queueMode === "steer" ? t("Steer") : t("Send mode");
  const queueModeDescription = queueModeOption?.description ? t(queueModeOption.description) : t("Choose how messages sent while working are handled");
  const changeAccess = (value: string) => {
    if (current.accessMode === value) return;
    if ((provider === "deepseek" && (value === "acceptEdits" || value === "bypassPermissions")) ||
        (provider === "codex" && value === ":danger-full-access")) {
      setConfirmation({ key, mode: value });
    } else void update({ accessMode: value });
  };
  const changeQueueMode = (value: string) => {
    if (value !== "queue" && value !== "steer") return;
    const option = queueModes.find(mode => mode.id === value);
    if (option && !option.allowed) return;
    void update({ queueMode: value });
  };
  const selectClass = "min-h-10 w-full min-w-0 rounded-lg border border-white/15 bg-[#172330] px-2 text-sm text-white disabled:opacity-45";
  const triggerClass = "session-setting-trigger relative inline-flex min-h-10 min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 text-xs text-white/70 hover:bg-white/5";
  return <div className="mb-2">
    <div className="flex min-w-0 items-center gap-x-3 gap-y-1">
      <button aria-label={t("Model settings")} aria-expanded={modelOpen} onClick={() => setModelOpen(!modelOpen)} className={triggerClass}><span className="truncate">{providers ? providerLabel(provider) + " · " : ""}{model?.name || current.model || t("Model")}</span>{effortLabel ? <span className="shrink-0 text-white/40">{effortLabel}</span> : null}<ChevronDown size={12} className="shrink-0" aria-hidden="true" /></button>
      {!permissionsOpen ? <label className={triggerClass + (accessBlocked ? " opacity-45" : "")}>
      <span className="truncate" aria-hidden="true">{accessLabel}</span><ChevronDown size={12} className="shrink-0" aria-hidden="true" />
      <select aria-label={t("Select access mode")} title={accessDescription} value={current.accessMode} disabled={accessBlocked} onChange={event => changeAccess(event.target.value)} className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default">
        {!access ? <option value={current.accessMode}>{accessLabel}</option> : null}
        {choices?.accessModes.map(mode => <option key={mode.id} value={mode.id} disabled={!mode.allowed} title={mode.description ? t(mode.description) : undefined}>{t(mode.name)}</option>)}
      </select>
      </label> : <button className={triggerClass} onClick={() => setPermissionsOpen(false)}>{backendChoices ? accessLabel : t("Permissions")}<ChevronDown size={12} /></button>}
      {queueAvailable && choices?.queueModeAvailable ? <label className={triggerClass + (queueModeBlocked ? " opacity-45" : "")}>
      <span className="truncate" aria-hidden="true">{queueModeLabel}</span><ChevronDown size={12} className="shrink-0" aria-hidden="true" />
      <select aria-label={t("Select send mode")} title={queueModeDescription} value={current.queueMode || ""} disabled={queueModeBlocked} onChange={event => changeQueueMode(event.target.value)} className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default">
        {!queueModeOption ? <option value={current.queueMode || ""}>{queueModeLabel}</option> : null}
        {queueModes.map(mode => <option key={mode.id} value={mode.id} disabled={!mode.allowed} title={mode.description ? t(mode.description) : undefined}>{t(mode.name)}</option>)}
      </select>
      </label> : null}
      {busy ? <span role="status" className="text-xs text-white/45">{t("Saving…")}</span> : null}
      {children}
    </div>
    {modelOpen ? <div className={`mb-2 grid gap-3 rounded-xl border border-white/15 bg-[#172330] p-3 ${showEffort ? "grid-cols-2" : "grid-cols-1"}`}>
      <label className="min-w-0 text-xs text-white/60">{t("Model")}<select aria-label={t("Select model")} disabled={pickerBlocked} value={optionValue(provider, current.model)} onChange={event => {
        const [id, model] = providers ? JSON.parse(event.target.value) : [provider, event.target.value];
        void update({ model }, id);
      }} className={selectClass}>
        {!model ? <option disabled value={optionValue(provider, current.model)}>{current.model || t(modelState || "Backend default")}</option> : null}
        {providers ? targets.map(({ provider: id }) => {
          const group = groups[id];
          return <optgroup key={id} label={providerLabel(id)} disabled={!group?.choices?.modelAvailable || (id === provider ? !ready : Boolean(switchReason))}>
            {group?.choices?.models.map(item => <option key={item.id} value={optionValue(id, item.id)}>{item.name}</option>)}
            {!group?.choices ? <option disabled>{t(group?.error || "Loading options…")}</option> : null}
          </optgroup>;
        }) : choices?.models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
      </select></label>
      {providers && switchReason ? <p className="col-span-full text-amber-100">{t(switchReason)}</p> : null}
      {providers?.filter(item => item.enabled && item.id !== provider && (!item.ready || groups[item.id]?.error)).map(item =>
        <p key={item.id} className="col-span-full text-amber-100">{providerLabel(item.id)} · {t(item.error || groups[item.id]?.error || "Backend not ready")}
          {item.ready ? <button onClick={() => setAttempt(n => n + 1)} className="ml-2 underline">{t("Retry options")}</button> : null}</p>)}
      {showEffort ? <label className="min-w-0 text-xs text-white/60">{effortTitle}<select aria-label={effortTitle} disabled={modelBlocked || !model?.efforts.length} value={effort || ""} onChange={event => void update({ ...(backendChoices ? { model: current.model } : {}), effort: event.target.value })} className={selectClass}>
        {!effort || !model?.efforts.includes(effort) ? <option value={effort || ""} disabled>{effort ? effortName(effort) : t(backendChoices ? "Backend default" : "Default")}</option> : null}
        {model?.efforts.map(value => <option key={value} value={value}>{effortName(value)}</option>)}
      </select></label> : null}
      {provider === "codex" && model?.fastSupported === true ? <FastModeToggle
        checked={saved.fastMode === true} disabled={modelBlocked || !connected}
        onChange={fastMode => void update({ fastMode })}
      /> : null}
      {supportsInheritance ? <div className="col-span-full flex flex-wrap items-center justify-between gap-2 text-xs text-white/65">
        <span>{t(choices?.modelOverride ? "Personal override" : "Using group default")}</span>
        {choices?.modelOverride ? <button type="button" disabled={disabled || busy || !connected} onClick={() => void update({ resetModelDefaults: true })} className="min-h-10 rounded-lg border border-white/15 px-3 text-white/85 disabled:opacity-45">
          {t("Reset to default")}
        </button> : null}
      </div> : null}
    </div> : null}
    {permissionsOpen ? <div className="mb-2 rounded-xl border border-white/15 bg-[#172330] p-3"><label className="text-xs text-white/60">{t("Permissions")}<select aria-label={t("Select access mode")} value={current.accessMode} disabled={accessBlocked} onChange={event => changeAccess(event.target.value)} className={selectClass}>{!access ? <option value={current.accessMode}>{accessLabel}</option> : null}{choices?.accessModes.map(mode => <option key={mode.id} value={mode.id} disabled={!mode.allowed}>{t(mode.name)}</option>)}</select></label></div> : null}
    {confirmation?.key === key && confirmation.mode === "acceptEdits" && choices?.accessAvailable ? <section role="dialog" aria-label="Confirm automatic file edits" className="mb-2 rounded-xl border border-amber-300/40 p-3 text-xs">
      <p>Allow Claude Code to edit files in this workspace without asking for each edit? This setting persists for this chat.</p>
      <button disabled={accessBlocked} onClick={() => void update({ accessMode: "acceptEdits", confirmAcceptEdits: true })} className="min-h-10 px-3">Allow automatic edits</button>
      <button onClick={() => setConfirmation(null)} className="min-h-10 px-3">{t("Cancel")}</button>
    </section> : null}
    {confirmation?.key === key && confirmation.mode !== "acceptEdits" && choices?.accessAvailable ? <section role="dialog" aria-label={t("Confirm full access")} className="mb-2 rounded-xl border border-amber-300/30 bg-amber-900/15 p-3 text-xs text-amber-100">
      <p>{provider === "deepseek" ? t("Full access lets Claude Code access files outside the workspace, run commands, use the network and call Office MCP tools without individual approvals. Office role limits still apply. This applies to future turns in this chat.") : t("Full access lets Codex access files outside the workspace, run commands, and use the network without individual approvals. This applies to future tasks in this session.")}</p>
      <div className="mt-2 flex gap-2"><button disabled={accessBlocked} onClick={() => void update({ accessMode: confirmation.mode, confirmFullAccess: true })} className="min-h-10 rounded-lg border border-amber-300/40 px-3">{t("Enable full access")}</button><button onClick={() => setConfirmation(null)} className="min-h-10 px-3 text-white/70">{t("Cancel")}</button></div>
    </section> : null}
    {error ? <p role="alert" className="mb-2 break-words text-xs text-amber-100">{t(error)}{!choices ? <> <button onClick={() => setAttempt(n => n + 1)} className="underline">{t("Retry options")}</button></> : null}</p> : null}
    {modelState || accessUnavailable || settingsNotice ? <p role="status" className="mb-2 text-[11px] text-white/45">
      {[modelState && t(modelState), accessUnavailable && accessDescription,
        settingsNotice && t(settingsNotice)].filter(Boolean).join(" · ")}
    </p> : null}
  </div>;
}
