"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Headphones, Mic, Paperclip, PencilLine, Play, Square, X } from "lucide-react";
import type { RefreshIntent, SessionTokenUsage } from "./SessionRefresh";
import { useOfficeRuntimeStatus } from "./OfficeRuntimeSwitch";
import { SessionSettings, providerLabel, type ChatProvider, type QueueMode, type SettingsTarget } from "./SessionSettings";
import { SessionContextUsage } from "./SessionContextUsage";
import { useSessionVoice, type SessionVoiceController } from "./useSessionVoice";
import { SessionVoiceCall } from "./SessionVoice";
import { SessionQuestions, type SessionQuestionRequest } from "./SessionQuestions";
import { useNativeDictation } from "./useNativeDictation";
import { useDictationShortcut } from "./useDictationShortcut";
import { dictationShortcutLabel } from "./dictationShortcutSettings";
import { useUiText } from "@/lib/i18n/ui-language";
import { recoveryLabel, recoveryWaiting, SessionRecoveryDetails, type RecoveryState, type SessionStreamError } from "./SessionRecovery";
import { SessionRunTimer } from "./SessionRunTimer";
import { useSessionComposer } from "./useSessionComposer";
import { Mention, MentionsInput } from "react-mentions-ts";
import { ComposerTextarea } from "./ComposerTextarea";
import { sendSessionMessage } from "./sessionSend";
import { SavedUserInputs, savedInputDraft, savedAttachment, type SavedInputPayload, type UserSendSummary } from "./SavedUserInputs";
import { prepareComposerMessage, referenceSerializer } from "./inlineReferences";

export type SessionAsset = { source: string; name: string; kind: "image" | "markdown" | "html" | "file"; url: string; inline?: boolean; archived?: boolean; plainText?: boolean; attached?: boolean };
export type ReplySource = { threadId: string; turnId: string; itemId: string; excerpt: string };
export type ReplyQuestion = { id: string; summary: string; sources: ReplySource[]; parentQuestionId?: string; parents?: { id: string; summary: string }[] };
export type ReplyContext = { deliveries?: Array<{ deliveryId: string; sender?: { source: string; id?: string; name?: string }; handoffId?: string; taskId?: string; taskCode?: string; taskTitle?: string; phaseId?: string; phaseTitle?: string; questions?: ReplyQuestion[]; sources?: ReplySource[] }>; questions?: ReplyQuestion[]; taskId?: string; taskCode?: string; taskTitle?: string; phaseId?: string; phaseTitle?: string; sources?: ReplySource[] };
export type PublicProgress = import("@/lib/office/work-progress").PublicProgress;
export type WorkSummary = { key: string; target?: string; text?: string };
export type LiveSessionItem = { conversationVersion?: number; readOnly?: boolean; publicProgress?: PublicProgress | null; collaboration?: import("./SessionSubagents").Collaboration; workSummary?: WorkSummary; historyEpoch?: string; id: string; clientId?: string; turnId?: string; source?: "voice" | "voice-delegation"; voiceBoundary?: "started" | "closed"; voiceCallId?: string; voiceItemId?: string; role: string; phase?: string; content: string; assets?: SessionAsset[]; truncated?: boolean; status?: string; version?: number; timestamp?: number; replyContext?: ReplyContext;
  delivery?: "sending" | "queued" | "accepted" | "failed" | "unknown"; attachmentNames?: string[]; deliveryError?: string };
export type WorkActivity = { report?: PublicProgress; lastAction?: WorkSummary; turnId: string; key: string; target?: string; text?: string; parallel?: number };
export type SessionClient = {
  call: (method: string, params: unknown) => Promise<unknown>;
  onEvent?: (handler: (event: { event: string; payload?: unknown }) => void) => () => void;
  onStatus?: (handler: (status: "connected" | "connecting" | "disconnected") => void) => () => void;
  onGap?: (handler: (gap: { expected: number; received: number }) => void) => () => void;
};
type Approval = { requestId: string; kind: "command" | "file" | "other"; summary: Record<string, unknown>; details?: string; decisions: string[]; supported: boolean; submitted?: boolean };
type Snapshot = RecoveryState & { runtimeProvider?: string; routeRevision?: string; capabilities?: { queue?: boolean; claudeTools?: boolean; send: boolean; stop: boolean; approvals: boolean; nativeConversationTools?: boolean }; workActivity?: WorkActivity | null; userSends?: UserSendSummary; historyEpoch?: string; connected: boolean; version: number; hasMore?: boolean; activeTurnId: string | null; activeTurnStartedAt?: number | null; turnStatus?: string; stopped?: boolean; error?: string | null; retryAt?: number | null; retrying?: boolean; retryExhausted?: boolean; settingsTarget?: SettingsTarget; settingsRevision?: string | null; queueMode?: QueueMode | null; features?: { dictation: boolean; dictationHTTP?: boolean; dictationReason?: string | null; dictationRetryAt?: number | null; voice: boolean; prediction: boolean; accountVersion?: number; composer?: boolean; chatReferences?: boolean; attachments?: boolean; attachmentTypes?: string[] }; tokenUsage?: { last: { inputTokens: number; outputTokens: number }; modelContextWindow?: number | null }; items: LiveSessionItem[]; approvals: Approval[]; approvalCount?: number; questions?: SessionQuestionRequest[] };
type StreamSnapshot = Omit<Snapshot, "items"> & { threadId: string; subscriptionId: string;
  items: (LiveSessionItem | (Omit<LiveSessionItem, "content"> & { append: string; baseVersion: number }))[] };
type Upload = { id: string; name: string; size: number; ref?: string; error?: string };
// Closing a conversation is navigation, not a request to discard its draft.
const sessionDrafts = new Map<string, string>();
const attachmentDrafts = new Map<string, Upload[]>();
type TurnEdit = { token: string; turnId: string; inputCount: number; originalText: string; originalUploads: Upload[]; outcome?: string };
const turnEditDrafts = new Map<string, TurnEdit>();

export function SessionControls({ client, threadId, runtimeLabel, settingsTarget, inboxBlocksSwitch, connected: gatewayConnected, canRefresh = false, active = true, onItems, onHistorySync, onHistoryReset, onActiveTurnChange, onRecoveryChange, onWorkActivityChange, onTokenUsageChange, onSendState, voice: sharedVoice, onOpenThread, onRenamed, onFork, refreshIntent, onRefreshIntentConsumed }: {
  client: SessionClient;
  inboxBlocksSwitch?: boolean;
  active?: boolean; runtimeLabel?: string; settingsTarget?: SettingsTarget; connected?: boolean; canRefresh?: boolean;
  refreshIntent?: RefreshIntent;
  onRefreshIntentConsumed?: () => void;
  threadId: string; onItems: (items: LiveSessionItem[]) => void;
  onHistorySync?: () => void;
  onHistoryReset?: (epoch: string) => void;
  onActiveTurnChange?: (turnId: string | null) => void;
  onRecoveryChange?: (label: string | null) => void;
  onWorkActivityChange?: (activity: WorkActivity | null) => void;
  onTokenUsageChange?: (usage: SessionTokenUsage | null) => void;
  onSendState?: (threadId: string, item: LiveSessionItem) => void;
  voice?: SessionVoiceController;
  onOpenThread?: (id: string) => void | Promise<void>;
  onRenamed?: (name: string) => void;
  onFork?: (name?: string) => void;
}) {
  const t = useUiText();
  const [state, setState] = useState<Snapshot | null>(null);
  const routeRevision = state?.routeRevision;
  const routed = routeRevision !== undefined;
  const target = routed ? state?.settingsTarget : settingsTarget ?? state?.settingsTarget;
  const runtime = useOfficeRuntimeStatus(client, active && routed) as { providers?: ChatProvider[] } | undefined;
  const providers = runtime?.providers;
  const instance = providers?.find(item => item.id === target?.provider);
  const offline = routed && (!target?.ready || Boolean(providers && (!instance?.enabled || !instance.ready ||
    (instance.revision !== undefined && target.revision !== instance.revision))));
  const handoff = Boolean(routed && target && target.provider !== (state?.runtimeProvider ?? "codex"));
  const nativeUnavailable = handoff || offline;
  const queueModeKey = target ? `${threadId}:${target.provider}:${routeRevision}` : "";
  const [queueModeState, setQueueModeState] = useState<{ key: string; mode: QueueMode | null } | null>(null);
  const handleQueueModeChange = useCallback((mode: QueueMode | null) => {
    setQueueModeState({ key: queueModeKey, mode });
  }, [queueModeKey]);
  const activeQueueMode: QueueMode | null = queueModeState?.key === queueModeKey ? queueModeState.mode : (state?.queueMode ?? null);
  // Hiding or losing a stream is not a completed turn. Keep the cached work
  // layout until the owner supplies its next authoritative snapshot.
  useEffect(() => { if (state?.connected) onActiveTurnChange?.(state.activeTurnId); }, [onActiveTurnChange, state?.connected, state?.activeTurnId]);
  useEffect(() => { onWorkActivityChange?.(state?.connected && state.workActivity?.turnId === state.activeTurnId ? state.workActivity : null); }, [state, onWorkActivityChange]);
  useEffect(() => { onTokenUsageChange?.(state?.connected ? (state.tokenUsage ?? null) : null); }, [onTokenUsageChange, state?.connected, state?.tokenUsage]);
  const [retrySeconds, setRetrySeconds] = useState(0);
  useEffect(() => {
    if (!state?.retryAt) return;
    const update = () => setRetrySeconds(Math.max(0, Math.ceil((state.retryAt! - Date.now()) / 1000)));
    update(); const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [state?.retryAt]);
  const [prediction, setPrediction] = useState<{ threadId: string; text: string } | null>(null);
  const previousPredictionState = useRef({ threadId, working: false, routeRevision });
  const [text, setTextState] = useState(() => sessionDrafts.get(threadId) || "");
  const setText = useCallback((value: string) => {
    if (value) sessionDrafts.set(threadId, value); else sessionDrafts.delete(threadId);
    setTextState(value);
  }, [threadId]);
  const [edit, setEditState] = useState<TurnEdit | null>(() => turnEditDrafts.get(threadId) || null);
  const setEdit = (value: TurnEdit | null) => { if (value) turnEditDrafts.set(threadId, value); else turnEditDrafts.delete(threadId); setEditState(value); };
  const historyEpoch = useRef<string | undefined>(undefined);
  const [acknowledgePending, setAcknowledgePending] = useState(false);
  useEffect(() => { if (!(state?.userSends?.reviewCount ?? state?.userSends?.count)) setAcknowledgePending(false); }, [state?.userSends?.reviewCount, state?.userSends?.count]);
  const draftOwner = useRef(threadId);
  useLayoutEffect(() => { draftOwner.current = threadId; setAcknowledgePending(false); }, [threadId]);
  const [busy, setBusy] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [error, setError] = useState("");
  const [streamError, setStreamError] = useState<SessionStreamError | null>(null);
  const [transportConnected, setTransportConnected] = useState(true);
  const settingsConnected = gatewayConnected ?? (transportConnected && (state ? state.connected : !streamError));
  const faultLabel = recoveryLabel(state, streamError);
  const faultWaiting = recoveryWaiting(state, streamError);
  const turnAlert = Boolean(state?.connected && !state.activeTurnId && (state.turnStatus === "interrupted" || state.turnStatus === "failed"));
  const statusAlert = Boolean(faultLabel || turnAlert);
  const statusProvider = state?.activeTurnId ? state.runtimeProvider : target?.provider;
  const statusLabel = routed && statusProvider ? providerLabel(statusProvider) : runtimeLabel;
  const statusText = faultLabel ? t(faultLabel) : state?.connected ? state.activeTurnId ? (statusLabel ? t("{runtime} is working…", { runtime: statusLabel }) : t("Codex is working…")) : state.turnStatus === "interrupted" ? t("Interrupted") : state.turnStatus === "failed" ? t("Failed") : (statusLabel ? t("{runtime} · Connected", { runtime: statusLabel }) : t("Codex · Connected")) : (statusLabel ? t("Connecting to {runtime}…", { runtime: statusLabel }) : t("Connecting to Codex…"));
  useEffect(() => { onRecoveryChange?.(faultLabel ? t(faultLabel) : null); }, [faultLabel, onRecoveryChange, t]);
  const [notice, setNotice] = useState("");
  const [commandResult, setCommandResult] = useState("");
  const [settingsPanel, setSettingsPanel] = useState<{ kind: "model" | "permissions"; nonce: string }>();
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const subscribedThread = useRef<string | null>(null);
  const actionBusy = useRef(false);
  const [uploads, setUploads] = useState<Upload[]>(() => attachmentDrafts.get(threadId) || []);
  const uploadsRef = useRef<Upload[]>(uploads);
  const uploadRequests = useRef(new Map<string, AbortController>());
  const picker = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const setInputRef = useCallback((node: HTMLInputElement | HTMLTextAreaElement | null) => { input.current = node as HTMLTextAreaElement | null; }, []);
  const focusPending = useRef(true);
  const claudeCommands = Boolean(!nativeUnavailable && state?.capabilities?.claudeTools);
  const composer = useSessionComposer({ client, threadId, claudeCommands, enabled: Boolean(!nativeUnavailable && !edit && state?.connected && (state.features?.composer || claudeCommands)), chatReferences: Boolean(state?.features?.chatReferences), text, setText, input, onOpenThread, onError: setError,
    onCommand: (command, argument) => { void executeCommand(command, argument).catch(cause => setError(cause instanceof Error ? cause.message : "Command failed")); } });
  const suggestedText = !nativeUnavailable && prediction?.threadId === threadId && state?.connected && !state.activeTurnId && state.turnStatus === "completed" && !text && !uploads.length && !composer.references.length ? prediction.text : "";
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const generationTrigger = previousPredictionState.current.threadId === threadId && previousPredictionState.current.working ? "live" : "catch_up";
    const previousRoute = previousPredictionState.current.routeRevision;
    previousPredictionState.current = { threadId, working: Boolean(state?.activeTurnId), routeRevision };
    setPrediction(null);
    if (previousRoute !== undefined && previousRoute !== routeRevision) return;
    if (nativeUnavailable || !state?.connected || state.features?.prediction === false || state.activeTurnId || state.turnStatus !== "completed") return () => { stopped = true; };
    const requestId = crypto.randomUUID();
    const applyPrediction = (value: unknown) => {
      const result = value as { text?: unknown } | null;
      if (!stopped && typeof result?.text === "string" && result.text.trim() && result.text.length <= 4000) setPrediction({ threadId, text: result.text });
    };
    const unsubscribe = client.onEvent?.(event => {
      if (event.event !== "session.prediction") return;
      const payload = event.payload as { threadId: string; requestId: string; prediction: unknown };
      if (payload?.threadId === threadId && payload.requestId === requestId) applyPrediction(payload.prediction);
    });
    void client.call("session.prediction", { threadId, generationTrigger, requestId }).then(applyPrediction).catch(() => {}); // Suggestions never block the composer or its connection.
    return () => { stopped = true; unsubscribe?.(); };
  }, [active, client, threadId, state?.connected, state?.activeTurnId, state?.turnStatus, state?.features?.prediction, nativeUnavailable, routeRevision]);
  const resizeInput = useCallback(() => {
    const node = input.current;
    if (!node?.clientWidth) return; // The chat stays mounted behind the character page.
    // Keep a single editable control for external dictation/accessibility tools.
    // Measure outside normal flow so a temporary shrink cannot move the transcript.
    const measure = document.createElement("div"), style = getComputedStyle(node);
    measure.className = node.className; measure.setAttribute("aria-hidden", "true");
    measure.textContent = (node.value || suggestedText) + "\u200b"; // Count an empty final line too.
    Object.assign(measure.style, { position: "fixed", visibility: "hidden", pointerEvents: "none",
      width: `${node.getBoundingClientRect().width}px`, height: "auto", maxHeight: "none",
      font: style.font, letterSpacing: style.letterSpacing, tabSize: style.tabSize,
      whiteSpace: "pre-wrap", overflowWrap: "break-word" });
    node.after(measure);
    const height = measure.scrollHeight + measure.offsetHeight - measure.clientHeight;
    measure.remove();
    node.style.height = `${height}px`;
  }, [suggestedText]);
  useLayoutEffect(resizeInput, [text, resizeInput]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resizeInput();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [resizeInput]);
  const dictation = useNativeDictation(threadId, text, setText, state?.features?.dictationHTTP ? undefined : client);
  const suspendDictation = dictation.suspend;
  useEffect(() => { if (!active) void suspendDictation(); }, [active, suspendDictation]);
  const inputDisabled = !active || busy || settingsBusy || !state?.connected || dictation.busy;
  const acceptPrediction = () => {
    if (!suggestedText || inputDisabled) return;
    setText(suggestedText); setPrediction(null);
    input.current?.focus({ preventScroll: true });
  };
  // Focus desktop composers after enabling them; touch devices open the keyboard on tap.
  useLayoutEffect(() => { if (active) focusPending.current = true; }, [active]);
  useLayoutEffect(() => {
    if (inputDisabled || !focusPending.current) return;
    focusPending.current = false;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    input.current?.focus({ preventScroll: true });
  });
  useLayoutEffect(() => {
    if (!dictation.transcriptionTime || dictation.busy) return;
    const node = input.current;
    if (!node || node.disabled || document.hidden || !node.getClientRects().length) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
  }, [dictation.transcriptionTime, dictation.busy]);
  const localVoice = useSessionVoice(client);
  const voice = sharedVoice || localVoice;
  const recording = dictation.phase === "starting" || dictation.phase === "recording";
  const dictationUnavailable = nativeUnavailable || state?.features?.dictation === false;
  const dictationReason = state?.features?.dictationReason || "Dictation is unavailable.";
  const switchReason = voice.status !== "off" || dictation.busy ? "Finish voice input before switching backends."
    : state?.approvalCount || state?.approvals.length || state?.questions?.length ? "Resolve pending requests before switching backends."
    : state?.activeTurnId || state?.retryAt || state?.retrying ? "Wait for the current turn before switching backends."
    : inboxBlocksSwitch || state?.userSends?.count || state?.userSends?.queuedCount || state?.userSends?.unavailable ? "Resolve queued inputs before switching backends."
    : edit ? "Finish editing before switching backends." : undefined;
  const incompatible = uploads.some(file => state?.features?.attachments === false ||
    state?.features?.attachmentTypes?.every(ext => !file.name.toLowerCase().endsWith(ext.toLowerCase())))
    || composer.references.some(ref => !state?.features?.composer || (ref.kind === "chat" && !state.features.chatReferences));
  const blockedCommand = handoff && /^\/[a-z-]+(?:\s|$)/.test(text.trim());
  const sendBlocked = offline || incompatible || blockedCommand || (handoff && Boolean(switchReason)) ||
    (state?.activeTurnId && state.capabilities?.queue === false && activeQueueMode === "queue");
  const dictatedSend = useRef<((message: string, revision?: string) => void) | null>(null);
  const stopDictation = async (send = false) => {
    const message = await dictation.stop();
    if (send && message?.trim()) dictatedSend.current?.(message, routeRevision);
  };
  const updateUploads = (next: Upload[]) => { uploadsRef.current = next; if (next.length) attachmentDrafts.set(threadId, next); else attachmentDrafts.delete(threadId); setUploads(next); };
  useEffect(() => {
    const requests = uploadRequests.current;
    return () => {
      for (const request of requests.values()) request.abort();
      const kept = uploadsRef.current.map(file => file.ref || file.error ? file : { ...file, error: "Upload interrupted. Please select the file again." });
      if (kept.length) attachmentDrafts.set(threadId, kept); else attachmentDrafts.delete(threadId);
    };
  }, [threadId]);
  const addFiles = async (files: File[]) => {
    if (offline || state?.features?.attachments === false) return;
    const types = state?.features?.attachmentTypes;
    if (types && files.some(file => !types.some(ext => file.name.toLowerCase().endsWith(ext)))) {
      setError(`Supported attachments: ${types.join(", ")}`); return;
    }
    if (edit) { setError("Only ordinary text can be edited. Attachments are unavailable in this mode."); return; }
    if (actionBusy.current || settingsBusy || !state?.connected) return;
    if (uploadsRef.current.length + files.length > 8) { setError("Up to 8 attachments per message"); return; }
    if (files.some(file => file.size > 20 * 1024 * 1024 || !file.size)) { setError("Attachments must not be empty and must be under 20 MB each"); return; }
    setError(""); setNotice("");
    const added = files.map(file => ({ id: crypto.randomUUID(), name: file.name, size: file.size }));
    updateUploads([...uploadsRef.current, ...added]);
    await Promise.all(files.map(async (file, index) => {
      const id = added[index].id, controller = new AbortController();
      uploadRequests.current.set(id, controller);
      try {
        const response = await fetch("/api/session-uploads?" + new URLSearchParams({ threadId, name: file.name }), { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" }, signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Upload failed");
        if (!controller.signal.aborted) updateUploads(uploadsRef.current.map(item => item.id === id ? { ...item, ref: result.ref } : item));
      } catch (cause) {
        if (!controller.signal.aborted) updateUploads(uploadsRef.current.map(item => item.id === id ? { ...item, error: cause instanceof Error ? cause.message : "Upload failed" } : item));
      } finally { uploadRequests.current.delete(id); }
    }));
  };
  const removeFile = (id: string) => { uploadRequests.current.get(id)?.abort(); updateUploads(uploadsRef.current.filter(item => item.id !== id)); };
  const canContinue = Boolean(!handoff && !edit && (state?.turnStatus === "interrupted" || (state?.capabilities?.nativeConversationTools === false && state.turnStatus === "failed")) && !state.activeTurnId && !state.retryAt && !text.trim() && !uploads.length && !composer.references.length && !dictation.busy && voice.status === "off");
  const showStop = Boolean(!edit && (state?.activeTurnId || state?.retryAt) && !dictation.busy && !text.trim() && !uploads.length && !composer.references.length);
  const readyToSend = !sendBlocked && state?.capabilities?.send !== false && !edit?.outcome && (canContinue || Boolean((recording || text.trim() || suggestedText || uploads.length || composer.references.length) && uploads.every(file => file.ref) && dictation.phase !== "transcribing"));
  const send = () => {
    if (busy || settingsBusy || !state?.connected || !readyToSend || !uploadsRef.current.every(file => file.ref)) return;
    if (edit) {
      if (prepareComposerMessage(text).references.length) { setError("Only ordinary text can be edited."); return; }
      void action("session.edit.commit", { token: edit.token, message: text, requestId: crypto.randomUUID() }); return;
    }
    if (recording) { void stopDictation(true); return; }
    if (canContinue) { void action("session.continue", { requestId: crypto.randomUUID() }); return; }
    const message = text || suggestedText;
    if (composer.handleCommand(message)) return;
    if (!text && suggestedText) setText(suggestedText); // Retain a draft if submission fails.
    setPrediction(null);
    const prepared = prepareComposerMessage(message);
    void action("session.send", { ...prepared, attachments: uploads.map(file => file.ref), requestId: crypto.randomUUID() });
  };
  const dictationShortcut = useDictationShortcut({ input, phase: dictation.phase, enabled: !edit && active && !busy && !settingsBusy && Boolean(state?.connected) && (recording || !dictationUnavailable) && voice.status === "off",
    start: dictation.start, stop: submit => submit ? send() : stopDictation(), discard: dictation.discard });
  useEffect(() => {
    // The gateway has one chat stream per socket. Cached panels keep their
    // layout, but only the visible conversation may own that stream.
    setState(null);
    setStreamError(null);
    setTransportConnected(true);
    if (!active) return;
    let stopped = false, pending = false, retry = false, connected = true, version = -1, bootstrapping = true, bootstrapHasItems = false, resuming = false;
    let subscriptionId: string | null = null;
    const items = new Map<string, LiveSessionItem>();
    const apply = (result: StreamSnapshot | Snapshot) => {
      if (stopped) return;
      const epochChanged = Boolean(result.historyEpoch && result.historyEpoch !== historyEpoch.current);
      if (!epochChanged && result.version < version) return;
      if (!epochChanged && result.version === version) {
        // Routing and capabilities can change without advancing the history cursor.
        // Keep the timeline intact and only refresh the snapshot metadata.
        if (result.routeRevision !== undefined) {
          setState(current => current && { ...result, items: current.items });
        }
        return;
      }
      if (epochChanged) {
        historyEpoch.current = result.historyEpoch; items.clear(); version = -1; onHistoryReset?.(result.historyEpoch!);
      }
      const changed: LiveSessionItem[] = [];
      for (const item of result.items) {
        if ("append" in item) {
          const previous = items.get(item.id);
          const { append, baseVersion, ...metadata } = item;
          if (!previous || previous.version !== baseVersion) { void subscribe(); return; }
          changed.push({ ...previous, ...metadata, content: previous.content + append });
        } else changed.push(item);
      }
      for (const item of changed) items.set(item.id, item);
      while (items.size > 128) items.delete(items.keys().next().value!);
      version = result.version; setState({ ...result, items: changed }); setStreamError(null);
      // The initial stream is a bounded cache, not a page in timeline order.
      // A history owner reads canonical order after attachment; subsequent
      // frames are genuinely new changes and may be merged into that page.
      if (bootstrapping && changed.length) bootstrapHasItems = true;
      if (changed.length && (!bootstrapping || !onHistorySync)) onItems(changed);
      if (bootstrapping && !result.hasMore) {
        bootstrapping = false;
        if (bootstrapHasItems || resuming) onHistorySync?.();
      }
    };
    const subscribe = async () => {
      if (stopped || !connected) return;
      if (pending) { retry = true; return; }
      pending = true; retry = false; version = -1; bootstrapping = true; bootstrapHasItems = false; items.clear();
      setStreamError(null);
      resuming = subscribedThread.current === threadId; subscribedThread.current = threadId;
      const id = crypto.randomUUID(); subscriptionId = id;
      try {
        if (client.onEvent) await client.call("session.subscribe", { threadId, subscriptionId: id });
        else {
          // One-time compatibility snapshot for clients without event support;
          // no polling loop. The live browser always uses the subscription.
          const snapshot = await client.call("session.attach", { threadId }) as Snapshot;
          if (subscriptionId === id) apply(snapshot);
        }
      } catch (cause) {
        if (!stopped && subscriptionId === id) {
          setState(null);
          setStreamError({ kind: "subscription", message: cause instanceof Error ? cause.message : "Could not open the session" });
        }
      } finally {
        pending = false;
        if (retry && !stopped) { retry = false; void subscribe(); }
      }
    };
    const unsubscribeEvent = client.onEvent?.(event => {
      if (event.event === "office.runtime.changed") { void subscribe(); return; }
      if (event.event !== "session.stream") return;
      const result = event.payload as StreamSnapshot;
      if (result?.threadId === threadId && result.subscriptionId === subscriptionId) apply(result);
    });
    const unsubscribeStatus = client.onStatus?.(status => {
      connected = status === "connected";
      setTransportConnected(connected);
      if (connected) { void subscribe(); return; }
      subscriptionId = null;
      setState(null);
      if (status === "disconnected") {
        setStreamError({ kind: "transport", message: "Browser → Office disconnected. Reconnecting…" });
      }
    });
    const unsubscribeGap = client.onGap?.(() => { void subscribe(); });
    const onVisible = () => { if (document.visibilityState === "visible") void subscribe(); };
    refresh.current = subscribe;
    if (!pending && !subscriptionId) void subscribe();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true; refresh.current = null;
      unsubscribeEvent?.(); unsubscribeStatus?.(); unsubscribeGap?.();
      document.removeEventListener("visibilitychange", onVisible);
      if (client.onEvent && subscriptionId) void client.call("session.unsubscribe", { threadId, subscriptionId }).catch(() => {});
    };
  }, [active, client, threadId, onItems, onHistorySync, onHistoryReset]);
  const applySettings = (value: unknown) => {
    const next = value as Partial<Snapshot> | null;
    if (next?.settingsTarget && next.routeRevision !== undefined && next.features && next.capabilities) {
      setState(current => current && current.routeRevision === routeRevision ? {
        ...current, settingsTarget: next.settingsTarget, routeRevision: next.routeRevision,
        runtimeProvider: next.runtimeProvider ?? current.runtimeProvider, features: next.features,
        capabilities: next.capabilities, queueMode: next.queueMode,
      } : current);
    }
    // A new subscription fences off packets from before the settings write.
    if (client.onEvent || !next?.settingsTarget) void refresh.current?.();
  };
  const action = async (method: string, params: object) => {
    if (actionBusy.current || !state?.connected || (settingsBusy && method !== "session.stop" && method !== "session.approval.reply")) return;
    actionBusy.current = true;
    setBusy(true); setError(""); setNotice(method === "session.edit.commit" ? "Rewinding the turn and waiting for receipt…" : "");
    if (method === "session.send") {
      const route = routed ? { provider: target?.provider, targetRevision: target?.revision, routeRevision } : {};
      params = { ...params, ...route, acknowledgeUnconfirmed: acknowledgePending, ...(refreshIntent ? { refreshIntent } : {}) };
      // Consume before the RPC: transport uncertainty must not mark another send.
      if (refreshIntent) onRefreshIntentConsumed?.();
    }
    const send = method === "session.send" ? params as { requestId: string; message: string } : null;
    try {
      const result = send ? await sendSessionMessage(client, threadId, send, { historyEpoch: historyEpoch.current,
        attachmentNames: uploadsRef.current.map(file => file.name), onSendState, onHistorySync }) : await client.call(method, { threadId, ...params });
      if (method === "session.edit.commit") {
        setNotice("");
        const outcome = result as { status: string; message?: string; historyEpoch?: string };
        if (outcome.status === "edited" && edit) {
          const sent = params as { requestId: string; message: string };
          onSendState?.(threadId, { id: `local-send:${sent.requestId}`, clientId: sent.requestId, role: "user", content: sent.message, timestamp: Date.now(), historyEpoch: outcome.historyEpoch, delivery: "accepted" });
          setText(edit.originalText); updateUploads(edit.originalUploads); setEdit(null); focusPending.current = true;
          setNotice("Edited turn submitted. Existing file changes were kept.");
        } else {
          if (edit) setEdit({ ...edit, outcome: outcome.status });
          setError(outcome.message || "Edit outcome is unknown. Text kept; check the conversation before sending again.");
        }
        onHistorySync?.();
      }
      if (method === "session.send") { setAcknowledgePending(false); focusPending.current = true; setText(""); composer.clear(); if (!dictation.error) dictation.clear(); updateUploads([]); setNotice((result as { status?: string })?.status === "queued" ? "Queued" : (result as { status?: string })?.status === "saved" ? "Input saved." : (result as { status?: string })?.status === "submitted" ? "Input submitted." : "Native receipt received."); }
      if (method === "session.compact") { setText(""); focusPending.current = true; setNotice("Context compaction requested"); }
      if (method === "session.rename") { setText(""); onRenamed?.((result as { name: string }).name); setNotice("Chat renamed"); }
      if (method === "session.new" || method === "session.fork") { setText(""); await onOpenThread?.((result as { threadId: string }).threadId); }
      if (method === "session.continue") setNotice("Submitted to the session");
      // Reconcile accepted input even if its native item notification was missed.
      if (method === "session.continue") onHistorySync?.();
      if (method === "session.stop") setNotice("Stop request submitted");
      if (method === "session.approval.reply") setNotice("Approval reply submitted; waiting for confirmation");
      if (!client.onEvent) await refresh.current?.();
      return result;
    } catch (cause) {
      if (send && routed) void refresh.current?.();
      const message = cause instanceof Error ? cause.message : "Action failed. Check the session before retrying.";
      if (method === "session.edit.commit" && edit) { setEdit({ ...edit, outcome: "unknown" }); setNotice(""); }
      // The timeline owns this send's feedback and removes it on exact receipt.
      // Other actions and standalone composers still use their existing alert.
      setError(send && onSendState ? "" : method === "session.edit.commit" ? `Edit outcome is unknown. Text kept; check the conversation before sending again. ${message}` : message);
    }
    finally { actionBusy.current = false; setBusy(false); }
  };
  const beginEdit = async () => {
    if (actionBusy.current || busy || settingsBusy || dictation.busy || voice.status !== "off" || uploads.some(file => !file.ref)) return;
    actionBusy.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const prepared = await client.call("session.edit.prepare", { threadId }) as { token: string; turnId: string; text: string; inputCount: number };
      setEdit({ token: prepared.token, turnId: prepared.turnId, inputCount: prepared.inputCount, originalText: text, originalUploads: uploadsRef.current });
      setText(prepared.text); updateUploads([]); setPrediction(null); focusPending.current = true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not prepare the interrupted turn."); }
    finally { actionBusy.current = false; setBusy(false); }
  };
  const cancelEdit = () => {
    if (!edit || busy) return;
    setText(edit.originalText); updateUploads(edit.originalUploads); setEdit(null); setError("");
  };
  async function executeCommand(command: string, argument: string) {
    if (busy || settingsBusy || !state?.connected) return;
    setError(""); setNotice("");
    if (claudeCommands && command === "skills") { setText("/office-"); return; }
    if (claudeCommands && command.startsWith("office-")) { setText("/" + command + " "); return; }
    if (command === "help") { setText("/"); return; }
    if (command === "model" || command === "permissions") { setText(""); setSettingsPanel({ kind: command, nonce: crypto.randomUUID() }); return; }
    if (["mention", "skills", "apps", "agents", "resume"].includes(command)) {
      composer.open(command === "mention" ? "file" : command === "skills" ? "skill" : command === "apps" ? "app" : "chat", command === "agents" || command === "resume" ? "switch" : "reference"); return;
    }
    if (command === "compact") { await action("session.compact", { requestId: crypto.randomUUID() }); return; }
    if (command === "fork" && onFork) { setText(""); onFork(argument || undefined); return; }
    if (command === "new" || command === "fork") { await action(command === "new" ? "session.new" : "session.fork", { ...(argument ? { name: argument } : {}), requestId: crypto.randomUUID() }); return; }
    if (command === "rename") {
      if (!argument) { setText("/rename "); setNotice("Type /rename followed by the new name"); return; }
      await action("session.rename", { name: argument, requestId: crypto.randomUUID() }); return;
    }
    if (command === "status") {
      const result = await action("session.inspect", { includeHistory: false }) as { name: string; workspace: string; status: string } | undefined;
      if (result) { setCommandResult(JSON.stringify({ name: result.name, workspace: result.workspace, status: result.status, settingsTarget: target, context: state.tokenUsage }, null, 2)); setText(""); }
      return;
    }
    if (command === "mcp") {
      const result = await action("session.mcp", {}) as { servers: { name: string; status: string; tools: number | null }[] } | undefined;
      if (result) { setCommandResult((claudeCommands ? "Last Claude session observation\n" : "") + (result.servers.length ? result.servers.map(server => `${server.name} · ${server.status} · ${server.tools ?? "?"} tools`).join("\n") : t("No MCP servers are configured in Office"))); setText(""); }
      return;
    }
    setError("Unsupported command. Type / to see available commands.");
  }
  useEffect(() => {
    dictatedSend.current = (message, revision) => {
      if (revision !== routeRevision || sendBlocked || state?.capabilities?.send === false) return;
      if (!uploadsRef.current.every(file => file.ref)) return;
      setPrediction(null);
      if (composer.handleCommand(message)) return;
      void action("session.send", { ...prepareComposerMessage(message), attachments: uploadsRef.current.map(file => file.ref), requestId: crypto.randomUUID() });
    };
    return () => { dictatedSend.current = null; };
  });
  const restoreSavedInput = (payload: SavedInputPayload) => {
    if (draftOwner.current !== threadId) return;
    if (actionBusy.current || edit || busy || settingsBusy || dictation.busy) throw new Error('Finish the current composer action before restoring saved input.');
    if (uploadsRef.current.length + payload.attachments.filter(ref=>!uploadsRef.current.some(f=>f.ref===ref)).length > 8) throw new Error('Current draft and saved input have more than eight attachments. Copy the text or remove attachments before restoring.');
    const recovered = savedInputDraft(payload), current = sessionDrafts.get(threadId) || '';
    setText(current + (current && recovered ? '\n\n' : '') + recovered);
    updateUploads([...uploadsRef.current,...payload.attachments.filter(ref=>!uploadsRef.current.some(f=>f.ref===ref)).map(savedAttachment)]);
    focusPending.current = true;
  };
  return <div onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); void addFiles(Array.from(event.dataTransfer.files)); } }} className="max-h-[60dvh] shrink-0 overflow-y-auto border-t border-white/10 bg-[#111b27] p-3 text-xs [padding-bottom:max(0.75rem,env(safe-area-inset-bottom))] md:px-4">
    <div className="mx-auto max-w-3xl">
    {target ? <SessionSettings key={`${threadId}:${state?.features?.accountVersion || 0}:${settingsPanel?.nonce || ""}`} client={client} threadId={threadId} target={target} providers={providers} routeRevision={routeRevision} onUpdated={applySettings} switchReason={switchReason} queueAvailable={state?.capabilities?.queue !== false} revision={state?.settingsRevision} connected={settingsConnected} disabled={busy || dictation.busy || voice.status !== "off" || Boolean(edit) || (routed && !settingsConnected)} active={Boolean(state?.activeTurnId)} onBusyChange={setSettingsBusy} onQueueModeChange={handleQueueModeChange} initialPanel={settingsPanel?.kind}>
      {state?.tokenUsage ? <SessionContextUsage usage={state.tokenUsage} client={client} threadId={threadId} canRefresh={canRefresh} disabled={!state?.connected} /> : null}
    </SessionSettings> : null}
    {handoff && target ? <p role="status" className="mb-2 text-amber-100">
      {t("The next message, including any pending inbox message, will share up to 24 recent messages (12,000 bytes of text) with {backend}. Earlier history stays read-only. Commands and voice are unavailable until then.", { backend: providerLabel(target.provider) })}
    </p> : null}
    {offline ? <p role="alert" className="mb-2 text-amber-100">{t("Backend not ready")}</p> : null}
    {incompatible ? <p role="alert" className="mb-2 text-amber-100">{t("This model cannot use all attachments or references. Remove them or switch models to send.")}</p> : null}
    {state?.userSends ? <SavedUserInputs key={threadId} client={client} threadId={threadId} summary={state.userSends} activeTurn={Boolean(state.activeTurnId)} disabled={busy || !state.connected} onRestore={restoreSavedInput} /> : null}
    {(state?.userSends?.reviewCount ?? state?.userSends?.count) ? <label className="mb-2 flex items-start gap-2 text-amber-100"><input type="checkbox" checked={acknowledgePending} onChange={e=>setAcknowledgePending(e.target.checked)} /><span>{t('I understand earlier input is not confirmed; send this new message separately.')}</span></label> : null}
    {edit ? <div className="mb-2 flex items-start gap-2 rounded-lg border border-amber-300/20 p-2 text-amber-100" role="status">
      <span className="min-w-0 flex-1">{t("Editing the whole interrupted turn ({count} inputs). Resend rewinds its conversation history. File and code changes remain.", { count: edit.inputCount })}</span>
      <button type="button" disabled={busy} className="shrink-0 underline disabled:opacity-40" onClick={cancelEdit}>{t(edit.outcome ? "Discard edit" : "Cancel edit")}</button>
    </div> : !handoff && state?.capabilities?.nativeConversationTools !== false && state?.connected && !state.activeTurnId && state.turnStatus === "interrupted" ? <button type="button" disabled={busy || settingsBusy || dictation.busy || voice.status !== "off"} onClick={() => void beginEdit()} className="mb-2 flex min-h-9 items-center gap-1 text-cyan-200 disabled:opacity-40"><PencilLine size={14} />{t("Edit interrupted turn")}</button> : null}
    <input ref={picker} type="file" accept={state?.features?.attachmentTypes?.join(",")} multiple className="hidden" aria-label={t("Choose attachments")} onChange={event => { void addFiles(Array.from(event.target.files || [])); event.target.value = ""; }} />
    {uploads.length ? <div className="mb-2 flex max-h-24 flex-wrap gap-2 overflow-y-auto" aria-label={t("Pending attachments")}>{uploads.map(file => <div key={file.id} className="flex max-w-full items-center gap-2 rounded-lg border border-white/15 bg-white/5 py-1 pl-2">
      <span className="min-w-0 truncate" title={file.name}>{file.name}</span><span className={file.error ? "text-rose-200" : "shrink-0 text-white/40"}>{file.error ? t(file.error) : (!file.ref ? t("Uploading…") : Math.max(1, Math.ceil(file.size / 1024)) + " KB")}</span>
      <button aria-label={t("Remove attachment {name}", { name: file.name })} disabled={busy} onClick={() => removeFile(file.id)} className="min-h-9 shrink-0 px-2 text-white/60"><X size={14} /></button>
    </div>)}</div> : null}
    {voice.visible && voice.threadId === threadId ? <div className="mb-3"><SessionVoiceCall voice={voice} /></div> : null}
    {state?.approvals.length ? <div className="mb-3 max-h-[32vh] space-y-3 overflow-y-auto" aria-label={t("Pending approvals")}>
      {state.approvals.map(request => <div key={request.requestId} className="rounded border border-amber-300/40 bg-amber-900/15 p-2">
        <p className="font-semibold text-amber-100">{request.kind === "file" ? t("File change approval") : request.kind === "command" ? t("Command execution approval") : t("This session needs your input")}</p>
        <pre className="my-2 max-h-40 overflow-auto whitespace-pre-wrap break-all text-[10px] text-white/80">{JSON.stringify(request.summary, null, 2)}{request.details ? `\n${request.details}` : ""}</pre>
        {request.supported ? <div className="flex gap-2">
          <button disabled={busy || state.capabilities?.approvals === false || request.submitted || !request.decisions.includes("accept")} onClick={() => void action("session.approval.reply", { requestId: request.requestId, decision: "accept" })} className="rounded border border-emerald-300/50 px-3 py-1 text-emerald-100 disabled:opacity-40">{t("Allow once")}</button>
          <button disabled={busy || state.capabilities?.approvals === false || request.submitted} onClick={() => void action("session.approval.reply", { requestId: request.requestId, decision: request.decisions.includes("decline") ? "decline" : "cancel" })} className="rounded border border-rose-300/50 px-3 py-1 text-rose-100 disabled:opacity-40">{request.decisions.includes("decline") ? t("Decline") : t("Cancel turn")}</button>
        </div> : <p className="text-amber-100">{t("This request is not supported in Office. Stop the task to cancel it.")}</p>}
      </div>)}
      {(state.approvalCount || 0) > state.approvals.length ? <p className="text-amber-100">{t("More requests will appear after these approvals are handled.")}</p> : null}
    </div> : null}
    {state?.questions?.map(request => <SessionQuestions key={threadId + request.requestId} client={client} threadId={threadId} request={request} />)}
    {!inputDisabled ? composer.menu : null}
    <div className="relative">
    <MentionsInput inputRef={setInputRef} inputComponent={ComposerTextarea} aria-label={t("Send to session")} aria-description={suggestedText ? t("Suggested next message. Use the Apply button or Tab to edit, or Send to submit.") : undefined} placeholder={suggestedText || t("Continue this session…")} rows={1} value={text} onMentionsChange={event => { setText(event.value); composer.onSelect(); }} onChange={event => { if (!composer.references.length) { setText(event.target.value); composer.onSelect(); } }} onSelect={composer.onSelect} onKeyDown={event => {
      if (composer.handleKeyDown(event)) return;
      if (suggestedText && !event.nativeEvent.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        if (event.key === "Tab") { event.preventDefault(); acceptPrediction(); return; }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setPrediction(null); return; }
      }
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
    }} onPaste={event => {
      event.stopPropagation();
      // Next delegates React events to document too. Stop the mention editor's
      // other listener on that same node from inserting this paste a second time.
      event.nativeEvent.stopImmediatePropagation();
      if (event.clipboardData.files.length) { event.preventDefault(); void addFiles(Array.from(event.clipboardData.files)); return; }
      // Dictation tools can restore the clipboard before Chrome's default paste
      // reads it again. Insert this event's text while keeping native undo/caret.
      const pasted = event.clipboardData.getData("text/plain");
      const rich = event.clipboardData.getData("text/react-mentions");
      const node = input.current!;
      const start = node.selectionStart, end = node.selectionEnd;
      if (edit && rich && referenceSerializer.findAll(rich).length) { event.preventDefault(); setError("Only ordinary text can be edited."); return; }
      if (rich && referenceSerializer.findAll(rich).length) { event.preventDefault(); composer.replaceRange(node.selectionStart, node.selectionEnd, rich, prepareComposerMessage(rich).message.length); return; }
      if (pasted && typeof document.execCommand === "function" && document.execCommand("insertText", false, pasted)) {
        event.preventDefault(); composer.replaceRange(start, end, pasted);
      }
    }} disabled={inputDisabled} className="office-mentions" classNames={{ control: "border-0 bg-transparent", input: `session-composer-input block w-full resize-none overflow-y-auto rounded-xl border border-white/15 px-3 py-2 text-base leading-6 text-white placeholder:text-white/35 focus:border-cyan-300/50 focus:outline-none disabled:opacity-50 ${suggestedText ? "pr-16" : ""}`, highlighter: "rounded-xl border border-transparent bg-black/20 px-3 py-2 text-base leading-6" }}>
      <Mention trigger={/(?!)/} data={[]} markup={referenceSerializer} displayTransform={(_id, display) => display || ""} className="bg-cyan-500/20" />
    </MentionsInput>
    {suggestedText ? <button type="button" aria-label={t("Apply suggestion")} aria-keyshortcuts="Tab" title={t("Apply suggestion (Tab)")} disabled={inputDisabled} onClick={acceptPrediction} className="absolute bottom-1.5 right-1.5 min-h-8 rounded-md border border-white/15 bg-[#182630] px-2 text-xs text-cyan-100 hover:bg-cyan-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300 disabled:opacity-40">{t("Apply")}</button> : null}
    </div>
    <div className="session-composer-actions mt-2">
      <div className="session-composer-tools flex shrink-0 items-center gap-1">
        {dictation.busy ? <button aria-label={t("Cancel recording")} title={t("Cancel recording (Esc)")} onClick={dictation.discard} className="grid h-10 w-10 place-items-center rounded-lg text-white/65 hover:bg-white/5"><X size={19} /></button> :
          <button aria-label={t("Add attachments")} title={t("Add attachments, drag files, or paste images")} disabled={Boolean(edit) || offline || state?.features?.attachments === false || busy || settingsBusy || !state?.connected} onClick={() => picker.current?.click()} className="grid h-10 w-10 place-items-center rounded-lg text-white/65 hover:bg-white/5 disabled:opacity-40"><Paperclip size={19} /></button>}
      </div>
      {dictation.busy ? <span role="status" className="session-composer-status min-w-0 truncate text-xs text-rose-200">
        {dictation.phase === "starting" ? t("Preparing microphone…") : dictation.phase === "transcribing" ? t("Transcribing…") : t("Recording · {time}", { time: `${Math.floor(dictation.seconds / 60)}:${String(Math.floor(dictation.seconds % 60)).padStart(2, "0")}` })}
      </span> : <span className="session-composer-status flex min-w-0 items-center gap-1 overflow-hidden text-xs text-white/45">
        <span role={statusAlert ? "status" : undefined} title={statusAlert ? statusText : undefined} className={statusAlert ? (faultLabel && faultWaiting ? "flex min-w-0 items-center gap-1 text-amber-200" : "flex min-w-0 items-center gap-1 truncate text-rose-300") : "hidden min-w-0 truncate sm:inline"}>{statusAlert ? <b aria-hidden="true">!</b> : null}<span className="truncate">{statusText}</span></span>
        {state?.connected && state.activeTurnId && typeof state.activeTurnStartedAt === "number" && Number.isFinite(state.activeTurnStartedAt) ? <span className="flex shrink-0 items-center gap-1">
          <span aria-hidden="true" className="hidden sm:inline">·</span>
          <SessionRunTimer key={`${threadId}:${state.activeTurnId}`} startedAt={state.activeTurnStartedAt} />
        </span> : null}
      </span>}
      <div className="session-composer-submit flex shrink-0 items-center gap-2">
        <button aria-label={recording ? t("Stop recording and transcribe") : t("Dictation")} title={!recording && dictationUnavailable ? t(dictationReason) : dictationShortcut === "off" ? t("Click to record. Enter: transcribe and send. Esc: cancel.") : t("Click to record. {shortcut}: tap to toggle, hold to dictate. Enter: transcribe and send. Esc: cancel.", { shortcut: dictationShortcutLabel(dictationShortcut) })} disabled={Boolean(edit) || (!recording && dictationUnavailable) || dictation.phase === "transcribing" || (!recording && (busy || settingsBusy || !state?.connected || voice.status !== "off"))} onClick={() => { if (recording) void stopDictation(); else void dictation.start(); }} className={"session-composer-audio grid h-10 w-10 place-items-center rounded-lg disabled:opacity-40 " + (dictation.phase === "recording" ? "animate-pulse bg-rose-900/40 text-rose-200" : "text-white/65 hover:bg-white/5")}><Mic size={19} /></button>
        {!dictation.busy ? <button aria-label={t("Voice chat")} title={nativeUnavailable || state?.features?.voice === false ? t("Live voice is not connected to the Office runtime yet") : t("Start an experimental voice call in this session")} disabled={Boolean(edit) || nativeUnavailable || state?.features?.voice === false || busy || settingsBusy || !state?.connected || dictation.busy || voice.status !== "off"} onClick={() => void voice.start(threadId)} className="session-composer-audio grid h-10 w-10 place-items-center rounded-lg text-white/65 hover:bg-white/5 disabled:opacity-40"><Headphones size={19} /></button> : null}
        {!target && state?.tokenUsage ? <SessionContextUsage usage={state.tokenUsage} above client={client} threadId={threadId} canRefresh={canRefresh} disabled={!state?.connected} /> : null}
        <button aria-label={showStop ? t("Stop") : canContinue ? t("Continue interrupted task") : recording ? t("Transcribe and send") : undefined} title={showStop ? t("Stop") : canContinue ? t("Continue interrupted task") : recording ? t("Transcribe and send (Enter)") : undefined}
          disabled={busy || (!showStop && settingsBusy) || !state?.connected || (showStop ? state.capabilities?.stop === false : !readyToSend)} onClick={showStop ? () => void action("session.stop", state?.capabilities?.nativeConversationTools === false && state.activeTurnId ? { turnId: state.activeTurnId } : {}) : send}
          className={showStop ? "session-composer-stop grid h-10 w-10 place-items-center rounded-lg text-rose-200 hover:bg-white/5 disabled:opacity-40" : "min-h-10 rounded-lg bg-cyan-700 px-4 text-sm text-white disabled:opacity-40"}>
          {showStop ? <Square size={15} fill="currentColor" aria-hidden="true" /> : busy ? t("Submitting…") : edit ? t("Confirm resend") : canContinue ? <Play size={18} fill="currentColor" aria-hidden="true" /> : dictation.busy ? t("Send") : state?.activeTurnId ? t(activeQueueMode === "queue" ? "Queue" : "Steer") : t("Send")}
        </button>
      </div>
    </div>

    {dictation.clip && !dictation.busy ? <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-white/55"><span>{t("Recording: {seconds} seconds · Kept", { seconds: Math.ceil(dictation.clip.seconds) })}</span>{dictation.transcriptionTime ? <span>{t(dictation.transcriptionTime.retry ? "Retry took {seconds} seconds" : "Transcription took {seconds} seconds", { seconds: dictation.transcriptionTime.seconds.toFixed(1) })}</span> : null}{dictation.phase === "error" ? <button disabled={dictationUnavailable || !state?.connected} title={dictationUnavailable ? t(dictationReason) : undefined} className="text-cyan-200 underline disabled:opacity-40" onClick={() => void dictation.retry()}>{t("Retry transcription")}</button> : null}<button className="underline" onClick={dictation.download}>{t("Download recording")}</button><button className="underline" onClick={dictation.clear}>{t("Clear recording")}</button></div> : null}
    {dictation.error ? <p role="alert" className="mt-1 text-xs text-amber-100">{t(dictation.error)}</p> : null}
    {notice ? <p role="status" className="mt-2 text-[10px] text-cyan-100">{t(notice)}</p> : null}
    {commandResult ? <section aria-label={t("Command result")} className="relative mt-2 rounded-lg border border-white/15 bg-black/15 p-3"><button aria-label={t("Close command result")} onClick={() => setCommandResult("")} className="absolute right-1 top-1 grid min-h-9 min-w-9 place-items-center"><X size={13} /></button><pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words pr-7 text-xs text-white/70">{commandResult}</pre></section> : null}
    {voice.error && voice.threadId === threadId ? <p role="alert" className="mt-2 break-words text-xs text-amber-100">{t(voice.error)}</p> : null}
    {error ? <p role="alert" className="mt-2 break-words text-[10px] text-amber-100">{t(error)}</p> : null}
    <SessionRecoveryDetails state={state} streamError={streamError} seconds={retrySeconds} />
    {streamError ? <p className="mt-1 text-xs text-amber-100"><button className="underline" onClick={() => void refresh.current?.()}>{t(streamError.kind === "transport" ? "Reconnect" : "Retry opening session")}</button></p> : null}
    </div>
  </div>;
}
