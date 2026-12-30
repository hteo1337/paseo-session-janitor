import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readClaudeDesktopPins } from "./claude-desktop-pins";
import { gate } from "./workspace-service";
import type { WorkspaceItem, WorkspaceSnapshot } from "./workspace-host";
import { emptyState, protectionReason, type Agent, type Inventory } from "../shared/model";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("Claude Desktop pin & pinned project protection", () => {
  it("reads isStarred sessions across Claude* profiles", async () => {
    const base = await mkdtemp(join(tmpdir(), "janitor-claude-pins-"));
    dirs.push(base);
    const wt = join(base, "wt-pinned");
    await mkdir(wt, { recursive: true });
    const dir = join(base, "Claude-BF2", "claude-code-sessions", "org1", "acct1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "local_111.json"), JSON.stringify({
      sessionId: "local_111",
      isStarred: true,
      isArchived: false,
      cwd: wt,
      cliSessionId: "cli-uuid-111",
    }));
    await writeFile(join(dir, "local_222.json"), JSON.stringify({
      sessionId: "local_222",
      isStarred: false,
      isArchived: false,
      cwd: join(base, "wt-unpinned"),
      cliSessionId: "cli-uuid-222",
    }));

    const pins = await readClaudeDesktopPins(base);
    expect(pins.cliSessionIds).toEqual(["cli-uuid-111"]);
    expect(pins.cwds.some((p) => p.endsWith("wt-pinned"))).toBe(true);
  });

  it("blocks workspace archiving for pinned project, pinned Claude cwd, and linked cliSessionId", () => {
    const baseWs: WorkspaceItem = {
      id: "wks_1", projectId: "prj_pinned", title: "test", folder: "/tmp/wt-a",
      owned: true, pinned: false, archiving: false, marks: {}, mergedPull: null,
      lastUserMessageAt: null, scriptRunning: false,
    };
    const baseSnap: WorkspaceSnapshot = {
      home: "/tmp/.paseo", daemonPid: 1, workspaces: [baseWs], agents: [],
      recoveryHolds: new Set(), pluginFolders: [],
      pinnedProjectIds: ["prj_pinned"],
      claudeDesktopPins: { cwds: ["/tmp/wt-b"], cliSessionIds: ["cli-999"] },
    };
    const prot = { protectedIds: [], snoozed: {} };

    expect(gate(baseWs, baseSnap, prot, Date.now())).toBe("Pinned project");
    expect(gate({ ...baseWs, projectId: "prj_other", folder: "/tmp/wt-b" }, baseSnap, prot, Date.now())).toBe(
      "Pinned Claude Desktop session uses this folder",
    );
    const linkedAgent = {
      id: "ag_1", title: "mirror", provider: "claude-auto", workspaceId: "wks_1", parentId: null,
      status: "closed", updatedAt: "2026-12-30T00:00:00.000Z", lastUserMessageAt: null,
      attentionReason: null, attentionTimestamp: null, archivedAt: null, activeTurn: null,
      pendingPermissions: 0, openTab: false, internal: false, cwd: "/tmp/wt-c",
      claudeSessionId: "cli-999",
    };
    expect(
      gate(
        { ...baseWs, projectId: "prj_other", folder: "/tmp/wt-c" },
        { ...baseSnap, agents: [linkedAgent] },
        prot,
        Date.now(),
      ),
    ).toBe("Linked to a pinned Claude Desktop session");
  });

  it("protects agents linked to a pinned Claude Desktop session or pinned project in model.protectionReason", () => {
    const agent: Agent = {
      id: "ag_1", title: "mirror", provider: "claude-auto", workspaceId: "wks_1", parentId: null,
      status: "closed", updatedAt: "2026-12-30T00:00:00.000Z", lastUserMessageAt: null,
      attentionReason: null, attentionTimestamp: null, archivedAt: null, activeTurn: null,
      pendingPermissions: 0, openTab: false, internal: false, claudeSessionId: "cli-999",
    };
    const inv: Inventory = {
      agents: [agent],
      workspaces: [{ id: "wks_1", projectId: "prj_1", pinned: false, archiving: false }],
      claudeDesktopPins: { cwds: [], cliSessionIds: ["cli-999"] },
      pinnedProjectIds: [],
    };
    expect(protectionReason(agent, [], inv, emptyState("srv_1"), Date.now())).toBe(
      "Linked to a pinned Claude Desktop session",
    );
    const invProj: Inventory = {
      agents: [{ ...agent, claudeSessionId: null }],
      workspaces: [{ id: "wks_1", projectId: "prj_1", pinned: false, archiving: false }],
      claudeDesktopPins: { cwds: [], cliSessionIds: [] },
      pinnedProjectIds: ["prj_1"],
    };
    expect(protectionReason({ ...agent, claudeSessionId: null }, [], invProj, emptyState("srv_1"), Date.now())).toBe(
      "Pinned project",
    );
  });
});
