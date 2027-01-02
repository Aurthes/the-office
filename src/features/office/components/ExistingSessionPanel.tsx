"use client";
import { SessionSettings, type SettingsTarget } from "./SessionSettings";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { ArrowRightLeft, ArrowLeft, ChevronRight, CopyPlus, ExternalLink, LogOut, MoreHorizontal, SlidersHorizontal, PencilLine, UserRound } from "lucide-react";
import type { OrganizationView } from "@/lib/office/organization";
import type { CharacterMode } from "@/features/ring-ship/DuckCharacterPanel";
import type { AgentAvatarProfile } from "@/lib/avatars/profile";
import type { CompanyProject } from "@/features/retro-office/core/companyLayout";
import type { SessionVoiceController } from "./useSessionVoice";
import { SessionControls, type LiveSessionItem, type SessionClient } from "./SessionControls";
import { SessionPreviewContext } from "./SessionPreviewContext";
import { LibraryContext } from "./SaveToLibrary";
import { SessionLibrary, sessionLibraryTarget } from "./SessionLibrary";
import { SessionRefresh, type RefreshIntent } from "./SessionRefresh";
import { SessionToolbox } from "./SessionToolbox";
import { WorkspaceMenu } from "./WorkspaceMenu";
import type { TerminalCommandRequest } from "./SessionTerminal";
import { SessionWorkspace, type WorkspaceViewRequest } from "./SessionWorkspace";
import { SessionListDivider } from "./SessionListDivider";
import type { SessionAsset } from "./SessionControls";
import { SessionVoiceHistory } from "./SessionVoice";
import { SessionSubagents, SubagentMenu } from "./SessionSubagents";
import { SessionInbox } from "./SessionInbox";
import { SessionTranscript } from "./SessionTranscript";
import { useUiText } from "@/lib/i18n/ui-language";
import { OfficeCodexAccount } from "./OfficeCodexAccount";
import { SessionMessageLocation } from "./SessionMessageLocation";
import { AgentInterfaceActions, AgentInterfacePresetEditor } from "./AgentInterfaceActions";
import type { AgentInterfacePreset } from "@/lib/office/agent-interface";
import type { MessageSearchTarget } from "./MessageSearchResults";

export type SessionInspection = {
  id: string; name: string; workspace: string; project: string; projectId?: string | null;
  status: "running" | "idle" | "unknown";
  controlsAvailable?: boolean; settingsTarget?: SettingsTarget; runtimeLabel?: string; capabilities?: { claudeTools?: boolean; nativeConversationTools?: boolean; refresh?: boolean; queue?: boolean; subagents?: boolean }; model?: string | null; runtime?: string; terminalAvailable?: boolean;
};
function CharacterLoading() {
  const t = useUiText();
  return <p role="status" className="p-5 text-xs text-white/55">{t("Loading character…")}</p>;
}
const DuckCharacterPanel = dynamic(() => import("@/features/ring-ship/DuckCharacterPanel").then(module => module.DuckCharacterPanel), { ssr: false, loading: CharacterLoading });
type Message = LiveSessionItem;
type HistoryPage = { conversationVersion?: number; pageVersion?: number; nextPageVersion?: number | null; runtimeIndex?: number; runtimeProvider?: string; runtimeLabel?: string; readOnly?: boolean; historyEnd?: "start" | "unavailable"; historyEpoch?: string; threadId: string; messages: Message[]; nextCursor: string | null };
type RetiredSegment = { key: string; runtimeIndex: number; runtimeLabel?: string; version: number; messages: Message[] };
const retiredSegmentKey = (runtimeIndex: number, version: number) => `${runtimeIndex}:${version}`;
const compareRetiredSegments = (a: RetiredSegment, b: RetiredSegment) => a.runtimeIndex - b.runtimeIndex || a.version - b.version;
function formatTransitionEndpoint(label: string | undefined, version: number | undefined, showRuntime: boolean) {
  const versionText = version != null ? `v${version}` : "";
  if (!showRuntime || !label) return versionText;
  return versionText ? `${label} ${versionText}` : label;
}
type LoadMode = "latest" | "older" | "sync";
const BOTTOM_TOLERANCE = 1;
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
export const MAX_LIVE_MESSAGES = 300;
export const MAX_SYNC_PAGES = 5;
export const MAX_RETIRED_SEGMENTS = 2;
export const MAX_RETIRED_MESSAGES = 120;

export function trimLiveMessages(
  messages: Message[],
  activeTurnId: string | null,
  max = MAX_LIVE_MESSAGES,
): { messages: Message[]; trimmed: boolean } {
  if (messages.length <= max) return { messages, trimmed: false };
  const excess = messages.length - max;
  let dropped = 0;
  const kept: Message[] = [];
  for (const message of messages) {
    const protectedItem = Boolean(message.delivery || (activeTurnId && message.turnId === activeTurnId));
    if (dropped < excess && !protectedItem) {
      dropped++;
      continue;
    }
    kept.push(message);
  }
  return { messages: dropped > 0 ? kept : messages, trimmed: dropped > 0 };
}

export function trimRetiredSegments(
  segments: RetiredSegment[],
  maxSegments = MAX_RETIRED_SEGMENTS,
  maxMessages = MAX_RETIRED_MESSAGES,
): RetiredSegment[] {
  const totalMessages = segments.reduce((sum, segment) => sum + segment.messages.length, 0);
  if (segments.length <= maxSegments && totalMessages <= maxMessages) return segments;
  const recent = segments.slice(-maxSegments);
  let remaining = maxMessages;
  const kept: RetiredSegment[] = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    if (remaining <= 0) break;
    const segment = recent[i];
    const sliced = segment.messages.length > remaining ? segment.messages.slice(-remaining) : segment.messages;
    remaining -= sliced.length;
    if (sliced.length) kept.unshift(sliced === segment.messages ? segment : { ...segment, messages: sliced });
  }
  return kept;
}
const bottom = (node: HTMLDivElement) => Math.max(0, node.scrollHeight - node.clientHeight);
function mergeMessage(previous: Message, current: Message): Message {
  // Stream items arrive fully reconstructed. An absent receipt state on the
  // current item clears the prior pending state, while other history metadata
  // can be retained when the live projection omits it.
  return { ...previous, ...current, delivery: current.delivery, deliveryError: current.deliveryError };
}

function reconcileLocalSends(messages: Message[]) {
  // The server can echo an input before its native receipt arrives. That echo
  // replaces the browser copy without claiming that native delivery succeeded.
  const recorded = new Set(messages.filter(message => message.role === "user" &&
    !message.id.startsWith("local-send:") && message.clientId).map(message => message.clientId));
  return messages.filter(message => !message.id.startsWith("local-send:") || !recorded.has(message.clientId));
}

export function ExistingSessionPanel({ client, threadId, active = true, onReturnToEarth, returnDisabled, avatarProfile, agentStatus, agentModel, onSaveCharacter, agentName, onSessionRenamed, onOpenWorkspace, onOpenThread, onFork, forkDisabled, headerStart, headerEnd, projects = [], voice, organization, messageTarget, onCloseMessage, interfacePreset = "standard", onSaveInterfacePreset, onOpenTeaserBoard, taskProgress, externalSends, onExternalReceipt, noteAgents, gateway, connected }: {
  client: SessionClient;
  active?: boolean;
  focusMode?: boolean;
  onToggleFocus?: () => void;
  voice?: SessionVoiceController;
  headerStart?: ReactNode;
  headerEnd?: ReactNode;
  onOpenWorkspace?: () => void;
  onOpenThread?: (id: string) => void | Promise<void>;
  onFork?: (name?: string, lastTurnId?: string) => void;
  forkDisabled?: boolean;
  threadId: string;
  onReturnToEarth?: () => void;
  returnDisabled?: boolean;
  avatarProfile?: AgentAvatarProfile | null;
  agentStatus?: string;
  agentModel?: string | null;
  agentName?: string;
  onSessionRenamed?: (name: string) => void;
  onSaveCharacter?: (profile: AgentAvatarProfile) => Promise<void>;
  projects?: CompanyProject[];
  organization?: OrganizationView;
  messageTarget?: MessageSearchTarget | null;
  onCloseMessage?: () => void;
  interfacePreset?: AgentInterfacePreset;
  onSaveInterfacePreset?: (preset: AgentInterfacePreset) => Promise<void>;
  onOpenTeaserBoard?: () => void;
  taskProgress?: ReactNode;
  noteAgents?: readonly import("@/lib/office/agent-interface").InterfaceAgent[];
  gateway?: string;
  connected?: boolean;
  externalSends?: readonly LiveSessionItem[];
  onExternalReceipt?: (threadId: string, clientId: string) => void;
}) {
  const t = useUiText();

  const [refreshOpen, setRefreshOpen] = useState(false);
  const [nextTopic, setNextTopic] = useState<{ ownerId: string; intent: RefreshIntent } | null>(null);
  const nextIntent = nextTopic?.ownerId === threadId ? nextTopic.intent : undefined;
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceViewRequest | null>(null);
  const [commandRequest, setCommandRequest] = useState<TerminalCommandRequest | null>(null);
  const pendingCommand = useRef<TerminalCommandRequest | null>(null);
  const [libraryInFlight] = useState(() => new Map<string, Promise<string | null>>());
  const [librarySaved] = useState(() => new Set<string>());
  const [libraryRequest, setLibraryRequest] = useState(0);
  const [progressRequest, setProgressRequest] = useState(0);
  const openTaskProgress = taskProgress ? () => { setPreviewAsset(null); setProgressRequest(value => value + 1); setWorkspaceOpen(true); onOpenWorkspace?.(); } : undefined;
  const [previewAsset, setPreviewAsset] = useState<SessionAsset | null>(null);
  const openPreview = useCallback((asset: SessionAsset) => { setPreviewAsset(asset); setWorkspaceOpen(true); onOpenWorkspace?.(); }, [onOpenWorkspace]);
  const [characterMode, setCharacterMode] = useState<CharacterMode | "chat">("chat");
  const characterOpen = characterMode !== "chat";
  const [data, setData] = useState<SessionInspection | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inboxBlocksSwitch, setInboxBlocksSwitch] = useState(false);
  const [inboxOwned, setInboxOwned] = useState<{ threadId: string; ids: ReadonlySet<string> }>({ threadId, ids: EMPTY_ID_SET });
  const messagesRef = useRef(messages);
  const owner = useRef(threadId);
  useLayoutEffect(() => { owner.current = threadId; }, [threadId]);
  useLayoutEffect(() => { messagesRef.current = messages; }, [messages]);
  const onInboxOwnedIds = useCallback((id: string, ids: string[]) => {
    if (owner.current !== id) return;
    setInboxOwned(previous => {
      if (previous.threadId === id && previous.ids.size === ids.length && ids.every(value => previous.ids.has(value))) return previous;
      return { threadId: id, ids: ids.length ? new Set(ids) : EMPTY_ID_SET };
    });
  }, []);
  const activeInboxIds = inboxOwned.threadId === threadId ? inboxOwned.ids : EMPTY_ID_SET;
  const transcriptMessages = activeInboxIds.size
    ? messages.filter(message => !message.id.startsWith("local-send:") || !message.clientId || !activeInboxIds.has(message.clientId))
    : messages;
  const nativeClientIds = messages.filter(message => !message.id.startsWith("local-send:") && !message.delivery && message.clientId).map(message => message.clientId!);
  const [workActivity, setWorkActivity] = useState<import("./SessionControls").WorkActivity | null>(null);
  const [recoveryStatus, setRecoveryStatus] = useState<string | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const activeTurnIdRef = useRef<string | null>(null);
  activeTurnIdRef.current = activeTurnId;
  const activeRef = useRef(active);
  activeRef.current = active;
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [headTrimmed, setHeadTrimmed] = useState(false);
  const headTrimmedRef = useRef(false);
  const [retired, setRetired] = useState<RetiredSegment[]>([]);
  const [historyEnd, setHistoryEnd] = useState<"start" | "unavailable" | undefined>();
  const conversationVersion = useRef<number | undefined>(undefined);
  const currentRuntimeIndex = useRef<number>(0);
  const currentRuntimeLabel = useRef<string | undefined>(undefined);
  const [visibleVersion, setVisibleVersion] = useState<number | undefined>();
  const [visibleRuntimeLabel, setVisibleRuntimeLabel] = useState<string | undefined>();
  const pendingReset = useRef<{ runtimeIndex: number; runtimeLabel?: string; version?: number; messages: Message[]; following: boolean } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showLatest, setShowLatest] = useState(false);
  const [error, setError] = useState("");
  const [metadataError, setMetadataError] = useState("");
  const settingsTarget = data?.settingsTarget;
  useLayoutEffect(() => {
    pendingCommand.current = null;
  }, [client, threadId, active, connected, messageTarget, visibleVersion, data?.controlsAvailable, data?.terminalAvailable]);
  const runShell = useCallback((command: string) => {
    if (!active || !connected || messageTarget || data?.id !== threadId || !data.terminalAvailable) {
      setError(t("Terminal unavailable")); return;
    }
    if (pendingCommand.current) return;
    const request: TerminalCommandRequest = { threadId, command,
      isPending: () => pendingCommand.current === request,
      claim: () => {
        if (pendingCommand.current !== request) return false;
        pendingCommand.current = null; setCommandRequest(null); return true;
      },
      cancel: () => { if (pendingCommand.current === request) { pendingCommand.current = null; setCommandRequest(null); } },
    };
    pendingCommand.current = request; setCommandRequest(request);
    setWorkspaceView(previous => ({ tab: "terminal", sequence: (previous?.sequence || 0) + 1 }));
    setWorkspaceOpen(true); onOpenWorkspace?.();
  }, [active, connected, messageTarget, data, threadId, t, onOpenWorkspace]);
  const scroll = useRef<HTMLDivElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const touchY = useRef(0);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const load = useRef<((mode: LoadMode) => Promise<void>) | null>(null);
  const readMetadataRef = useRef<(() => Promise<void>) | null>(null);
  const dirtyMetadataRef = useRef(false);
  const dirtySyncRef = useRef(false);
  const dirtyEpochRef = useRef<string | null>(null);
  const historyEpoch = useRef<string | undefined>(undefined);
  const resetHistory = useRef<((epoch: string) => void) | null>(null);
  const onHistoryReset = useCallback((epoch: string) => { resetHistory.current?.(epoch); }, []);
  const onHistorySync = useCallback(() => { void load.current?.("sync"); }, []);
  const failedMode = useRef<LoadMode>("latest");
  const liveItems = useRef(new Map<string, LiveSessionItem>());
  const onSendState = useCallback((id: string, item: LiveSessionItem) => {
    if (owner.current !== id || (item.historyEpoch && historyEpoch.current && item.historyEpoch !== historyEpoch.current)) return;
    setMessages(previous => {
      if (previous.some(message => message.role === "user" && !message.id.startsWith("local-send:") && message.clientId === item.clientId)) return previous;
      const index = previous.findIndex(message => message.id === item.id);
      if (index < 0) return [...previous, item];
      return previous.map((message, i) => i === index ? item : message);
    });
  }, []);
  useEffect(() => {
    for (const message of messages) if (message.role === "user" && !message.delivery && message.clientId) onExternalReceipt?.(threadId, message.clientId);
  }, [messages, onExternalReceipt, threadId]);
  const onLiveItems = useCallback((items: LiveSessionItem[]) => {
    for (const item of items) liveItems.current.set(item.id, item);
    while (liveItems.current.size > 128) liveItems.current.delete(liveItems.current.keys().next().value!);
    if (pendingReset.current) return;
    let didTrim = false;
    setMessages(previous => {
      const next = [...previous];
      for (const item of items) {
        const index = next.findIndex(message => message.id === item.id);
        if (index < 0) next.push(item); else next[index] = mergeMessage(next[index], item);
      }
      const reconciled = items.some(item => item.role === "user" && item.clientId) ? reconcileLocalSends(next) : next;
      if (!follow.current) return reconciled;
      const bounded = trimLiveMessages(reconciled, activeTurnIdRef.current);
      if (bounded.trimmed) didTrim = true;
      return bounded.messages;
    });
    if (didTrim && !headTrimmedRef.current) {
      headTrimmedRef.current = true;
      setHeadTrimmed(true);
    }
  }, []);

  const syncScroll = useCallback(() => {
    const node = scroll.current;
    if (!active || messageTarget || !node?.clientHeight || !loaded) return;
    if (follow.current) node.scrollTop = bottom(node);
    else if (anchor.current) {
      node.scrollTop = anchor.current.top + node.scrollHeight - anchor.current.height;
    }
    anchor.current = null;
    lastTop.current = node.scrollTop;
    setShowLatest(!follow.current && bottom(node) - node.scrollTop > BOTTOM_TOLERANCE);
  }, [active, loaded, messageTarget]);

  useLayoutEffect(() => {
    syncScroll();
  }, [syncScroll, messages, inboxOwned, retired, workspaceOpen, characterOpen]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncScroll);
    observer.observe(node);
    if (transcriptContent.current) observer.observe(transcriptContent.current);
    return () => observer.disconnect();
  }, [syncScroll]);

  useEffect(() => {
    let stopped = false, busy = false, metadataBusy = false, reloadMetadata = false, reloadLatest = false;
    let cursor: string | null = null, readVersion = 0, connectionVersion = 0;
    const acceptEpoch = (epoch: string | undefined) => {
      if (!epoch || historyEpoch.current === epoch) return false;
      const changed = historyEpoch.current !== undefined;
      historyEpoch.current = epoch;
      if (!changed) return false;
      // A destructive native reset is different from a bounded catch-up page.
      // Cancel every old read/cursor, including reads owned by hidden panels.
      readVersion++; busy = false; reloadLatest = false; cursor = null;
      pendingReset.current = { runtimeIndex: currentRuntimeIndex.current, runtimeLabel: currentRuntimeLabel.current, version: conversationVersion.current, messages: messagesRef.current, following: follow.current };
      liveItems.current.clear();
      headTrimmedRef.current = false; setHeadTrimmed(false);
      setOlderCursor(null); setActiveTurnId(null); setRecoveryStatus(null);
      anchor.current = null;
      void readPage("latest");
      return true;
    };
    resetHistory.current = epoch => { acceptEpoch(epoch); };
    historyEpoch.current = undefined; conversationVersion.current = undefined; pendingReset.current = null;
    currentRuntimeIndex.current = 0; currentRuntimeLabel.current = undefined;
    headTrimmedRef.current = false; setHeadTrimmed(false);
    dirtyMetadataRef.current = false; dirtySyncRef.current = false; dirtyEpochRef.current = null;
    setRetired([]); setHistoryEnd(undefined); setVisibleVersion(undefined); setVisibleRuntimeLabel(undefined);
    setShowLatest(false);
    setData(null); setMessages([]); setOlderCursor(null); setLoaded(false); setError(""); setMetadataError("");
    follow.current = true; anchor.current = null; lastTop.current = 0;
    liveItems.current.clear();
    setActiveTurnId(null); setRecoveryStatus(null);
    const readMetadata = async () => {
      if (stopped) return;
      if (metadataBusy) { reloadMetadata = true; return; }
      metadataBusy = true;
      const epochAtRead = historyEpoch.current, connectionAtRead = connectionVersion;
      try {
        const result = await client.call("session.inspect", { threadId, includeHistory: false }) as SessionInspection;
        if (!stopped && connectionAtRead === connectionVersion) { if (epochAtRead === historyEpoch.current) acceptEpoch((result as SessionInspection & { historyEpoch?: string }).historyEpoch); setData(result); setMetadataError(""); }
      } catch (cause) {
        if (!stopped && connectionAtRead === connectionVersion) setMetadataError(cause instanceof Error ? cause.message : "Could not read session information");
      } finally {
        metadataBusy = false;
        if (reloadMetadata && !stopped) { reloadMetadata = false; void readMetadata(); }
      }
    };
    const readPage = async (mode: LoadMode) => {
      if (mode === "older" && headTrimmedRef.current) {
        headTrimmedRef.current = false;
        setHeadTrimmed(false);
        cursor = null;
        return readPage("latest");
      }
      if (stopped || (mode === "older" && !cursor)) return;
      if (busy) { if (mode !== "older") reloadLatest = true; return; }
      const readId = ++readVersion, connectionAtRead = connectionVersion;
      busy = true; if (mode !== "sync") setLoading(true); failedMode.current = mode;
      if (mode === "older") follow.current = false;
      // Keep changes received during the read, including updates to existing IDs.
      const liveBeforeRead = new Map(liveItems.current);
      const previousIds = new Set(messagesRef.current.filter(message => !message.delivery).map(message => message.id));
      const before = mode === "older" && scroll.current ? { height: scroll.current.scrollHeight, top: scroll.current.scrollTop } : null;
      try {
        const result = await client.call("session.history", { threadId, continuous: true, ...(mode === "older" ? { cursor, historyEpoch: historyEpoch.current } : {}) }) as HistoryPage;
        if (stopped || readId !== readVersion || connectionAtRead !== connectionVersion) return;
        if (acceptEpoch(result.historyEpoch)) return;
        if (result.threadId !== threadId) throw new Error("Session history mismatch. Please retry.");
        // Catch up to a retained timeline, paging only across the missed gap.
        // Stream bootstrap items are a cache, so use canonical history order.
        let syncPages = 1;
        let syncExceeded = false;
        while (mode === "sync" && previousIds.size && result.nextCursor && (result.nextPageVersion === undefined || result.nextPageVersion === result.conversationVersion) && !result.messages.some(message => previousIds.has(message.id))) {
          if (syncPages >= MAX_SYNC_PAGES) { syncExceeded = true; break; }
          syncPages++;
          const older = await client.call("session.history", { threadId, continuous: true, cursor: result.nextCursor, historyEpoch: historyEpoch.current }) as HistoryPage;
          if (stopped || readId !== readVersion || connectionAtRead !== connectionVersion) return;
          if (acceptEpoch(older.historyEpoch)) return;
          if (older.threadId !== threadId) throw new Error("Session history mismatch. Please retry.");
          result.messages = [...older.messages, ...result.messages]; result.nextCursor = older.nextCursor; result.nextPageVersion = older.nextPageVersion; result.historyEnd = older.historyEnd;
        }
        const reset = pendingReset.current;
        const nextRuntimeIndex = result.runtimeIndex ?? currentRuntimeIndex.current;
        const runtimeAdvanced = Boolean(reset && result.runtimeIndex !== undefined && result.runtimeIndex > reset.runtimeIndex);
        const versionAdvanced = Boolean(reset && reset.version !== undefined && result.conversationVersion !== undefined && result.conversationVersion > reset.version);
        const refreshed = Boolean(reset && (runtimeAdvanced || (nextRuntimeIndex === reset.runtimeIndex && versionAdvanced)));
        if (reset) {
          pendingReset.current = null;
          if (refreshed && reset.version !== undefined) setRetired(previous => {
            const key = retiredSegmentKey(reset.runtimeIndex, reset.version!);
            const kept = previous.filter(segment => segment.key !== key);
            const sorted = [...kept, { key, runtimeIndex: reset.runtimeIndex, runtimeLabel: reset.runtimeLabel, version: reset.version!, messages: reset.messages.filter(message => !message.delivery).map(message => ({ ...message, conversationVersion: reset.version, readOnly: true })) }].sort(compareRetiredSegments);
            return reset.following ? trimRetiredSegments(sorted) : sorted;
          });
          else if (!refreshed) setRetired([]); // Same-version native rewind is still destructive.
        }
        if (!result.readOnly) {
          if (result.runtimeIndex !== undefined) currentRuntimeIndex.current = result.runtimeIndex;
          if (result.runtimeLabel !== undefined) {
            currentRuntimeLabel.current = result.runtimeLabel;
            setVisibleRuntimeLabel(result.runtimeLabel);
          }
        }
        conversationVersion.current = result.conversationVersion ?? conversationVersion.current;
        setVisibleVersion(result.conversationVersion);
        if (mode !== "sync") anchor.current = before;
        if (mode === "latest") follow.current = refreshed ? reset!.following : true;
        if (result.readOnly) {
          if (result.pageVersion && result.messages.length > 0) {
            const segRuntimeIndex = result.runtimeIndex ?? currentRuntimeIndex.current;
            const segVersion = result.pageVersion;
            const key = retiredSegmentKey(segRuntimeIndex, segVersion);
            setRetired(previous => {
              const segment = previous.find(entry => entry.key === key), seen = new Set(segment?.messages.map(message => message.id));
              const messages = [...result.messages.filter(message => !seen.has(message.id)), ...(segment?.messages || [])];
              return [...previous.filter(entry => entry.key !== key), { key, runtimeIndex: segRuntimeIndex, runtimeLabel: result.runtimeLabel ?? segment?.runtimeLabel, version: segVersion, messages }].sort(compareRetiredSegments);
            });
          }
          cursor = result.nextCursor; setOlderCursor(cursor); setHistoryEnd(result.historyEnd); setLoaded(true); setError("");
          return;
        }
        const syncedIds = new Set(result.messages.map(message => message.id));
        const overlap = mode === "sync" && !syncExceeded && result.nextCursor !== null && messagesRef.current.some(message => syncedIds.has(message.id));
        let didTrim = false;
        const resetTrim = mode === "latest" || syncExceeded;
        setMessages(previous => {
          if (mode !== "older") {
            const ids = new Set(result.messages.map(message => message.id));
            const page = result.messages.map(message => {
              const live = liveItems.current.get(message.id);
              return live && (live.status === "completed" || live.content.length > message.content.length) ? mergeMessage(message, live) : message;
            });
            // A bounded history read can lag behind received live messages.
            // Sync adds canonical entries; absence from that page is not deletion.
            // Keep unmatched messages beside their next known timeline anchor.
            const before = new Map<string, Message[]>();
            let unmatched: Message[] = [];
            if (mode === "sync" && !syncExceeded) for (const message of previous) {
              if (ids.has(message.id)) { before.set(message.id, unmatched); unmatched = []; }
              else unmatched.push(message);
            }
            const merged = [...page.flatMap(message => [...(before.get(message.id) || []), message]), ...unmatched];
            for (const item of merged) ids.add(item.id);
            const keptLocal = mode === "sync" && !syncExceeded ? [] : previous.filter(message => message.delivery && !ids.has(message.id));
            const combined = reconcileLocalSends([...merged, ...keptLocal, ...[...liveItems.current.values()].filter(item => !ids.has(item.id) && liveBeforeRead.get(item.id) !== item)]);
            if (resetTrim) return combined;
            if (!follow.current) return combined;
            const bounded = trimLiveMessages(combined, activeTurnIdRef.current);
            if (bounded.trimmed) didTrim = true;
            return bounded.messages;
          }
          const existing = new Set(previous.map(message => message.id));
          return reconcileLocalSends([...result.messages.filter(message => !existing.has(message.id)), ...previous]);
        });
        if (resetTrim && headTrimmedRef.current) {
          headTrimmedRef.current = false;
          setHeadTrimmed(false);
        } else if (didTrim && !headTrimmedRef.current) {
          headTrimmedRef.current = true;
          setHeadTrimmed(true);
        }
        if (!overlap) { cursor = result.nextCursor; setHistoryEnd(result.historyEnd); }
        setOlderCursor(cursor); setLoaded(true); setError("");
      } catch (cause) {
        if (!stopped && readId === readVersion && connectionAtRead === connectionVersion) {
          if (mode === "older" && (cause as { code?: string })?.code === "SESSION_VERSION_CHANGED") reloadLatest = true;
          else setError(cause instanceof Error ? cause.message : "Could not load this page");
        }
      } finally {
        if (!stopped && readId === readVersion) {
          busy = false;
          setLoading(false);
          if (reloadLatest) { reloadLatest = false; void readPage("sync"); }
        }
      }
    };
    load.current = readPage;
    readMetadataRef.current = readMetadata;
    void readMetadata(); void readPage("latest");
    const unsubscribeRoster = client.onEvent?.(event => {
      if (event.event === "roster.updated" || event.event === "office.runtime.changed") {
        if (activeRef.current) void readMetadata();
        else dirtyMetadataRef.current = true;
      }
      if (event.event === "session.historyReset") {
        const reset = event.payload as { threadId: string; historyEpoch: string };
        if (reset?.threadId === threadId) {
          if (activeRef.current) acceptEpoch(reset.historyEpoch);
          else dirtyEpochRef.current = reset.historyEpoch;
        }
      }
    });
    let connected = true;
    const unsubscribeStatus = client.onStatus?.(status => {
      if (status === "connected" && !connected) {
        connectionVersion++;
        if (activeRef.current) { void readMetadata(); void readPage("sync"); }
        else { dirtyMetadataRef.current = true; dirtySyncRef.current = true; }
      }
      connected = status === "connected";
    });
    return () => { stopped = true; readVersion++; load.current = null; readMetadataRef.current = null; resetHistory.current = null; unsubscribeStatus?.(); unsubscribeRoster?.(); };
  }, [client, threadId]);

  useEffect(() => {
    if (!active) return;
    const pendingEpoch = dirtyEpochRef.current;
    dirtyEpochRef.current = null;
    if (pendingEpoch) {
      dirtySyncRef.current = false;
      resetHistory.current?.(pendingEpoch);
    }
    if (dirtyMetadataRef.current) {
      dirtyMetadataRef.current = false;
      void readMetadataRef.current?.();
    }
    if (dirtySyncRef.current) {
      dirtySyncRef.current = false;
      void load.current?.("sync");
    }
  }, [active]);

  // Initialize the timeline before adding retained external sends, including
  // when their target chat opens after the whiteboard RPC has already finished.
  useEffect(() => {
    if (!externalSends?.length) return;
    for (const item of externalSends) onSendState(threadId, item);
    if (externalSends.some(item => item.delivery === "accepted" || item.delivery === "unknown")) onHistorySync();
  }, [client, externalSends, onHistorySync, onSendState, threadId]);

  const runtimeLabel = data?.runtimeLabel ?? (data?.runtime === "office" ? "Codex" : undefined);
  const nativeTools = data?.capabilities?.nativeConversationTools !== false;
  const canRefresh = data?.capabilities?.refresh === true || nativeTools;
  const subagentDiscovery = data?.id === threadId && (data.capabilities?.subagents ?? nativeTools);
  const sessionName = agentName || data?.name || "";
  const rename = async (name: string) => {
    const result = await client.call("session.rename", { threadId, name, requestId: crypto.randomUUID() }) as { threadId: string; name: string };
    if (result.threadId !== threadId || result.name !== name) throw new Error(t("Session rename was not confirmed. Please retry."));
    setData(previous => previous?.id === threadId ? { ...previous, name: result.name } : previous);
    onSessionRenamed?.(result.name);
  };
  const reassign = async (projectId: string) => {
    const result = await client.call("session.reassign", { threadId, projectId, requestId: crypto.randomUUID() }) as { threadId: string; projectId: string; project: string };
    if (result.threadId !== threadId || result.projectId !== projectId) throw new Error(t("Reassignment was not confirmed. Check the current project before retrying."));
    setData(previous => previous?.id === threadId ? { ...previous, projectId, project: result.project } : previous);
  };
  const openCharacter = (event: React.MouseEvent, mode: CharacterMode) => {
    event.currentTarget.closest("details")?.removeAttribute("open");
    setCharacterMode(mode);
  };
  return <SessionSubagents key={threadId} client={client} threadId={threadId} enabled={active && subagentDiscovery}><LibraryContext.Provider value={{ target: sessionLibraryTarget(threadId, organization, gateway), scope: `${gateway}:${threadId}`, saved: librarySaved, inFlight: libraryInFlight, open: () => { setLibraryRequest(n=>n+1); setWorkspaceOpen(true); onOpenWorkspace?.(); } }}><SessionPreviewContext.Provider value={openPreview}><section className="session-panel relative flex min-h-0 min-w-0 flex-1 flex-col text-white" aria-label={data?.runtimeLabel ? `${data.runtimeLabel} session` : t("Codex session")}>
    {messageTarget ? <SessionMessageLocation client={client} target={messageTarget} onClose={onCloseMessage ?? (() => {})} headerStart={headerStart} /> : null}
    <div inert={Boolean(messageTarget) || refreshOpen} aria-hidden={Boolean(messageTarget) || refreshOpen} className="flex min-h-0 flex-1 flex-col">
    <header className="session-panel-header flex shrink-0 items-center gap-2 border-b border-white/10 px-3 py-2">
      {headerStart}
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold" title={sessionName}>{data?.id === threadId ? sessionName : t("Loading session information…")}</h2>
        {data?.id === threadId ? <p className="mt-1 truncate text-xs text-white/45">{data.project}{data.runtimeLabel ? ` · ${data.runtimeLabel}` : ""}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <AgentInterfaceActions preset={interfacePreset} onOpenBoard={onOpenTeaserBoard} placement="inline" />
        {characterOpen ? <button type="button" onClick={() => setCharacterMode("chat")} className="session-action-back"><ArrowLeft size={14} />{t("Back to chat")}</button> : null}
        {!characterOpen ? <WorkspaceMenu key={threadId} disabled={!data?.controlsAvailable && !data?.terminalAvailable} terminalAvailable={data?.terminalAvailable ?? false} nativeViews={nativeTools} hasTaskProgress={!!taskProgress} onSelect={tab => {
          setWorkspaceView(previous => ({ tab, sequence: (previous?.sequence || 0) + 1 }));
          setWorkspaceOpen(true); onOpenWorkspace?.();
        }} /> : null}
        {!characterOpen && subagentDiscovery ? <SubagentMenu /> : null}
        <details className="session-actions relative" aria-label={t("Session information")}>
          <summary aria-label={t("Session information")} className="session-actions-trigger"><MoreHorizontal size={18} aria-hidden="true" /></summary>
          <div className="session-actions-popover">
            <div className="session-actions-list">
            {canRefresh ? <button type="button" className="session-action" onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); setRefreshOpen(true); }}>{t("Refresh session / Previous conversations")}</button> : null}
            <AgentInterfaceActions preset={interfacePreset} onOpenBoard={onOpenTeaserBoard} onOpenTaskProgress={openTaskProgress} placement="menu" />
            {onSaveInterfacePreset ? <AgentInterfacePresetEditor key={`${threadId}:${interfacePreset}`} preset={interfacePreset} onSave={onSaveInterfacePreset} /> : null}
            {onSaveCharacter ? <>
              <button type="button" disabled={!data} onClick={event => openCharacter(event, "view")} className="session-action session-action--view"><span className="session-action-icon"><UserRound size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Character")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button>
              <button type="button" disabled={!data} onClick={event => openCharacter(event, "edit")} className="session-action session-action--edit"><span className="session-action-icon"><SlidersHorizontal size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Edit character")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button>
              <button type="button" disabled={!data?.controlsAvailable} onClick={event => openCharacter(event, "rename")} className="session-action session-action--rename"><span className="session-action-icon"><PencilLine size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Rename session")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button>
              <button type="button" disabled={!data?.controlsAvailable || !projects.length} onClick={event => openCharacter(event, "reassign")} className="session-action session-action--reassign"><span className="session-action-icon"><ArrowRightLeft size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Reassign")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button>
            </> : null}
            {onFork && (nativeTools || data?.capabilities?.claudeTools) ? <button type="button" disabled={forkDisabled || !data?.controlsAvailable} onClick={() => onFork()} className="session-action"><span className="session-action-icon"><CopyPlus size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Fork agent")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button> : null}
            {onReturnToEarth ? <button type="button" disabled={returnDisabled || !data?.controlsAvailable} onClick={onReturnToEarth}
              title={returnDisabled ? t("Stop the current task or wait for the previous return journey") : t("Archive this original session and keep its history")}
              className="session-action session-action--return"><span className="session-action-icon"><LogOut size={16} aria-hidden="true" /></span><span className="session-action-label">{t("Return to Earth (archive)")}</span><ChevronRight className="session-action-chevron" size={14} aria-hidden="true" /></button> : null}
            </div>
            {data?.runtime !== "office" ? <a href={`codex://threads/${encodeURIComponent(threadId)}`} className="session-actions-desktop"><ExternalLink size={14} aria-hidden="true" /><span>{t("Open session in desktop app ↗")}</span></a> : null}
            <div className="session-actions-meta">
            <p className="break-all">{t("Session ID")}: {threadId}</p>
            {data?.id === threadId ? <p className="break-all">{t("Directory:")} {data.workspace}</p> : null}
            <p>{data?.runtime === "office" ? t("Office-owned session") : data?.controlsAvailable ? t("Session synced with the desktop app") : t("Read-only preview. Continue in the desktop app.")}</p>
            </div>
          </div>
        </details>
        {headerEnd}
      </div>
    </header>
    {characterOpen && data && onSaveCharacter ? <DuckCharacterPanel key={`${threadId}:${characterMode}`} mode={characterMode} onModeChange={setCharacterMode} onRename={data.controlsAvailable ? rename : undefined} onReassign={data.controlsAvailable ? reassign : undefined} projects={projects} organization={organization} info={{ ...data, name: sessionName }} profile={avatarProfile} status={agentStatus || data.status} model={agentModel} onSave={onSaveCharacter} /> : null}
    <div className={characterOpen ? "hidden" : `session-workspace-layout min-h-0 flex-1${workspaceOpen ? " session-workspace-layout--open" : ""}`}>
    <div className="session-conversation flex min-h-0 min-w-0 flex-1 flex-col">
    {metadataError ? <p role="alert" className="p-3 text-xs text-amber-200">{t(metadataError)}</p> : null}
    {error ? <p role="alert" className="p-3 text-xs text-amber-200">{t(error)} <button onClick={() => void load.current?.(failedMode.current)} className="underline">{t("Retry")}</button></p> : null}
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div ref={scroll} aria-label={t("Session history")} onScroll={event => {
      if (!active || messageTarget || !event.currentTarget.clientHeight) return;
      const node = event.currentTarget;
      const end = bottom(node);
      const top = Math.min(end, Math.max(0, node.scrollTop));
      // Browsers can clamp the previous offset when the viewport grows or
      // the transcript shrinks. Only movement away from that offset pauses follow.
      const previous = Math.min(end, lastTop.current);
      const movingUp = top < previous;
      const atBottom = end - top <= BOTTOM_TOLERANCE;
      if (movingUp && !atBottom) follow.current = false;
      else if (top > previous && atBottom) follow.current = true;
      setShowLatest(!follow.current && !atBottom);
      lastTop.current = top;
      if (movingUp && top < 80) void load.current?.("older");
    }} onWheel={event => {
      if (event.deltaY < 0 && event.currentTarget.scrollTop < 80) void load.current?.("older");
    }} onTouchStart={event => { touchY.current = event.touches[0]?.clientY ?? 0; }} onTouchMove={event => {
      const y = event.touches[0]?.clientY ?? touchY.current;
      if (y > touchY.current + 20 && event.currentTarget.scrollTop < 80) { touchY.current = y; void load.current?.("older"); }
    }} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-3 [overflow-anchor:none] md:px-4">
      <div ref={transcriptContent} className="mx-auto w-full max-w-3xl space-y-3">
      <div className="flex min-h-8 items-center justify-center text-[10px] text-white/50">
        {loading ? <span role="status">{t("Loading messages…")}</span> : (olderCursor || headTrimmed) ? <button onClick={() => void load.current?.("older")} className="px-3 py-1 text-cyan-200">{t("↑ Load older messages")}</button> : loaded ? t(historyEnd === "unavailable" ? "Earlier history is unavailable. It may have expired or been removed." : "Start of retained history") : null}
      </div>
      {loaded && messages.length === 0 && activeInboxIds.size === 0 ? <p className="text-center text-xs text-white/50">{t("No chat text on this page (tool activity omitted).")}{olderCursor ? t("Scroll up or use the button above to load older messages.") : ""}</p> : null}
      {retired.map((segment, index) => {
        const next = retired[index + 1];
        const nextRuntimeIndex = next ? next.runtimeIndex : currentRuntimeIndex.current;
        const nextVersion = next ? next.version : visibleVersion;
        const nextRuntimeLabel = next ? next.runtimeLabel : (visibleRuntimeLabel ?? runtimeLabel);
        const crossedRuntime = segment.runtimeIndex !== nextRuntimeIndex;
        const fromText = formatTransitionEndpoint(segment.runtimeLabel, segment.version, crossedRuntime);
        const toText = formatTransitionEndpoint(nextRuntimeLabel, nextVersion, crossedRuntime);
        return <div key={segment.key} data-history-runtime={segment.runtimeIndex} data-history-version={segment.version} className="space-y-3">
          <SessionVoiceHistory messages={segment.messages} currentBoundaryId={null} currentCallId={null} />
          <SessionTranscript runtimeLabel={segment.runtimeLabel ?? runtimeLabel} messages={segment.messages} />
          <p className="border-y border-white/10 py-2 text-center text-[10px] text-white/45" aria-label={t("Context refreshed")}>
            {t("Context refreshed")} · {fromText} → {toText} · {t("Earlier messages are read-only and are not in the current model context")}
          </p>
        </div>;
      })}
      <SessionVoiceHistory messages={messages} currentBoundaryId={voice?.threadId === threadId && voice.visible ? voice.boundaryId : null} currentCallId={voice?.threadId === threadId && voice.visible ? voice.nativeCallId : null} />
      <SessionTranscript runtimeLabel={runtimeLabel} onRunShell={active && connected && data?.id === threadId && data.terminalAvailable ? runShell : undefined} messages={transcriptMessages} activeTurnId={activeTurnId} recoveryStatus={recoveryStatus} workActivity={workActivity} onForkFrom={onFork && nativeTools ? lastTurnId => onFork(undefined, lastTurnId) : undefined} forkDisabled={forkDisabled || !data?.controlsAvailable} />
      {data?.capabilities?.queue !== false ? <SessionInbox key={threadId} client={client} threadId={threadId} nativeClientIds={nativeClientIds} onOwnedIds={onInboxOwnedIds} onSwitchBlockedChange={setInboxBlocksSwitch} /> : null}
      </div>
    </div>
    {showLatest ? <button aria-label={t("Go to latest message")} onClick={() => {
      follow.current = true;
      syncScroll();
    }} className="absolute bottom-3 left-1/2 z-10 min-h-10 -translate-x-1/2 rounded-full border border-white/20 bg-[#243346] px-4 text-xs text-white shadow-xl hover:bg-[#30445c]">{t("↓ Latest messages")}</button> : null}
    </div>
    {data?.runtime === "office" && nativeTools ? <OfficeCodexAccount client={client} quiet /> : null}
    {data?.id === threadId && (data.runtime === "office" || data.controlsAvailable) ? <SessionControls key={threadId} inboxBlocksSwitch={inboxBlocksSwitch} active={active && !messageTarget} client={client} threadId={threadId} runtimeLabel={data.runtimeLabel} settingsTarget={settingsTarget} connected={connected} canRefresh={canRefresh} onItems={onLiveItems} onHistorySync={onHistorySync} onHistoryReset={onHistoryReset} onActiveTurnChange={setActiveTurnId} onRecoveryChange={setRecoveryStatus} onWorkActivityChange={setWorkActivity} onSendState={onSendState} refreshIntent={nextIntent} onRefreshIntentConsumed={() => setNextTopic(null)} voice={voice} onOpenThread={onOpenThread} onFork={onFork} onRenamed={name => { setData(previous => previous ? { ...previous, name } : previous); onSessionRenamed?.(name); }} /> : data?.id === threadId && settingsTarget ? <div className="border-t border-white/10 p-3"><SessionSettings client={client} threadId={threadId} target={settingsTarget} connected={connected} disabled={!connected} active={false} /></div> : null}
    </div>
    {workspaceOpen ? <SessionListDivider pane="workspace" /> : null}
    {workspaceOpen ? <SessionWorkspace commandRequest={commandRequest} viewRequest={workspaceView} libraryRequest={libraryRequest} key={`${gateway}:${threadId}`} noteAgents={noteAgents} gateway={gateway} connected={connected} library={<SessionLibrary threadId={threadId} organization={organization} gateway={gateway} />} toolbox={<SessionToolbox gateway={gateway} threadId={threadId} organization={organization} />} taskProgress={taskProgress} progressRequest={progressRequest} active={active && !messageTarget} client={client} threadId={threadId} asset={previewAsset} terminalAvailable={data?.terminalAvailable ?? false} nativeViews={nativeTools}
      assets={[...new Map(messages.flatMap(message => message.assets || []).map(asset => [asset.url, asset])).values()].slice(-40)}
      onSelectAsset={setPreviewAsset} onRefreshSession={canRefresh ? () => setRefreshOpen(true) : undefined} onClose={() => { pendingCommand.current?.cancel(); setWorkspaceOpen(false); setWorkspaceView(null); }} /> : null}
    </div>
    </div>
    {refreshOpen ? <SessionRefresh key={threadId} client={client} threadId={threadId} intent={nextIntent} onIntent={intent => setNextTopic(intent ? { ownerId: threadId, intent } : null)} onClose={() => setRefreshOpen(false)} /> : null}
  </section></SessionPreviewContext.Provider></LibraryContext.Provider></SessionSubagents>;
}
