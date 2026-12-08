import { deriveHydrateAgentFleetResult } from "@/features/agents/operations/agentFleetHydrationDerivation";
import type { CompanyRoster } from "@/features/retro-office/core/companyLayout";
import type { StudioSettings, StudioSettingsPublic } from "@/lib/studio/settings";

export type RuntimeProviderOption = { id: string; label: string; templates?: boolean };

export type CompanySnapshot = {
  runtimeProviders?: RuntimeProviderOption[];
  defaultId?: string; mainKey: string; projects: CompanyRoster["projects"]; creationAvailable: boolean;
  agents: Array<CompanyRoster["members"][number] & {
    name: string; role: string; status: string; retrying?: boolean; turnStatus?: string | null; model?: string | null; modelProvider?: string | null; effort?: string | null;
    completedResult?: { key: string; unread: boolean } | null; needsInput?: boolean; hasPendingSchedule?: boolean;
    updatedAt: number; identity?: { name?: string; emoji?: string };
    recruitment?: { managerId: string };
    avatarSeed?: string; avatarProfile?: unknown;
  }>;
};

// Native session rows already contain the metadata needed by the office. Reuse
// avatar/seed derivation without one sessions.list RPC for every person.
export async function loadCompanySnapshot({ client, gatewayUrl, loadSettings }: {
  client: { call: (method: string, params: unknown) => Promise<unknown> };
  gatewayUrl: string; loadSettings: () => Promise<StudioSettings | StudioSettingsPublic | null>;
}) {
  const [received, settings] = await Promise.all([
    client.call("office.snapshot", {}).then(value => value as CompanySnapshot),
    loadSettings().catch(() => null), // Optional appearance settings must not block the live roster.
  ]);
  // After an owner restart, "unknown" must clear the browser's previous run.
  // A later confirmed running snapshot will turn the working marker back on.
  const snapshot = { ...received, agents: received.agents.map(agent =>
    agent.status === "unknown" ? { ...agent, status: "idle", retrying: false } : agent) };
  const mainKey = snapshot.mainKey || "main";
  const hydration = deriveHydrateAgentFleetResult({
    gatewayUrl, settings,
    configSnapshot: { config: {
      agents: { list: snapshot.agents.map(agent => ({ id: agent.id, model: agent.model ?? undefined })) },
    } },
    execApprovalsSnapshot: null,
    agentsResult: { ...snapshot, defaultId: snapshot.defaultId || "", mainKey },
    mainSessionByAgentId: new Map(snapshot.agents.map(agent => [agent.id, {
      key: `agent:${agent.id}:${mainKey}`, displayName: agent.name, updatedAt: agent.updatedAt,
      model: agent.model ?? undefined, modelProvider: agent.modelProvider ?? undefined, thinkingLevel: agent.effort ?? undefined,
      execHost: "gateway", execSecurity: "deny", execAsk: "always",
    }])),
    statusSummary: null, previewResult: null,
  });
  return { snapshot, hydration };
}
