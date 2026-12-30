"use client";
import { useExperiencePreferences } from "@/features/ring-ship/useExperiencePreferences";

import {
  type ReactNode,
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import { MessageSquare, ChevronDown, ChevronLeft, ChevronRight, Maximize2, Minimize2, PanelLeft, X } from "lucide-react";
import type { OfficeAgent } from "@/features/retro-office/core/types";
import { getAgentActivity } from "@/features/retro-office/core/agentActivity";
import { AgentActivityIndicator } from "@/features/office/components/AgentActivityIndicator";
import { ScheduledTaskIndicator } from "@/features/office/components/ScheduledTaskIndicator";
import { OfficeConnectionScreen } from "@/features/office/components/OfficeConnectionScreen";
import { AgentDirectory } from "@/features/office/components/AgentDirectory";
import { HeadTaskOverview } from "@/features/office/components/HeadTaskOverview";
import { taskProgressAgentIds, headTaskRows } from "@/features/office/operations/headTaskOverview";
import { useCurrentAgentTasks, useTaskProgressHistory } from "@/features/office/hooks/useCurrentAgentTasks";
import type { AgentDirectoryView, DirectoryAgent } from "@/features/office/operations/agentDirectory";
import { TeaserDashboard } from "@/features/ring-ship/TeaserDashboard";
import { useAgentInterfaces } from "@/features/office/hooks/useAgentInterfaces";
import { useTeaserSolutions } from "@/features/office/hooks/useTeaserSolutions";
import { resolveAgentInterface, resolveTeaserTarget, type InterfaceAgent } from "@/lib/office/agent-interface";
import { TaskBoard } from "@/features/ring-ship/TaskBoard";
import { SessionTaskContext } from "@/features/office/components/SessionTaskContext";
import { ExistingSessionPanel } from "@/features/office/components/ExistingSessionPanel";
import { RetainedSessionPanels } from "@/features/office/components/RetainedSessionPanels";
import { SessionMessageLocation } from "@/features/office/components/SessionMessageLocation";
import type { MessageSearchTarget } from "@/features/office/components/MessageSearchResults";
import { useSessionVoice } from "@/features/office/components/useSessionVoice";
import { BackendUpdates } from "@/features/office/components/BackendUpdates";
import { useOfficeRuntimeStatus } from "@/features/office/components/OfficeRuntimeSwitch";
import { ImportantNotificationBrief, NotificationSettings } from "@/features/office/components/ImportantNotifications";
import { FloatingSessionVoice, SessionVoiceSettings } from "@/features/office/components/SessionVoice";
import { SessionListDivider } from "@/features/office/components/SessionListDivider";
import { SessionChatResizer } from "@/features/office/components/SessionChatResizer";
import { useSessionListLayout } from "@/features/office/hooks/useSessionListLayout";
import { CompanyActions } from "@/features/office/components/CompanyActions";
import { SHARED_PROJECT_ID } from "@/features/ring-ship/layout";
import { OfficeOnboarding } from "@/features/onboarding/components/OfficeOnboarding";
import { useCompletionReadState } from "@/features/office/hooks/useCompletionReadState";
import { useCompanyRosterSync } from "@/features/office/hooks/useCompanyRosterSync";
import { useOfficeOrganization } from "@/features/office/hooks/useOfficeOrganization";
import { OPEN_DEPARTMENT_ID } from "@/lib/office/organization";
import { DepartmentPanel, openDepartmentTab, type DepartmentPanelState } from "@/features/ring-ship/DepartmentPanel";
import { useFieldworkTasks } from "@/features/office/hooks/useFieldworkTasks";
import { loadCompanySnapshot, type RuntimeProviderOption } from "@/features/office/operations/loadCompanySnapshot";
import { organizeChatRoster, type ChatRosterEntry } from "@/features/office/operations/chatRoster";
import { dispatchFirefighter } from "@/features/office/operations/dispatchFirefighter";
import { FIREFIGHTER_DUCK_APPEARANCE } from "@/lib/avatars/duck";
import { GatewayConnectScreen } from "@/features/agents/components/GatewayConnectScreen";
import { useAgentStore, type AgentState } from "@/features/agents/state/store";
import {
  buildAgentMainSessionKey,
} from "@/lib/gateway/GatewayClient";
import { useRuntimeConnection } from "@/lib/runtime/useRuntimeConnection";
import {
  createStudioSettingsCoordinator,
  type StudioSettingsLoadOptions,
} from "@/lib/studio/coordinator";
import {
  resolveDeskAssignments,
  resolveOfficePreferencePublic,
  resolveStudioActiveFloorId,
  resolveStudioGatewayProfiles,
  type StudioGatewayAdapterType,
  type StudioGatewaySettings,
} from "@/lib/studio/settings";
import {
  createGatewayAgent,
  renameGatewayAgent,
  deleteGatewayAgent,
} from "@/lib/gateway/agentConfig";
import {
  runStudioBootstrapLoadOperation,
  executeStudioBootstrapLoadCommands,
} from "@/features/agents/operations/studioBootstrapOperation";
import { isGatewayDisconnectLikeError } from "@/lib/gateway/GatewayClient";
import {
  type SummaryPreviewSnapshot,
} from "@/features/agents/state/runtimeEventBridge";
import {
  isHeartbeatPrompt,
} from "@/lib/text/message-extract";
import { resolveOfficeIntentSnapshot } from "@/lib/office/deskDirectives";
import { cloneAgentPreferences } from "@/lib/office/clone";
import { type CompanyRoster } from "@/features/retro-office/core/companyLayout";
import { OfficeFloorNav } from "@/features/office/components/OfficeFloorNav";
import { OfficeSceneBoundary } from "@/features/office/components/OfficeSceneBoundary";
import { AgentChatPanel } from "@/features/agents/components/AgentChatPanel";
import { useOfficeFloorRuntimePersistence } from "@/features/office/hooks/useOfficeFloorRuntimePersistence";
import {
  buildFloorRosterState,
  createFloorRosterCache,
} from "@/lib/office/floorRoster";
import {
  getOfficeFloor,
  listOfficeFloorsForProvider,
  resolveActiveOfficeFloorId,
  type FloorId,
  type FloorProvider,
} from "@/lib/office/floors";
import {
  AgentEditorModal,
  type AgentEditorSection,
} from "@/features/agents/components/AgentEditorModal";
import { AgentCreateWizardModal } from "@/features/agents/components/AgentCreateWizardModal";
import type { AgentIdentityValues } from "@/features/agents/components/AgentIdentityFields";
import { useChatInteractionController } from "@/features/agents/operations/useChatInteractionController";
import {
  applyCreateAgentBootstrapPermissions,
  CREATE_AGENT_DEFAULT_PERMISSIONS,
} from "@/features/agents/operations/createAgentBootstrapOperation";
import { planAgentSettingsMutation } from "@/features/agents/operations/agentSettingsMutationWorkflow";

import {
  buildQueuedMutationBlock,
  runAgentConfigMutationLifecycle,
  runCreateAgentMutationLifecycle,
  type CreateAgentBlockState,
} from "@/features/agents/operations/mutationLifecycleWorkflow";
import { useConfigMutationQueue } from "@/features/agents/operations/useConfigMutationQueue";

import {
  buildGatewayModelChoices,
  type GatewayModelChoice,
} from "@/lib/gateway/models";
import type { GatewayModelPolicySnapshot } from "@/lib/gateway/models";
import {
  createDefaultAgentAvatarProfile,
  type AgentAvatarProfile,
} from "@/lib/avatars/profile";
import {
  createEmptyPersonalityDraft,
  serializePersonalityFiles,
  type PersonalityBuilderDraft,
} from "@/lib/agents/personalityBuilder";
import { writeGatewayAgentFiles } from "@/lib/gateway/agentFiles";
import { randomUUID } from "@/lib/uuid";
import { CompanyBuilderModal } from "@/features/company-builder/components/CompanyBuilderModal";
import {
  buildGenerateCompanyPlanPrompt,
  buildImproveCompanyBriefPrompt,
  buildStoredCompanySnapshot,
  parseCompanyPlanFromAssistantText,
} from "@/features/company-builder/planning";
import {
  buildCompanyRolePermissionsDraft,
  resolveCompanyPlanningAgent,
  runOpenClawPlanningPrompt,
} from "@/features/company-builder/operations/companyBuilderGateway";
import { runCompanyBootstrapOperation } from "@/features/company-builder/operations/companyBootstrapOperation";
import type {
  CompanyBuilderInput,
  CompanyBuilderPlan,
} from "@/features/company-builder/types";
import {
  OnboardingWizard,
  useOnboardingState,
} from "@/features/onboarding";
import { useStudioOfficePreference } from "@/hooks/useStudioOfficePreference";
import {
  buildOfficeAnimationState,
  clearOfficeAnimationTriggerHold,
  createOfficeAnimationTriggerState,
  reconcileOfficeAnimationTriggerState,
  reduceOfficeAnimationTriggerEvent,
  type OfficePhoneCallRequest,
  type OfficeTextMessageRequest,
} from "@/lib/office/eventTriggers";
import type { MockPhoneCallScenario } from "@/lib/office/call/types";
import type { MockTextMessageScenario } from "@/lib/office/text/types";
import {
  buildOfficeDeskMonitor,
  type OfficeDeskMonitor,
} from "@/lib/office/deskMonitor";
import { useUiText } from "@/lib/i18n/ui-language";

function OfficeLoading({ ship = false }: { ship?: boolean }) {
  const t = useUiText();
  return <div className="flex h-full items-center justify-center text-sm text-cyan-100">
    <div className="text-center"><p>{t(ship ? "Assembling the ship…" : "3D office is loading…")}</p>
      {/* Full navigation deliberately escapes a stalled 3D page. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className="mt-3 inline-block underline" href="/agents">{t("Open chat")}</a>
    </div>
  </div>;
}

// Keep gateway/chat startup independent of WebGL and model loading.
const RetroOffice3D = dynamic(
  () => import("@/features/retro-office/RetroOffice3D").then((module) => module.RetroOffice3D),
  {
    ssr: false,
    loading: () => <OfficeLoading />,
  },
);

const RingShipOffice = dynamic(
  () => import("@/features/ring-ship/RingShipOffice").then(module => module.RingShipOffice),
  { ssr: false, loading: () => <OfficeLoading ship /> },
);

const stringToColor = (str: string) => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  const c = (hash & 0x00ffffff).toString(16).toUpperCase();
  return "#" + "00000".substring(0, 6 - c.length) + c;
};

const ITEMS = [
  "globe",
  "books",
  "coffee",
  "palette",
  "camera",
  "waveform",
  "shield",
  "fire",
  "plant",
  "laptop",
];
const GYM_WORKOUT_LATCH_MS = 60_000;
const MAIN_AGENT_ID = "main";
const DEMO_MAIN_SESSION_KEY = buildAgentMainSessionKey(MAIN_AGENT_ID, "main");
const createDemoMainAgentSeed = (): {
  agentId: string;
  name: string;
  runtimeName: string;
  identityName: string;
  sessionDisplayName: string;
  role: string;
  sessionKey: string;
  avatarSeed: string;
  avatarProfile: AgentAvatarProfile;
  model: string;
  thinkingLevel: string;
  toolCallingEnabled: boolean;
  showThinkingTraces: boolean;
} => ({
  agentId: MAIN_AGENT_ID,
  name: "Main",
  runtimeName: "Claw3D Demo",
  identityName: "Main",
  sessionDisplayName: "Main",
  role: "assistant",
  sessionKey: DEMO_MAIN_SESSION_KEY,
  avatarSeed: MAIN_AGENT_ID,
  avatarProfile: createDefaultAgentAvatarProfile(MAIN_AGENT_ID),
  model: "demo/main",
  thinkingLevel: "medium",
  toolCallingEnabled: false,
  showThinkingTraces: false,
});
const MAX_OPENCLAW_LOG_ENTRIES = 200;
const MAX_OPENCLAW_AGENT_OUTPUT_LINES = 12;

type OpenClawLogEntry = {
  id: string;
  timestamp: string;
  eventName: string;
  eventKind: string;
  summary: string;
  role: string | null;
  messageText: string | null;
  thinkingText: string | null;
  streamText: string | null;
  toolText: string | null;
  payloadText: string;
};

type PreparedPhoneCallEntry = {
  requestKey: string;
  scenario: MockPhoneCallScenario;
};

type PreparedTextMessageEntry = {
  requestKey: string;
  scenario: MockTextMessageScenario;
};

type OfficeDeleteMutationBlockState = {
  kind: "delete-agent";

  agentId: string;
  agentName: string;
  phase: "queued" | "mutating" | "awaiting-restart";
  startedAt: number;
  sawDisconnect: boolean;
};

type PendingFloorRuntimeSwitch = {
  floorId: FloorId;
  adapterType: StudioGatewayAdapterType;
  gatewayUrl: string;
  token: string;
};

type PhoneCallSpeakPayload = {
  agentId: string;
  requestKey: string;
  scenario: MockPhoneCallScenario;
};

const createOpenClawLogEntry = (params: {
  eventName: string;
  eventKind: string;
  summary: string;
  payload?: unknown;
  role?: string | null;
  messageText?: string | null;
  thinkingText?: string | null;
  streamText?: string | null;
  toolText?: string | null;
}): OpenClawLogEntry => ({
  id: randomUUID(),
  timestamp: formatOpenClawTimestamp(Date.now()),
  eventName: params.eventName,
  eventKind: params.eventKind,
  summary: params.summary,
  role: params.role ?? null,
  messageText: params.messageText ?? null,
  thinkingText: params.thinkingText ?? null,
  streamText: params.streamText ?? null,
  toolText: params.toolText ?? null,
  payloadText: safeJsonStringify(params.payload ?? null),
});

const formatOpenClawTimestamp = (timestampMs: number) => {
  const date = new Date(timestampMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
};

const formatOpenClawValue = (value: string | null | undefined) => {
  const trimmed = value?.trim() ?? "";
  return trimmed || "-";
};

const buildPhoneCallOutputLine = (text: string) => `[phone booth] ${text}`;
const buildTextMessageOutputLine = (text: string) => `[messaging booth] ${text}`;

const buildIdentityFileDraft = (identity: AgentIdentityValues) => {
  const draft = createEmptyPersonalityDraft();
  draft.identity = {
    ...draft.identity,
    ...identity,
  };
  return serializePersonalityFiles(draft);
};

const resolveOfficeMutationGuardMessage = (guardReason?: string) => {
  if (guardReason === "not-connected") {
    return "Connect to the gateway before changing the office fleet.";
  }
  if (guardReason === "create-block-active") {
    return "Finish the active agent creation before starting another fleet change.";
  }
  if (guardReason === "rename-block-active") {
    return "Finish the active rename before changing the office fleet.";
  }
  if (guardReason === "delete-block-active") {
    return "Finish the active deletion before changing the office fleet.";
  }
  return "The office fleet is busy right now.";
};

const safeJsonStringify = (value: unknown) => {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch (error) {
    return `[unserializable payload: ${error instanceof Error ? error.message : "unknown error"}]`;
  }
};

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const renderOpenClawHighlightedText = (
  value: string,
  query: string,
): ReactNode => {
  if (!query) return value;
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return value;
  const pattern = new RegExp(`(${escapeRegExp(trimmedQuery)})`, "gi");
  return value.split(pattern).map((part, index) =>
    part.toLowerCase() === trimmedQuery.toLowerCase() ? (
      <mark
        key={`${part}-${index}`}
        className="rounded bg-amber-300/25 px-0.5 text-amber-100"
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
};

const getDeterministicItem = (id: string) => {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  return ITEMS[Math.abs(hash) % ITEMS.length];
};

const mapAgentToOffice = (agent: AgentState): OfficeAgent => {
  if (agent.status === "error") {
    return {
      id: agent.agentId,
      name: agent.name || "Unknown",
      subtitle: agent.role ?? null,
      status: "error",
      color: stringToColor(agent.agentId),
      item: getDeterministicItem(agent.agentId),
      avatarProfile: agent.avatarProfile ?? null,
    };
  }
  const isWorking = agent.status === "running" || Boolean(agent.runId);
  return {
    id: agent.agentId,
    name: agent.name || "Unknown",
    subtitle: agent.role ?? null,
    status: isWorking ? "working" : "idle",
    retrying: Boolean(agent.retrying),
    lastActivityAt: Math.max(agent.lastActivityAt ?? 0, agent.lastAssistantMessageAt ?? 0),
    color: stringToColor(agent.agentId),
    item: getDeterministicItem(agent.agentId),
    avatarProfile: agent.avatarProfile ?? null,
  };
};

type ChatHistoryResult = {
  messages?: Array<Record<string, unknown>>;
};

type SessionsListEntry = {
  key?: string;
  updatedAt?: number | null;
  origin?: { label?: string | null } | null;
};

type SessionsListResult = {
  sessions?: SessionsListEntry[];
};

type SessionsPreviewItem = {
  role?: string;
  text?: string;
};

type SessionsPreviewEntry = {
  key?: string;
  status?: string;
  items?: SessionsPreviewItem[];
};

type SessionsPreviewResult = {
  previews?: SessionsPreviewEntry[];
};

type HistoryInferenceResult = {
  inferredRunning: boolean;
  lastRole: string;
  lastText: string;
  messageCount: number;
};

type OfficeDebugRow = {
  agentId: string;
  name: string;
  storeStatus: AgentState["status"];
  runId: string | null;
  inferredRunning: boolean;
  lastRole: string;
  lastText: string;
  messageCount: number;
  detectedSessionKey: string;
  inspectedSessions: string;
  inferenceSource: string;
  at: string;
};

type OfficeFeedEvent = {
  id: string;
  name: string;
  text: string;
  ts: number;

};

const normalizeOfficeFeedText = (
  value: string | null | undefined,
  maxChars?: number,
): string => {
  const normalized = (value ?? "")
    .replace(/([.!?])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  const deduped = (normalized.match(/[^.!?]+[.!?]?/g) ?? [])
    .map((fragment) => fragment.trim())
    .filter((fragment, index, fragments) => {
      if (!fragment) return false;
      const normalizedFragment = fragment
        .toLowerCase()
        .replace(/[—–-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return (
        fragments.findIndex((entry) => {
          const normalizedEntry = entry
            .toLowerCase()
            .replace(/[—–-]/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return normalizedEntry === normalizedFragment;
        }) === index
      );
    })
    .join(" ")
    .trim();
  const finalText = deduped || normalized;
  if (!finalText) return "";
  if (
    typeof maxChars !== "number" ||
    !Number.isFinite(maxChars) ||
    maxChars <= 0
  ) {
    return finalText;
  }
  if (finalText.length <= maxChars) return finalText;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
};

const resolveHistoryInference = (
  messages: Array<Record<string, unknown>>,
): HistoryInferenceResult => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    const role = typeof entry.role === "string" ? entry.role : "";
    if (role === "system" || role === "tool" || role === "toolResult") continue;
    const text =
      typeof entry.text === "string"
        ? entry.text.trim()
        : typeof entry.content === "string"
          ? entry.content.trim()
          : "";
    if (role === "assistant") {
      return {
        inferredRunning: false,
        lastRole: "assistant",
        lastText: text.slice(0, 120),
        messageCount: messages.length,
      };
    }
    if (role === "user") {
      const rawText = typeof entry.text === "string" ? entry.text : text;
      if (rawText && isHeartbeatPrompt(rawText)) continue;
      return {
        inferredRunning: true,
        lastRole: "user",
        lastText: rawText.slice(0, 120),
        messageCount: messages.length,
      };
    }
  }
  return {
    inferredRunning: false,
    lastRole: "none",
    lastText: "",
    messageCount: messages.length,
  };
};

const inferRunningFromAgentSessions = async (params: {
  client: {
    call: <T = unknown>(method: string, args: unknown) => Promise<T>;
  };
  agentId: string;
}): Promise<{
  inferredRunning: boolean;
  sessionKey: string;
  lastRole: string;
  lastText: string;
  messageCount: number;
  latestSessionUpdatedAtMs: number;
  inspectedSessions: string[];
  inferenceSource: string;
}> => {
  const sessionsResult = await params.client.call<SessionsListResult>(
    "sessions.list",
    {
      agentId: params.agentId,
      includeGlobal: false,
      includeUnknown: true,
      limit: 8,
    },
  );
  const sessions = (
    Array.isArray(sessionsResult.sessions) ? sessionsResult.sessions : []
  )
    .filter(
      (entry) => typeof entry.key === "string" && entry.key.trim().length > 0,
    )
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, 4);
  const latestSessionUpdatedAtMs =
    typeof sessions[0]?.updatedAt === "number" &&
    Number.isFinite(sessions[0].updatedAt)
      ? sessions[0].updatedAt
      : 0;
  const inspectedSessions = sessions.map((entry) => {
    const key = entry.key?.trim() ?? "";
    const label = entry.origin?.label?.trim() ?? "";
    const updatedAt =
      typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
        ? new Date(entry.updatedAt).toISOString()
        : "n/a";
    const base = label ? `${key} [${label}]` : key;
    return `${base} @${updatedAt}`;
  });
  const sessionKeys = sessions
    .map((entry) => entry.key?.trim() ?? "")
    .filter((key) => key.length > 0);

  if (sessionKeys.length > 0) {
    const previewResult = await params.client.call<SessionsPreviewResult>(
      "sessions.preview",
      {
        keys: sessionKeys,
        limit: 8,
        maxChars: 240,
      },
    );
    const previews = Array.isArray(previewResult.previews)
      ? previewResult.previews
      : [];
    for (const preview of previews) {
      const key = typeof preview.key === "string" ? preview.key.trim() : "";
      const items = Array.isArray(preview.items) ? preview.items : [];
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index];
        if (!item) continue;
        const role = typeof item.role === "string" ? item.role : "";
        const text = typeof item.text === "string" ? item.text.trim() : "";
        if (role === "system" || role === "tool" || role === "toolResult") {
          continue;
        }
        if (role === "assistant") break;
        if (role === "user") {
          if (text && isHeartbeatPrompt(text)) continue;
          return {
            inferredRunning: true,
            sessionKey: key,
            lastRole: "user",
            lastText: text.slice(0, 120),
            messageCount: items.length,
            latestSessionUpdatedAtMs,
            inspectedSessions,
            inferenceSource: "sessions.preview.user-tail",
          };
        }
      }
    }
  }

  for (const session of sessions) {
    const key = session.key?.trim() ?? "";
    if (!key) continue;
    const history = await params.client.call<ChatHistoryResult>(
      "chat.history",
      {
        sessionKey: key,
        limit: 24,
      },
    );
    const messages = Array.isArray(history.messages) ? history.messages : [];
    const inference = resolveHistoryInference(messages);
    if (inference.inferredRunning) {
      return {
        inferredRunning: true,
        sessionKey: key,
        lastRole: inference.lastRole,
        lastText: inference.lastText,
        messageCount: inference.messageCount,
        latestSessionUpdatedAtMs,
        inspectedSessions,
        inferenceSource: "chat.history.user-tail",
      };
    }
  }

  return {
    inferredRunning: false,
    sessionKey: "",
    lastRole: "assistant",
    lastText: "",
    messageCount: 0,
    latestSessionUpdatedAtMs,
    inspectedSessions,
    inferenceSource: "none",
  };
};

type OfficeScreenProps = {
  showOpenClawConsole?: boolean;
};

export function OfficeScreen({
  showOpenClawConsole = true,
}: OfficeScreenProps) {
  const t = useUiText();
  // Patch Hermes Phase 2: avoid useSearchParams() at component root — it
  // suspends during hydration in Next.js dev mode and keeps the parent
  // Suspense fallback stuck on "Loading...". Use a sync useMemo so
  // debugEnabled is stable across renders (state+useEffect caused a
  // re-render cascade through downstream useCallbacks).
  const debugEnabled = useMemo(() => {
    if (typeof window === "undefined") return false;
    return new URLSearchParams(window.location.search).get("officeDebug") === "1";
  }, []);
  const [settingsCoordinator] = useState(() =>
    createStudioSettingsCoordinator(),
  );
  const {
    client,
    provider,
    status,
    connectPromptReady,
    shouldPromptForConnect,
    gatewayUrl,
    token,
    selectedAdapterType,
    detectedAdapterType,
    activeAdapterType,
    adapterProfiles,
    localGatewayDefaults,
    error: gatewayError,
    connect,
    disconnect,
    useLocalGatewayDefaults,
    setGatewayUrl,
    setToken,
    setSelectedAdapterType,
    supportsCapability,
  } =
    useRuntimeConnection(settingsCoordinator);
  const voice = useSessionVoice(client);

  const runtimeSupportsModels = supportsCapability("models");
  const { state, dispatch, hydrateAgents, setError, setLoading } =
    useAgentStore();
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [didAttemptGatewayConnect, setDidAttemptGatewayConnect] = useState(false);
  const [clockTick, setClockTick] = useState(0);
  const [debugRows, setDebugRows] = useState<OfficeDebugRow[]>([]);
  const [feedEvents, setFeedEvents] = useState<OfficeFeedEvent[]>([]);
  const officeAgentCacheRef = useRef<
    Map<
      string,
      {
        agent: AgentState;
        deskHeld: boolean;
        gymHeld: boolean;
        latchedWorking: boolean;
        officeAgent: OfficeAgent;
        phoneBoothHeld: boolean;
        qaHeld: boolean;
        smsBoothHeld: boolean;
      }
    >
  >(new Map());
  const officeAgentsListRef = useRef<OfficeAgent[]>([]);
  const deskMonitorCacheRef = useRef<
    Map<string, { agent: AgentState; monitor: OfficeDeskMonitor }>
  >(new Map());
  const [openClawLogEntries, setOpenClawLogEntries] = useState<
    OpenClawLogEntry[]
  >([]);
  const [openClawConsoleCollapsed, setOpenClawConsoleCollapsed] =
    useState(true);
  const [openClawConsoleSearch, setOpenClawConsoleSearch] = useState("");
  const [openClawConsoleCopyStatus, setOpenClawConsoleCopyStatus] = useState<
    "idle" | "copied" | "error"
  >("idle");

  const [officeTriggerState, setOfficeTriggerState] = useState(() =>
    createOfficeAnimationTriggerState(),
  );

  const prevAssistantPreviewRef = useRef<
    Record<string, { ts: number; text: string }>
  >({});
  const [runCountByAgentId, setRunCountByAgentId] = useState<
    Record<string, number>
  >({});
  const [lastSeenByAgentId, setLastSeenByAgentId] = useState<
    Record<string, number>
  >({});

  const [gymCooldownUntilByAgentId, setGymCooldownUntilByAgentId] = useState<
    Record<string, number>
  >({});
  const prevImmediateGymHoldRef = useRef<Record<string, boolean>>({});
  const [monitorAgentId, setMonitorAgentId] = useState<string | null>(null);
  const [githubReviewAgentId, setGithubReviewAgentId] = useState<string | null>(
    null,
  );
  const [qaTestingAgentId, setQaTestingAgentId] = useState<string | null>(null);
  const gatewayConfigSnapshot = useRef<GatewayModelPolicySnapshot | null>(null);
  const loadAgentsInFlightRef = useRef<Promise<void> | null>(null);
  const connectionEpochRef = useRef(0);
  const lastLoadAgentsStartedAtRef = useRef(0);
  const lastGatewayActivityAtRef = useRef(0);
  const stateRef = useRef(state);
  const officeTriggerStateRef = useRef(officeTriggerState);

  const [chatOpen, setChatOpen] = useState(false);
  const [returnRequest, setReturnRequest] = useState<{ agentId: string; requestId: string } | null>(null);
  const [cloneRequest, setCloneRequest] = useState<{ agentId: string; requestId: string; name?: string; lastTurnId?: string } | null>(null);
  const cloneFinished = useCallback(() => setCloneRequest(null), [setCloneRequest]);
  const archiveSession = useCallback(async (threadId: string, requestId: string) => {
    const result = await client.call("session.archive", { threadId, requestId }) as {threadId:string;archived:boolean};
    if (result.threadId !== threadId || !result.archived) throw new Error("原会话归档尚未确认");
  }, [client]);
  const returnFinished = useCallback(() => setReturnRequest(null), []);
  const sessionView = process.env.NEXT_PUBLIC_CLAW3D_SESSION_VIEW === "1";
  const { container: sessionListContainer, containerRef: attachSessionList, overlay: sessionListOverlay, update: resizeSessionList,
    collapsed: chatRosterCollapsed, setCollapsed: setChatRosterCollapsed, openChat: openSpecificChat } = useSessionListLayout(sessionView);
  const dismissSessionList = () => {
    setChatRosterCollapsed(true);
    requestAnimationFrame(() => {
      const toggles = sessionListContainer.current?.querySelectorAll<HTMLButtonElement>('button[aria-controls="session-chat-list"]');
      [...(toggles || [])].find(button => button.getClientRects().length)?.focus({ preventScroll: true });
    });
  };
  const [directoryView, setDirectoryView] = useState<AgentDirectoryView>("organization");
  const [teaserBoardOpen, setTeaserBoardOpen] = useState(false);
  const [taskBoardRequest, setTaskBoardRequest] = useState<{ id?: string; phaseId?: string } | null>(null);
  const openTaskDetails = useCallback((id: string, phaseId?: string) => setTaskBoardRequest({ id, phaseId }), [setTaskBoardRequest]);
  const [messageSelection, setMessageSelection] = useState<{ gateway: string; target: MessageSearchTarget } | null>(null);
  const messageTarget = messageSelection?.gateway === gatewayUrl ? messageSelection.target : null;
  const [chatExpanded, setChatExpanded] = useState(false);
  const openSessionWorkspace = useCallback(() => setChatExpanded(true), []);
  const [chatViewport, setChatViewport] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    if (!sessionView || !chatOpen) return;
    const viewport = window.visualViewport;
    const update = () => setChatViewport(window.innerWidth < 768 && viewport ? { height: viewport.height, top: viewport.offsetTop } : null);
    update();
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => { window.removeEventListener("resize", update); viewport?.removeEventListener("resize", update); viewport?.removeEventListener("scroll", update); };
  }, [chatOpen, sessionView]);
  const [sessionSearch, setSessionSearch] = useState("");
  const [companyRoster, setCompanyRoster] = useState<CompanyRoster | null>(null);
  const [organizationRefreshVersion, setOrganizationRefreshVersion] = useState(0);
  const bumpOrganizationRefresh = useCallback(() => setOrganizationRefreshVersion(version => version + 1), []);
  const organizationNames = useMemo(() => new Map(state.agents.map(agent => [agent.agentId, agent.name || agent.agentId])), [state.agents]);
  const organizationState = useOfficeOrganization({ roster: companyRoster, names: organizationNames, coordinator: settingsCoordinator, gatewayUrl, enabled: sessionView && status === "connected", refreshVersion: organizationRefreshVersion });
  const agentInterfaces = useAgentInterfaces(settingsCoordinator, gatewayUrl, sessionView && status === "connected");
  const interfaceRoster = useMemo<InterfaceAgent[]>(() => (companyRoster?.members || []).flatMap(member => {
    const agent = state.agents.find(item => item.agentId === member.id);
    return agent ? [{ id: member.id, name: agent.name || member.id, status: agent.status, needsInput: agent.needsInput }] : [];
  }), [companyRoster, state.agents]);
  const teaserResolution = resolveTeaserTarget(interfaceRoster, agentInterfaces.interfaces, agentInterfaces.loaded && agentsLoaded && !!companyRoster);
  const teaserTarget = status === "connected" ? teaserResolution.target : null;
  const teaserTargetOwner = useRef({ gateway: gatewayUrl, target: teaserTarget });
  useLayoutEffect(() => { teaserTargetOwner.current = { gateway: gatewayUrl, target: teaserTarget }; }, [gatewayUrl, teaserTarget]);
  const getTeaserTarget = useCallback(() => teaserTargetOwner.current.gateway === gatewayUrl ? teaserTargetOwner.current.target : null, [gatewayUrl]);
  const teaserSolutions = useTeaserSolutions(client, gatewayUrl, getTeaserTarget);
  const [organizationFocus, setOrganizationFocus] = useState<{ id: string; request: number } | null>(null);
  const [departmentPanel, setDepartmentPanel] = useState<DepartmentPanelState>({ open: false, selectedId: null, tabs: [] });
  const openDepartment = (id?: string) => {
    const target = id === undefined ? undefined : organizationState.departments?.some(department => department.id === id) ? id : OPEN_DEPARTMENT_ID;
    setDepartmentPanel(previous => openDepartmentTab(previous, target));
  };
  const openDepartmentResource = (id: string, page: NonNullable<DepartmentPanelState["page"]>) => {
    if (!organizationState.departments?.some(department => department.id === id)) return;
    setDepartmentPanel(previous => openDepartmentTab(previous, id, page));
  };
  const organization = { ...organizationState, openDepartment, openDepartmentResource, focusRequest: organizationFocus, focusPerson: (id: string) => {
    setDirectoryView("organization"); setChatRosterCollapsed(false); setSessionSearch(""); setChatOpen(true);
    setOrganizationFocus(previous => ({ id, request: (previous?.request || 0) + 1 }));
  } };
  const [companyCreationAvailable, setCompanyCreationAvailable] = useState(false);
  const [runtimeProviders, setRuntimeProviders] = useState<RuntimeProviderOption[]>([]);
  const runtimeStatus = useOfficeRuntimeStatus(client, sessionView);
  const activeRuntimeProvider = runtimeStatus?.target.id;
  const backends = runtimeStatus?.providers;
  const codex = backends?.find(p => p.id === "codex" && p.enabled && p.ready);
  const codexReady = backends ? Boolean(codex) : activeRuntimeProvider === "codex";
  const creationProviders = backends
    ? runtimeProviders.filter(option => backends.some(p => p.id === option.id && p.enabled && p.ready))
    : runtimeProviders;
  const OfficeScene = sessionView ? RingShipOffice : RetroOffice3D;
  const [selectedChatAgentId, setSelectedChatAgentId] = useState<string | null>(
    null,
  );

  const [agentEditorAgentId, setAgentEditorAgentId] = useState<string | null>(null);
  const [agentEditorInitialSection, setAgentEditorInitialSection] =
    useState<AgentEditorSection>("avatar");
  const [createAgentWizardNonce, setCreateAgentWizardNonce] = useState(0);
  const [createAgentWizardOpen, setCreateAgentWizardOpen] = useState(false);
  const [createAgentBusy, setCreateAgentBusy] = useState(false);
  const [createAgentModalError, setCreateAgentModalError] = useState<string | null>(
    null,
  );
  const [companyBuilderOpen, setCompanyBuilderOpen] = useState(false);
  const [companyBuilderNonce, setCompanyBuilderNonce] = useState(0);
  const [companyBuilderBusy, setCompanyBuilderBusy] = useState(false);
  const [companyBuilderError, setCompanyBuilderError] = useState<string | null>(null);
  const [companyBuilderStatusLine, setCompanyBuilderStatusLine] = useState<string | null>(null);
  const [companyBuilderInput, setCompanyBuilderInput] = useState<CompanyBuilderInput>({
    businessDescription: "",
    improvedBrief: "",
  });
  const [lastCompanyPlan, setLastCompanyPlan] = useState<CompanyBuilderPlan | null>(null);
  const [companyCreatedSignal, setCompanyCreatedSignal] = useState(0);
  const [createdCompanyName, setCreatedCompanyName] = useState<string | null>(null);
  const [officeCameraCenterSignal, setOfficeCameraCenterSignal] = useState(0);
  const [createAgentBlock, setCreateAgentBlock] =
    useState<CreateAgentBlockState | null>(null);
  const [deleteAgentBlock, setDeleteAgentBlock] =
    useState<OfficeDeleteMutationBlockState | null>(null);
  const [preparedPhoneCallsByAgentId, setPreparedPhoneCallsByAgentId] = useState<
    Record<string, PreparedPhoneCallEntry>
  >({});
  const [preparedTextMessagesByAgentId, setPreparedTextMessagesByAgentId] = useState<
    Record<string, PreparedTextMessageEntry>
  >({});
  const promptedPhoneCallKeysRef = useRef<Set<string>>(new Set());
  const preparedPhoneCallKeysRef = useRef<Set<string>>(new Set());
  const spokenPhoneCallKeysRef = useRef<Set<string>>(new Set());
  const promptedTextMessageKeysRef = useRef<Set<string>>(new Set());
  const preparedTextMessageKeysRef = useRef<Set<string>>(new Set());
  const [deskAssignmentByDeskUid, setDeskAssignmentByDeskUid] = useState<
    Record<string, string>
  >({});
  const [activeFloorId, setActiveFloorId] = useState<FloorId>("lobby");
  const [pendingFloorRuntimeSwitch, setPendingFloorRuntimeSwitch] =
    useState<PendingFloorRuntimeSwitch | null>(null);

  const didAutoNavigateFromLobbyRef = useRef(false);
  const [floorRosterCache, setFloorRosterCache] = useState(() =>
    createFloorRosterCache(),
  );
  const activeFloorIdRef = useRef<FloorId>("lobby");
  const floorRosterCacheRef = useRef(floorRosterCache);
  const [gatewayModels, setGatewayModels] = useState<GatewayModelChoice[]>([]);

  const [danceUntilByAgentId, setDanceUntilByAgentId] = useState<Record<string, number>>({});

  // Auto-open jukebox panel for legacy direct-auth callbacks.

  const { showOnboarding, completeOnboarding, resetOnboarding } =
    useOnboardingState();
  const [forceShowOnboarding, setForceShowOnboarding] = useState(false);
  const activeFloor = useMemo(
    () => getOfficeFloor(resolveActiveOfficeFloorId(activeFloorId)),
    [activeFloorId],
  );

  const experience = useExperiencePreferences(settingsCoordinator, sessionView);
  useEffect(() => {
    activeFloorIdRef.current = activeFloorId;
  }, [activeFloorId]);

  useEffect(() => {
    floorRosterCacheRef.current = floorRosterCache;
  }, [floorRosterCache]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const settings = await settingsCoordinator.loadSettings({ maxAgeMs: 30_000 });
        if (!settings || cancelled) return;
        setActiveFloorId(resolveStudioActiveFloorId(settings));
      } catch (error) {
        if (!cancelled) {
          console.error("Failed to load active floor preference.", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settingsCoordinator]);

  // Reset auto-navigate flag when disconnected so the next connection can navigate again.
  useEffect(() => {
    if (status !== "connected" && status !== "connecting") {
      didAutoNavigateFromLobbyRef.current = false;
    }
  }, [status]);

  // Auto-navigate away from lobby when a real adapter connects.
  // Uses a ref flag so the effect can
  // re-run when detectedAdapterType arrives in a later render (after status
  // already flipped to "connected").
  useEffect(() => {
    if (status !== "connected") return;
    if (didAutoNavigateFromLobbyRef.current) return;
    if (activeFloor.kind !== "lobby" || activeFloor.provider !== "demo") return;

    const connectedProvider =
      detectedAdapterType && detectedAdapterType !== "demo"
        ? detectedAdapterType
        : selectedAdapterType !== "demo"
          ? selectedAdapterType
          : null;
    if (!connectedProvider) return;

    const targetFloor =
      listOfficeFloorsForProvider(connectedProvider).find(
        (floor) => floor.enabled && floor.kind === "runtime",
      ) ?? null;
    if (!targetFloor || targetFloor.id === activeFloor.id) return;

    didAutoNavigateFromLobbyRef.current = true;
    setActiveFloorId(targetFloor.id);
    setSelectedAdapterType(targetFloor.provider as StudioGatewayAdapterType);
    settingsCoordinator.schedulePatch({ activeFloorId: targetFloor.id }, 0);
  }, [
    activeFloor.id,
    activeFloor.kind,
    activeFloor.provider,
    detectedAdapterType,
    selectedAdapterType,
    setSelectedAdapterType,
    settingsCoordinator,
    status,
  ]);

  useEffect(() => {
    if (!pendingFloorRuntimeSwitch) return;
    const targetSelectedAdapter = selectedAdapterType === pendingFloorRuntimeSwitch.adapterType;
    const targetGatewayUrl = gatewayUrl.trim() === pendingFloorRuntimeSwitch.gatewayUrl;
    const targetToken = token === pendingFloorRuntimeSwitch.token;
    if (!targetSelectedAdapter || !targetGatewayUrl || !targetToken) {
      return;
    }
    if (status === "connected" || status === "connecting") {
      const runtimeMatchesTarget =
        activeAdapterType === pendingFloorRuntimeSwitch.adapterType &&
        gatewayUrl.trim() === pendingFloorRuntimeSwitch.gatewayUrl &&
        token === pendingFloorRuntimeSwitch.token;
      if (runtimeMatchesTarget) {
        setPendingFloorRuntimeSwitch(null);
        return;
      }
      disconnect();
      return;
    }
    void connect()
      .catch((error) => {
        console.error("Failed to connect floor runtime.", error);
      })
      .finally(() => {
        setPendingFloorRuntimeSwitch((current) =>
          current &&
          current.floorId === pendingFloorRuntimeSwitch.floorId &&
          current.adapterType === pendingFloorRuntimeSwitch.adapterType &&
          current.gatewayUrl === pendingFloorRuntimeSwitch.gatewayUrl &&
          current.token === pendingFloorRuntimeSwitch.token
            ? null
            : current,
        );
      });
  }, [
    activeAdapterType,
    connect,
    disconnect,
    gatewayUrl,
    pendingFloorRuntimeSwitch,
    selectedAdapterType,
    status,
    token,
  ]);

  useEffect(() => {
    const now = Date.now();
    setDanceUntilByAgentId((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([, until]) => until > now),
      ),
    );
  }, [state.agents]);

  const { loaded: officeTitleLoaded, title: officeTitle, setTitle: setOfficeTitle } = useStudioOfficePreference({ gatewayUrl, settingsCoordinator });
  useOfficeFloorRuntimePersistence({
    activeFloorId,
    gatewayUrl,
    status,
    gatewayError,
    settingsCoordinator,
  });

  const showOnboardingWizard = showOnboarding || forceShowOnboarding;
  const handleOpenOnboarding = useCallback(() => {
    resetOnboarding();
    setCompanyCreatedSignal(0);
    setCreatedCompanyName(null);
    setForceShowOnboarding(true);
  }, [resetOnboarding]);
  const handleCompleteOnboarding = useCallback(() => {
    completeOnboarding();
    setCompanyCreatedSignal(0);
    setCreatedCompanyName(null);
    setForceShowOnboarding(false);
    setOfficeCameraCenterSignal((current) => current + 1);
  }, [completeOnboarding]);

  const handleAvatarProfileSave = useCallback(
    (agentId: string, profile: AgentAvatarProfile) => {
      dispatch({
        type: "updateAgent",
        agentId,
        patch: { avatarProfile: profile, avatarSeed: profile.seed },
      });
      const key = gatewayUrl.trim();
      if (!key) return;
      settingsCoordinator.schedulePatch(
        { avatars: { [key]: { [agentId]: profile } } },
        0,
      );
    },
    [dispatch, gatewayUrl, settingsCoordinator],
  );
  const focusLocalAgent = useCallback(
    (
      agentId: string,
      options?: { openChat?: boolean; persistFloorId?: FloorId; selectStore?: boolean },
    ) => {
      setSelectedChatAgentId(agentId);
      if (options?.openChat !== false) {
        openSpecificChat();
        setChatOpen(true);
      }
      if (options?.selectStore !== false) {
        dispatch({ type: "selectAgent", agentId });
      }
      setFloorRosterCache((prev) => {
        const targetFloorId = options?.persistFloorId ?? activeFloorIdRef.current;
        const current = prev[targetFloorId];
        if (!current || current.selectedAgentId === agentId) return prev;
        return {
          ...prev,
          [targetFloorId]: { ...current, selectedAgentId: agentId },
        };
      });
    },
    [dispatch, setChatOpen, openSpecificChat],
  );
  const handleSelectFloor = useCallback(
    async (floorId: FloorId) => {
      const resolved = resolveActiveOfficeFloorId(floorId);
      const floor = getOfficeFloor(resolved);
      const targetRosterState = floorRosterCacheRef.current[resolved];
      setAgentsLoaded(false);
      setActiveFloorId(resolved);
      settingsCoordinator.schedulePatch({ activeFloorId: resolved }, 0);
      setOfficeCameraCenterSignal((current) => current + 1);

      const adapterType = floor.provider as StudioGatewayAdapterType;
      let nextGatewayUrl = gatewayUrl.trim();
      let nextToken = token;

      try {
        const envelope =
          typeof settingsCoordinator.loadSettingsEnvelope === "function"
            ? await settingsCoordinator.loadSettingsEnvelope({ maxAgeMs: 30_000 })
            : {
                settings: await settingsCoordinator.loadSettings({ maxAgeMs: 30_000 }),
                localGatewayDefaults: null,
              };
        const settings = envelope.settings ?? null;
        // gatewayPrivate is not in the API response — use sanitized public settings + in-memory
        // adapterProfiles (which may carry a URL from a previous successful connection).
        const gatewaySettings: StudioGatewaySettings | null =
          adapterProfiles && Object.keys(adapterProfiles).length > 0
            ? ({ profiles: adapterProfiles } as StudioGatewaySettings)
            : null;
        const { profiles } = resolveStudioGatewayProfiles({
          gateway: gatewaySettings,
          localDefaults: localGatewayDefaults,
        });
        const floorRuntime = settings?.officeFloors?.[resolved];
        nextGatewayUrl =
          floorRuntime?.gatewayUrl?.trim() || profiles[adapterType]?.url?.trim() || nextGatewayUrl;
        // Token is intentionally empty — the Studio proxy injects the server-side token.
        nextToken = "";
      } catch (error) {
        console.error("Failed to resolve floor runtime profile.", error);
      }

      // Guard: if this is a runtime floor and there's no gateway URL to connect to,
      // bail back to lobby rather than entering a connect-hang limbo state.
      if (floor.kind === "runtime" && !nextGatewayUrl.trim()) {
        setActiveFloorId("lobby");
        settingsCoordinator.schedulePatch({ activeFloorId: "lobby" }, 0);
        setAgentsLoaded(true);
        return;
      }

      setSelectedAdapterType(adapterType);
      setGatewayUrl(nextGatewayUrl);
      setToken(nextToken);
      setPendingFloorRuntimeSwitch({
        floorId: resolved,
        adapterType,
        gatewayUrl: nextGatewayUrl,
        token: nextToken,
      });

      const preferredAgentId =
        targetRosterState?.selectedAgentId ??
        targetRosterState?.entries[0]?.agentId ??
        null;
      if (preferredAgentId) {
        focusLocalAgent(preferredAgentId, {
          openChat: false,
          persistFloorId: resolved,
          selectStore: false,
        });
      }
    },
    [
      adapterProfiles,
      focusLocalAgent,
      gatewayUrl,
      localGatewayDefaults,
      setGatewayUrl,
      setToken,
      setSelectedAdapterType,
      settingsCoordinator,
      token,
    ],
  );
  const focusChatTarget = useCallback(
    (agentId: string) => {
      setSelectedChatAgentId(agentId);
      openSpecificChat();
      setChatOpen(true);

        dispatch({ type: "selectAgent", agentId });
    },
    [dispatch, setChatOpen, openSpecificChat],
  );
  const openAgentEditor = useCallback(
    (agentId: string, initialSection: AgentEditorSection = "avatar") => {
      setAgentEditorAgentId(agentId);
      setAgentEditorInitialSection(initialSection);
      focusLocalAgent(agentId, { openChat: false });
    },
    [focusLocalAgent],
  );
  useEffect(() => {
    if (!agentsLoaded) {
      return;
    }
    if (pendingFloorRuntimeSwitch?.floorId === activeFloor.id) {
      return;
    }
    setFloorRosterCache((previous) => ({
      ...previous,
      [activeFloor.id]: buildFloorRosterState({
        floorId: activeFloor.id,
        hydratedAt: Date.now(),
        result: {
          seeds: state.agents,
          suggestedSelectedAgentId: state.selectedAgentId ?? previous[activeFloor.id]?.selectedAgentId ?? null,
        },
      }),
    }));
  }, [activeFloor.id, agentsLoaded, pendingFloorRuntimeSwitch, state.agents, state.selectedAgentId]);

  const handleDeskAssignmentChange = useCallback(
    (deskUid: string, agentId: string | null) => {
      const key = gatewayUrl.trim();
      const normalizedDeskUid = deskUid.trim();
      if (!key || !normalizedDeskUid) return;
      setDeskAssignmentByDeskUid((previous) => {
        const next = { ...previous };
        if (agentId) {
          for (const [existingDeskUid, existingAgentId] of Object.entries(
            next,
          )) {
            if (
              existingDeskUid !== normalizedDeskUid &&
              existingAgentId === agentId
            ) {
              delete next[existingDeskUid];
            }
          }
          next[normalizedDeskUid] = agentId;
        } else {
          delete next[normalizedDeskUid];
        }
        return next;
      });
      settingsCoordinator.schedulePatch(
        {
          deskAssignments: {
            [key]: {
              [normalizedDeskUid]: agentId,
            },
          },
        },
        0,
      );
    },
    [gatewayUrl, settingsCoordinator],
  );

  const handleDeskAssignmentsReset = useCallback(
    (deskUids: string[]) => {
      const key = gatewayUrl.trim();
      if (!key || deskUids.length === 0) return;
      setDeskAssignmentByDeskUid((previous) => {
        const next = { ...previous };
        for (const deskUid of deskUids) delete next[deskUid];
        return next;
      });
      settingsCoordinator.schedulePatch(
        {
          deskAssignments: {
            [key]: Object.fromEntries(
              deskUids.map((deskUid) => [deskUid, null]),
            ),
          },
        },
        0,
      );
    },
    [gatewayUrl, settingsCoordinator],
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const hasRunningAgents = useMemo(
    () =>
      state.agents.some(
        (agent) => agent.status === "running" || Boolean(agent.runId),
      ),
    [state.agents],
  );
  const hasDeleteMutationBlock = deleteAgentBlock?.kind === "delete-agent";
  const { enqueueConfigMutation } = useConfigMutationQueue({
    status,
    hasRunningAgents,
    hasRestartBlockInProgress: Boolean(
      deleteAgentBlock && deleteAgentBlock.phase !== "queued",
    ),
  });

  useEffect(() => {
    officeTriggerStateRef.current = officeTriggerState;
  }, [officeTriggerState]);

  useEffect(() => {
    const now = Date.now();
    let earliestExpiry = Infinity;
    const consider = (map: Record<string, number> | undefined) => {
      if (!map) return;
      for (const until of Object.values(map)) {
        if (typeof until === "number" && until > now && until < earliestExpiry) {
          earliestExpiry = until;
        }
      }
    };
    consider(officeTriggerState.workingUntilByAgentId);
    if (!sessionView) {
      consider(officeTriggerState.manualGymUntilByAgentId);
      consider(officeTriggerState.gymCooldownUntilByAgentId);
      consider(officeTriggerState.streamingUntilByAgentId);
      consider(officeTriggerState.thinkingUntilByAgentId);
      consider(gymCooldownUntilByAgentId);
      consider(danceUntilByAgentId);
    }
    if (!Number.isFinite(earliestExpiry)) return;
    const delayMs = Math.max(50, Math.min(earliestExpiry - now + 25, 60_000));
    const timerId = window.setTimeout(() => {
      setClockTick((value) => value + 1);
    }, delayMs);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [clockTick, danceUntilByAgentId, gymCooldownUntilByAgentId, officeTriggerState, sessionView]);

  useEffect(() => {
    if (status === "connecting") {
      setDidAttemptGatewayConnect(true);
    }
  }, [status]);

  useEffect(() => {
    if (gatewayError) {
      setDidAttemptGatewayConnect(true);
    }
  }, [gatewayError]);

  const loadStudioSettings = useCallback(
    (options?: StudioSettingsLoadOptions) => settingsCoordinator.loadSettings(options),
    [settingsCoordinator],
  );

  useEffect(() => {
    let cancelled = false;
    const key = gatewayUrl.trim();
    if (!key) {
      setDeskAssignmentByDeskUid({});
      return;
    }
    void (async () => {
      try {
        const settings = await loadStudioSettings();
        if (cancelled) return;
        setDeskAssignmentByDeskUid(
          settings ? resolveDeskAssignments(settings, key) : {},
        );
      } catch {
        if (cancelled) return;
        setDeskAssignmentByDeskUid({});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, loadStudioSettings]);

  useEffect(() => {
    let cancelled = false;
    const gatewayKey = gatewayUrl.trim();
    if (!gatewayKey) {
      setCompanyBuilderInput({
        businessDescription: "",
        improvedBrief: "",
      });
      setLastCompanyPlan(null);
      return;
    }
    void (async () => {
      try {
        const settings = await loadStudioSettings({ maxAgeMs: 30_000 });
        if (!settings || cancelled) return;
        const officePreference = resolveOfficePreferencePublic(settings, gatewayKey);
        setCompanyBuilderInput({
          businessDescription: officePreference.companyPrompt,
          improvedBrief: officePreference.companyImprovedBrief,
        });
        if (officePreference.companyPlanJson.trim()) {
          try {
            setLastCompanyPlan(
              JSON.parse(officePreference.companyPlanJson) as CompanyBuilderPlan,
            );
          } catch (error) {
            console.error("Failed to parse saved company plan.", error);
            setLastCompanyPlan(null);
          }
        } else {
          setLastCompanyPlan(null);
        }
      } catch (error) {
        if (!cancelled) {
          console.error("Failed to load company builder preference.", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, loadStudioSettings]);

  const loadAgents = useCallback(async (options?: {
    forceSettings?: boolean;
    minIntervalMs?: number;
    onlyWhenIdleForMs?: number;
    settingsMaxAgeMs?: number;
    silent?: boolean;
  }) => {
    if (status !== "connected") return;
    if (loadAgentsInFlightRef.current) return loadAgentsInFlightRef.current;
    const now = Date.now();
    const minIntervalMs = options?.minIntervalMs ?? 0;
    if (
      minIntervalMs > 0 &&
      now - lastLoadAgentsStartedAtRef.current < minIntervalMs
    ) {
      return;
    }
    const onlyWhenIdleForMs = options?.onlyWhenIdleForMs ?? 0;
    if (
      onlyWhenIdleForMs > 0 &&
      now - lastGatewayActivityAtRef.current < onlyWhenIdleForMs
    ) {
      return;
    }
    lastLoadAgentsStartedAtRef.current = now;
    const connectionEpochAtStart = connectionEpochRef.current;
    const task = (async () => {
      if (!options?.silent) {
        setLoading(true);
      }
      try {
        const settingsLoadOptions: StudioSettingsLoadOptions | undefined =
          options?.forceSettings
            ? { force: true }
            : { maxAgeMs: options?.settingsMaxAgeMs ?? 60_000 };
        if (sessionView) {
          const { snapshot, hydration } = await loadCompanySnapshot({
            client, gatewayUrl, loadSettings: () => loadStudioSettings(settingsLoadOptions),
          });
          if (connectionEpochAtStart !== connectionEpochRef.current) return;
          hydrateAgents(hydration.seeds);
          for (const agent of snapshot.agents) {
            dispatch({ type: "updateAgent", agentId: agent.id, patch: {
              sessionCreated: true, sessionSettingsSynced: true,
              lastActivityAt: Math.max(Number.isFinite(agent.updatedAt) ? agent.updatedAt : 0, stateRef.current.agents.find(item => item.agentId === agent.id)?.lastActivityAt ?? 0),
              completedResult: agent.completedResult ?? null, needsInput: Boolean(agent.needsInput), retrying: Boolean(agent.retrying), turnStatus: agent.turnStatus ?? null, hasPendingSchedule: Boolean(agent.hasPendingSchedule),
              ...(["running", "idle", "error"].includes(agent.status) ? { status: agent.status as "running" | "idle" | "error", runId: null } : {}),
            } });
          }
          setCompanyCreationAvailable(Boolean(snapshot.creationAvailable));
          setRuntimeProviders(snapshot.runtimeProviders || []);
          const roster: CompanyRoster = { projects: snapshot.projects || [], members: snapshot.agents
            .map(({ id, projectId, recruitment }) => ({ id, projectId, ...(recruitment?.managerId ? { recruitedBy: recruitment.managerId } : {}) })).sort((a, b) => a.id.localeCompare(b.id)) };
          setCompanyRoster(previous => JSON.stringify(previous) === JSON.stringify(roster) ? previous : roster);
          lastGatewayActivityAtRef.current = Date.now(); setAgentsLoaded(true);
          return;
        }
        const commands = await runStudioBootstrapLoadOperation({
          client: provider,
          gatewayUrl,
          cachedConfigSnapshot: gatewayConfigSnapshot.current,
          loadStudioSettings: () => loadStudioSettings(settingsLoadOptions),
          isDisconnectLikeError: isGatewayDisconnectLikeError,
          preferredSelectedAgentId: null,
          hasCurrentSelection: false,
          logError: console.error,
        });
        if (connectionEpochAtStart !== connectionEpochRef.current) {
          return;
        }
        executeStudioBootstrapLoadCommands({
          commands,
          setGatewayConfigSnapshot: (val: GatewayModelPolicySnapshot) => {
            gatewayConfigSnapshot.current = val;
          },
          hydrateAgents,
          dispatchUpdateAgent: (agentId, patch) => {
            dispatch({ type: "updateAgent", agentId, patch });
          },
          setError,
        });
        if (connectionEpochAtStart !== connectionEpochRef.current) {
          return;
        }
        const refreshedAgents = stateRef.current.agents;
        const debugCollector: OfficeDebugRow[] = [];
        const inferredByAgentId = new Map<string, boolean>();
        await Promise.all(
          refreshedAgents.map(async (agent) => {
          if (connectionEpochAtStart !== connectionEpochRef.current) {
            return;
          }
          try {
            const inference = await inferRunningFromAgentSessions({
              client: provider,
              agentId: agent.agentId,
            });
            if (connectionEpochAtStart !== connectionEpochRef.current) {
              return;
            }
            const inferredRunning = inference.inferredRunning;
            inferredByAgentId.set(agent.agentId, inferredRunning);
            if (inference.latestSessionUpdatedAtMs > 0) {
              setLastSeenByAgentId((prev) => ({
                ...prev,
                [agent.agentId]: inference.latestSessionUpdatedAtMs,
              }));
            }
            const nextStatus: AgentState["status"] = inferredRunning
              ? "running"
              : "idle";
            if (agent.status !== nextStatus) {
              dispatch({
                type: "updateAgent",
                agentId: agent.agentId,
                patch: {
                  status: nextStatus,
                  runId: inferredRunning
                    ? (agent.runId ?? `inferred-${agent.agentId}`)
                    : null,
                },
              });
            }
            if (debugEnabled) {
              debugCollector.push({
                agentId: agent.agentId,
                name: agent.name,
                storeStatus: agent.status,
                runId: agent.runId,
                inferredRunning,
                lastRole: inference.lastRole,
                lastText: inference.lastText,
                messageCount: inference.messageCount,
                detectedSessionKey: inference.sessionKey,
                inspectedSessions: inference.inspectedSessions.join(" | "),
                inferenceSource: inference.inferenceSource,
                at: new Date().toISOString(),
              });
            }
          } catch (error) {
            if (!isGatewayDisconnectLikeError(error)) {
              console.warn(
                "Failed to infer agent run state from history.",
                error,
              );
            }
          }
          }),
        );
        if (connectionEpochAtStart !== connectionEpochRef.current) {
          return;
        }
        if (debugEnabled) {
          setDebugRows(debugCollector);
          console.info("[office-debug] Reconciled agent state.", debugCollector);
        }
        lastGatewayActivityAtRef.current = Date.now();
        setAgentsLoaded(true);
      } finally {
        if (!options?.silent) {
          setLoading(false);
        }
        loadAgentsInFlightRef.current = null;
      }
    })();
    loadAgentsInFlightRef.current = task;
    return task;
  }, [
    client,
    debugEnabled,
    dispatch,
    gatewayUrl,
    hydrateAgents,
    loadStudioSettings,
    setError,
    setLoading,
    sessionView,
    status,
  ]);

  const handleCloseCreateAgentWizard = useCallback(
    (createdAgentId: string | null) => {
      setCreateAgentWizardOpen(false);
      setCreateAgentModalError(null);
      if (createdAgentId) {
        openAgentEditor(createdAgentId, "IDENTITY.md");
      }
    },
    [openAgentEditor],
  );
  const handleOpenCreateAgentWizard = useCallback(() => {
    setCreateAgentModalError(null);
    setCreateAgentWizardNonce((current) => current + 1);
    setCreateAgentWizardOpen(true);
  }, []);
  const plannerAgent = useMemo(
    () =>
      resolveCompanyPlanningAgent({
        agents: state.agents,
        preferredAgentId: selectedChatAgentId ?? state.selectedAgentId,
      }),
    [selectedChatAgentId, state.agents, state.selectedAgentId],
  );
  const persistCompanyBuilderSnapshot = useCallback(
    (input: CompanyBuilderInput, plan: CompanyBuilderPlan) => {
      const gatewayKey = gatewayUrl.trim();
      if (!gatewayKey) return;
      const snapshot = buildStoredCompanySnapshot({
        prompt: input.businessDescription,
        improvedBrief: input.improvedBrief,
        plan,
      });
      settingsCoordinator.schedulePatch(
        {
          office: {
            [gatewayKey]: {
              companyName: snapshot.companyName,
              companyPrompt: snapshot.prompt,
              companyImprovedBrief: snapshot.improvedBrief,
              companySummary: snapshot.summary,
              companyGeneratedAt: snapshot.generatedAt,
              companyRoleTitles: snapshot.roleTitles,
              companyPlanJson: snapshot.planJson,
            },
          },
        },
        0,
      );
      setCompanyBuilderInput(input);
      setLastCompanyPlan(plan);
    },
    [gatewayUrl, settingsCoordinator],
  );
  const handleOpenCompanyBuilder = useCallback(() => {
    setCompanyBuilderError(null);
    setCompanyBuilderStatusLine(null);
    setCreatedCompanyName(null);
    setCompanyBuilderNonce((current) => current + 1);
    setCompanyBuilderOpen(true);
  }, []);
  const handleCloseCompanyBuilder = useCallback(() => {
    if (companyBuilderBusy) return;
    setCompanyBuilderOpen(false);
    setCompanyBuilderError(null);
    setCompanyBuilderStatusLine(null);
  }, [companyBuilderBusy]);
  const handleClearCompanyBuilder = useCallback(() => {
    const gatewayKey = gatewayUrl.trim();
    setCompanyBuilderInput({
      businessDescription: "",
      improvedBrief: "",
    });
    setLastCompanyPlan(null);
    setCompanyBuilderError(null);
    setCompanyBuilderStatusLine(null);
    if (!gatewayKey) return;
    settingsCoordinator.schedulePatch(
      {
        office: {
          [gatewayKey]: {
            companyName: "",
            companyPrompt: "",
            companyImprovedBrief: "",
            companySummary: "",
            companyGeneratedAt: "",
            companyRoleTitles: [],
            companyPlanJson: "",
          },
        },
      },
      0,
    );
  }, [gatewayUrl, settingsCoordinator]);
  const runCompanyBuilderAiTask = useCallback(
    async (prompt: string, statusText: string) => {
      if (status !== "connected") {
        throw new Error("Connect to a runtime before using the company builder.");
      }
      const livePlannerAgent = resolveCompanyPlanningAgent({
        agents: stateRef.current.agents,
        preferredAgentId: selectedChatAgentId ?? state.selectedAgentId,
      });
      if (!livePlannerAgent) {
        throw new Error("Create or load at least one agent before using AI suggestions.");
      }
      setCompanyBuilderStatusLine(statusText);
      return runOpenClawPlanningPrompt({
        client,
        dispatch,
        agent: livePlannerAgent,
        getAgent: (agentId) =>
          stateRef.current.agents.find((entry) => entry.agentId === agentId) ?? null,
        prompt,
      });
    },
    [client, dispatch, selectedChatAgentId, state.selectedAgentId, status],
  );
  const handleImproveCompanyBrief = useCallback(
    async (brief: string) => {
      setCompanyBuilderBusy(true);
      setCompanyBuilderError(null);
      try {
        const improvedBrief = await runCompanyBuilderAiTask(
          buildImproveCompanyBriefPrompt(brief),
          "Improving your company brief with the connected runtime.",
        );
        setCompanyBuilderInput((current) => ({
          ...current,
          businessDescription: brief,
          improvedBrief,
        }));
        return improvedBrief;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to improve the company brief.";
        setCompanyBuilderError(message);
        throw error;
      } finally {
        setCompanyBuilderBusy(false);
        setCompanyBuilderStatusLine(null);
      }
    },
    [runCompanyBuilderAiTask],
  );
  const handleGenerateCompanyPlan = useCallback(
    async (brief: string) => {
      setCompanyBuilderBusy(true);
      setCompanyBuilderError(null);
      try {
        const response = await runCompanyBuilderAiTask(
          buildGenerateCompanyPlanPrompt(brief),
          "Generating your AI company structure with the connected runtime.",
        );
        const parsedPlan = parseCompanyPlanFromAssistantText(response);
        const nextInput: CompanyBuilderInput = {
          businessDescription: companyBuilderInput.businessDescription,
          improvedBrief: brief === companyBuilderInput.businessDescription ? "" : brief,
        };
        persistCompanyBuilderSnapshot(nextInput, parsedPlan);
        return parsedPlan;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to generate the company plan.";
        setCompanyBuilderError(message);
        throw error;
      } finally {
        setCompanyBuilderBusy(false);
        setCompanyBuilderStatusLine(null);
      }
    },
    [companyBuilderInput.businessDescription, persistCompanyBuilderSnapshot, runCompanyBuilderAiTask],
  );
  const clearDeletedAgentUiState = useCallback((agentId: string) => {
    setSelectedChatAgentId((current) => (current === agentId ? null : current));
    setAgentEditorAgentId((current) => (current === agentId ? null : current));
    setMonitorAgentId((current) => (current === agentId ? null : current));
    setGithubReviewAgentId((current) => (current === agentId ? null : current));
    setQaTestingAgentId((current) => (current === agentId ? null : current));
    setPreparedPhoneCallsByAgentId((current) => {
      if (!(agentId in current)) return current;
      const next = { ...current };
      delete next[agentId];
      return next;
    });
    setPreparedTextMessagesByAgentId((current) => {
      if (!(agentId in current)) return current;
      const next = { ...current };
      delete next[agentId];
      return next;
    });
  }, []);
  const handleCreateCompanyFromPlan = useCallback(
    async (params: { input: CompanyBuilderInput; plan: CompanyBuilderPlan }) => {
      if (status !== "connected") {
        const message = "Connect to a runtime before creating the company.";
        setCompanyBuilderError(message);
        throw new Error(message);
      }
      const existingAgentIds = stateRef.current.agents.map((entry) => entry.agentId);

      setCompanyBuilderBusy(true);
      setCompanyBuilderError(null);
      try {
        await runCompanyBootstrapOperation({
          input: params.input,
          plan: params.plan,
          existingAgentIds,
          deleteExistingAgent: async (agentId) => { await deleteGatewayAgent({ client, agentId }); },

          renameAgent: async (agentId, name) => {
            await renameGatewayAgent({ client, agentId, name });
            dispatch({ type: "updateAgent", agentId, patch: { name } });
          },
          onExistingAgentDeleted: (agentId) => {
            clearDeletedAgentUiState(agentId);
            dispatch({ type: "removeAgent", agentId });
          },
          createAgent: async (name) => createGatewayAgent({ client, name }),
          writeAgentFiles: async (agentId, files) => {
            await writeGatewayAgentFiles({
              client,
              agentId,
              files,
            });
          },
          saveAvatar: (agentId) => {
            handleAvatarProfileSave(
              agentId,
              createDefaultAgentAvatarProfile(randomUUID()),
            );
          },
          loadAgents: () => loadAgents({ forceSettings: true }),
          findAgentById: (agentId) => {
            const liveAgent =
              stateRef.current.agents.find((entry) => entry.agentId === agentId) ?? null;
            if (!liveAgent?.sessionKey) return null;
            return {
              agentId: liveAgent.agentId,
              sessionKey: liveAgent.sessionKey,
            };
          },
          resetAgentSession: async (_agentId, sessionKey) => {
            await client.call("sessions.reset", { key: sessionKey });
          },
          applyPermissions: async (agentId, sessionKey, commandMode) => {
            await applyCreateAgentBootstrapPermissions({
              client,
              agentId,
              sessionKey,
              draft: buildCompanyRolePermissionsDraft(commandMode),
              loadAgents: () => loadAgents({ forceSettings: true }),
            });
          },
          persistSnapshot: persistCompanyBuilderSnapshot,
          setOfficeTitle,
          selectAgent: (agentId) => {
            focusLocalAgent(agentId);
          },
          setStatusLine: setCompanyBuilderStatusLine,
        });
        setCreatedCompanyName(params.plan.companyName);
        setCompanyCreatedSignal((current) => current + 1);
        setCompanyBuilderOpen(false);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to create the company.";
        setCompanyBuilderError(message);
        throw error;
      } finally {
        setCompanyBuilderBusy(false);
      }
    },
    [
      clearDeletedAgentUiState,
      client,
      dispatch,
      handleAvatarProfileSave,
      loadAgents,
      persistCompanyBuilderSnapshot,
      setOfficeTitle,
      status,
    ],
  );
  const createAgentStatusLine = useMemo(() => {
    if (!createAgentBlock) return null;
    if (createAgentBlock.phase === "queued") {
      return "Waiting for active runs to finish before creating the new agent.";
    }
    return `Creating ${createAgentBlock.agentName}.`;
  }, [createAgentBlock]);
  const deleteAgentStatusLine = useMemo(() => {
    if (!deleteAgentBlock) return null;
    if (deleteAgentBlock.phase === "queued") {
      return `Waiting for active runs to finish before deleting ${deleteAgentBlock.agentName}.`;
    }
    return `Deleting ${deleteAgentBlock.agentName}.`;
  }, [deleteAgentBlock]);
  const handleCreateAgentFromIdentity = useCallback(
    async (identity: AgentIdentityValues) => {
      let createdAgentId: string | null = null;
      const success = await runCreateAgentMutationLifecycle(
        {
          payload: {
            name: identity.name,
          },
          status,
          hasCreateBlock: Boolean(createAgentBlock),
          hasRenameBlock: false,
          hasDeleteBlock: Boolean(hasDeleteMutationBlock),
          createAgentBusy,
        },
        {
          enqueueConfigMutation,
          createAgent: async (name) => {
            const created = await createGatewayAgent({ client, name });
            const files = buildIdentityFileDraft(identity);
            await writeGatewayAgentFiles({
              client,
              agentId: created.id,
              files: {
                "IDENTITY.md": files["IDENTITY.md"],
              },
            });
            return { id: created.id };
          },
          setQueuedBlock: ({ agentName, startedAt }) => {
            const queuedCreateBlock = buildQueuedMutationBlock({
              kind: "create-agent",
              agentId: "",
              agentName,
              startedAt,
            });
            setCreateAgentBlock({
              agentName: queuedCreateBlock.agentName,
              phase: "queued",
              startedAt: queuedCreateBlock.startedAt,
            });
          },
          setCreatingBlock: (agentName) => {
            setCreateAgentBlock((current) => {
              if (!current || current.agentName !== agentName) return current;
              return { ...current, phase: "creating" };
            });
          },
          onCompletion: async (completion) => {
            createdAgentId = completion.agentId;
            await loadAgents({ forceSettings: true });
            const createdAgent =
              stateRef.current.agents.find(
                (entry) => entry.agentId === completion.agentId,
              ) ?? null;
            if (createdAgent?.sessionKey) {
              try {
                await applyCreateAgentBootstrapPermissions({
                  client,
                  agentId: createdAgent.agentId,
                  sessionKey: createdAgent.sessionKey,
                  draft: { ...CREATE_AGENT_DEFAULT_PERMISSIONS },
                  loadAgents: () => loadAgents({ forceSettings: true }),
                });
              } catch (error) {
                const message =
                  error instanceof Error
                    ? error.message
                    : "Failed to apply default permissions.";
                setError(
                  `Agent created, but default permissions could not be applied: ${message}`,
                );
              }
            }
            focusLocalAgent(completion.agentId);
            setCreateAgentBlock(null);
            setCreateAgentModalError(null);
          },
          setCreateAgentModalError,
          setCreateAgentBusy,
          clearCreateBlock: () => {
            setCreateAgentBlock(null);
          },
          onError: setError,
        },
      );
      return success ? createdAgentId : null;
    },
    [
      client,
      createAgentBlock,
      createAgentBusy,
      dispatch,
      enqueueConfigMutation,
      focusLocalAgent,
      hasDeleteMutationBlock,
      loadAgents,
      setError,
      status,
    ],
  );
  const handleFinishCreateAgentAvatar = useCallback(
    async (params: {
      agentId: string;
      draft: PersonalityBuilderDraft;
      profile: AgentAvatarProfile;
    }) => {
      setCreateAgentBusy(true);
      setCreateAgentModalError(null);
      try {
        const files = serializePersonalityFiles(params.draft);
        await writeGatewayAgentFiles({
          client,
          agentId: params.agentId,
          files,
        });
        const currentAgent =
          stateRef.current.agents.find((entry) => entry.agentId === params.agentId) ?? null;
        const nextName = params.draft.identity.name.trim();
        const currentName = currentAgent?.name.trim() ?? "";
        if (nextName && nextName !== currentName) {
          const renamed = await renameGatewayAgent({
            client,
            agentId: params.agentId,
            name: nextName,
          });
          if (!renamed) {
            throw new Error("Saved the wizard files, but could not rename the live agent.");
          }
        }
        handleAvatarProfileSave(params.agentId, params.profile);
        await loadAgents({ forceSettings: true });
        setCreateAgentWizardOpen(false);
        setCreateAgentModalError(null);
        openAgentEditor(params.agentId, "IDENTITY.md");
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to finish creating the agent.";
        setCreateAgentModalError(message);
      } finally {
        setCreateAgentBusy(false);
      }
    },
    [client, handleAvatarProfileSave, loadAgents, openAgentEditor],
  );
  const handleDeleteAgent = useCallback(
    async (agentId: string) => {
      const decision = planAgentSettingsMutation(
        { kind: "delete-agent", agentId },
        {
          status,
          hasCreateBlock: Boolean(createAgentBlock),
          hasRenameBlock: false,
          hasDeleteBlock: Boolean(hasDeleteMutationBlock),

        },
      );
      if (decision.kind === "deny") {
        setError(
          decision.message ?? resolveOfficeMutationGuardMessage(decision.guardReason),
        );
        return;
      }
      const agent = state.agents.find(
        (entry) => entry.agentId === decision.normalizedAgentId,
      );
      if (!agent) return;
      const confirmed = window.confirm(
        `Delete ${agent.name}? This removes the agent record from OpenClaw and clears its scheduled automations. Claw3D will not touch workspace files.`,
      );
      if (!confirmed) return;

      await runAgentConfigMutationLifecycle({
        kind: "delete-agent",
        label: `Delete ${agent.name}`,
        isLocalGateway: false,
        deps: {
          enqueueConfigMutation,
          setQueuedBlock: () => {
            const queuedBlock = buildQueuedMutationBlock({
              kind: "delete-agent",
              agentId: decision.normalizedAgentId,
              agentName: agent.name,
              startedAt: Date.now(),
            });
            setDeleteAgentBlock({
              kind: "delete-agent",
              agentId: queuedBlock.agentId,
              agentName: queuedBlock.agentName,
              phase: queuedBlock.phase,
              startedAt: queuedBlock.startedAt,
              sawDisconnect: queuedBlock.sawDisconnect,
            });
          },
          setMutatingBlock: () => {
            setDeleteAgentBlock((current) => {
              if (!current || current.agentId !== decision.normalizedAgentId) {
                return current;
              }
              return {
                ...current,
                phase: "mutating",
              };
            });
          },
          patchBlockAwaitingRestart: (patch) => {
            setDeleteAgentBlock((current) => {
              if (!current || current.agentId !== decision.normalizedAgentId) {
                return current;
              }
              return {
                ...current,
                ...patch,
              };
            });
          },
          clearBlock: () => {
            setDeleteAgentBlock((current) => {
              if (!current || current.agentId !== decision.normalizedAgentId) {
                return current;
              }
              return null;
            });
          },
          executeMutation: async () => {
            await deleteGatewayAgent({
              client,
              agentId: decision.normalizedAgentId,

            });
            clearDeletedAgentUiState(decision.normalizedAgentId);
            dispatch({
              type: "removeAgent",
              agentId: decision.normalizedAgentId,
            });
          },
          shouldAwaitRemoteRestart: async () => false,
          reloadAgents: () => loadAgents({ forceSettings: true }),
          setMobilePaneChat: () => {},
          onError: setError,
        },
      });
    },
    [
      clearDeletedAgentUiState,
      client,
      createAgentBlock,
      dispatch,
      enqueueConfigMutation,
      hasDeleteMutationBlock,
      loadAgents,
      setError,
      state.agents,
      status,
    ],
  );

  useEffect(() => {
    if (!createAgentBlock || createAgentBlock.phase === "queued") return;
    const maxWaitMs = 90_000;
    const elapsed = Date.now() - createAgentBlock.startedAt;
    const remaining = Math.max(0, maxWaitMs - elapsed);
    const timeoutId = window.setTimeout(() => {
      setCreateAgentBlock((current) => {
        if (!current || current.phase === "queued") return current;
        return null;
      });
      setCreateAgentBusy(false);
      setCreateAgentWizardOpen(false);
      setError("Agent creation timed out.");
      void loadAgents({ forceSettings: true });
    }, remaining);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [createAgentBlock, loadAgents, setError]);

  useEffect(() => {
    if (status !== "connected" || agentsLoaded) return;
    void loadAgents({ forceSettings: true });
  }, [agentsLoaded, loadAgents, status]);

  useEffect(() => {
    if (status !== "connected") return;
    if (state.loading) return;
    if (state.agents.length > 0) return;
    const timeoutId = window.setTimeout(() => {
      void loadAgents({ forceSettings: true });
    }, 500);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [loadAgents, state.agents.length, state.loading, status]);

  useEffect(() => {
    if (status === "disconnected") {
      connectionEpochRef.current += 1;
      setCreateAgentWizardOpen(false);
      setCreateAgentBusy(false);
      setCreateAgentModalError(null);
      setCreateAgentBlock(null);
      setDeleteAgentBlock(null);
      loadAgentsInFlightRef.current = null;
      gatewayConfigSnapshot.current = null;
      lastLoadAgentsStartedAtRef.current = 0;
      setLoading(false);
      if (stateRef.current.agents.length === 0) {
        if (selectedAdapterType === "demo") {
          hydrateAgents([createDemoMainAgentSeed()], MAIN_AGENT_ID);
          setAgentsLoaded(true);
        } else {
          setAgentsLoaded(false);
          hydrateAgents([]);
        }
      }
      setFeedEvents([]);
      setDebugRows([]);
      setRunCountByAgentId({});
      setLastSeenByAgentId({});
      prevAssistantPreviewRef.current = {};
      lastGatewayActivityAtRef.current = 0;
    }
  }, [hydrateAgents, selectedAdapterType, setLoading, status]);

  useEffect(() => {
    if (selectedAdapterType !== "demo") return;
    if (status !== "disconnected") return;
    if (state.agents.length > 0) return;
    hydrateAgents([createDemoMainAgentSeed()], MAIN_AGENT_ID);
    setAgentsLoaded(true);
  }, [hydrateAgents, selectedAdapterType, state.agents.length, status]);

  useEffect(() => {
    if (!agentsLoaded) return;
    const previousByAgentId = prevAssistantPreviewRef.current;
    const nextByAgentId: Record<string, { ts: number; text: string }> = {};
    let initialized = Object.keys(previousByAgentId).length > 0;

    for (const agent of state.agents) {
      const previewText = normalizeOfficeFeedText(
        agent.latestPreview ?? agent.lastResult,
      );
      const previewTs = agent.lastAssistantMessageAt ?? 0;
      if (!previewText || previewTs <= 0) continue;
      nextByAgentId[agent.agentId] = { ts: previewTs, text: previewText };
      const previous = previousByAgentId[agent.agentId];
      if (!previous) continue;
      initialized = true;
      if (previous.ts === previewTs && previous.text === previewText) continue;
      if (previewTs < previous.ts) continue;
      setFeedEvents((prev) =>
        [
          {
            id: agent.agentId,
            name: agent.name || "Agent",
            text: previewText,
            ts: previewTs,
            kind: "reply" as const,
          },
          ...prev,
        ].slice(0, 6),
      );
    }

    if (!initialized) {
      prevAssistantPreviewRef.current = nextByAgentId;
      return;
    }
    prevAssistantPreviewRef.current = nextByAgentId;
  }, [agentsLoaded, state.agents]);

  useCompanyRosterSync(client, sessionView && status === "connected" && agentsLoaded, loadAgents, bumpOrganizationRefresh);

  useEffect(() => {
    if (status !== "connected" || !agentsLoaded) return;
    if (sessionView) return;
    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadAgents({
        minIntervalMs: 60_000,
        onlyWhenIdleForMs: 120_000,
        settingsMaxAgeMs: 180_000,
        silent: true,
      });
    }, 60_000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [agentsLoaded, loadAgents, sessionView, status]);

  useEffect(() => {
    if (status !== "connected" || !agentsLoaded) return;
    if (sessionView) return;
    const handleFocus = () => {
      if (document.visibilityState !== "visible") return;
      void loadAgents({
        minIntervalMs: 15_000,
        settingsMaxAgeMs: 30_000,
        silent: true,
      });
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleFocus);
    };
  }, [agentsLoaded, loadAgents, sessionView, status]);

  useEffect(() => {
    setOfficeTriggerState((previous) =>
      reconcileOfficeAnimationTriggerState({
        state: previous,
        agents: state.agents,
      }),
    );
  }, [state.agents]);

  useEffect(() => {
    if (!monitorAgentId) return;
    if (state.agents.some((agent) => agent.agentId === monitorAgentId)) return;
    setMonitorAgentId(null);
  }, [monitorAgentId, state.agents]);

  useEffect(() => {
    if (!githubReviewAgentId) return;
    if (state.agents.some((agent) => agent.agentId === githubReviewAgentId)) {
      return;
    }
    setGithubReviewAgentId(null);
  }, [githubReviewAgentId, state.agents]);

  useEffect(() => {
    if (!qaTestingAgentId) return;
    if (state.agents.some((agent) => agent.agentId === qaTestingAgentId)) {
      return;
    }
    setQaTestingAgentId(null);
  }, [qaTestingAgentId, state.agents]);

  useEffect(() => {
    if (status !== "connected") return;
    if (!runtimeSupportsModels) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = await provider.call<{ models: GatewayModelChoice[] }>(
          "models.list",
          {},
        );
        if (!cancelled) {
          setGatewayModels(
            buildGatewayModelChoices(
              Array.isArray(result.models) ? result.models : [],
              null,
            ),
          );
        }
      } catch {
        // Models are optional - chat still works without model selection.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status, provider, runtimeSupportsModels]);

  useEffect(() => {
    if (chatOpen && !selectedChatAgentId && state.agents.length > 0) {
      setSelectedChatAgentId(state.agents[0].agentId);
    }
  }, [chatOpen, selectedChatAgentId, state.agents]);

  const chatController = useChatInteractionController({
    client: provider,
    status,
    agents: state.agents,
    dispatch: (action) => dispatch(action as never),
    setError,
    getAgents: () => stateRef.current.agents,
    clearRunTracking: () => {},
    clearHistoryInFlight: () => {},
    clearSpecialUpdateMarker: () => {},
    clearSpecialLatestUpdateInFlight: () => {},
    setInspectSidebarNull: () => {},
    setMobilePaneChat: () => {},
  });

  const focusedChatAgent = selectedChatAgentId
    ? (state.agents.find((agent) => agent.agentId === selectedChatAgentId) ??
      null)
    : null;

  const sessionPanelIds = useMemo(() => state.agents.map(agent => agent.agentId), [state.agents]);

  const agentEditorAgent = agentEditorAgentId
    ? (state.agents.find((agent) => agent.agentId === agentEditorAgentId) ?? null)
    : null;

  useEffect(() => {
    if (!selectedChatAgentId) return;
    if (state.agents.some((agent) => agent.agentId === selectedChatAgentId)) return;
    setSelectedChatAgentId(null);
  }, [selectedChatAgentId, state.agents]);

  useEffect(() => {
    if (!agentEditorAgentId) return;
    if (state.agents.some((agent) => agent.agentId === agentEditorAgentId)) return;
    setAgentEditorAgentId(null);
  }, [agentEditorAgentId, state.agents]);

  const officeAnimationState = useMemo(() => {
    void clockTick;
    return {
      ...buildOfficeAnimationState({ state: officeTriggerState, agents: state.agents, nowMs: Date.now() }),
      danceUntilByAgentId,
    };
  }, [clockTick, danceUntilByAgentId, officeTriggerState, state.agents]);

  const { deskHoldByAgentId, githubHoldByAgentId, manualGymUntilByAgentId, phoneBoothHoldByAgentId, phoneCallByAgentId, qaHoldByAgentId, smsBoothHoldByAgentId, skillGymHoldByAgentId, textMessageByAgentId, workingUntilByAgentId, jukeboxHoldByAgentId } = officeAnimationState;
  const immediateGymHoldByAgentId = skillGymHoldByAgentId;

  useEffect(() => {
    const now = Date.now();
    setGymCooldownUntilByAgentId((previous) => {
      const next: Record<string, number> = {};
      for (const agent of state.agents) {
        const agentId = agent.agentId;
        const immediateHeld = Boolean(immediateGymHoldByAgentId[agentId]);
        const wasImmediateHeld =
          prevImmediateGymHoldRef.current[agentId] ?? false;
        const previousUntil = previous[agentId] ?? 0;
        if (immediateHeld) {
          if (previousUntil > now) {
            next[agentId] = previousUntil;
          }
          continue;
        }
        if (wasImmediateHeld) {
          next[agentId] = now + GYM_WORKOUT_LATCH_MS;
          continue;
        }
        if (previousUntil > now) {
          next[agentId] = previousUntil;
        }
      }
      prevImmediateGymHoldRef.current = Object.fromEntries(
        state.agents.map((agent) => [
          agent.agentId,
          Boolean(immediateGymHoldByAgentId[agent.agentId]),
        ]),
      );
      const prevKeys = Object.keys(previous);
      const nextKeys = Object.keys(next);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => previous[key] === next[key])
      ) {
        return previous;
      }
      return next;
    });
  }, [immediateGymHoldByAgentId, state.agents]);

  const activeGithubReviewAgentId = useMemo(
    () =>
      state.agents.find((agent) => githubHoldByAgentId[agent.agentId])
        ?.agentId ?? null,
    [githubHoldByAgentId, state.agents],
  );
  const activeQaTestingAgentId = useMemo(
    () =>
      state.agents.find((agent) => qaHoldByAgentId[agent.agentId])?.agentId ??
      null,
    [qaHoldByAgentId, state.agents],
  );
  useEffect(() => {
    setGithubReviewAgentId(activeGithubReviewAgentId);
  }, [activeGithubReviewAgentId]);

  useEffect(() => {
    if (!activeGithubReviewAgentId) return;
    focusLocalAgent(activeGithubReviewAgentId);
  }, [activeGithubReviewAgentId, focusLocalAgent]);

  useEffect(() => {
    setQaTestingAgentId(activeQaTestingAgentId);
  }, [activeQaTestingAgentId]);

  useEffect(() => {
    if (!activeQaTestingAgentId) return;
    focusLocalAgent(activeQaTestingAgentId);
  }, [activeQaTestingAgentId, focusLocalAgent]);

  useEffect(() => {
    const activeKeys = new Set(
      Object.values(phoneCallByAgentId).map((request) => request.key),
    );
    promptedPhoneCallKeysRef.current = new Set(
      [...promptedPhoneCallKeysRef.current].filter((key) => activeKeys.has(key)),
    );
    preparedPhoneCallKeysRef.current = new Set(
      [...preparedPhoneCallKeysRef.current].filter((key) => activeKeys.has(key)),
    );
    spokenPhoneCallKeysRef.current = new Set(
      [...spokenPhoneCallKeysRef.current].filter((key) => activeKeys.has(key)),
    );
    setPreparedPhoneCallsByAgentId((previous) => {
      const next = Object.fromEntries(
        Object.entries(previous).filter(([, entry]) => activeKeys.has(entry.requestKey)),
      );
      if (
        Object.keys(previous).length === Object.keys(next).length &&
        Object.keys(previous).every((agentId) => previous[agentId] === next[agentId])
      ) {
        return previous;
      }
      return next;
    });
  }, [phoneCallByAgentId]);

  useEffect(() => {
    const requests = Object.entries(phoneCallByAgentId);
    if (requests.length === 0) return;

    const appendPromptForAgent = (agentId: string, request: OfficePhoneCallRequest) => {
      const agent = state.agents.find((entry) => entry.agentId === agentId);
      if (!agent) return;
      promptedPhoneCallKeysRef.current.add(request.key);
      void fetch("/api/office/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callee: request.callee,
          message: null,
        }),
      })
        .then(async (response) => {
          const body = (await response.json().catch(() => null)) as {
            scenario?: MockPhoneCallScenario;
          } | null;
          const promptText = body?.scenario?.promptText?.trim();
          if (!response.ok || !promptText) {
            promptedPhoneCallKeysRef.current.delete(request.key);
            return;
          }
          focusLocalAgent(agentId);
          dispatch({
            type: "appendOutput",
            agentId,
            line: buildPhoneCallOutputLine(promptText),
          });
        })
        .catch(() => {
          promptedPhoneCallKeysRef.current.delete(request.key);
        });
    };

    const prepareScenarioForAgent = (agentId: string, request: OfficePhoneCallRequest) => {
      preparedPhoneCallKeysRef.current.add(request.key);
      void fetch("/api/office/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callee: request.callee,
          message: request.message,
        }),
      })
        .then(async (response) => {
          const body = (await response.json().catch(() => null)) as {
            scenario?: MockPhoneCallScenario;
          } | null;
          const scenario = body?.scenario;
          if (!response.ok || !scenario) {
            preparedPhoneCallKeysRef.current.delete(request.key);
            return;
          }
          setPreparedPhoneCallsByAgentId((previous) => ({
            ...previous,
            [agentId]: {
              requestKey: request.key,
              scenario,
            },
          }));
        })
        .catch(() => {
          preparedPhoneCallKeysRef.current.delete(request.key);
        });
    };

    for (const [agentId, request] of requests) {
      if (
        request.phase === "needs_message" &&
        !promptedPhoneCallKeysRef.current.has(request.key)
      ) {
        appendPromptForAgent(agentId, request);
      }
      if (
        request.phase === "ready_to_call" &&
        !preparedPhoneCallKeysRef.current.has(request.key)
      ) {
        prepareScenarioForAgent(agentId, request);
      }
    }
  }, [dispatch, focusLocalAgent, phoneCallByAgentId, state.agents]);

  const activePhoneBoothAgentId = useMemo(
    () =>
      state.agents.find((agent) => {
        if (!phoneBoothHoldByAgentId[agent.agentId]) return false;
        const prepared = preparedPhoneCallsByAgentId[agent.agentId];
        const request = phoneCallByAgentId[agent.agentId];
        return Boolean(prepared && request && prepared.requestKey === request.key);
      })?.agentId ?? null,
    [phoneBoothHoldByAgentId, phoneCallByAgentId, preparedPhoneCallsByAgentId, state.agents],
  );

  const activePhoneCallScenario = useMemo(() => {
    if (!activePhoneBoothAgentId) return null;
    return preparedPhoneCallsByAgentId[activePhoneBoothAgentId]?.scenario ?? null;
  }, [activePhoneBoothAgentId, preparedPhoneCallsByAgentId]);

  const handlePhoneCallSpeak = useCallback(
    ({ agentId, requestKey }: PhoneCallSpeakPayload) => {
      if (spokenPhoneCallKeysRef.current.has(requestKey)) return;
      spokenPhoneCallKeysRef.current.add(requestKey);
      focusLocalAgent(agentId);
    },
    [focusLocalAgent],
  );

  const handlePhoneCallComplete = useCallback(
    (agentId: string) => {
      setPreparedPhoneCallsByAgentId((previous) => {
        const next = { ...previous };
        delete next[agentId];
        return next;
      });
      const request = phoneCallByAgentId[agentId];
      if (request) {
        dispatch({
          type: "appendOutput",
          agentId,
          line: buildPhoneCallOutputLine(`Call with ${request.callee} finished.`),
        });
      }
      setOfficeTriggerState((previous) =>
        clearOfficeAnimationTriggerHold({
          state: previous,
          hold: "call",
          agentId,
        }),
      );
    },
    [dispatch, phoneCallByAgentId],
  );

  useEffect(() => {
    const activeKeys = new Set(
      Object.values(textMessageByAgentId).map((request) => request.key),
    );
    promptedTextMessageKeysRef.current = new Set(
      [...promptedTextMessageKeysRef.current].filter((key) => activeKeys.has(key)),
    );
    preparedTextMessageKeysRef.current = new Set(
      [...preparedTextMessageKeysRef.current].filter((key) => activeKeys.has(key)),
    );
    setPreparedTextMessagesByAgentId((previous) => {
      const next = Object.fromEntries(
        Object.entries(previous).filter(([, entry]) => activeKeys.has(entry.requestKey)),
      );
      if (
        Object.keys(previous).length === Object.keys(next).length &&
        Object.keys(previous).every((agentId) => previous[agentId] === next[agentId])
      ) {
        return previous;
      }
      return next;
    });
  }, [textMessageByAgentId]);

  useEffect(() => {
    const requests = Object.entries(textMessageByAgentId);
    if (requests.length === 0) return;

    const appendPromptForAgent = (agentId: string, request: OfficeTextMessageRequest) => {
      const agent = state.agents.find((entry) => entry.agentId === agentId);
      if (!agent) return;
      promptedTextMessageKeysRef.current.add(request.key);
      void fetch("/api/office/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: request.recipient,
          message: null,
        }),
      })
        .then(async (response) => {
          const body = (await response.json().catch(() => null)) as {
            scenario?: MockTextMessageScenario;
          } | null;
          const promptText = body?.scenario?.promptText?.trim();
          if (!response.ok || !promptText) {
            promptedTextMessageKeysRef.current.delete(request.key);
            return;
          }
          focusLocalAgent(agentId);
          dispatch({
            type: "appendOutput",
            agentId,
            line: buildTextMessageOutputLine(promptText),
          });
        })
        .catch(() => {
          promptedTextMessageKeysRef.current.delete(request.key);
        });
    };

    const prepareScenarioForAgent = (agentId: string, request: OfficeTextMessageRequest) => {
      preparedTextMessageKeysRef.current.add(request.key);
      void fetch("/api/office/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: request.recipient,
          message: request.message,
        }),
      })
        .then(async (response) => {
          const body = (await response.json().catch(() => null)) as {
            scenario?: MockTextMessageScenario;
          } | null;
          const scenario = body?.scenario;
          if (!response.ok || !scenario) {
            preparedTextMessageKeysRef.current.delete(request.key);
            return;
          }
          setPreparedTextMessagesByAgentId((previous) => ({
            ...previous,
            [agentId]: {
              requestKey: request.key,
              scenario,
            },
          }));
        })
        .catch(() => {
          preparedTextMessageKeysRef.current.delete(request.key);
        });
    };

    for (const [agentId, request] of requests) {
      if (
        request.phase === "needs_message" &&
        !promptedTextMessageKeysRef.current.has(request.key)
      ) {
        appendPromptForAgent(agentId, request);
      }
      if (
        request.phase === "ready_to_send" &&
        !preparedTextMessageKeysRef.current.has(request.key)
      ) {
        prepareScenarioForAgent(agentId, request);
      }
    }
  }, [dispatch, focusLocalAgent, state.agents, textMessageByAgentId]);

  const activeSmsBoothAgentId = useMemo(
    () =>
      state.agents.find((agent) => {
        if (!smsBoothHoldByAgentId[agent.agentId]) return false;
        const prepared = preparedTextMessagesByAgentId[agent.agentId];
        const request = textMessageByAgentId[agent.agentId];
        return Boolean(prepared && request && prepared.requestKey === request.key);
      })?.agentId ?? null,
    [preparedTextMessagesByAgentId, smsBoothHoldByAgentId, state.agents, textMessageByAgentId],
  );

  const activeTextMessageScenario = useMemo(() => {
    if (!activeSmsBoothAgentId) return null;
    return preparedTextMessagesByAgentId[activeSmsBoothAgentId]?.scenario ?? null;
  }, [activeSmsBoothAgentId, preparedTextMessagesByAgentId]);

  const handleTextMessageComplete = useCallback(
    (agentId: string) => {
      setPreparedTextMessagesByAgentId((previous) => {
        const next = { ...previous };
        delete next[agentId];
        return next;
      });
      const request = textMessageByAgentId[agentId];
      if (request) {
        dispatch({
          type: "appendOutput",
          agentId,
          line: buildTextMessageOutputLine(`Message to ${request.recipient} sent.`),
        });
      }
      setOfficeTriggerState((previous) =>
        clearOfficeAnimationTriggerHold({
          state: previous,
          hold: "text",
          agentId,
        }),
      );
    },
    [dispatch, textMessageByAgentId],
  );

  const gymHoldByAgentId = useMemo(() => {
    void clockTick;
    const now = Date.now();
    const next: Record<string, boolean> = {};
    for (const agent of state.agents) {
      const agentId = agent.agentId;
      if (
        immediateGymHoldByAgentId[agentId] ||
        (manualGymUntilByAgentId[agentId] ?? 0) > now ||
        (gymCooldownUntilByAgentId[agentId] ?? 0) > now
      ) {
        next[agentId] = true;
      }
    }
    return next;
  }, [
    clockTick,
    gymCooldownUntilByAgentId,
    immediateGymHoldByAgentId,
    manualGymUntilByAgentId,
    state.agents,
  ]);

  const handleOpenAgentChat = useCallback(
    (agentId: string) => {
      setMessageSelection(null);
      focusChatTarget(agentId);
    },
    [focusChatTarget],
  );

  const handleGithubReviewDismiss = useCallback(() => {
    if (!githubReviewAgentId) return;
    setOfficeTriggerState((previous) =>
      clearOfficeAnimationTriggerHold({
        state: previous,
        hold: "github",
        agentId: githubReviewAgentId,
      }),
    );
  }, [githubReviewAgentId]);

  const handleQaDismiss = useCallback(() => {
    if (!qaTestingAgentId) return;
    setOfficeTriggerState((previous) =>
      clearOfficeAnimationTriggerHold({
        state: previous,
        hold: "qa",
        agentId: qaTestingAgentId,
      }),
    );
  }, [qaTestingAgentId]);

  const handleChatSend = useCallback(
    async (agentId: string, sessionKey: string, message: string) => {
      const trimmed = message.trim();
      if (!trimmed) return;

      const intentSnapshot = resolveOfficeIntentSnapshot(trimmed);
      setOpenClawLogEntries((previous) => {
        const next = [
          ...previous,
          createOpenClawLogEntry({
            eventName: "office-intent",
            eventKind: "derived",
            summary: `agent=${agentId} gym=${intentSnapshot.gym?.source ?? "-"} qa=${intentSnapshot.qa ?? "-"} github=${intentSnapshot.github ?? "-"} desk=${intentSnapshot.desk ?? "-"} text=${intentSnapshot.text?.phase ?? "-"}`,
            payload: {
              agentId,
              message: trimmed,
              normalized: intentSnapshot.normalized,
              intentSnapshot,
            },
          }),
        ];
        return next.slice(-MAX_OPENCLAW_LOG_ENTRIES);
      });
      const pendingPhoneCall = phoneCallByAgentId[agentId] ?? null;
      const pendingTextMessage = textMessageByAgentId[agentId] ?? null;
      const hasImmediateOfficeTrigger = Boolean(
        intentSnapshot.desk ||
          intentSnapshot.github ||
          intentSnapshot.gym ||
          intentSnapshot.qa ||
          intentSnapshot.text,
      );
      const isPhoneCallFollowUp =
        pendingPhoneCall?.phase === "needs_message" &&
        !intentSnapshot.call &&
        !intentSnapshot.text &&
        !intentSnapshot.desk &&
        !intentSnapshot.github &&
        !intentSnapshot.gym &&
        !intentSnapshot.qa;
      const isTextMessageFollowUp =
        pendingTextMessage?.phase === "needs_message" &&
        !intentSnapshot.call &&
        !intentSnapshot.text &&
        !intentSnapshot.desk &&
        !intentSnapshot.github &&
        !intentSnapshot.gym &&
        !intentSnapshot.qa;

      if (
        hasImmediateOfficeTrigger &&
        !intentSnapshot.call &&
        !isPhoneCallFollowUp &&
        !isTextMessageFollowUp
      ) {
        const nowMs = Date.now();
        const runId = randomUUID();
        setOfficeTriggerState((previous) =>
          reduceOfficeAnimationTriggerEvent({
            state: previous,
            agents: stateRef.current.agents,
            nowMs,
            event: {
              type: "event",
              event: "chat",
              payload: {
                runId,
                sessionKey,
                state: "final",
                message: {
                  role: "user",
                  content: trimmed,
                },
              },
            },
          }),
        );
      }

      if (intentSnapshot.call || isPhoneCallFollowUp) {
        const nowMs = Date.now();
        const runId = randomUUID();
        dispatch({
          type: "updateAgent",
          agentId,
          patch: {
            draft: "",
            lastUserMessage: trimmed,
            lastActivityAt: nowMs,
          },
        });
        dispatch({
          type: "appendOutput",
          agentId,
          line: `> ${trimmed}`,
          transcript: {
            source: "local-send",
            runId,
            sessionKey,
            timestampMs: nowMs,
            role: "user",
            kind: "user",
            confirmed: true,
          },
        });
        setOfficeTriggerState((previous) =>
          reduceOfficeAnimationTriggerEvent({
            state: previous,
            agents: stateRef.current.agents,
            nowMs,
            event: {
              type: "event",
              event: "chat",
              payload: {
                runId,
                sessionKey,
                state: "final",
                message: {
                  role: "user",
                  content: trimmed,
                },
              },
            },
          }),
        );
        return;
      }

      await chatController.handleSend(agentId, sessionKey, trimmed);
    },
    [
      chatController,
      dispatch,

      phoneCallByAgentId,
      textMessageByAgentId,
    ],
  );

  const officeAgents = useMemo(() => {
    void clockTick;
    const now = Date.now();
    const nextCache = new Map<
      string,
      {
        agent: AgentState;
        deskHeld: boolean;
        gymHeld: boolean;
        latchedWorking: boolean;
        officeAgent: OfficeAgent;
        phoneBoothHeld: boolean;
        qaHeld: boolean;
        smsBoothHeld: boolean;
      }
    >();
    const nextOfficeAgents = state.agents.map((agent) => {
      const latchedWorking = (workingUntilByAgentId[agent.agentId] ?? 0) > now;
      const deskHeld = Boolean(deskHoldByAgentId[agent.agentId]);
      const gymHeld = Boolean(gymHoldByAgentId[agent.agentId]);
      const phoneBoothHeld = Boolean(phoneBoothHoldByAgentId[agent.agentId]);
      const qaHeld = Boolean(qaHoldByAgentId[agent.agentId]);
      const smsBoothHeld = Boolean(smsBoothHoldByAgentId[agent.agentId]);
      const cached = officeAgentCacheRef.current.get(agent.agentId);
      if (
        cached &&
        cached.agent === agent &&
        cached.latchedWorking === latchedWorking &&
        cached.deskHeld === deskHeld &&
        cached.gymHeld === gymHeld &&
        cached.phoneBoothHeld === phoneBoothHeld &&
        cached.qaHeld === qaHeld &&
        cached.smsBoothHeld === smsBoothHeld
      ) {
        nextCache.set(agent.agentId, cached);
        return cached.officeAgent;
      }
      const effectiveAgent: AgentState =
        latchedWorking && agent.status !== "error"
          ? {
              ...agent,
              status: "running",
              runId: agent.runId ?? `latched-${agent.agentId}`,
            }
          : (deskHeld || gymHeld || qaHeld || phoneBoothHeld || smsBoothHeld) &&
              agent.status !== "error"
            ? {
                ...agent,
                status: "running",
                runId:
                  agent.runId ??
                  (qaHeld
                    ? `qa-hold-${agent.agentId}`
                    : smsBoothHeld
                      ? `text-hold-${agent.agentId}`
                    : phoneBoothHeld
                      ? `call-hold-${agent.agentId}`
                    : gymHeld
                      ? `gym-hold-${agent.agentId}`
                      : `desk-hold-${agent.agentId}`),
              }
            : agent;
      const officeAgent = mapAgentToOffice(effectiveAgent);
      nextCache.set(agent.agentId, {
        agent,
        deskHeld,
        gymHeld,
        latchedWorking,
        officeAgent,
        phoneBoothHeld,
        qaHeld,
        smsBoothHeld,
      });
      return officeAgent;
    });
    officeAgentCacheRef.current = nextCache;
    const previousList = officeAgentsListRef.current;
    if (
      previousList.length === nextOfficeAgents.length &&
      nextOfficeAgents.every((agent, index) => agent === previousList[index])
    ) {
      return previousList;
    }
    officeAgentsListRef.current = nextOfficeAgents;
    return nextOfficeAgents;
  }, [
    clockTick,
    deskHoldByAgentId,
    gymHoldByAgentId,
    phoneBoothHoldByAgentId,
    qaHoldByAgentId,
    smsBoothHoldByAgentId,
    state.agents,
    workingUntilByAgentId,
  ]);
  const streamingTextByAgentId = useMemo(() => {
    const map: Record<string, string | null> = {};
    for (const agent of state.agents) {
      if (agent.streamText?.trim()) {
        map[agent.agentId] = agent.streamText.trim();
      }
    }
    return map;
  }, [state.agents]);
  const openClawLiveStateText = useMemo(() => {
    const lines = ["== LIVE OPENCLAW STATE =="];
    if (state.agents.length === 0) {
      lines.push("No agents loaded yet.");
      return lines.join("\n");
    }

    for (const agent of state.agents) {
      lines.push("");
      lines.push(`[${agent.agentId}] ${agent.name || "Agent"}`);
      lines.push(
        `status=${agent.status} runId=${agent.runId ?? "-"} session=${agent.sessionKey}`,
      );
      lines.push(
        `lastActivity=${agent.lastActivityAt ? formatOpenClawTimestamp(agent.lastActivityAt) : "-"} lastAssistant=${agent.lastAssistantMessageAt ? formatOpenClawTimestamp(agent.lastAssistantMessageAt) : "-"}`,
      );
      lines.push(
        `latestPreview=${formatOpenClawValue(agent.latestPreview)} lastUser=${formatOpenClawValue(agent.lastUserMessage)}`,
      );
      if (agent.thinkingTrace?.trim()) {
        lines.push("thinking>");
        lines.push(agent.thinkingTrace.trim());
      }
      if (agent.streamText?.trim()) {
        lines.push("assistant_stream>");
        lines.push(agent.streamText.trim());
      }
      const recentOutput = agent.outputLines
        .slice(-MAX_OPENCLAW_AGENT_OUTPUT_LINES)
        .map((line) => line.trimEnd())
        .filter(Boolean);
      if (recentOutput.length > 0) {
        lines.push("recent_output>");
        lines.push(...recentOutput);
      }
    }

    return lines.join("\n");
  }, [state.agents]);

  const { readById } = useCompletionReadState(sessionView && chatOpen && focusedChatAgent?.status === "idle" && focusedChatAgent.completedResult
    ? { id: focusedChatAgent.agentId, key: focusedChatAgent.completedResult.key } : null);
  const currentTasks = useCurrentAgentTasks(client, sessionView && status === "connected", gatewayUrl);
  const fieldwork = useFieldworkTasks(client, state.agents, companyRoster, sessionView && status === "connected", gatewayUrl, currentTasks.fieldworkSummaries, currentTasks.fieldworkFresh);
  const allVisibleAgents = useMemo(
    () => {
      const results = new Map(state.agents.map(agent => [agent.agentId, agent]));
      return [...officeAgents.map(agent => sessionView ? { ...agent,
        title: organization.people.find(person => person.id === agent.id)?.title,
        constructionWorker: fieldwork.workers.has(agent.id), siteTask: results.get(agent.id)?.status === "running" ? fieldwork.tasks[agent.id] : null,
        needsReview: agent.status === "idle" && Boolean(results.get(agent.id)?.completedResult?.unread && readById[agent.id] !== results.get(agent.id)?.completedResult?.key),
        needsInput: Boolean(results.get(agent.id)?.needsInput),
        retrying: Boolean(results.get(agent.id)?.retrying),
        turnStatus: results.get(agent.id)?.turnStatus,
        hasPendingSchedule: Boolean(results.get(agent.id)?.hasPendingSchedule),
      } : agent)];
    },
    [officeAgents, sessionView, state.agents, readById, organization.people, fieldwork.tasks, fieldwork.workers],
  );
  const chatRosterEntries = useMemo<ChatRosterEntry[]>(() => {
    const records = new Map(state.agents.map(agent => [agent.agentId, agent]));
    const memberships = new Map(companyRoster?.members.map(member => [member.id, member.projectId]));
    const projects = new Map(companyRoster?.projects.map(project => [project.id, project.name]));
    return allVisibleAgents.map(agent => ({
      id: agent.id, name: agent.name || agent.id,
      updatedAt: Math.max(records.get(agent.id)?.lastActivityAt ?? 0, records.get(agent.id)?.lastAssistantMessageAt ?? 0, records.get(agent.id)?.runStartedAt ?? 0),
      projectId: memberships.get(agent.id) ?? null,
      projectName: projects.get(memberships.get(agent.id) || "") || "Open Workspace",
      activity: getAgentActivity(agent),
      hasPendingSchedule: agent.hasPendingSchedule,
    }));
  }, [allVisibleAgents, state.agents, companyRoster]);
  const chatRosterGroups = useMemo(() => organizeChatRoster(chatRosterEntries, "activity"), [chatRosterEntries]);
  const directoryAgents = useMemo<DirectoryAgent[]>(() => {
    const agents = new Map(allVisibleAgents.map(agent => [agent.id, agent]));
    return chatRosterEntries.map(entry => ({ ...entry, color: agents.get(entry.id)!.color, avatarProfile: agents.get(entry.id)?.avatarProfile, tasks: currentTasks.tasks.get(entry.id) }));
  }, [chatRosterEntries, allVisibleAgents, currentTasks.tasks]);
  const changeDirectoryView = (view: AgentDirectoryView) => {
    setDirectoryView(view); setChatRosterCollapsed(false);
  };

  const normalizedOpenClawConsoleSearch = openClawConsoleSearch
    .trim()
    .toLowerCase();
  const filteredOpenClawLogEntries = useMemo(() => {
    if (!normalizedOpenClawConsoleSearch) return openClawLogEntries;
    return openClawLogEntries.filter((entry) =>
      [
        entry.timestamp,
        entry.eventName,
        entry.eventKind,
        entry.summary,
        entry.role ?? "",
        entry.messageText ?? "",
        entry.thinkingText ?? "",
        entry.streamText ?? "",
        entry.toolText ?? "",
        entry.payloadText,
      ]
        .join("\n")
        .toLowerCase()
        .includes(normalizedOpenClawConsoleSearch),
    );
  }, [normalizedOpenClawConsoleSearch, openClawLogEntries]);
  const openClawLiveStateMatchesSearch = useMemo(() => {
    if (!normalizedOpenClawConsoleSearch) return true;
    return openClawLiveStateText
      .toLowerCase()
      .includes(normalizedOpenClawConsoleSearch);
  }, [normalizedOpenClawConsoleSearch, openClawLiveStateText]);
  const openClawConsoleExportJson = useMemo(
    () =>
      safeJsonStringify({
        exportedAt: new Date().toISOString(),
        searchQuery: openClawConsoleSearch,
        visibleEventCount: filteredOpenClawLogEntries.length,
        totalEventCount: openClawLogEntries.length,
        liveStateMatchesSearch: openClawLiveStateMatchesSearch,
        liveStateText: openClawLiveStateText,
        events: filteredOpenClawLogEntries,
      }),
    [
      filteredOpenClawLogEntries,
      openClawConsoleSearch,
      openClawLiveStateMatchesSearch,
      openClawLiveStateText,
      openClawLogEntries.length,
    ],
  );

  const handleClearOpenClawConsole = useCallback(() => {
    setOpenClawLogEntries([]);
  }, []);
  const handleCopyOpenClawConsoleJson = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(openClawConsoleExportJson);
      setOpenClawConsoleCopyStatus("copied");
      window.setTimeout(() => {
        setOpenClawConsoleCopyStatus("idle");
      }, 1800);
    } catch (error) {
      console.error("Failed to copy OpenClaw console JSON.", error);
      setOpenClawConsoleCopyStatus("error");
      window.setTimeout(() => {
        setOpenClawConsoleCopyStatus("idle");
      }, 1800);
    }
  }, [openClawConsoleExportJson, setOpenClawConsoleCopyStatus]);
  const handleDownloadOpenClawConsoleJson = useCallback(() => {
    const blob = new Blob([openClawConsoleExportJson], {
      type: "application/json;charset=utf-8",
    });
    const url = window.URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `openclaw-events-${Date.now()}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.URL.revokeObjectURL(url);
  }, [openClawConsoleExportJson]);

  const monitorByAgentId = useMemo(
    () => {
      const nextCache = new Map<
        string,
        { agent: AgentState; monitor: OfficeDeskMonitor }
      >();
      const nextMonitorByAgentId: Record<string, OfficeDeskMonitor> = {};

      for (const agent of state.agents) {
        const cached = deskMonitorCacheRef.current.get(agent.agentId);
        if (cached && cached.agent === agent) {
          nextCache.set(agent.agentId, cached);
          nextMonitorByAgentId[agent.agentId] = cached.monitor;
          continue;
        }

        const monitor = buildOfficeDeskMonitor(agent);
        const entry = { agent, monitor };
        nextCache.set(agent.agentId, entry);
        nextMonitorByAgentId[agent.agentId] = monitor;
      }

      deskMonitorCacheRef.current = nextCache;
      return nextMonitorByAgentId;
    },
    [state.agents],
  );

  // No longer force-close the jukebox panel when skill is disabled;
  // the panel handles the disabled state itself.

  const showGatewayConnectOverlay =
    connectPromptReady &&
    status === "disconnected" &&
    !agentsLoaded &&
    shouldPromptForConnect;
  const showGatewayLoadingOverlay = !agentsLoaded && !showGatewayConnectOverlay;

  const runningCount = state.agents.filter(
    (agent) =>
      agent.status === "running" ||
      deskHoldByAgentId[agent.agentId] ||
      gymHoldByAgentId[agent.agentId] ||
      jukeboxHoldByAgentId[agent.agentId] ||
      phoneBoothHoldByAgentId[agent.agentId] ||
      smsBoothHoldByAgentId[agent.agentId] ||
      qaHoldByAgentId[agent.agentId],
  ).length;
  const showEmptyFleetBanner =
    status === "connected" && agentsLoaded && state.agents.length === 0 && !companyCreationAvailable;
  const emptyFleetMessage =
    state.error?.trim() ||
    "Connected to the gateway, but no agents were loaded into the office.";
  const sessionListToggle = <button type="button" onClick={() => {
    setChatRosterCollapsed(value => !value);
  }}
    aria-label={t(chatRosterCollapsed ? "Open session list" : "Close session list")} aria-expanded={!chatRosterCollapsed} aria-controls="session-chat-list"
    title={`${t("Sessions ·")} ${chatRosterEntries.length}`} className="session-header-button"><PanelLeft size={18} /></button>;
  const sessionWindowActions = <>
    <button type="button" onClick={() => setChatExpanded(value => !value)} aria-label={t(chatExpanded ? "Restore chat window" : "Expand chat window")}
      title={t(chatExpanded ? "Restore" : "Expand")} className="session-header-button office-chat-expand hidden md:inline-flex">{chatExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
    <button type="button" onClick={() => setChatOpen(false)} aria-label={t("Close chat and return to office")} title={t("Close chat")} className="session-header-button"><X size={18} /></button>
  </>;
  const acceptCreatedSession = async (threadId?: string, avatarProfile?: AgentAvatarProfile) => {
    if (threadId && avatarProfile) {
      await settingsCoordinator.applyPatchNow({ avatars: { [gatewayUrl.trim()]: { [threadId]: avatarProfile } } });
    }
    await loadAgents({ silent: true, forceSettings: Boolean(avatarProfile) });
    if (threadId && avatarProfile) dispatch({ type: "updateAgent", agentId: threadId, patch: { avatarProfile, avatarSeed: avatarProfile.seed } });
    if (threadId) {
      if (showOnboardingWizard) handleCompleteOnboarding();
      handleOpenAgentChat(threadId);
    }
  };
  const forkSession = async (threadId: string, requestId: string, name?: string, lastTurnId?: string) => {
    const settings = await settingsCoordinator.loadSettings({ force: true });
    if (!settings) throw new Error(t("Connection unavailable. Please reconnect before saving."));
    const result = await client.call("session.fork", { threadId, requestId, ...(name ? { name } : {}), ...(lastTurnId ? { lastTurnId } : {}) }) as { threadId: string };
    if (!result.threadId || result.threadId === threadId) throw new Error(t("Cloning was not confirmed"));
    try {
      const patch = cloneAgentPreferences(settings, gatewayUrl.trim(), threadId, result.threadId);
      if (Object.keys(patch).length) await settingsCoordinator.applyPatchNow(patch);
      await loadAgents({ silent: true, forceSettings: true });
    } catch {
      throw new Error(t("The clone was created, but its personal settings could not be confirmed. Refresh the session list before forking again."));
    }
    return result.threadId;
  };
  const companyActions = sessionView && companyRoster ? (areaId: string) => {
    const projectId = areaId === SHARED_PROJECT_ID ? null : companyRoster.projects.find(project => project.id === areaId)?.id;
    return <CompanyActions key={projectId === null ? "open-space" : projectId || "whole-company"} client={client} projects={companyRoster.projects} selectedProjectId={projectId} providers={creationProviders}
      defaultProvider={activeRuntimeProvider} codexRevision={codex?.revision} showAccount={!showOnboardingWizard && codexReady}
      gatewayConnected={status === "connected"} creationAvailable={companyCreationAvailable && (!backends || creationProviders.length > 0)} onCreated={acceptCreatedSession} />;
  } : null;

  const progressHistory = useTaskProgressHistory(client, sessionView && status === "connected" && !!focusedChatAgent && taskProgressAgentIds(organization).has(focusedChatAgent.agentId), gatewayUrl);

  // Connect before mounting WebGL, video and model downloads. Covering the scene
  // with a loading overlay still makes those requests compete with the handshake.
  if (showGatewayLoadingOverlay || showGatewayConnectOverlay) return (
    <main className="office-responsive relative h-full w-full overflow-hidden bg-black">
      {showGatewayConnectOverlay ? (
        <div className="pointer-events-auto absolute inset-0 z-50 flex items-start justify-center bg-[#120a05]/76 px-4 py-10">
          <div className="w-full max-w-[860px] rounded-2xl border border-amber-900/55 bg-[#120a05]/98 p-3 shadow-2xl">
            <GatewayConnectScreen
              gatewayUrl={gatewayUrl}
              token={token}
              selectedAdapterType={selectedAdapterType}
              activeAdapterType={activeAdapterType}
              localGatewayDefaults={localGatewayDefaults}
              status={status}
              error={gatewayError}
              showApprovalHint={didAttemptGatewayConnect}
              onGatewayUrlChange={setGatewayUrl}
              onTokenChange={setToken}
              onAdapterTypeChange={setSelectedAdapterType}
              onUseLocalDefaults={useLocalGatewayDefaults}
              onConnect={() => void connect()}
            />
          </div>
        </div>
      ) : <OfficeConnectionScreen connecting />}
    </main>
  );


  return (
    <SessionTaskContext.Provider value={openTaskDetails}>
    <main className="office-responsive relative h-full w-full overflow-hidden bg-black">
      {voice.visible && (!chatOpen || focusedChatAgent?.agentId !== voice.threadId) ? <FloatingSessionVoice voice={voice} owner={state.agents.find(agent => agent.agentId === voice.threadId)?.name || voice.threadId || "Codex"} onReturn={() => { if (voice.threadId) handleOpenAgentChat(voice.threadId); }} /> : null}
      {!sessionView ? <OfficeFloorNav
        activeFloorId={activeFloor.id}
        floorRosterCache={floorRosterCache}
        onSelectFloor={(floorId) => {
          void handleSelectFloor(floorId);
        }}
        activeAdapterType={(selectedAdapterType as FloorProvider) ?? null}
      /> : null}
      <section className={`relative h-full min-h-0 min-w-0 overflow-hidden ${sessionView && chatOpen ? "max-md:invisible" : ""}`}>
        <OfficeSceneBoundary>
        <OfficeScene
          key={activeFloor.id}
          agents={sessionView && !companyRoster ? [] : allVisibleAgents}
          organization={sessionView ? organization : undefined}
          storageNamespace={activeFloor.id}
          experience={sessionView ? experience : undefined}
          layoutPreset={activeFloor.kind === "lobby" ? "lobby" : "office"}
          officeCenterSignal={officeCameraCenterSignal}
          animationState={officeAnimationState}
          companyRoster={companyRoster}
          companyActions={showOnboardingWizard ? null : companyActions}
          onFirefight={sessionView && status === "connected" && companyCreationAvailable ? async (alert, requestId) => {
            const result = await dispatchFirefighter(client, alert, requestId);
            await acceptCreatedSession(result.threadId, result.created ? { ...createDefaultAgentAvatarProfile(result.threadId), duck: { ...FIREFIGHTER_DUCK_APPEARANCE } } : undefined);
          } : undefined}
          deskAssignmentByDeskUid={deskAssignmentByDeskUid}
          githubReviewAgentId={githubReviewAgentId}
          qaTestingAgentId={qaTestingAgentId}
          phoneBoothAgentId={activePhoneBoothAgentId}
          phoneCallScenario={activePhoneCallScenario}
          smsBoothAgentId={activeSmsBoothAgentId}
          textMessageScenario={activeTextMessageScenario}
          monitorAgentId={monitorAgentId}
          monitorByAgentId={monitorByAgentId}

          officeTitle={officeTitle}
          officeTitleLoaded={officeTitleLoaded}

          onOfficeTitleChange={setOfficeTitle}

          atmAnalytics={{
            client,
            status,
            agents: state.agents,
            gatewayUrl,
            settingsCoordinator,
          }}
          gatewayUrl={gatewayUrl}
          gatewayToken={token}
          selectedAdapterType={selectedAdapterType}
          activeAdapterType={activeAdapterType}
          onGatewayDisconnect={disconnect}
          onGatewayConnect={() => void connect()}
          onGatewayUrlChange={setGatewayUrl}
          onGatewayTokenChange={setToken}
          onGatewayAdapterTypeChange={setSelectedAdapterType}
          onOpenOnboarding={handleOpenOnboarding}
          feedEvents={feedEvents}
          gatewayStatus={status}
          notificationSettings={sessionView ? <NotificationSettings client={client} connected={status === "connected"} /> : undefined}
          runtimeClient={sessionView ? client : undefined}
          voiceSettings={sessionView ? <SessionVoiceSettings client={client} voice={voice} /> : undefined}
          multiBackendCodexReady={backends ? codexReady : undefined}
          runtimeProvider={sessionView ? activeRuntimeProvider : undefined}
          runCountByAgentId={runCountByAgentId}
          lastSeenByAgentId={lastSeenByAgentId}
          streamingTextByAgentId={streamingTextByAgentId}

          onMonitorSelect={(agentId) => {
            setMonitorAgentId(agentId);
            if (agentId) {
              focusLocalAgent(agentId, { openChat: false });
            }
          }}
          onAgentChatSelect={handleOpenAgentChat}
          activeChatAgentId={sessionView && chatOpen ? selectedChatAgentId : null}
          chatExpanded={chatExpanded}
          onOpenAgentDirectory={sessionView ? () => { changeDirectoryView("organization"); setSessionSearch(""); setChatOpen(true); } : undefined}
          onOpenTaskBoard={sessionView ? () => setTaskBoardRequest({}) : undefined}
          taskBoardOpen={sessionView && !!taskBoardRequest}
          onOpenTeaserBoard={sessionView ? () => setTeaserBoardOpen(true) : undefined}
          teaserBoardOpen={sessionView ? teaserBoardOpen : undefined}
          onCloseTeaserBoard={sessionView ? () => setTeaserBoardOpen(false) : undefined}
          returnRequest={returnRequest}
          onArchiveSession={sessionView ? archiveSession : undefined}
          onReturnFinished={returnFinished}
          cloneRequest={cloneRequest}
          onForkSession={sessionView ? forkSession : undefined}
          onCloneFinished={cloneFinished}
          onAddAgent={sessionView ? undefined : handleOpenCreateAgentWizard}
          onAgentEdit={(agentId) => {
            if (sessionView) handleOpenAgentChat(agentId);
            else openAgentEditor(agentId, "avatar");
          }}
          onAgentDelete={(agentId) => {
            if (!sessionView) void handleDeleteAgent(agentId);
          }}
          onDeskAssignmentChange={handleDeskAssignmentChange}
          onDeskAssignmentsReset={handleDeskAssignmentsReset}
          onGithubReviewDismiss={() => {
            handleGithubReviewDismiss();
          }}
          onQaLabDismiss={() => {
            handleQaDismiss();
          }}
          onPhoneCallSpeak={handlePhoneCallSpeak}
          onPhoneCallComplete={handlePhoneCallComplete}
          onTextMessageComplete={handleTextMessageComplete}

        />
        </OfficeSceneBoundary>

      </section>

      {showEmptyFleetBanner ? (
        <div className="pointer-events-none fixed left-1/2 top-16 z-40 w-full max-w-xl -translate-x-1/2 px-4">
          <div className="pointer-events-auto rounded-lg border border-amber-400/35 bg-black/80 px-4 py-3 shadow-2xl backdrop-blur">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-amber-200/80">{t("Office fleet status")}</p>
                <p className="mt-1 text-sm text-amber-50">{emptyFleetMessage}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  className="ui-btn-secondary px-3 py-2 text-xs font-semibold tracking-[0.05em] text-foreground"
                  onClick={() => {
                    handleOpenCreateAgentWizard();
                  }}
                >{t("Add Agent")}</button>
                <button
                  type="button"
                  className="ui-btn-secondary px-3 py-2 text-xs font-semibold tracking-[0.05em] text-foreground"
                  onClick={() => {
                    handleOpenCompanyBuilder();
                  }}
                >{t("Build Company")}</button>
                <button
                  type="button"
                  className="ui-btn-secondary px-3 py-2 text-xs font-semibold tracking-[0.05em] text-foreground"
                  onClick={() => {
                    void loadAgents({ forceSettings: true });
                  }}
                >{t("Retry")}</button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {deleteAgentStatusLine ? (
        <div className="pointer-events-none fixed left-1/2 top-5 z-40 -translate-x-1/2 px-4">
          <div className="pointer-events-auto rounded-lg border border-red-400/30 bg-black/85 px-4 py-3 shadow-2xl backdrop-blur">
            <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-red-200/75">{t("Fleet mutation")}</div>
            <div className="mt-1 text-sm text-red-50">{deleteAgentStatusLine}</div>
          </div>
        </div>
      ) : null}

      {showOnboardingWizard && sessionView ? <OfficeOnboarding client={client} connected={status === "connected"} agentCount={state.agents.length} onComplete={handleCompleteOnboarding}>{companyActions?.("")}</OfficeOnboarding> : null}
      {showOnboardingWizard && !sessionView ? (
        <OnboardingWizard
          key={companyCreatedSignal > 0 ? `onboarding-company-created-${companyCreatedSignal}` : "onboarding-default"}
          gatewayConnected={status === "connected"}
          agentCount={state.agents.length}
          gatewayUrl={gatewayUrl}
          token={token}
          onGatewayUrlChange={setGatewayUrl}
          onTokenChange={setToken}
          onConnect={() => {
            void connect();
          }}
          onComplete={handleCompleteOnboarding}
          onOpenCompanyBuilder={handleOpenCompanyBuilder}
          initialStep={companyCreatedSignal > 0 ? "complete" : "welcome"}
          initialCompletedSteps={
            companyCreatedSignal > 0
              ? ["welcome", "prerequisites", "connect", "agents", "company", "complete"]
              : undefined
          }
          createdCompanyName={createdCompanyName}
          companyCreated={companyCreatedSignal > 0}
          connectionError={gatewayError}
          connecting={status === "connecting"}
        />
      ) : null}

      {showOpenClawConsole && (!sessionView || debugEnabled) ? (
        <section className="pointer-events-auto fixed bottom-3 left-3 z-30 flex w-[520px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded border border-cyan-500/25 bg-black/78 shadow-2xl backdrop-blur">
          <div className="flex items-center justify-between border-b border-cyan-500/15 px-3 py-2 font-mono text-[11px] uppercase tracking-[0.18em] text-cyan-200/80">
            <span>{t("Agent Event Console")}</span>
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-cyan-100/45">{t("agents")}{state.agents.length}{t("| events")}{" "}
                {filteredOpenClawLogEntries.length}/{openClawLogEntries.length}
              </span>
              <button
                type="button"
                onClick={() => {
                  void handleCopyOpenClawConsoleJson();
                }}
                className="rounded border border-cyan-500/20 px-2 py-0.5 text-[9px] text-cyan-100/70 transition-colors hover:border-cyan-400/45 hover:text-cyan-50"
              >
                {openClawConsoleCopyStatus === "copied"
                  ? "Copied"
                  : openClawConsoleCopyStatus === "error"
                    ? "Copy Failed"
                    : "Copy JSON"}
              </button>
              <button
                type="button"
                onClick={handleDownloadOpenClawConsoleJson}
                className="rounded border border-cyan-500/20 px-2 py-0.5 text-[9px] text-cyan-100/70 transition-colors hover:border-cyan-400/45 hover:text-cyan-50"
              >{t("Download JSON")}</button>
              <button
                type="button"
                onClick={handleClearOpenClawConsole}
                className="rounded border border-cyan-500/20 px-2 py-0.5 text-[9px] text-cyan-100/70 transition-colors hover:border-cyan-400/45 hover:text-cyan-50"
              >{t("Clear")}</button>
              <button
                type="button"
                onClick={() =>
                  setOpenClawConsoleCollapsed((previous) => !previous)
                }
                className="rounded border border-cyan-500/20 px-2 py-0.5 text-[9px] text-cyan-100/70 transition-colors hover:border-cyan-400/45 hover:text-cyan-50"
              >
                {openClawConsoleCollapsed ? t("Expand") : "Minimize"}
              </button>
            </div>
          </div>
          {!openClawConsoleCollapsed ? (
            <div className="flex h-[320px] flex-col gap-3 overflow-y-auto bg-[#02090b]/96 px-3 py-2 font-mono text-[10px] leading-4">
            <div className="rounded border border-cyan-500/10 bg-cyan-950/10 p-2">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={openClawConsoleSearch}
                  onChange={(event) =>
                    setOpenClawConsoleSearch(event.target.value)
                  }
                  placeholder={t("Search logs, payloads, thinking, user text.")}
                  className="min-w-0 flex-1 rounded border border-cyan-500/20 bg-black/35 px-2 py-1 text-[10px] normal-case tracking-normal text-cyan-50 placeholder:text-cyan-100/30 focus:border-cyan-400/40 focus:outline-none"
                />
                {openClawConsoleSearch ? (
                  <button
                    type="button"
                    onClick={() => setOpenClawConsoleSearch("")}
                    className="rounded border border-cyan-500/20 px-2 py-1 text-[9px] uppercase tracking-[0.16em] text-cyan-100/70 transition-colors hover:border-cyan-400/45 hover:text-cyan-50"
                  >{t("Reset")}</button>
                ) : null}
              </div>
            </div>
            {openClawLiveStateMatchesSearch ? (
              <div className="rounded border border-cyan-500/10 bg-cyan-950/10 p-2">
                <div className="mb-1 text-[9px] uppercase tracking-[0.16em] text-cyan-300/70">{t("Live OpenClaw State")}</div>
                <pre className="whitespace-pre-wrap break-words text-cyan-100/80">
                  {renderOpenClawHighlightedText(
                    openClawLiveStateText,
                    openClawConsoleSearch,
                  )}
                </pre>
              </div>
            ) : (
              <div className="rounded border border-cyan-500/10 bg-cyan-950/10 p-2 text-cyan-100/45">{t("Live OpenClaw state does not match the current search.")}</div>
            )}
            <div className="text-[9px] uppercase tracking-[0.16em] text-cyan-300/70">{t("Raw OpenClaw Gateway Events")}</div>
            {filteredOpenClawLogEntries.length === 0 ? (
              <div className="rounded border border-cyan-500/10 bg-cyan-950/10 p-2 text-cyan-100/45">
                {openClawLogEntries.length === 0
                  ? "No OpenClaw gateway events received yet."
                  : "No OpenClaw events match the current search."}
              </div>
            ) : (
              filteredOpenClawLogEntries.map((entry) => {
                const isUserMessage = entry.role === "user";
                return (
                  <div
                    key={entry.id}
                    className={`rounded border p-2 ${
                      isUserMessage
                        ? "border-amber-400/30 bg-amber-950/12"
                        : "border-cyan-500/12 bg-cyan-950/8"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div
                        className={`text-[9px] uppercase tracking-[0.16em] ${
                          isUserMessage
                            ? "text-amber-300/85"
                            : "text-cyan-300/75"
                        }`}
                      >
                        {renderOpenClawHighlightedText(
                          `[${entry.timestamp}] ${entry.eventName} / ${entry.eventKind}`,
                          openClawConsoleSearch,
                        )}
                      </div>
                      {entry.role ? (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[9px] uppercase ${
                            isUserMessage
                              ? "bg-amber-400/15 text-amber-200"
                              : "bg-cyan-400/10 text-cyan-200/80"
                          }`}
                        >
                          {entry.role}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words text-cyan-100/55">
                      {renderOpenClawHighlightedText(
                        entry.summary,
                        openClawConsoleSearch,
                      )}
                    </div>
                    {entry.messageText ? (
                      <div className="mt-2 rounded border border-amber-400/20 bg-amber-950/25 px-2 py-1 text-amber-100">
                        <div className="text-[9px] uppercase tracking-[0.16em] text-amber-300/75">{t("User / Message Text")}</div>
                        <div className="mt-1 whitespace-pre-wrap break-words">
                          {renderOpenClawHighlightedText(
                            entry.messageText,
                            openClawConsoleSearch,
                          )}
                        </div>
                      </div>
                    ) : null}
                    {entry.thinkingText ? (
                      <div className="mt-2 rounded border border-fuchsia-400/15 bg-fuchsia-950/15 px-2 py-1 text-fuchsia-100/90">
                        <div className="text-[9px] uppercase tracking-[0.16em] text-fuchsia-300/70">{t("Thinking")}</div>
                        <div className="mt-1 whitespace-pre-wrap break-words">
                          {renderOpenClawHighlightedText(
                            entry.thinkingText,
                            openClawConsoleSearch,
                          )}
                        </div>
                      </div>
                    ) : null}
                    {entry.streamText ? (
                      <div className="mt-2 rounded border border-cyan-400/15 bg-cyan-950/18 px-2 py-1 text-cyan-50/90">
                        <div className="text-[9px] uppercase tracking-[0.16em] text-cyan-300/70">{t("Stream")}</div>
                        <div className="mt-1 whitespace-pre-wrap break-words">
                          {renderOpenClawHighlightedText(
                            entry.streamText,
                            openClawConsoleSearch,
                          )}
                        </div>
                      </div>
                    ) : null}
                    {entry.toolText ? (
                      <div className="mt-2 rounded border border-violet-400/15 bg-violet-950/15 px-2 py-1 text-violet-100/90">
                        <div className="text-[9px] uppercase tracking-[0.16em] text-violet-300/70">{t("Tool Output")}</div>
                        <div className="mt-1 whitespace-pre-wrap break-words">
                          {renderOpenClawHighlightedText(
                            entry.toolText,
                            openClawConsoleSearch,
                          )}
                        </div>
                      </div>
                    ) : null}
                    <details className="mt-2">
                      <summary className="cursor-pointer text-[9px] uppercase tracking-[0.16em] text-cyan-300/55">{t("Raw Payload")}</summary>
                      <pre className="mt-1 whitespace-pre-wrap break-words text-cyan-100/45">
                        {renderOpenClawHighlightedText(
                          entry.payloadText,
                          openClawConsoleSearch,
                        )}
                      </pre>
                    </details>
                  </div>
                );
              })
            )}
            </div>
          ) : null}
        </section>
      ) : null}

      {sessionView ? <DepartmentPanel key={gatewayUrl} organization={organization} state={departmentPanel} onSelect={openDepartment} onResource={openDepartmentResource} onClose={() => setDepartmentPanel(previous => ({ ...previous, open: false }))} tasks={{ ...currentTasks, error: status === "connected" ? currentTasks.error : "Current tasks are unavailable." }} onOpenTask={id => setTaskBoardRequest({ id })} /> : null}
      {sessionView ? <ImportantNotificationBrief client={client} connected={status === "connected"} voice={voice} onOpenHead={handleOpenAgentChat} onOpenTask={openTaskDetails} /> : null}
      {sessionView && teaserBoardOpen ? <TeaserDashboard onClose={() => setTeaserBoardOpen(false)} target={teaserTarget} unavailableReason={status === "connected" ? teaserResolution.reason : "Connection unavailable. Please reconnect before sending."} solutionSender={teaserSolutions} onOpenSession={handleOpenAgentChat} /> : null}

      {sessionView && codexReady ? <BackendUpdates /> : null}
      {sessionView ? <TaskBoard open={!!taskBoardRequest} taskId={taskBoardRequest?.id} phaseId={taskBoardRequest?.phaseId} onClose={() => setTaskBoardRequest(null)} onOpenSession={handleOpenAgentChat} client={client} connected={status === "connected"} /> : null}
      {sessionView && chatOpen ? <button type="button" aria-label={t("Click the office to close chat")} className="fixed inset-0 z-40 cursor-default bg-transparent" onClick={() => setChatOpen(false)} /> : null}
      <div
        className={sessionView && chatOpen
          ? "office-session-chat fixed z-50 flex min-h-0 flex-col overflow-hidden bg-[#11161e] text-white shadow-2xl md:rounded-xl md:border md:border-white/15"
          : `office-chat-dock fixed bottom-3 ${sessionView ? "z-50" : "z-30"} flex flex-col items-end gap-2 right-3 ${debugEnabled ? "hidden" : ""}`}
        data-chat-expanded={sessionView && chatExpanded ? "true" : undefined}
        style={sessionView && chatOpen && chatViewport ? { "--chat-viewport-height": `${chatViewport.height}px`, "--chat-viewport-top": `${chatViewport.top}px` } as CSSProperties : undefined}
      >
        {sessionView && chatOpen ? <SessionChatResizer onResizeStart={() => setChatExpanded(false)} /> : null}
        {(chatOpen || sessionView) && (
          <div
            ref={attachSessionList}
            data-session-list-mode={sessionView ? sessionListOverlay ? "overlay" : "split" : undefined}
            onKeyDown={event => {
              if (sessionView && sessionListOverlay && !chatRosterCollapsed && event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault(); event.stopPropagation(); dismissSessionList();
              }
            }}
            className={sessionView ? "session-chat-layout relative flex min-h-0 w-full flex-1 overflow-hidden" : "flex overflow-hidden rounded border border-white/10 bg-[#0e0a04] shadow-2xl"}
            style={sessionView ? { display: chatOpen ? undefined : "none" } : {
              width: chatRosterCollapsed
                ? "min(680px, calc(100vw - 1.5rem))"
                : "min(780px, calc(100vw - 1.5rem))",
              height: "min(560px, calc(100vh - 5.5rem))",
            }}
          >
            {sessionView && sessionListOverlay && !chatRosterCollapsed ? <button type="button" aria-label={t("Dismiss session list")} className="session-list-backdrop" onClick={dismissSessionList} /> : null}
            {sessionView ? !chatRosterCollapsed ? <AgentDirectory key={gatewayUrl} agents={directoryAgents} organization={organization} view={directoryView}
              onViewChange={changeDirectoryView} search={sessionSearch} onSearchChange={setSessionSearch} selectedId={selectedChatAgentId}
              onOpenChat={handleOpenAgentChat}
              onDismiss={sessionListOverlay ? dismissSessionList : undefined}
              onOpenTask={openTaskDetails} taskError={currentTasks.error}
              client={client} onOpenMessage={target => {
                const archived = target.archived || !state.agents.some(agent => agent.agentId === target.threadId);
                if (!archived) handleOpenAgentChat(target.threadId);
                else openSpecificChat();
                setMessageSelection({ gateway: gatewayUrl, target: { ...target, archived } });
              }}
              focusRequest={organizationFocus} /> : null : <div
              className={`flex shrink-0 flex-col border-r border-white/10 transition-[width] ${chatRosterCollapsed ? "w-12" : "w-52"}`}
            >
              <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
                {!chatRosterCollapsed ? (
                  <>
                    <span className="font-mono text-[11px] font-semibold uppercase tracking-widest text-white/60">{t("Agents")}</span>
                    <span className="font-mono text-[10px] text-white/40">
                      {chatRosterEntries.length}
                    </span>
                  </>
                ) : (
                  <span className="mx-auto font-mono text-[10px] text-white/45">
                    {chatRosterEntries.length}
                  </span>
                )}
              </div>
              {!sessionView ? <button
                type="button"
                onClick={() => setChatRosterCollapsed((current) => !current)}
                className="mx-2 mt-2 inline-flex items-center justify-center rounded border border-white/10 bg-white/5 px-2 py-2 text-white/65 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
                aria-label={chatRosterCollapsed ? "Expand agent list" : "Collapse agent list"}
                title={chatRosterCollapsed ? "Expand agent list" : "Collapse agent list"}
              >
                {chatRosterCollapsed ? (
                  <ChevronRight className="h-4 w-4" />
                ) : (
                  <ChevronLeft className="h-4 w-4" />
                )}
              </button> : null}
              <div className="min-h-0 flex-1 overflow-y-auto">
                {chatRosterCollapsed ? (
                  <div className="flex flex-col items-center gap-2 px-1 py-2">
                    {chatRosterEntries.map((agent) => {
                      const isSelected = agent.id === selectedChatAgentId;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          onClick={() => handleOpenAgentChat(agent.id)}
                          className={`relative inline-flex h-8 w-8 items-center justify-center rounded border font-mono text-[10px] transition ${
                            isSelected
                              ? "border-cyan-400/45 bg-cyan-950/50 text-cyan-100"
                              : "border-white/10 bg-white/5 text-white/55 hover:border-white/20 hover:bg-white/10 hover:text-white/80"
                          }`}
                          title={agent.name}
                        >
                          {agent.name.slice(0, 1).toUpperCase()}
                          <span className="absolute -right-1 -top-1 rounded-full bg-[#11161e]"><AgentActivityIndicator activity={agent.activity} /></span>
                          <ScheduledTaskIndicator active={agent.hasPendingSchedule} className="absolute -bottom-1 -right-1" />
                        </button>
                      );
                    })}
                  </div>
                ) : chatRosterEntries.length === 0 ? (
                  <div className="px-3 py-4 font-mono text-[11px] text-white/30">{t("No agents.")}</div>
                ) : (
                  chatRosterGroups.map(group => <div key={group.id || "ungrouped"}>
                    {group.agents.map((agent) => {
                    const isSelected = agent.id === selectedChatAgentId;
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() => handleOpenAgentChat(agent.id)}
                        className={`flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors ${
                          isSelected
                            ? "bg-white/10 text-white"
                            : "text-white/50 hover:bg-white/5 hover:text-white/80"
                        }`}
                      >
                        <AgentActivityIndicator activity={agent.activity} />
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {agent.name}
                        </span>

                        <span className="sr-only">

                        </span>
                        <ScheduledTaskIndicator active={agent.hasPendingSchedule} />
                      </button>
                    );
                    })}
                  </div>)
                )}
              </div>
            </div>}
            {sessionView && !chatRosterCollapsed && !sessionListOverlay ? <SessionListDivider onResize={resizeSessionList} /> : null}

            <div className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
              {messageTarget?.archived ? <SessionMessageLocation client={client} target={messageTarget} onClose={() => setMessageSelection(null)} headerStart={sessionListToggle} /> : null}
              {sessionView && !focusedChatAgent ? <header className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 p-2">{sessionListToggle}{sessionWindowActions}</header> : null}
              {sessionView ? <RetainedSessionPanels key={gatewayUrl} activeId={chatOpen && !messageTarget?.archived ? focusedChatAgent?.agentId ?? null : null} sessionIds={sessionPanelIds}
                renderPanel={(id, cached) => {
                  const agent = state.agents.find(item => item.agentId === id);
                  if (!agent) return null;
                  return <ExistingSessionPanel onOpenWorkspace={openSessionWorkspace} active={cached.active} focusMode={cached.focusMode} onToggleFocus={cached.onToggleFocus} client={client} threadId={agent.agentId}
                  interfacePreset={resolveAgentInterface(agentInterfaces.interfaces[agent.agentId]).preset}
                  onOpenTeaserBoard={() => setTeaserBoardOpen(true)}
                  taskProgress={taskProgressAgentIds(organization).has(agent.agentId) ? <HeadTaskOverview embedded name={organizationNames.get(agent.agentId) || agent.agentId} rows={headTaskRows(agent.agentId, [...progressHistory.summaries, ...currentTasks.summaries])} names={organizationNames} observedAt={currentTasks.observedAt} loading={currentTasks.loading || progressHistory.loading} historyLimited={progressHistory.limited} error={status === "connected" ? currentTasks.error || progressHistory.error : "Current tasks are unavailable."} onOpenTask={openTaskDetails} /> : undefined}
                  onSaveInterfacePreset={agentInterfaces.loaded && interfaceRoster.some(item => item.id === agent.agentId) ? preset => agentInterfaces.save(agent.agentId, preset) : undefined}
                  noteAgents={interfaceRoster} gateway={gatewayUrl} connected={status === "connected"} externalSends={teaserSolutions.forThread(agent.agentId)} onExternalReceipt={teaserSolutions.reconcile}
                  messageTarget={messageTarget?.threadId === agent.agentId && !messageTarget.archived ? messageTarget : null} onCloseMessage={() => setMessageSelection(null)}
                  headerStart={sessionListToggle} headerEnd={sessionWindowActions} voice={voice} onOpenThread={acceptCreatedSession}
                  forkDisabled={!!cloneRequest || !!returnRequest || status !== "connected"}
                  onFork={(name, lastTurnId) => {
                    if (cloneRequest || returnRequest || status !== "connected") return;
                    setCloneRequest({ agentId: agent.agentId, requestId: crypto.randomUUID(), ...(name ? { name } : {}), ...(lastTurnId ? { lastTurnId } : {}) }); setChatOpen(false);
                  }}
                  projects={companyRoster?.projects} organization={organization}
                  agentName={agent.name} onSessionRenamed={name => dispatch({ type: "updateAgent", agentId: agent.agentId, patch: { name, sessionDisplayName: name } })}
                  avatarProfile={agent.avatarProfile} agentStatus={agent.status === "error" ? "error" : agent.needsInput ? "needsInput" : agent.retrying ? "retrying" : agent.status} agentModel={agent.model}
                  onSaveCharacter={async profile => {
                    const key = gatewayUrl.trim();
                    if (!key) throw new Error(t("Connection unavailable. Please reconnect before saving."));
                    await settingsCoordinator.applyPatchNow({ avatars: { [key]: { [agent.agentId]: profile } } });
                    dispatch({ type: "updateAgent", agentId: agent.agentId, patch: { avatarProfile: profile, avatarSeed: profile.seed } });
                  }}
                  returnDisabled={!!returnRequest || !!cloneRequest || agent.status === "running" || status !== "connected"}
                  onReturnToEarth={() => {
                    if (returnRequest || agent.status === "running") return;
                    setReturnRequest({agentId:agent.agentId,requestId:crypto.randomUUID()});setChatOpen(false);
                  }} />;
                }} /> : focusedChatAgent ? (
                <AgentChatPanel
                  agent={focusedChatAgent}
                  isSelected={false}
                  canSend={status === "connected"}
                  models={gatewayModels}
                  stopBusy={
                    chatController.stopBusyAgentId === focusedChatAgent.agentId
                  }
                  onLoadMoreHistory={() => {}}
                  onOpenSettings={() =>
                    openAgentEditor(focusedChatAgent.agentId, "IDENTITY.md")
                  }
                  onNewSession={() =>
                    chatController.handleNewSession(focusedChatAgent.agentId)
                  }
                  onModelChange={(value) =>
                    dispatch({
                      type: "updateAgent",
                      agentId: focusedChatAgent.agentId,
                      patch: { model: value ?? undefined },
                    })
                  }
                  onThinkingChange={(value) =>
                    dispatch({
                      type: "updateAgent",
                      agentId: focusedChatAgent.agentId,
                      patch: { thinkingLevel: value ?? undefined },
                    })
                  }
                  onDraftChange={(value) =>
                    chatController.handleDraftChange(
                      focusedChatAgent.agentId,
                      value,
                    )
                  }
                  onSend={(message) => {
                    void handleChatSend(
                      focusedChatAgent.agentId,
                      focusedChatAgent.sessionKey,
                      message,
                    );
                  }}
                  onRemoveQueuedMessage={(index) =>
                    chatController.removeQueuedMessage(
                      focusedChatAgent.agentId,
                      index,
                    )
                  }
                  onStopRun={() => {
                    void chatController.handleStopRun(
                      focusedChatAgent.agentId,
                      focusedChatAgent.sessionKey,
                    );
                  }}
                  onAvatarShuffle={() =>
                    openAgentEditor(focusedChatAgent.agentId, "avatar")
                  }
                />
              ) : (
                <div className="flex flex-1 items-center justify-center font-mono text-[12px] text-white/30">{t("Select an agent to chat.")}</div>
              )}
            </div>
          </div>
        )}

        {(!sessionView || !chatOpen) ? <button
          type="button"
          onClick={() => { setChatRosterCollapsed(false); if (sessionView) changeDirectoryView("organization"); setChatOpen((prev) => !prev); }}
          className="office-chat-launcher flex items-center gap-1.5 rounded border border-amber-700/50 bg-[#0e0a04]/90 px-3 py-1.5 font-mono text-[11px] font-medium tracking-wider text-amber-500/80 shadow-lg backdrop-blur transition-colors hover:border-amber-600/70 hover:text-amber-400"
        >
          {chatOpen ? (
            <>
              <ChevronDown className="h-3.5 w-3.5" />
              <span>{t("HIDE CHAT")}</span>
            </>
          ) : (
            <>
              <MessageSquare className="h-3.5 w-3.5" />
              <span>{t("CHAT")}</span>
              {runningCount > 0 ? (
                <span className="rounded bg-amber-500/20 px-1 text-[10px] text-amber-400">
                  {runningCount}
                </span>
              ) : null}
            </>
          )}
        </button> : null}
      </div>

      {debugEnabled ? (
        <section className="fixed bottom-3 right-3 z-50 max-h-[45vh] w-[560px] overflow-auto rounded border border-slate-700 bg-black/90 p-3 font-mono text-[11px] text-slate-100">
          <div className="mb-2 font-semibold text-cyan-300">office debug</div>
          <div className="mb-2 text-slate-400">
            status: {status} | agents: {state.agents.length}
          </div>
          {debugRows.length === 0 ? (
            <div className="text-slate-500">No debug data yet.</div>
          ) : (
            <div className="space-y-2">
              {debugRows.map((row) => (
                <div
                  key={row.agentId}
                  className="rounded border border-slate-800 p-2"
                >
                  <div className="text-cyan-200">
                    {row.name} ({row.agentId})
                  </div>
                  <div>
                    storeStatus={row.storeStatus} runId={row.runId ?? "null"}{" "}
                    inferredRunning=
                    {String(row.inferredRunning)}
                  </div>
                  <div>
                    lastRole={row.lastRole} messages={row.messageCount}
                  </div>
                  <div className="truncate text-slate-400">
                    detectedSession={row.detectedSessionKey || "-"}
                  </div>
                  <div className="truncate text-slate-400">
                    lastText={row.lastText || "-"}
                  </div>
                  <div className="truncate text-slate-500">
                    sessions={row.inspectedSessions || "-"}
                  </div>
                  <div className="text-slate-500">
                    source={row.inferenceSource}
                  </div>
                  <div className="text-slate-500">at={row.at}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}
      {agentEditorAgent ? (
        <AgentEditorModal
          key={`${agentEditorAgent.agentId}:${agentEditorInitialSection}`}
          open
          client={client}
          agents={state.agents}
          agent={agentEditorAgent}
          initialSection={agentEditorInitialSection}
          onClose={() => {
            setAgentEditorAgentId(null);
          }}
          onAvatarSave={handleAvatarProfileSave}
          onRename={async (agentId, name) => {
            if (!client) return false;
            try {
              await renameGatewayAgent({ client, agentId, name });
              dispatch({ type: "updateAgent", agentId, patch: { name } });
              return true;
            } catch {
              return false;
            }
          }}
          onDelete={async (agentId) => {
            await handleDeleteAgent(agentId);
          }}
          onNavigateAgent={(agentId, section) => {
            openAgentEditor(agentId, section);
          }}
        />
      ) : null}
      <AgentCreateWizardModal
        key={`create-agent-${createAgentWizardNonce}`}
        open={createAgentWizardOpen}
        suggestedName={`Agent ${state.agents.length + 1}`}
        busy={createAgentBusy}
        submitError={createAgentModalError}
        statusLine={createAgentStatusLine}
        onClose={handleCloseCreateAgentWizard}
        onCreateAgent={handleCreateAgentFromIdentity}
        onFinishWizard={handleFinishCreateAgentAvatar}
      />
      <CompanyBuilderModal
        key={`company-builder-${companyBuilderNonce}`}
        open={companyBuilderOpen}
        connected={status === "connected"}
        agentCount={state.agents.length}
        plannerAgentName={plannerAgent?.name ?? null}
        busy={companyBuilderBusy}
        error={companyBuilderError}
        statusLine={companyBuilderStatusLine}
        initialInput={companyBuilderInput}
        initialPlan={lastCompanyPlan}
        onClose={handleCloseCompanyBuilder}
        onClear={handleClearCompanyBuilder}
        onImproveBrief={handleImproveCompanyBrief}
        onGeneratePlan={handleGenerateCompanyPlan}
        onCreateCompany={handleCreateCompanyFromPlan}
      />
    </main>
    </SessionTaskContext.Provider>
  );
}
