"use client";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { ArrowUp, BookOpen, CalendarClock, ExternalLink, File, Files, Folder, Globe, Image, ListChecks, NotebookPen, RefreshCw, Terminal, Wrench, X } from "lucide-react";
import type { TerminalCommandRequest } from "./SessionTerminal";
import type { SessionAsset, SessionClient } from "./SessionControls";
import { SaveToLibrary } from "./SaveToLibrary";
import { SessionNotes } from "./SessionNotes";
import { SessionAgentState } from "./SessionAgentState";
import type { InterfaceAgent } from "@/lib/office/agent-interface";
import { SessionSchedules } from "./SessionSchedules";
import { SessionAssetPreview } from "./SessionMarkdown";
import { useUiText } from "@/lib/i18n/ui-language";

const SessionTerminal = dynamic(() => import("./SessionTerminal").then(module => module.SessionTerminal), { ssr: false });
type Listing = { root?: string; roots?: string[]; path: string; entries: { name: string; directory: boolean }[]; truncated: boolean };
type FileRead = { path: string; content?: string; asset?: SessionAsset };
export type WorkspaceTab = "files" | "preview" | "terminal" | "browser" | "schedules" | "progress" | "library" | "toolbox" | "notes" | "agent-state";

export function workspaceViews(terminalAvailable = true, hasTaskProgress = false, nativeViews = true) {
  return ([["files", Files, "Files"], ["notes", NotebookPen, "Notes"], ["agent-state", ListChecks, "Agent State"], ["preview", Image, "Preview"], ["terminal", Terminal, "Terminal"], ["browser", Globe, "Browser"], ["schedules", CalendarClock, "Schedule Task"], ["toolbox", Wrench, "Toolbox"], ["library", BookOpen, "Library"], ["progress", ListChecks, "Task progress"]] as const).filter(([key]) => (nativeViews || !["files", "terminal", "browser", "schedules"].includes(key)) && (terminalAvailable || key !== "terminal") && (hasTaskProgress || key !== "progress"));
}
export type WorkspaceViewRequest = { tab: WorkspaceTab; sequence: number };

export function SessionWorkspace({ client, threadId, active = true, asset, assets, onSelectAsset, onClose, onRefreshSession, onAgentStateSaved, stateRequest = 0, terminalAvailable = true, nativeViews = true, taskProgress, toolbox, library, libraryRequest = 0, progressRequest = 0, viewRequest, noteAgents, gateway = "", connected = true, commandRequest }: {
  commandRequest?: TerminalCommandRequest | null;
  client: SessionClient; threadId: string; asset: SessionAsset | null; assets: SessionAsset[];
  viewRequest?: WorkspaceViewRequest | null;
  active?: boolean; noteAgents?: readonly InterfaceAgent[]; gateway?: string; connected?: boolean; taskProgress?: ReactNode; toolbox?: ReactNode; library?: ReactNode; libraryRequest?: number; progressRequest?: number;
  onSelectAsset: (asset: SessionAsset | null) => void; onClose: () => void; onRefreshSession?: () => void; onAgentStateSaved?: () => void; stateRequest?: number; terminalAvailable?: boolean; nativeViews?: boolean;

}) {
  const t = useUiText();
  const workspaceId = useId();
  const hasTaskProgress = !!taskProgress;
  const [selection, setSelection] = useState({ tab: (viewRequest?.tab || (stateRequest ? "agent-state" : libraryRequest ? "library" : asset ? "preview" : hasTaskProgress && progressRequest ? "progress" : "files")) as WorkspaceTab, progressRequest, hasTaskProgress, libraryRequest, selectedAsset: asset, stateRequest, viewRequest });
  if (selection.viewRequest !== viewRequest || selection.stateRequest !== stateRequest || selection.progressRequest !== progressRequest || selection.hasTaskProgress !== hasTaskProgress || selection.libraryRequest !== libraryRequest || selection.selectedAsset !== asset) {
    setSelection(previous => ({ progressRequest, hasTaskProgress, libraryRequest, selectedAsset: asset, stateRequest, viewRequest, tab: viewRequest && viewRequest !== previous.viewRequest ? viewRequest.tab : stateRequest !== previous.stateRequest ? "agent-state" : libraryRequest !== previous.libraryRequest ? "library" : asset && asset !== previous.selectedAsset ? "preview" : !hasTaskProgress && previous.tab === "progress" ? "files" : hasTaskProgress && progressRequest !== previous.progressRequest ? "progress" : previous.tab }));
  }
  const tab = workspaceViews(terminalAvailable, hasTaskProgress, nativeViews).some(([key]) => key === selection.tab) ? selection.tab : "notes";
  const [stateOpened, setStateOpened] = useState(false);
  if (tab === "agent-state" && !stateOpened) setStateOpened(true);
  const [notesOpened, setNotesOpened] = useState(false);
  if (tab === "notes" && !notesOpened) setNotesOpened(true);
  const setTab = (tab: WorkspaceTab) => setSelection(previous => ({ ...previous, tab }));
  const [listing, setListing] = useState<Listing | null>(null);
  const [file, setFile] = useState<FileRead | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const [root, setRoot] = useState<string | undefined>();
  const list = useCallback(async (path = "", selectedRoot: string | null | undefined = root) => {
    const id = ++request.current; setBusy(true); setError("");
    try { const result = await client.call("session.workspace.list", { threadId, path, ...(selectedRoot ? { root: selectedRoot } : {}) }) as Listing; if (id === request.current) { setListing(result); setRoot(result.root); } }
    catch (cause) { if (id === request.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (id === request.current) setBusy(false); }
  }, [client, threadId, root]);
  useEffect(() => { if (tab === "files" && !listing) void list(); }, [tab, listing, list]);
  useEffect(() => client.onEvent?.(event => {
    if (nativeViews && event.event === "project.updated") { setFile(null); onSelectAsset(null); void list("", null); }
  }), [client, list, nativeViews, onSelectAsset]);
  const read = async (path: string) => {
    const id = ++request.current; setBusy(true); setError("");
    try {
      const result = await client.call("session.workspace.read", { threadId, path, ...(root ? { root } : {}) }) as FileRead;
      if (id !== request.current) return;
      setFile(result); onSelectAsset(result.asset || null); setTab("preview");
    } catch (cause) { if (id === request.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (id === request.current) setBusy(false); }
  };
  const tabs = workspaceViews(terminalAvailable, hasTaskProgress, nativeViews);
  return <aside className="session-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" aria-label={t("Session workspace")}>
    <div className="session-workspace-tabs" role="tablist" aria-label={t("Workspace views")} onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const current = tabs.findIndex(([key]) => key === tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      setError(""); setTab(tabs[next][0]); event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>
      {tabs.map(([key, Icon, label]) => <button key={key} type="button" role="tab" title={t(label)} tabIndex={tab === key ? 0 : -1} id={`${workspaceId}-tab-${key}`} aria-controls={`${workspaceId}-panel-${key}`} aria-selected={tab === key} onClick={() => { setError(""); setTab(key); }}><Icon size={15} aria-hidden="true" /><span>{t(label)}</span></button>)}
      {onRefreshSession ? <button type="button" aria-label={t("Refresh session")} title={t("Refresh session")} onClick={onRefreshSession}><RefreshCw size={16} /></button> : null}
      <button className="ml-auto" type="button" aria-label={t("Close workspace")} title={t("Back to chat")} onClick={onClose}><X size={16} /></button>
    </div>
    {error ? <p role="alert" className="px-4 py-3 text-xs text-amber-200">{t(error)}</p> : null}
    <div role="tabpanel" id={`${workspaceId}-panel-${tab}`} aria-labelledby={`${workspaceId}-tab-${tab}`} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {stateOpened ? <div className={tab === "agent-state" ? "flex min-h-0 flex-1 flex-col" : "hidden"}><SessionAgentState key={threadId} client={client} agentId={threadId} gateway={gateway} connected={connected} onSaved={onAgentStateSaved} /></div> : null}
      {notesOpened ? <div className={tab === "notes" ? "flex min-h-0 flex-1 flex-col" : "hidden"}><SessionNotes client={client} threadId={threadId} gateway={gateway} agents={noteAgents} connected={connected} /></div> : null}
      {tab === "notes" || tab === "agent-state" ? null : tab === "library" ? library || <p className="p-4 text-sm">{t("No department could be identified for this chat.")}</p> : tab === "toolbox" ? toolbox || <p className="p-4 text-sm">{t("Department tools are unavailable.")}</p> : tab === "progress" ? taskProgress : tab === "files" ? <>
        {listing?.roots && listing.roots.length > 1 ? <label className="px-3 pt-2 text-xs text-white/60">{t("Project folder")}<select aria-label={t("Project folder")} className="mt-1 min-h-10 w-full min-w-0 rounded bg-[#152b35] px-2 text-xs" value={root || ""} disabled={busy} onChange={e => { setFile(null); onSelectAsset(null); void list("", e.target.value); }}>
          {listing.roots.map(folder => <option key={folder} value={folder}>{folder}</option>)}
        </select></label> : null}
        <div className="session-workspace-toolbar">
          <button type="button" disabled={!listing?.path || busy} aria-label={t("Parent folder")} onClick={() => void list(listing?.path.split("/").slice(0, -1).join("/"))}><ArrowUp size={15} /></button>
          <span className="min-w-0 flex-1 truncate text-xs text-white/55" title={listing?.path}>{listing?.path || t("Project files")}</span>
          <button type="button" disabled={busy} aria-label={t("Refresh files")} onClick={() => void list(listing?.path)}><RefreshCw size={14} /></button>
        </div>
        <div className="session-workspace-files min-h-0 flex-1 overflow-auto p-2" aria-busy={busy}>
          {busy ? <p role="status" className="p-3 text-xs text-white/50">{t("Loading files…")}</p> : listing?.entries.map(entry => <button key={entry.name} type="button" onClick={() => {
            const path = [listing.path, entry.name].filter(Boolean).join("/");
            if (entry.directory) void list(path); else void read(path);
          }}>{entry.directory ? <Folder size={15} className="text-[#c9b58e]" /> : <File size={15} className="text-white/45" />}<span className="truncate">{entry.name}</span></button>)}
          {!busy && listing?.entries.length === 0 ? <p className="p-3 text-xs text-white/50">{t("This folder is empty.")}</p> : null}
          {listing?.truncated ? <p className="p-3 text-xs text-white/45">{t("Showing the first 300 entries.")}</p> : null}
        </div>
      </> : tab === "schedules" ? <SessionSchedules key={threadId} client={client} threadId={threadId} active={active} /> : tab === "terminal" ? <SessionTerminal commandRequest={commandRequest} active={active} client={client} threadId={threadId} /> : tab === "browser" ? <div className="flex flex-1 flex-col items-start justify-center gap-4 p-6">
        <Globe size={28} className="text-[#c9b58e]" />
        <h3 className="text-sm font-medium">{t("Use the original Codex browser")}</h3>
        <p className="text-sm leading-6 text-white/55">{t("Open this chat in Codex, then use its browser tabs. Your existing pages and sign-ins stay there.")}</p>
        <a className="session-workspace-link" href={`codex://threads/${encodeURIComponent(threadId)}`}><ExternalLink size={15} />{t("Open in Codex")}</a>
      </div> : asset ? <SessionAssetPreview key={asset.url} asset={asset} embedded onClose={() => { onSelectAsset(null); setFile(null); setTab("files"); }} /> : file?.content !== undefined ? <>
        <div className="session-workspace-toolbar"><span className="min-w-0 flex-1 truncate text-xs text-white/55" title={file.path}>{file.path}</span><button type="button" disabled={busy} aria-label={t("Reload file")} onClick={() => void read(file.path)}><RefreshCw size={14} /></button></div>
        <SaveToLibrary name={file.path.split("/").pop() || "document.txt"} content={file.content} /><pre className="m-0 min-h-0 flex-1 overflow-auto p-4 text-xs leading-6 text-white/80"><code>{file.content}</code></pre>
      </> : <div className="min-h-0 flex-1 overflow-auto p-3">
        <p className="mb-3 text-xs text-white/50">{t("Select a chat attachment or a project file to preview.")}</p>
        <div className="session-workspace-files">{assets.map(item => <button key={item.url} type="button" onClick={() => onSelectAsset(item)}><File size={15} /><span className="truncate">{item.name}</span></button>)}</div>
      </div>}
    </div>
  </aside>;
}
