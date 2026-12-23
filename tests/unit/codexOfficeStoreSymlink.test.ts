import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store.js");

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createSymlinkFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "office-symlink-test-"));
  roots.push(root);
  const realDir = path.join(root, "real-project");
  const outsideDir = path.join(root, "outside-project");
  const linkDir = path.join(root, "symlink-project");
  const outsideLinkDir = path.join(root, "symlink-outside");
  mkdirSync(realDir);
  mkdirSync(outsideDir);
  symlinkSync(realDir, linkDir, "dir");
  symlinkSync(outsideDir, outsideLinkDir, "dir");

  const client = {
    ready: true,
    respond: vi.fn(),
    call: vi.fn<(method: string, params?: unknown) => Promise<unknown>>(async (method: string) => {
      if (method === "model/list") {
        return {
          data: [
            {
              model: "model-a",
              displayName: "A",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }],
              defaultReasoningEffort: "high",
            },
          ],
        };
      }
      if (method === "permissionProfile/list") {
        return {
          data: [
            { id: ":workspace", allowed: true },
            { id: ":read-only", allowed: true },
          ],
        };
      }
      return {};
    }),
  };

  const directory = path.join(root, "office");
  const store = new CodexOfficeStore(directory, client);
  const project = { id: "proj-symlink", name: "Symlink Project", rootPaths: [linkDir] };
  store.data.projects.push(project);
  store.save();

  return {
    root,
    realDir,
    canonicalRealDir: realpathSync(realDir),
    outsideDir,
    canonicalOutsideDir: realpathSync(outsideDir),
    linkDir,
    outsideLinkDir,
    client,
    store,
    project,
  };
}

describe("CodexOfficeStore symlink project folders", () => {
  it("allows createSession and sessionFolders when project.rootPaths contains a symlink directory", async () => {
    const f = createSymlinkFixture();

    const { threadId } = await f.store.createSession({
      name: "Recruited Agent",
      projectId: f.project.id,
      requestId: "create-symlink-session",
    });

    const session = f.store.get(threadId);
    expect(session.workspace).toBe(f.canonicalRealDir);
    expect(f.store.sessionFolders(session)).toEqual([f.canonicalRealDir]);
    expect(f.store.sessionFolders({ ...session, workspace: f.linkDir })).toEqual([f.canonicalRealDir]);
  });

  it("allows reassignSession into a project whose rootPaths contains a symlink to the session workspace", async () => {
    const f = createSymlinkFixture();
    const { threadId } = await f.store.createSession({
      name: "Open Space Agent",
      projectId: null,
      workspace: f.realDir,
      requestId: "open-space-real",
    });

    const result = await f.store.reassignSession({
      threadId,
      projectId: f.project.id,
      requestId: "reassign-to-symlink-project",
    });

    expect(result).toEqual({
      threadId,
      projectId: f.project.id,
      project: f.project.name,
    });
    expect(f.store.sessionFolders(f.store.get(threadId))).toEqual([f.canonicalRealDir]);
  });

  it("still rejects non-project directories in sessionFolders, createSession, and reassignSession", async () => {
    const f = createSymlinkFixture();

    expect(() =>
      f.store.sessionFolders({ projectId: f.project.id, workspace: f.outsideDir }),
    ).toThrow(/no longer attached to its project/);
    expect(() =>
      f.store.sessionFolders({ projectId: f.project.id, workspace: f.outsideLinkDir }),
    ).toThrow(/no longer attached to its project/);

    const { threadId: outsideThreadId } = await f.store.createSession({
      name: "Outside Agent",
      projectId: null,
      workspace: f.outsideDir,
      requestId: "open-space-outside",
    });
    await expect(
      f.store.reassignSession({
        threadId: outsideThreadId,
        projectId: f.project.id,
        requestId: "reassign-outside-rejected",
      }),
    ).rejects.toThrow(/Attach this chat's working folder/);

    const { template } = await f.store.saveRecruitmentTemplate({
      name: "Default",
      projectId: f.project.id,
      model: "model-a",
      effort: "high",
      accessMode: ":workspace",
      requestId: "save-template",
    });

    const originalCall = f.client.call.getMockImplementation()!;
    let release = () => {};
    let started = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.client.call.mockImplementation(async (method, params) => {
      if (method === "model/list") {
        started();
        await hold;
      }
      return originalCall(method, params);
    });

    const creating = f.store.createSession({
      name: "Raced Agent",
      projectId: f.project.id,
      templateId: template.id,
      requestId: "raced-symlink-create",
    });
    await ready;
    f.project.rootPaths = [f.outsideLinkDir];
    release();

    await expect(creating).rejects.toThrow(/Project folders changed/);
  });
});
