"use client";
import { useRef, useState } from "react";
import type { SessionClient } from "./SessionControls";
import { useUiText } from "@/lib/i18n/ui-language";
import { OfficeCodexAccount } from "./OfficeCodexAccount";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import type { AgentAvatarProfile } from "@/lib/avatars/profile";
import type { RuntimeProviderOption } from "../operations/loadCompanySnapshot";
import { RecruitmentTemplates } from "./RecruitmentTemplates";

type Project = { id: string; name: string; rootPaths?: string[] };
type Chat = { id: string; name: string; workspace: string };
export function CompanyActions({ client, projects, selectedProjectId, showAccount = true, providers = [], defaultProvider, codexRevision, gatewayConnected, creationAvailable, onCreated }: {
  client: SessionClient; projects: Project[];
  selectedProjectId?: string | null; providers?: RuntimeProviderOption[];
  showAccount?: boolean;
  defaultProvider?: string;
  codexRevision?: string;
  gatewayConnected: boolean; creationAvailable: boolean; onCreated: (threadId?: string, avatarProfile?: AgentAvatarProfile) => Promise<void>;
}) {
  const t = useUiText();
  const disabled = !gatewayConnected || !creationAvailable;
  const selectedProject = projects.find(project => project.id === selectedProjectId);
  const [mode, setMode] = useState<"project" | "edit" | "session" | null>(null);
  const [name, setName] = useState(""), [folders, setFolders] = useState<string[]>([]);
  const [projectId, setProjectId] = useState(""), [chats, setChats] = useState<Chat[]>([]);
  const [workspaces, setWorkspaces] = useState<Record<string, string>>({});
  const [picker, setPicker] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [runtimeProvider, setRuntimeProvider] = useState("");
  const [templateId, setTemplateId] = useState<string | null | undefined>();
  const [templateBusy, setTemplateBusy] = useState(false);
  const submitting = useRef(false);
  const loadProject = async (id: string) => {
    setBusy(true); setError(""); setName(""); setFolders([]); setChats([]); setProjectId(id); setWorkspaces({});
    try {
      const result = await client.call("project.inspect", { projectId: id }) as { project: Project; sessions: Chat[] };
      setName(result.project.name); setFolders(result.project.rootPaths || []); setChats(result.sessions);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const open = (next: "project" | "edit" | "session") => {
    setMode(next); setName(""); setFolders([]); setPicker(next === "project" ? 0 : null); setError(""); setNotice(""); setChats([]); setWorkspaces({});
    const project = selectedProject || (selectedProjectId === null ? undefined : projects[0]);
    setProjectId(project?.id || "");
    setTemplateId(undefined);
    setRuntimeProvider(providers.find(p => p.id === defaultProvider)?.id || providers[0]?.id || "");
    if (next === "edit" && project) void loadProject(project.id);
  };
  const unavailable = mode === "session" && Boolean(runtimeProvider || providers.length) && !providers.some(p => p.id === runtimeProvider);
  const templatesAvailable = !unavailable && providers.find(provider => provider.id === runtimeProvider)?.templates !== false;
  const affected = mode === "edit" ? chats.filter(chat => !folders.includes(chat.workspace)) : [];
  const needsFolder = mode !== "session" || !projectId;
  const needsWorkingFolder = mode === "session" && !projectId && !folders.length;
  const submit = async () => {
    if (!mode || unavailable || disabled || busy || templateBusy || submitting.current || picker !== null) return;
    if (needsFolder && !folders.length) { if (mode === "session") setPicker(0); return; }
    submitting.current = true; setBusy(true); setError(""); setNotice("");
    let saved = false;
    try {
      const result = await client.call(mode === "project" ? "project.create" : mode === "edit" ? "project.update" : "session.create", {
        name, ...(mode === "session" ? { projectId: projectId || null, ...(!projectId ? { workspace: folders[0] } : {}), ...(runtimeProvider ? { runtimeProvider } : {}), ...(templatesAvailable && templateId !== undefined ? { templateId } : {}) } : { rootPaths: folders, ...(mode === "edit" ? { projectId, workspaces } : {}) }), requestId: crypto.randomUUID(),
      }) as { threadId?: string; warning?: string };
      saved = true; setMode(null);
      setNotice(result.warning || (mode === "project" ? "Office project created." : mode === "edit" ? "Project updated. Folder changes apply to new turns and new terminals." : "Session created. Send a message to start working."));
      if (result.threadId) await onCreated(result.threadId);
      else await onCreated();
    } catch (cause) {
      setError(saved ? "Saved, but the page could not finish updating. Check existing projects and sessions first." :
        (cause instanceof Error ? cause.message : "Creation failed"));
    } finally { submitting.current = false; setBusy(false); }
  };
  const field = "mt-1 min-h-10 w-full min-w-0 rounded border border-white/20 bg-[#152b35] px-2 text-sm text-white";
  const label = mode === "edit" ? "Edit project" : mode === "project" ? "Create project" : "Recruit agent";
  const locked = busy || templateBusy || picker !== null;
  return <div className={`office-company-actions mt-2 max-w-full text-white ${mode ? "w-80" : ""}`}>
    {showAccount ? <OfficeCodexAccount key={codexRevision} client={client} targetRevision={codexRevision} /> : null}
    <div className="flex flex-wrap gap-2">
      <button disabled={disabled || busy || templateBusy} onClick={() => open("project")} className="min-h-10 rounded border border-white/20 px-2 text-xs disabled:opacity-40">{t("+ Project")}</button>
      <button disabled={disabled || busy || templateBusy || !projects.length || selectedProjectId === null} onClick={() => open("edit")} className="min-h-10 rounded border border-white/20 px-2 text-xs disabled:opacity-40">{t("Edit project")}</button>
      <button disabled={disabled || busy || templateBusy} onClick={() => open("session")} className="min-h-10 rounded border border-white/20 px-2 text-xs disabled:opacity-40">{t("+ Recruit agent")}</button>
    </div>
    {mode ? <form role="dialog" aria-label={t(label)} onSubmit={event => { event.preventDefault(); void submit(); }} className="mt-2 max-h-[65vh] space-y-3 overflow-y-auto rounded border border-white/15 bg-[#0d1b22] p-3">
      {picker !== null ? <ProjectFolderPicker client={client} initialPath={folders[picker] || ""} onPick={folder => {
        setFolders(value => picker === value.length ? [...value, folder] : value.map((path, index) => index === picker ? folder : path));
        if (mode === "project" && !folders.length && !name) setName((folder.split("/").filter(Boolean).pop() || folder).slice(0, 120));
        setPicker(null);
      }} onCancel={() => { setPicker(null); if (mode === "project" && !folders.length) setMode(null); }} /> : <>
      {mode !== "project" && (selectedProject || selectedProjectId === null) ? <p aria-label={t("Project")} className="break-words text-xs text-white/60">{t("Project")} · <span className="text-white">{selectedProject?.name || t("Open Space (no project)")}</span></p> : mode !== "project" ? <label className="block text-xs">{t("Project")}<select aria-label={t("Project")} required={mode === "edit"} disabled={locked} value={projectId} onChange={event => { setPicker(null); if (mode === "edit") void loadProject(event.target.value); else { setProjectId(event.target.value); setTemplateId(undefined); } }} className={field}>
        {mode === "session" ? <option value="">{t("Open Space (no project)")}</option> : null}
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label> : null}
      <label className="block text-xs">{mode !== "session" ? t("Project name") : t("Agent name (session title)")}<input aria-label={t("Name")} autoFocus={mode === "session"} required maxLength={120} disabled={locked} value={name} onChange={event => setName(event.target.value)} className={field} /></label>
      {needsFolder ? <>
        {folders.map((folder, index) => <div key={index} className="min-w-0 space-y-1 rounded border border-white/10 p-2">
          <p className="text-xs text-white/60">{mode === "session" ? t("Working folder") : `${t("Project folder")} ${index + 1}`}</p>
          <p className="break-all text-xs" aria-label={mode === "session" ? t("Working folder") : `${t("Project folder")} ${index + 1}`}>{folder}</p>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <button type="button" disabled={locked} onClick={() => setPicker(index)} className="min-h-9">{t("Change folder")}</button>
            {folders.length > 1 ? <>
            <button type="button" disabled={locked || index === 0} onClick={() => setFolders(value => [value[index], ...value.filter((_, i) => i !== index)])} className="min-h-9">{t(index === 0 ? "Primary folder" : "Make primary")}</button>
            <button type="button" disabled={locked} onClick={() => setFolders(value => value.filter((_, i) => i !== index))} className="min-h-9">{t("Remove folder")}</button>
            </> : null}
          </div>
        </div>)}
        {needsWorkingFolder ? <p className="text-xs text-white/60">{t("Choose a working folder for this agent. No project is created.")}</p> : null}
        {mode !== "session" ? <button type="button" disabled={locked} className="min-h-10 text-xs" onClick={() => setPicker(folders.length)}>{t(folders.length ? "+ Add folder" : "Choose folder")}</button> : null}
        {folders.length > 1 ? <p className="text-xs text-white/50">{t("The primary folder is the default for new chats. Existing chats keep their working folder.")}</p> : null}
        {affected.length ? <div className="space-y-2 rounded border border-amber-200/30 p-2">
          <p className="text-xs text-amber-100">{t("Choose a new working folder for chats using a removed folder. Stop affected tasks and terminals first.")}</p>
          {affected.map(chat => <label className="block break-words text-xs" key={chat.id}>{chat.name}<select aria-label={`${t("Working folder")}: ${chat.name}`} className={field} required disabled={locked} value={workspaces[chat.id] || ""} onChange={e => setWorkspaces(value => ({ ...value, [chat.id]: e.target.value }))}>
            <option value="">{t("Choose a working folder")}</option>
            {[...new Set(folders.filter(Boolean))].map(folder => <option key={folder} value={folder}>{folder}</option>)}
          </select></label>)}
        </div> : null}
      </> : null}
      {mode === "session" && (providers.length > 0 || unavailable) ? <label className="block text-xs">{t("Agent runtime")}<select className={field} value={runtimeProvider} disabled={locked} onChange={e => { setTemplateId(undefined); setTemplateBusy(false); setRuntimeProvider(e.target.value); }}>
        {unavailable && <option value={runtimeProvider} disabled>{t("Backend unavailable")}</option>}
        {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
      </select></label> : null}
      {mode === "session" && templatesAvailable ? <RecruitmentTemplates key={`${runtimeProvider}:${projectId}:${folders[0] || ""}`} client={client} projectId={projectId || null} workspace={projectId ? undefined : folders[0]} selected={templateId} onSelect={setTemplateId} disabled={busy} onBusy={setTemplateBusy} /> : null}
      <div className="flex gap-2"><button type={needsWorkingFolder ? "button" : "submit"} onClick={needsWorkingFolder ? () => setPicker(0) : undefined} disabled={disabled || unavailable || locked || (mode !== "session" && !folders.length)} className="min-h-10 rounded bg-emerald-700 px-3 text-xs disabled:opacity-40">{busy ? t("Saving…") : needsWorkingFolder ? t("Choose a working folder") : t(mode === "project" ? "Create project" : mode === "edit" ? "Save project" : "Recruit and create session")}</button><button type="button" disabled={busy || templateBusy} onClick={() => { setMode(null); setPicker(null); }} className="min-h-10 px-2 text-xs">{t("Cancel")}</button></div>
      </>}
    </form> : null}
    {error ? <p role="alert" className="mt-2 break-words text-xs text-amber-100">{t(error)} {t("After a connection loss or timeout, check the result before retrying.")}</p> : null}
    {notice ? <p role="status" className="mt-2 text-xs text-emerald-100">{t(notice)}</p> : null}
  </div>;
}
