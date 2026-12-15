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
};
type ModelDefaultsChoices = ModelDefaults & { models: SettingsModel[] };

const groups = [
  ["leadership", "CEO and department Heads"],
  ["others", "Everyone else"],
] as const;

const selectClass = "mt-1 min-h-10 w-full rounded-md border border-cyan-500/20 bg-[#152b35] px-2 text-sm text-white";

export function ModelDefaultsSettings({ client, connected, provider }: {
  provider: OfficeRuntimeProvider;
  client: SessionClient;
  connected: boolean;
}) {
  if (provider === "deepseek") return <p>Claude Code · DeepSeek uses deepseek-flash[1m] with max effort. The gateway manages this profile.</p>;
  return <EditableDefaults client={client} connected={connected} provider={provider} />;
}

function EditableDefaults({client, connected, provider}: {client: SessionClient; connected: boolean; provider: OfficeRuntimeProvider}) {
  const t = useUiText();
  const agy = provider === "antigravity";
  const title = t(agy ? "Antigravity defaults" : "Codex defaults");
  const [loaded, setLoaded] = useState<ModelDefaultsChoices | null>(null);
  const [draft, setDraft] = useState<ModelDefaults | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!connected) return;
    let stopped = false;
    void client.call("office.modelDefaults.get", { provider }).then(result => {
      if (stopped) return;
      const values = result as ModelDefaultsChoices;
      setLoaded(values);
      setDraft({ leadership: values.leadership, others: values.others });
      setError("");
    }).catch(cause => {
      if (!stopped) setError(cause instanceof Error ? cause.message : "Could not load options");
    });
    return () => { stopped = true; };
  }, [client, connected, provider, attempt]);

  const models = loaded?.models ?? [];
  const dirty = draft && loaded && groups.some(([group]) =>
    draft[group].model !== loaded[group].model || draft[group].effort !== loaded[group].effort ||
    Boolean(draft[group].fastMode) !== Boolean(loaded[group].fastMode),
  );
  const valid = draft && groups.every(([group]) => {
    const { model, effort } = draft[group];
    const entry = models.find(candidate => candidate.id === model);
    return entry?.efforts.includes(effort);
  });
  const save = async () => {
    if (!connected || !draft || !dirty || !valid || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const selection = ({ model, effort, fastMode }: ModelPair) => {
        if (agy) return { model, effort };
        const supported = models.find(option => option.id === model)?.fastSupported === true;
        return { model, effort, fastMode: supported && fastMode === true };
      };
      const values = await client.call("office.modelDefaults.update", {
        provider, leadership: selection(draft.leadership), others: selection(draft.others),
      }) as ModelDefaultsChoices;
      setLoaded(values);
      setDraft({ leadership: values.leadership, others: values.others });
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
              if (!agy && model?.fastSupported === true && next.fastSupported === true && pair.fastMode === true) selection.fastMode = true;
              setDraft({ ...draft, [group]: selection });
              setNotice("");
            }}>
              {!model ? <option value={pair.model}>{pair.model}</option> : null}
              {models.map(option => <option key={option.id} value={option.id} disabled={!option.efforts.length}>{option.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 text-xs text-white/70">{t(agy ? "Thinking Level" : "Reasoning effort")}
            <select className={selectClass} value={pair.effort} disabled={!model?.efforts.length} onChange={event => {
              setDraft({ ...draft, [group]: { ...pair, effort: event.target.value } });
              setNotice("");
            }}>
              {!pair.effort || !model?.efforts.includes(pair.effort) ? <option value={pair.effort} disabled>{pair.effort ? t(pair.effort) : t("Default")}</option> : null}
              {model?.efforts.map(effort => <option key={effort} value={effort}>{model.effortNames?.[effort] ?? t(effort)}</option>)}
            </select>
          </label>
          {!agy && model?.fastSupported === true ? <FastModeToggle checked={pair.fastMode === true} onChange={fastMode => {
            setDraft({ ...draft, [group]: { ...pair, fastMode } });
            setNotice("");
          }} /> : null}
        </fieldset>;
      })}
      <button type="submit" disabled={!connected || !dirty || !valid || busy} className="min-h-10 justify-self-start rounded-lg border border-cyan-300/40 px-4 text-sm text-cyan-100 disabled:opacity-45">{t(busy ? "Saving…" : "Save")}</button>
    </form> : null}
    {error ? <p role="alert" className="mt-2 break-words text-xs text-amber-100">{t(error)}{!draft && connected ? <> <button type="button" className="underline" onClick={() => { setError(""); setAttempt(value => value + 1); }}>{t("Retry")}</button></> : null}</p> : null}
    {notice ? <p role="status" className="mt-2 text-xs text-white/70">{t(notice)}</p> : null}
  </section>;
}
