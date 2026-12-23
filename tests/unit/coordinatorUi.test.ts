import { createElement as h } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentDirectory } from "@/features/office/components/AgentDirectory";
import { RecruitmentTemplates } from "@/features/office/components/RecruitmentTemplates";
import { OrganizationPanel } from "@/features/ring-ship/OrganizationPanel";
import { paintCrewNameplate } from "@/features/ring-ship/crewNameplate";
import { getAgentActivity } from "@/features/retro-office/core/agentActivity";
import { translateUi } from "@/lib/i18n/messages";
import { setUiLanguage } from "@/lib/i18n/ui-language";
import { CEO_ID, type OrganizationView } from "@/lib/office/organization";

vi.mock("@/features/office/components/CharacterPortrait", () => ({ CharacterPortrait: () => null }));

beforeEach(() => setUiLanguage("en"));
afterEach(() => {
  setUiLanguage("en");
  cleanup();
});

const organization: OrganizationView = {
  ceoAvatar: null,
  focusPerson: vi.fn(),
  savePosition: vi.fn(async () => {}),
  people: [
    { id: CEO_ID, name: "CEO", title: "CEO", department: "Company", departmentId: null, reportsTo: [] },
    { id: "head", name: "Clara", title: "Head", department: "Office", departmentId: "office", reportsTo: [CEO_ID] },
    { id: "coord", name: "Relay", title: "Coordinator", department: "Office", departmentId: "office", reportsTo: ["head"] },
  ],
};

it("localizes Coordinator in AgentDirectory and OrganizationPanel and exposes Coordinator in title datalist", () => {
  const agents = [
    { id: "coord", name: "Relay", color: "#00cccc", activity: getAgentActivity({ status: "idle" }), updatedAt: 100, projectId: "office", projectName: "Office" },
  ];
  const { rerender } = render(h("div", {},
    h(AgentDirectory, {
      agents,
      organization,
      view: "organization",
      onViewChange: vi.fn(),
      search: "",
      onSearchChange: vi.fn(),
      selectedId: null,
      onOpenChat: vi.fn(),
      onOpenTask: vi.fn(),
    }),
    h(OrganizationPanel, { organization, personId: "coord", browse: true }),
  ));

  const tree = screen.getByRole("list", { name: "Reporting lines" });
  expect(tree).not.toHaveTextContent("Coordinator · Office");
  fireEvent.click(within(tree).getByRole("button", { name: "Toggle reports for Clara" }));
  expect(tree).toHaveTextContent("Coordinator · Office");
  const orgPanel = screen.getAllByRole("region", { name: "Organization" }).at(-1)!;
  expect(within(orgPanel).getByText("Coordinator", { selector: "dd" })).toBeInTheDocument();
  expect(within(orgPanel).getByText("Relay · Coordinator")).toBeInTheDocument();

  fireEvent.click(within(orgPanel).getByRole("button", { name: "Edit organization" }));
  const titleInput = within(orgPanel).getByLabelText("Title") as HTMLInputElement;
  const datalist = document.getElementById(titleInput.getAttribute("list")!);
  expect(datalist?.querySelector('option[value="Coordinator"]')).toBeTruthy();

  act(() => setUiLanguage("zh-CN"));
  rerender(h("div", {},
    h(AgentDirectory, {
      agents,
      organization,
      view: "organization",
      onViewChange: vi.fn(),
      search: "",
      onSearchChange: vi.fn(),
      selectedId: null,
      onOpenChat: vi.fn(),
      onOpenTask: vi.fn(),
    }),
    h(OrganizationPanel, { organization, personId: "coord", browse: true }),
  ));
  expect(screen.getByRole("list", { name: "组织架构" })).toHaveTextContent("协调员 · Office");
  expect(within(screen.getAllByRole("region", { name: "组织架构" }).at(-1)!).getByText("Relay · 协调员")).toBeInTheDocument();
});

it("paints localized Coordinator title on 3D crew nameplates in en and zh-CN", () => {
  const fillText = vi.fn();
  const context = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText,
    beginPath: vi.fn(),
    roundRect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    save: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    restore: vi.fn(),
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
    textAlign: "left",
    textBaseline: "alphabetic",
  };
  const canvas = { width: 0, height: 0, getContext: () => context } as unknown as HTMLCanvasElement;
  const agent = { name: "Relay", color: "#00cccc", status: "idle" as const, title: "Coordinator" };

  paintCrewNameplate(canvas, agent, false, "", 0, text => translateUi(text, "en"));
  expect(fillText).toHaveBeenCalledWith("Coordinator", expect.any(Number), expect.any(Number), expect.any(Number));

  fillText.mockClear();
  paintCrewNameplate(canvas, agent, false, "", 0, text => translateUi(text, "zh-CN"));
  expect(fillText).toHaveBeenCalledWith("协调员", expect.any(Number), expect.any(Number), expect.any(Number));

  fillText.mockClear();
  paintCrewNameplate(canvas, agent, true, "", 0, text => translateUi(text, "zh-CN"));
  expect(fillText.mock.calls.some(([text]) => typeof text === "string" && text.startsWith("协调员 ·"))).toBe(true);
});

it("includes Coordinator in RecruitmentTemplates datalist and localizes Coordinator preview", async () => {
  const call = vi.fn(async (method: string) => {
    if (method === "recruitment.list") {
      return {
        templates: [{ id: "coord-tpl", name: "Coordinator Template", title: "Coordinator", model: "model-a", effort: "high", accessMode: ":workspace" }],
        defaults: { office: "coord-tpl" },
      };
    }
    if (method === "recruitment.choices") {
      return {
        models: [{ id: "model-a", name: "Model A", efforts: ["high"], defaultEffort: "high" }],
        accessModes: [{ id: ":workspace", name: "Default permissions", allowed: true }],
      };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
  const { rerender } = render(h(RecruitmentTemplates, {
    client: { call },
    projectId: "office",
    selected: undefined,
    onSelect: vi.fn(),
    disabled: false,
    onBusy: vi.fn(),
  }));

  expect(await screen.findByLabelText("Template configuration")).toHaveTextContent("Coordinator · model-a");
  fireEvent.click(screen.getByText("Manage recruitment templates"));
  fireEvent.click(screen.getByRole("button", { name: "New template" }));
  expect(document.querySelector('datalist option[value="Coordinator"]')).toBeTruthy();

  act(() => setUiLanguage("zh-CN"));
  rerender(h(RecruitmentTemplates, {
    client: { call },
    projectId: "office",
    selected: undefined,
    onSelect: vi.fn(),
    disabled: false,
    onBusy: vi.fn(),
  }));
  expect(screen.getByLabelText("模板配置")).toHaveTextContent("协调员 · model-a");
});
