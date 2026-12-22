import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanyActions } from "../../src/features/office/components/CompanyActions";
vi.mock("@/features/office/components/RecruitmentTemplates", () => ({ RecruitmentTemplates: () => null }));
afterEach(cleanup);
const projects = [{ id: "p", name: "Native project" }];
describe("company creation controls", () => {
  it.each(["recruit", "edit"])("uses the selected work area's project for %s without a second selector", async action => {
    const available = [...projects, { id: "second", name: "Selected project" }];
    const call = vi.fn(async (method: string) => method === "office.account" ? { loggedIn: true } : method === "project.inspect" ? { project: { ...available[1], rootPaths: ["/host/selected"] }, sessions: [] } : { threadId: "created" });
    render(React.createElement(CompanyActions, { client: { call }, projects: available, selectedProjectId: "second", gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: action === "recruit" ? "+ Recruit agent" : "Edit project" })); await act(async () => {});
    expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Project")).toHaveTextContent("Selected project");
    if (action === "edit") {
      expect(call).toHaveBeenCalledWith("project.inspect", { projectId: "second" });
      expect(screen.getByLabelText("Project folder 1")).toHaveTextContent("/host/selected");
    }
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Selected target" } });
    fireEvent.click(screen.getByRole("button", { name: action === "recruit" ? "Recruit and create session" : "Save project" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith(action === "recruit" ? "session.create" : "project.update", expect.objectContaining({ projectId: "second", name: "Selected target" }));
  });
  it("sends the selected provider when creating a new chat", async () => {
    const call = vi.fn(async () => ({ threadId: "created" }));
    const providers = [{ id: "codex", label: "Codex", templates: true },
      { id: "antigravity", label: "Antigravity", templates: false }];
    render(React.createElement(CompanyActions, { client: { call }, projects, providers, selectedProjectId: "p",
      gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    expect(screen.getByLabelText("Agent runtime")).toHaveValue("codex");
    fireEvent.change(screen.getByLabelText("Agent runtime"), { target: { value: "antigravity" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Alternate chat" } });
    fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" }));
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.create", expect.objectContaining({
      projectId: "p", name: "Alternate chat", runtimeProvider: "antigravity",
    }));
  });
  it("keeps a project chooser when the selected area does not correspond to a project", () => {
    const call = vi.fn(async () => ({ loggedIn: true }));
    render(React.createElement(CompanyActions, { client: { call }, projects, selectedProjectId: "common-room", gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p");
  });
  it("uses Open Space when that work area is selected instead of assigning the first project", async () => {
    const call = vi.fn(async () => ({ loggedIn: true }));
    render(React.createElement(CompanyActions, { client: { call }, projects, selectedProjectId: null, gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    expect(screen.getByRole("button", { name: "Edit project" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    await act(async () => {});
    expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Project")).toHaveTextContent("Open Space (no project)");
    expect(screen.getByRole("button", { name: "Choose a working folder" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Recruit and create session" })).not.toBeInTheDocument();
  });
  it.each([{ available: [] }, { available: projects }])("recruits into Open Space without creating or assigning a project", async ({ available }) => {
    const call = vi.fn(async (method: string) => method === "office.account" ? { loggedIn: true } : method === "project.folders.list" ? { directory: "/existing/work", parent: "/existing", entries: [] } : { threadId: "unassigned" }), onCreated = vi.fn(async () => {});
    render(React.createElement(CompanyActions, { client: { call }, projects: available, gatewayConnected: true, creationAvailable: true, onCreated }));
    expect(screen.getByRole("button", { name: "+ Recruit agent" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "" } });
    expect(screen.getByLabelText("Project")).not.toBeRequired();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Explorer" } });
    expect(screen.getByText("Choose a working folder for this agent. No project is created.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose a working folder" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose a working folder" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText("Working folder")).toHaveTextContent("/existing/work");
    fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" }));
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.create", { name: "Explorer", projectId: null, workspace: "/existing/work", requestId: expect.any(String) });
    expect(call.mock.calls.some(([method]) => method === "project.create")).toBe(false);
    expect(onCreated).toHaveBeenCalledWith("unassigned");
  });
  it("keeps an Open Space recruit after cancelling the folder picker and never creates before a folder is chosen", async () => {
    const call = vi.fn(async (method: string) => method === "office.account" ? { loggedIn: true } : { directory: "/existing/work", parent: "/existing", entries: [] });
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose a working folder" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Project")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Explorer" } });
    fireEvent.submit(screen.getByRole("dialog"));
    await act(async () => {});
    expect(screen.getByRole("group", { name: "Browse host folders" })).toBeInTheDocument();
    expect(call.mock.calls.some(([method]) => method === "session.create" || method === "project.create")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Explorer");
    expect(screen.getByRole("button", { name: "Recruit and create session" })).toBeEnabled();
  });
  it("opens the folder picker directly and creates a project with its folder name", async () => {
    const call = vi.fn(async (method: string) => method === "project.folders.list" ? { directory: "/existing/repo", parent: "/existing", entries: [] } : { project: { id: "new" } }), onCreated = vi.fn(async () => {});
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated }));
    fireEvent.click(screen.getByRole("button", { name: "+ Project" }));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.submit(screen.getByRole("dialog"));
    expect(call.mock.calls.some(([method]) => method === "project.create")).toBe(false);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText("Name")).toHaveValue("repo");
    expect(screen.getByLabelText("Project folder 1")).toHaveTextContent("/existing/repo");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Remove folder" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.create", { name: "repo", rootPaths: ["/existing/repo"], requestId: expect.any(String) });
    expect(onCreated).toHaveBeenCalledWith();
  });
  it("recruits once, then opens the original newly created session", async () => {
    let finish!: (result: unknown) => void;
    const call = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => new Promise(resolve => { finish = resolve; })), onCreated = vi.fn(async () => {});
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated }));
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Research" } });
    fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" }));
    fireEvent.submit(screen.getByRole("dialog"));
    expect(call.mock.calls.filter(([method]) => method === "session.create")).toHaveLength(1);
    expect(call).toHaveBeenCalledWith("session.create", { name: "Research", projectId: "p", requestId: expect.any(String) });
    await act(async () => finish({ threadId: "native-id" }));
    expect(onCreated).toHaveBeenCalledWith("native-id");
  });
  it("keeps input and shows uncertain creation errors without automatic retry", async () => {
    const call = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => { throw new Error("请求超时"); });
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Keep me" } });
    fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" })); await act(async () => {});
    expect(screen.getByText(/After a connection loss or timeout/).textContent).toContain("check the result");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Keep me");
    expect(call.mock.calls.filter(([method]) => method === "session.create")).toHaveLength(1);
  });
  it("edits multiple folders and asks for a replacement when a chat's cwd is removed", async () => {
    const call = vi.fn(async (method: string) => method === "project.inspect" ? { project: { id: "p", name: "Work", rootPaths: ["/repo-a", "/repo-b"] }, sessions: [{ id: "chat", name: "Existing chat", workspace: "/repo-a" }] } : {});
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "Edit project" })); await act(async () => {});
    fireEvent.click(screen.getAllByRole("button", { name: "Remove folder" })[0]);
    expect(screen.getByLabelText("Working folder: Existing chat")).toBeRequired();
    fireEvent.change(screen.getByLabelText("Working folder: Existing chat"), { target: { value: "/repo-b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save project" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.update", expect.objectContaining({ projectId: "p", rootPaths: ["/repo-b"], workspaces: { chat: "/repo-b" } }));
  });
  it("browses folders on the Office host and can make an additional folder primary", async () => {
    const call = vi.fn(async (method: string, params: unknown) => {
      const { path } = params as { path?: string };
      return method === "project.folders.list" ? { directory: path || "/host", parent: "/", entries: path ? [] : ["repo-a", "repo-b"] } : {};
    });
    render(React.createElement(CompanyActions, { client: { call }, projects: [], gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Project" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "▸ repo-a" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Multi repo" } });
    fireEvent.click(screen.getByRole("button", { name: "+ Add folder" }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "▸ repo-b" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Multi repo");
    fireEvent.click(screen.getByRole("button", { name: "Make primary" }));
    fireEvent.click(screen.getByRole("button", { name: "Create project" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.create", expect.objectContaining({ name: "Multi repo", rootPaths: ["/host/repo-b", "/host/repo-a"] }));
  });

  it("cancels folder selection without creating a project or adding an empty folder", async () => {
    const call = vi.fn(async () => ({ directory: "/host/repo", parent: "/host", entries: [] }));
    render(React.createElement(CompanyActions, { client: { call }, projects: [], gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "+ Project" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ Project" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add folder" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Name")).toHaveValue("repo");
    expect(screen.queryByLabelText("Project folder 2")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create project" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.create", expect.objectContaining({ rootPaths: ["/host/repo"] }));
  });

  it("changes an existing folder through the picker and preserves a custom name", async () => {
    const call = vi.fn(async (method: string) => method === "project.inspect" ? { project: { id: "p", name: "Custom", rootPaths: ["/host/old"] }, sessions: [] } : { directory: "/host/new", parent: "/host", entries: [] });
    render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated: async () => {} }));
    fireEvent.click(screen.getByRole("button", { name: "Edit project" })); await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Change folder" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.folders.list", { path: "/host/old" });
    fireEvent.click(screen.getByRole("button", { name: "Use this folder" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Custom");
    fireEvent.click(screen.getByRole("button", { name: "Save project" })); await act(async () => {});
    expect(call).toHaveBeenCalledWith("project.update", expect.objectContaining({ name: "Custom", rootPaths: ["/host/new"] }));
  });

});

it("refreshes backend-created recruits without supplementing or writing an avatar from the UI", async () => {
  const onCreated = vi.fn(async () => {}); let next = 0;
  const call = vi.fn(async (method: string) => method === "office.account" ? { loggedIn: true } : method === "session.create" ? { threadId: `recruit-${++next}` } : undefined);
  render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated }));
  for (const name of ["Scout", "Navigator"]) {
    fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" }));
    await act(async () => {});
  }
  expect(onCreated.mock.calls).toEqual([["recruit-1"], ["recruit-2"]]);
  expect(call.mock.calls.filter(([method]) => method === "session.create")).toHaveLength(2);
});

it("does not duplicate a session when refreshing the created employee fails", async () => {
  const call = vi.fn(async (method: string) => method === "office.account" ? { loggedIn: true } : { threadId: "created" });
  const onCreated = vi.fn(async () => { throw new Error("settings unavailable"); });
  render(React.createElement(CompanyActions, { client: { call }, projects, gatewayConnected: true, creationAvailable: true, onCreated }));
  fireEvent.click(screen.getByRole("button", { name: "+ Recruit agent" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Scout" } });
  fireEvent.click(screen.getByRole("button", { name: "Recruit and create session" }));
  await act(async () => {});
  expect(screen.getByRole("alert")).toHaveTextContent("Saved, but the page could not finish updating");
  expect(call.mock.calls.filter(([method]) => method === "session.create")).toHaveLength(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps project and recruit actions but does not mount the global runtime control in Work areas", async () => {
  const call = vi.fn(async () => undefined);
  const view = render(React.createElement(CompanyActions, { client: { call }, projects, showAccount: false, gatewayConnected: true,
    creationAvailable: true, onCreated: async () => {} }));
  expect(screen.getByRole("button", { name: "+ Project" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "+ Recruit agent" })).toBeEnabled();
  expect(screen.queryByRole("region", { name: "Agent runtime" })).not.toBeInTheDocument();
  view.rerender(React.createElement(CompanyActions, { client: { call }, projects, showAccount: false, gatewayConnected: true,
    creationAvailable: false, onCreated: async () => {} }));
  expect(screen.getByRole("button", { name: "+ Project" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "+ Recruit agent" })).toBeDisabled();
  await act(async () => {});
  expect(call).not.toHaveBeenCalled();
});

it("uses the configured default at open and requires a fresh choice if that provider goes offline", async () => {
  const call = vi.fn(async () => ({ threadId: "created" }));
  const providers = ["codex", "antigravity", "deepseek"].map(id => ({ id, label: id, templates: false }));
  const props = { client: { call }, projects, selectedProjectId: "p", showAccount: false, defaultProvider: "deepseek",
    gatewayConnected: true, creationAvailable: true, onCreated: async () => {} };
  const view = render(React.createElement(CompanyActions, { ...props, providers }));
  fireEvent.click(screen.getByText("+ Recruit agent"));
  expect(screen.getByLabelText("Agent runtime")).toHaveValue("deepseek");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Example" } });
  view.rerender(React.createElement(CompanyActions, { ...props, providers: providers.slice(0, 1) }));
  expect(screen.getByText("Recruit and create session")).toBeDisabled();
  fireEvent.submit(screen.getByRole("dialog"));
  expect(call).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Agent runtime"), { target: { value: "codex" } });
  await act(async () => { fireEvent.click(screen.getByText("Recruit and create session")); });
  expect(call).toHaveBeenCalledWith("session.create", expect.objectContaining({ runtimeProvider: "codex" }));
});
