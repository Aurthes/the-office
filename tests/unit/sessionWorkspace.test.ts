import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionWorkspace } from "@/features/office/components/SessionWorkspace";
import { SessionMarkdown } from "@/features/office/components/SessionMarkdown";
import { SessionPreviewContext } from "@/features/office/components/SessionPreviewContext";

afterEach(cleanup);

describe("session side workspace", () => {
  it("browses native project files and previews full text without changing the chat", async () => {
    const client = { call: vi.fn(async (method: string) => method === "session.workspace.list" ? { path: "", entries: [{ name: "code.ts", directory: false }] } : { path: "code.ts", content: "const nativeFile = 42;" }) };
    render(React.createElement(SessionWorkspace, { client, threadId: "original", asset: null, assets: [], onSelectAsset: vi.fn(), onClose: vi.fn() }));
    expect(screen.getByRole("tab", { name: "Notes" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Agent State" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "code.ts" }));
    expect(await screen.findByText("const nativeFile = 42;")).toBeTruthy();
    expect(client.call).toHaveBeenCalledWith("session.workspace.read", { threadId: "original", path: "code.ts" });
    expect(screen.getByRole("tab", { name: "Preview" })).toHaveAttribute("aria-selected", "true");
    expect(client.call.mock.calls.every(([method]) => method.startsWith("session.workspace."))).toBe(true);
  });
  it("selects a repo and includes that root in file reads", async () => {
    const client = { call: vi.fn(async (method: string, params: unknown) => {
      const p = params as { root?: string };
      return method === "session.workspace.list" ? { root: p.root || "/repo-a", roots: ["/repo-a", "/repo-b"], path: "", entries: [{ name: "file.ts", directory: false }] } : { path: "file.ts", content: "SECONDARY_CONTENT" };
    }) };
    render(React.createElement(SessionWorkspace, { client, threadId: "own", asset: null, assets: [], onSelectAsset: vi.fn(), onClose: vi.fn() }));
    fireEvent.change(await screen.findByLabelText("Project folder"), { target: { value: "/repo-b" } });
    await waitFor(() => expect(client.call).toHaveBeenCalledWith("session.workspace.list", { threadId: "own", path: "", root: "/repo-b" }));
    fireEvent.click(await screen.findByRole("button", { name: "file.ts" }));
    expect(await screen.findByText("SECONDARY_CONTENT")).toBeTruthy();
    expect(client.call).toHaveBeenCalledWith("session.workspace.read", { threadId: "own", path: "file.ts", root: "/repo-b" });
  });
  it("uses the original desktop entry for browser pages, without a replacement iframe", async () => {
    const client = { call: vi.fn(async () => ({ path: "", entries: [] })) };
    render(React.createElement(SessionWorkspace, { client, threadId: "original", asset: null, assets: [], onSelectAsset: vi.fn(), onClose: vi.fn() }));
    fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
    expect(screen.getByRole("link", { name: "Open in Codex" })).toHaveAttribute("href", "codex://threads/original");
    expect(document.querySelector("iframe")).toBeNull();
    await waitFor(() => expect(client.call).toHaveBeenCalledTimes(1));
  });
  it("routes chat attachments to the shared side preview instead of opening another dialog", () => {
    const open = vi.fn(), asset = { source: "image.png", url: "/api/session-assets?ref=image", name: "image.png", kind: "image" as const, attached: true };
    render(React.createElement(SessionPreviewContext.Provider, { value: open }, React.createElement(SessionMarkdown, { content: "An attached image", assets: [asset], user: true })));
    fireEvent.click(screen.getByRole("img", { name: "image.png" }));
    expect(open).toHaveBeenCalledWith(asset); expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("offers a download for unsupported attachments instead of loading indefinitely", () => {
    const asset = { source: "report.pdf", url: "/api/session-assets?ref=file", name: "report.pdf", kind: "file" as const };
    const client = { call: vi.fn(async () => ({})) };
    render(React.createElement(SessionWorkspace, { client, threadId: "original", asset, assets: [asset], onSelectAsset: vi.fn(), onClose: vi.fn() }));
    expect(screen.getByText("Download this file to open it.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute("download", "report.pdf");
    expect(screen.queryByText("Reading file…")).toBeNull();
  });
});

it("exposes progress only when supplied, shares keyboard tabs and switches repeated header requests without new RPC", async () => {
  const client={call:vi.fn(async(method:string)=>{if(method!=="session.workspace.list")throw new Error("Unexpected RPC");return {path:"",entries:[]};})};
  const props={client,threadId:"head",asset:null,assets:[],onSelectAsset:vi.fn(),onClose:vi.fn()};
  const view=render(React.createElement(SessionWorkspace,props));
  expect(screen.queryByRole("tab",{name:"Task progress"})).toBeNull();
  view.rerender(React.createElement(SessionWorkspace,{...props,taskProgress:React.createElement("p",null,"Head current work"),progressRequest:1}));
  expect(screen.getByRole("tab",{name:"Task progress"})).toHaveAttribute("aria-selected","true");
  expect(screen.getByText("Head current work")).toBeVisible();
  fireEvent.keyDown(screen.getByRole("tablist"),{key:"Home"});
  expect(screen.getByRole("tab",{name:"Files"})).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("tablist"),{key:"End"});
  expect(screen.getByRole("tab",{name:"Central Monitor"})).toHaveFocus();
  fireEvent.click(screen.getByRole("tab",{name:"Browser"}));
  view.rerender(React.createElement(SessionWorkspace,{...props,taskProgress:React.createElement("p",null,"Updated Head work"),progressRequest:2}));
  expect(screen.getByRole("tab",{name:"Task progress"})).toHaveAttribute("aria-selected","true");
  expect(screen.getByText("Updated Head work")).toBeVisible();
  view.rerender(React.createElement(SessionWorkspace,props));
  expect(screen.queryByRole("tab",{name:"Task progress"})).toBeNull();
  expect(screen.getByRole("tab",{name:"Files"})).toHaveAttribute("aria-selected","true");
  await waitFor(()=>expect(client.call).toHaveBeenCalled());
  expect(client.call.mock.calls.every(([method])=>method==="session.workspace.list")).toBe(true);
});
it("keeps progress selected when an older file response arrives and permits a later preview attachment", async () => {
  let resolve!: (v: unknown)=>void;const pending=new Promise(r=>resolve=r);
  const client={call:vi.fn(async()=>pending)},props={client,threadId:"head",asset:null,assets:[],onSelectAsset:vi.fn(),onClose:vi.fn(),taskProgress:React.createElement("p",null,"Bound Head tasks")};
  const view=render(React.createElement(SessionWorkspace,props));
  fireEvent.click(screen.getByRole("tab",{name:"Task progress"}));
  await React.act(async()=>resolve({path:"old",entries:[{name:"stale-file.ts",directory:false}]}));
  expect(screen.getByText("Bound Head tasks")).toBeVisible();expect(screen.queryByText("stale-file.ts")).toBeNull();
  const asset={source:"report.pdf",url:"/api/session-assets?ref=synthetic",name:"report.pdf",kind:"file" as const};
  view.rerender(React.createElement(SessionWorkspace,{...props,asset}));
  expect(screen.getByRole("tab",{name:"Preview"})).toHaveAttribute("aria-selected","true");
});
