"use client";

import { useEffect, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import { FastModeToggle } from "../FastModeToggle";
import type { SessionClient } from "../SessionControls";
import type { SettingsModel } from "../SessionSettings";
import type { OfficeRuntimeProvider } from "../OfficeRuntimeSwitch";

type ModelPair = { model: string; effort: string; fastMode?: boolean };
export type ModelDefaults = {
  leadership: ModelPair;
  others: ModelPair;
  autoCompactOverride?: string | null;
};
type ModelDefaultsChoices = ModelDefaults & { models: SettingsModel[] };

const groups = [
  ["leadership", "CEO and department Heads"],
  ["others", "Everyone else"],
] as const;

const AUTO_COMPACT_PRESETS = [
  { value: "", label: "Default (~512K)" },
  { value: "150K", label: "150K" },
  { value: "200K", label: "200K" },
  { value: "250K", label: "250K" },
  { value: "300K", label: "300K" },
  { value: "400K", label: "400K" },
] as const;
const AUTO_COMPACT_CUSTOM = "__custom__";
const AUTO_COMPACT_PRESET_VALUES = new Set<string>(AUTO_COMPACT_PRESETS.map(preset => preset.value));
const AUTO_COMPACT_ERROR =
  "Auto-compact threshold must be empty, a positive token count (e.g. 200K, 250000, 0.3M), or a percentage from 1% to 100%.";

function validateAutoCompactOverride(raw: string): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === "") return { ok: true, value: null };
  if (raw.length > 32 || /[\s\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: AUTO_COMPACT_ERROR };
  const percentMatch = /^(\d+(?:\.\d+)?)%$/.exec(raw);
  if (percentMatch) {
    const pct = Number(percentMatch[1]);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) return { ok: false, error: AUTO_COMPACT_ERROR };
    return { ok: true, value: raw };
  }
  const tokenMatch = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(raw);
  if (tokenMatch) {
    const amount = Number(tokenMatch[1]);
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: AUTO_COMPACT_ERROR };
    return { ok: true, value: tokenMatch[2] ? `${tokenMatch[1]}${tokenMatch[2].toUpperCase()}` : tokenMatch[1] };
  }
  return { ok: false, error: AUTO_COMPACT_ERROR };
}

const selectClass = "mt-1 min-h-10 w-full rounded-md border border-cyan-500/20 bg-[#152b35] px-2 text-sm text-white";

export function ModelDefaultsSettings({ client, connected, provider, targetRevision }: {
  provider: OfficeRuntimeProvider;
  targetRevision?: string;
  client: SessionClient;
  connected: boolean;
}) {
  const t = useUiText();
  const isAntigravity = provider === "antigravity";
  const usesThinkingLevel = provider !== "codex";
  const title = provider === "deepseek" ? "Claude Code · DeepSeek defaults" : t(usesThinkingLevel ? "Antigravity defaults" : "Codex defaults");
  const [loaded, setLoaded] = useState<ModelDefaultsChoices | null>(null);
  const [draft, setDraft] = useState<ModelDefaults | null>(null);
  const [autoCompactDraft, setAutoCompactDraft] = useState("");
  const [customAutoCompact, setCustomAutoCompact] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!connected) return;
    let stopped = false;
    void client.call("office.modelDefaults.get", { provider, ...(targetRevision ? { targetRevision } : {}) }).then(result => {
      if (stopped) return;
      const values = result as ModelDefaultsChoices;
      const savedOverride = typeof values.autoCompactOverride === "string" ? values.autoCompactOverride : "";
      setLoaded(values);
      setDraft({ leadership: values.leadership, others: values.others });
      setAutoCompactDraft(savedOverride);
      setCustomAutoCompact(Boolean(savedOverride && !AUTO_COMPACT_PRESET_VALUES.has(savedOverride)));
      setError("");
    }).catch(cause => {
      if (!stopped) setError(cause instanceof Error ? cause.message : "Could not load options");
    });
    return () => { stopped = true; };
  }, [client, connected, provider, targetRevision, attempt]);

  const models = loaded?.models ?? [];
  const autoCompactValidation = validateAutoCompactOverride(autoCompactDraft);
  const loadedAutoCompact = typeof loaded?.autoCompactOverride === "string" ? loaded.autoCompactOverride : "";
  const autoCompactDirty = isAntigravity && Boolean(loaded) && (
    autoCompactValidation.ok ? (autoCompactValidation.value ?? "") !== loadedAutoCompact : true
  );
  const autoCompactError = isAntigravity && !autoCompactValidation.ok ? autoCompactValidation.error : "";
  const groupsDirty = Boolean(draft && loaded && groups.some(([group]) =>
    draft[group].model !== loaded[group].model || draft[group].effort !== loaded[group].effort ||
    Boolean(draft[group].fastMode) !== Boolean(loaded[group].fastMode),
  ));
  const dirty = groupsDirty || autoCompactDirty;
  const groupsValid = Boolean(draft && groups.every(([group]) => {
    const { model, effort } = draft[group];
    const entry = models.find(candidate => candidate.id === model);
    return entry?.efforts.includes(effort);
  }));
  const valid = groupsValid && (!isAntigravity || autoCompactValidation.ok);
  const save = async () => {
    if (!connected || !draft || !dirty || !valid || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const selection = ({ model, effort, fastMode }: ModelPair) => {
        if (usesThinkingLevel) return { model, effort };
        const supported = models.find(option => option.id === model)?.fastSupported === true;
        return { model, effort, fastMode: supported && fastMode === true };
      };
      const payload: Record<string, unknown> = {
        provider,
        ...(targetRevision ? { targetRevision } : {}),
        leadership: selection(draft.leadership),
        others: selection(draft.others),
      };
      if (isAntigravity && autoCompactValidation.ok && (autoCompactDirty || loaded?.autoCompactOverride !== undefined)) {
        payload.autoCompactOverride = autoCompactValidation.value;
      }
      const values = await client.call("office.modelDefaults.update", payload) as ModelDefaultsChoices;
      const savedOverride = typeof values.autoCompactOverride === "string" ? values.autoCompactOverride : "";
      setLoaded(values);
      setDraft({ leadership: values.leadership, others: values.others });
      setAutoCompactDraft(savedOverride);
      setCustomAutoCompact(Boolean(savedOverride && !AUTO_COMPACT_PRESET_VALUES.has(savedOverride)));
      setNotice("Saved for next turn");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save model defaults");
    } finally {
      setBusy(false);
    }
  };

  return <section aria-label={title} className="rounded-lg border border-cyan-500/10 bg-black/20 px-4 py-3">
    <h3 className="text-sm font-medium text-white">{title}</h3>
    <p className="mt-1 text-xs text-white/70">{t("Agents without a personal override use these settings on their next turn.")}</p>
    {!connected ? <p role="status" className="mt-3 text-xs text-white/70">{t("Backend not ready")}</p> : null}
    {connected && !draft && !error ? <p role="status" className="mt-3 text-xs text-white/70">{t("Loading options…")}</p> : null}
    {draft ? <form className="mt-3 grid gap-3" onSubmit={event => { event.preventDefault(); void save(); }}>
      {groups.map(([group, label]) => {
        const pair = draft[group];
        const model = models.find(candidate => candidate.id === pair.model);
        return <fieldset key={group} disabled={!connected || busy} className="grid grid-cols-2 gap-3 rounded-lg border border-white/10 p-3 disabled:opacity-60">
          <legend className="px-1 text-xs font-medium text-white">{t(label)}</legend>
          <label className="min-w-0 text-xs text-white/70">{t("Model")}
            <select className={selectClass} value={pair.model} onChange={event => {
              const next = models.find(candidate => candidate.id === event.target.value);
              if (!next?.efforts.length) return;
              const modelDefault = next.defaultEffort && next.efforts.includes(next.defaultEffort) ? next.defaultEffort : next.efforts[0];
              const effort = next.efforts.includes(pair.effort) ? pair.effort : modelDefault;
              const selection: ModelPair = { model: next.id, effort };
              if (!usesThinkingLevel && model?.fastSupported === true && next.fastSupported === true && pair.fastMode === true) selection.fastMode = true;
              setDraft({ ...draft, [group]: selection });
              setNotice("");
            }}>
              {!model ? <option value={pair.model}>{pair.model}</option> : null}
              {models.map(option => <option key={option.id} value={option.id} disabled={!option.efforts.length}>{option.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 text-xs text-white/70">{t(usesThinkingLevel ? "Thinking Level" : "Reasoning effort")}
            <select className={selectClass} value={pair.effort} disabled={!model?.efforts.length} onChange={event => {
              setDraft({ ...draft, [group]: { ...pair, effort: event.target.value } });
              setNotice("");
            }}>
              {!pair.effort || !model?.efforts.includes(pair.effort) ? <option value={pair.effort} disabled>{pair.effort ? t(pair.effort) : t("Default")}</option> : null}
              {model?.efforts.map(effort => <option key={effort} value={effort}>{model.effortNames?.[effort] ?? t(effort)}</option>)}
            </select>
          </label>
          {!usesThinkingLevel && model?.fastSupported === true ? <FastModeToggle checked={pair.fastMode === true} onChange={fastMode => {
            setDraft({ ...draft, [group]: { ...pair, fastMode } });
            setNotice("");
          }} /> : null}
        </fieldset>;
      })}
      {isAntigravity ? <fieldset disabled={!connected || busy} className="grid gap-3 rounded-lg border border-white/10 p-3 disabled:opacity-60">
        <legend className="px-1 text-xs font-medium text-white">{t("Auto-compact threshold")}</legend>
        <p className="text-xs text-white/60">{t("Controls when Antigravity automatically compacts conversation context. Idle runtimes apply immediately; active turns apply on the next turn.")}</p>
        <label className="min-w-0 text-xs text-white/70">{t("Auto-compact preset")}
          <select
            className={selectClass}
            value={customAutoCompact ? AUTO_COMPACT_CUSTOM : (AUTO_COMPACT_PRESET_VALUES.has(autoCompactDraft) ? autoCompactDraft : AUTO_COMPACT_CUSTOM)}
            onChange={event => {
              const next = event.target.value;
              if (next === AUTO_COMPACT_CUSTOM) {
                setCustomAutoCompact(true);
              } else {
                setCustomAutoCompact(false);
                setAutoCompactDraft(next);
              }
              setNotice("");
              setError("");
            }}
          >
            {AUTO_COMPACT_PRESETS.map(preset => (
              <option key={preset.value || "default"} value={preset.value}>{t(preset.label)}</option>
            ))}
            <option value={AUTO_COMPACT_CUSTOM}>{t("Custom…")}</option>
          </select>
        </label>
        {customAutoCompact ? <label className="min-w-0 text-xs text-white/70">{t("Custom threshold")}
          <input
            type="text"
            className={selectClass}
            value={autoCompactDraft}
            placeholder="200K, 250000, 0.3M, 30%"
            aria-invalid={Boolean(autoCompactError)}
            onChange={event => {
              setAutoCompactDraft(event.target.value);
              setNotice("");
              setError("");
            }}
          />
        </label> : null}
        {autoCompactError ? <p role="alert" className="break-words text-xs text-amber-100">{t(autoCompactError)}</p> : null}
      </fieldset> : null}
      <button type="submit" disabled={!connected || !dirty || !valid || busy} className="min-h-10 justify-self-start rounded-lg border border-cyan-300/40 px-4 text-sm text-cyan-100 disabled:opacity-45">{t(busy ? "Saving…" : "Save")}</button>
    </form> : null}
    {error ? <p role="alert" className="mt-2 break-words text-xs text-amber-100">{t(error)}{!draft && connected ? <> <button type="button" className="underline" onClick={() => { setError(""); setAttempt(value => value + 1); }}>{t("Retry")}</button></> : null}</p> : null}
    {notice ? <p role="status" className="mt-2 text-xs text-white/70">{t(notice)}</p> : null}
  </section>;
}
