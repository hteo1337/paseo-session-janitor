import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../shared/contracts";
import { DONE_KEY } from "../shared/workspaces";
import { Keep } from "./workspace-git";
import { createWorkspaceHost, outsideProcesses, pullNumber, within, type FolderAgent, type WorkspaceItem } from "./workspace-host";
import { WorkspaceCleanup, type FolderTools, type Protections } from "./workspace-service";
import { startWorkspaceCleanup } from "./workspace-start";
import { WorkspaceFileStore } from "./workspace-store";

const MINUTE = 60_000;
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "janitor-service-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

const workspace = (id = "w1", extra: Partial<WorkspaceItem> = {}): WorkspaceItem => ({
  id, title: id, folder: `/trees/${id}`, owned: true, pinned: false, archiving: false, marks: { [DONE_KEY]: true }, mergedPull: null,
  lastUserMessageAt: null, scriptRunning: false, ...extra,
});
const agent = (id: string, extra: Partial<FolderAgent> = {}): FolderAgent => ({
  id, title: id, provider: "p", workspaceId: "w1", parentId: null, status: "idle", updatedAt: "2026-01-01T00:00:00.000Z", lastUserMessageAt: null,
  attentionReason: null, attentionTimestamp: null, archivedAt: null, activeTurn: null, pendingPermissions: 0, openTab: false, internal: false, cwd: "/trees/w1", ...extra,
} as FolderAgent);

function fixture(mode: "off" | "preview" | "on" = "on") {
  let time = Date.parse("2026-01-02T00:00:00.000Z");
  const data = { workspaces: [workspace()], agents: [agent("a1")], recoveryHolds: new Set<string>(), pluginFolders: [] as string[], head: "h1", digest: "d1", protections: { protectedIds: [], snoozed: {} } as Protections | null };
  const release = vi.fn(async () => {});
  const host = {
    snapshot: vi.fn(async () => structuredClone({ home: directory, daemonPid: 1, workspaces: data.workspaces, agents: data.agents, recoveryHolds: data.recoveryHolds, pluginFolders: data.pluginFolders })),
    terminals: vi.fn(async () => 0),
    archive: vi.fn(async (id: string) => { data.workspaces = data.workspaces.filter((w) => w.id !== id); return { archived: true, reason: null as string | null }; }),
  };
  const tools = {
    inspect: vi.fn(async (root: string) => ({ root, head: data.head, handoffs: [] as string[] })), prove: vi.fn(async () => {}), processes: vi.fn(async () => [] as number[]),
    lock: vi.fn(async () => release as (() => Promise<void>) | null), copy: vi.fn(async () => ({ digest: data.digest, target: null })), list: vi.fn(async () => ({ digest: data.digest, files: new Map() })),
  } satisfies FolderTools;
  const make = () => new WorkspaceCleanup({ host, tools, store: new WorkspaceFileStore(directory), dataDir: directory, protections: () => data.protections, now: () => time, automaticTimer: false });
  const cleanup = make();
  const settings = { workspaceCleanup: mode, workspaceGraceMinutes: 30 };
  return {
    data, host, tools, release, cleanup, make, settings,
    start: () => cleanup.configure(settings),
    after: async (minutes: number, target = cleanup) => { time += minutes * MINUTE; await target.scanNow(); return target.status(); },
  };
}

describe("workspace cleanup", () => {
  it("stays off for settings saved before this feature", async () => {
    const saved = preferences.schema.parse({ enabled: true, archiveChildren: true, archiveAfterHours: 6, deleteChildren: false, childRetentionDays: 3, waitForParentArchive: true, deleteMain: false, mainRetentionDays: 3, daemonHome: "" });
    expect(saved.workspaceCleanup).toBe("off");
    const f = fixture();
    await f.cleanup.configure(saved);
    await f.after(600);
    expect(f.host.snapshot).not.toHaveBeenCalled();
    expect(f.host.archive).not.toHaveBeenCalled();
  });
  it("archives once after the grace period and releases the lock", async () => {
    const f = fixture();
    await f.start();
    expect(f.cleanup.status().rows[0]).toMatchObject({ outcome: "waiting", dueAt: "2026-01-02T00:30:00.000Z" });
    await f.after(29);
    expect(f.host.archive).not.toHaveBeenCalled();
    const status = await f.after(1);
    expect(f.host.archive.mock.calls).toEqual([["w1"]]);
    expect(f.release).toHaveBeenCalledOnce();
    expect(status.events[0]).toMatchObject({ event: "archived", id: "w1" });
  });
  it("only lists in preview", async () => {
    const f = fixture("preview");
    await f.start();
    expect((await f.after(31)).rows[0]).toMatchObject({ outcome: "ready" });
    await f.after(600);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.tools.lock).not.toHaveBeenCalled();
    expect(f.tools.copy).not.toHaveBeenCalled();
  });
  it("keeps the grace period across a restart", async () => {
    const f = fixture();
    await f.start();
    await f.cleanup.stop();
    const next = f.make();
    await next.configure(f.settings);
    await f.after(30, next);
    expect(f.host.archive).toHaveBeenCalledOnce();
  });
  it("starts the grace period again after new work, a new commit or a removed mark", async () => {
    const f = fixture();
    await f.start();
    f.data.agents[0]!.updatedAt = "2026-01-02T00:20:00.000Z";
    await f.after(29); await f.after(29);
    f.data.head = "h2";
    await f.after(29); await f.after(1);
    f.data.workspaces[0]!.marks = {};
    expect((await f.after(1)).counts.notDone).toBe(1);
    f.data.workspaces[0]!.marks = { [DONE_KEY]: true };
    await f.after(29); await f.after(29);
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.after(1);
    expect(f.host.archive).toHaveBeenCalledOnce();
  });
  it("uses only the merged pull request as evidence when nothing is marked", async () => {
    const f = fixture();
    f.data.workspaces = [workspace("w1", { marks: { [DONE_KEY]: "true" }, mergedPull: { number: 7 } })];
    await f.start(); await f.after(30);
    expect(f.tools.prove).toHaveBeenCalledWith("/trees/w1", "h1", { marked: false, pullRequest: 7 });
    expect(f.host.archive).toHaveBeenCalledOnce();
  });

  const keeps: [string, RegExp, (f: ReturnType<typeof fixture>) => void][] = [
    ["a manual folder", /Not a worktree/, (f) => { f.data.workspaces[0]!.owned = false; }],
    ["a pinned workspace", /Pinned/, (f) => { f.data.workspaces[0]!.pinned = true; }],
    ["a shared folder", /Another workspace/, (f) => { f.data.workspaces.push(workspace("w2", { folder: "/trees/w1", marks: {} })); }],
    ["a nested workspace", /Another workspace/, (f) => { f.data.workspaces.push(workspace("w2", { folder: "/trees/w1/sub", marks: {} })); }],
    ["a plugin folder", /plugin/, (f) => { f.data.pluginFolders = ["/trees/w1/plugin"]; }],
    ["a running script", /script/, (f) => { f.data.workspaces[0]!.scriptRunning = true; }],
    ["a running agent", /running/, (f) => { f.data.agents = [agent("a", { status: "running" } as Partial<FolderAgent>)]; }],
    ["an agent from elsewhere working in the folder", /running/, (f) => { f.data.agents.push(agent("b", { workspaceId: "w9", cwd: "/trees/w1/src", activeTurn: "t" })); }],
    ["a running subagent in another workspace", /running/, (f) => { f.data.agents.push(agent("b", { parentId: "a1", workspaceId: "w9", cwd: "/x" }), agent("c", { parentId: "b", workspaceId: "w8", cwd: "/y", activeTurn: "t" })); }],
    ["a pending approval", /waiting for input/, (f) => { f.data.agents = [agent("a", { pendingPermissions: 1 })]; }],
    ["a protected session", /protected/, (f) => { f.data.protections = { protectedIds: ["a1"], snoozed: {} }; }],
    ["a child of a protected session", /protected/, (f) => { f.data.agents = [agent("p", { workspaceId: "w9", cwd: "/x" }), agent("a", { parentId: "p" })]; f.data.protections = { protectedIds: ["p"], snoozed: {} }; }],
    ["an archived protected session", /protected/, (f) => { f.data.agents = [agent("a", { archivedAt: "2026-01-01T00:00:00.000Z" })]; f.data.protections = { protectedIds: ["a"], snoozed: {} }; }],
    ["a running child of an archived session", /running/, (f) => { f.data.agents = [agent("a", { archivedAt: "2026-01-01T00:00:00.000Z" }), agent("b", { parentId: "a", workspaceId: "w9", cwd: "/x", activeTurn: "t" })]; }],
    ["a postponed session", /postponed/, (f) => { f.data.protections = { protectedIds: [], snoozed: { a1: Date.parse("2027-01-01") } }; }],
    ["a recovery hold", /recovery/, (f) => { f.data.recoveryHolds = new Set(["a1"]); }],
    ["unknown protections", /Waiting for session protections/, (f) => { f.data.protections = null; }],
    ["an open terminal", /terminal/, (f) => { f.host.terminals.mockResolvedValue(1); }],
    ["an outside program", /outside Paseo/, (f) => { f.tools.processes.mockResolvedValue([5]); }],
    ["an unknown process list", /could not be checked/, (f) => { f.tools.processes.mockRejectedValue(new Error("lsof")); }],
    ["a dirty folder", /Uncommitted/, (f) => { f.tools.inspect.mockRejectedValue(new Keep("Uncommitted")); }],
    ["a git failure", /Git could not check/, (f) => { f.tools.inspect.mockRejectedValue(new Error("timeout")); }],
    ["a local commit", /not on the remote/, (f) => { f.tools.prove.mockRejectedValue(new Keep("The last commit is not on the remote")); }],
    ["a failed handoff copy", /Handoffs/, (f) => { f.tools.copy.mockRejectedValue(new Keep("Handoffs could not be copied")); }],
    ["a folder while another tool cleans", /Another cleanup/, (f) => { f.tools.lock.mockResolvedValue(null); }],
  ];
  it.each(keeps)("keeps %s", async (_, reason, change) => {
    const f = fixture();
    change(f);
    await f.start();
    const status = await f.after(31);
    expect(status.error).toBeNull();
    expect(status.rows.find((r) => r.id === "w1")!.reason).toMatch(reason);
    expect(f.host.archive).not.toHaveBeenCalled();
  });

  const races: [string, RegExp, (f: ReturnType<typeof fixture>) => void][] = [
    ["HEAD moves", /last commit changed/, (f) => { f.data.head = "h2"; }],
    ["handoffs change", /Handoffs changed/, (f) => { f.data.digest = "d2"; }],
    ["the mark is removed", /workspace changed/, (f) => { f.data.workspaces[0]!.marks = {}; }],
    ["an agent starts", /running/, (f) => { f.data.agents[0]!.activeTurn = "t"; }],
    ["a message arrives", /Work resumed/, (f) => { f.data.workspaces[0]!.lastUserMessageAt = "2026-01-02T00:30:00.000Z"; }],
  ];
  const moments = ["copy", "processes"] as const;
  it.each(races.flatMap((race) => moments.map((moment) => [...race, moment] as const)))("keeps the workspace when %s (%#)", async (_, reason, change, moment) => {
    const f = fixture();
    await f.start();
    let copied = false;
    f.tools.copy.mockImplementation(async () => { copied = true; if (moment === "copy") change(f); return { digest: "d1", target: null }; });
    f.tools.processes.mockImplementation(async () => { if (moment === "processes" && copied) change(f); return []; });
    expect((await f.after(31)).rows[0]!.reason).toMatch(reason);
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("notices an agent that starts during the last folder check", async () => {
    const f = fixture();
    await f.start();
    let checks = 0;
    f.tools.inspect.mockImplementation(async (root) => { if (++checks === 2) f.data.agents[0]!.activeTurn = "t"; return { root, head: "h1", handoffs: [] }; });
    expect((await f.after(31)).rows[0]!.reason).toMatch(/running/);
    expect(f.host.archive).not.toHaveBeenCalled();
  });
  it("notices a handoff edited while the last session list is read", async () => {
    const f = fixture();
    await f.start();
    const snapshot = f.host.snapshot.getMockImplementation()!;
    let copied = false;
    f.tools.copy.mockImplementation(async () => { copied = true; return { digest: "d1", target: null }; });
    f.host.snapshot.mockImplementation(async () => { const result = await snapshot(); if (copied) f.data.digest = "d2"; return result; });
    expect((await f.after(31)).rows[0]!.reason).toMatch(/Handoffs changed/);
    expect(f.host.archive).not.toHaveBeenCalled();
  });
  it.each(["preview", "off"] as const)("does not archive when it is set to %s while the receipt is saved", async (mode) => {
    const f = fixture();
    await f.start();
    const save = vi.spyOn(WorkspaceFileStore.prototype, "save");
    let changed: Promise<void> | undefined;
    save.mockImplementationOnce(async () => { changed = f.cleanup.configure({ ...f.settings, workspaceCleanup: mode }); });
    await f.after(31); await changed;
    save.mockRestore();
    expect(f.host.archive).not.toHaveBeenCalled();
  });
  it("starts the grace period again after a handoff edit", async () => {
    const f = fixture();
    await f.start();
    f.data.digest = "d2";
    await f.after(29); await f.after(29);
    expect(f.host.archive).not.toHaveBeenCalled();
    await f.after(1);
    expect(f.host.archive).toHaveBeenCalledOnce();
  });
  it("stops before archiving when it is turned off during the copy", async () => {
    const f = fixture();
    await f.start();
    let off: Promise<void> | undefined;
    f.tools.copy.mockImplementation(async () => { off = f.cleanup.configure({ ...f.settings, workspaceCleanup: "off" }); return { digest: "d1", target: null }; });
    await f.after(31); await off;
    expect(f.host.archive).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.cleanup.status().state).toBe("off");
  });
  it("waits an hour after a blocked or unknown archive", async () => {
    const f = fixture();
    await f.start();
    f.host.archive.mockResolvedValueOnce({ archived: false, reason: "2 uncommitted changes" }).mockRejectedValueOnce(new Error("socket"));
    expect((await f.after(30)).rows[0]!.reason).toBe("Archive was blocked: 2 uncommitted changes");
    await f.after(59);
    expect(f.host.archive).toHaveBeenCalledTimes(1);
    expect((await f.after(1)).rows[0]!.reason).toContain("unknown");
    await f.after(60);
    expect(f.host.archive).toHaveBeenCalledTimes(3);
  });
  it("limits archives and git checks in one pass", async () => {
    const f = fixture();
    f.data.agents = [];
    f.data.workspaces = Array.from({ length: 30 }, (_, i) => workspace(`w${i}`));
    await f.start();
    expect(f.tools.inspect).toHaveBeenCalledTimes(20);
    await f.after(5);
    expect(new Set(f.tools.inspect.mock.calls.map(([root]) => root)).size).toBe(30);
    await f.after(40);
    expect(f.host.archive).toHaveBeenCalledTimes(5);
  });
  it("logs a reason once until it changes and reports a left folder", async () => {
    const f = fixture();
    f.data.workspaces[0]!.folder = directory;
    f.data.agents = [];
    await f.start(); await f.after(1); await f.after(1);
    expect(f.cleanup.status().events).toHaveLength(1);
    await f.after(30);
    expect((await f.after(5)).events[0]).toMatchObject({ event: "left-behind", folder: directory });
  });
  it("pauses when the host cannot be read or the state is damaged", async () => {
    const f = fixture();
    f.host.snapshot.mockRejectedValueOnce(new Error("offline"));
    await f.start();
    expect(f.cleanup.status()).toMatchObject({ state: "error", error: "offline" });
    await f.after(1);
    expect(f.cleanup.status().state).toBe("on");
  });
});

describe("workspace host", () => {
  it("lists archived and background sessions, and never archives with force", async () => {
    await writeFile(join(directory, "paseo.pid"), JSON.stringify({ pid: process.ppid }));
    const list = vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null, hasMore: false } }));
    const archive = vi.fn(async () => ({ archivedAt: null, warnings: [{ message: "2 changes" }] }));
    const host = createWorkspaceHost({ workspaces: { list, ref: () => ({ archive }) }, agents: { list }, terminals: { list } } as never, () => directory, "server");
    await host.snapshot();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ filter: { includeArchived: true, includeBackground: true } }));
    expect(await host.archive("w")).toEqual({ archived: false, reason: "2 changes" });
    expect(archive).toHaveBeenCalledWith();
  });
  it("reports the feature as unavailable on older daemons", async () => {
    const controls = startWorkspaceCleanup({} as never, () => null);
    await controls.configure(preferences.schema.parse({ workspaceCleanup: "on" }));
    expect(controls.status().state).toBe("unavailable");
  });
  it("compares folders by path segment and reads pull request numbers", () => {
    expect([within("/a/b", "/a/b"), within("/a/b/c", "/a/b"), within("/a/bc", "/a/b")]).toEqual([true, true, false]);
    expect([pullNumber({ url: "https://host/o/r/pull/12" }), pullNumber({ url: "x" }), pullNumber({ number: 3, url: "x" })]).toEqual([12, null, 3]);
  });
  it("does not accept a list that misses a running process", async () => {
    const processes = async () => ({ parents: new Map([[5, 1]]), own: [5] });
    for (const output of ["p6\nn/x\n", "p5\n", "p5\nfcwd\nn\n", "p5\nn/proc/5/cwd (readlink: Permission denied)\n", "p5\nncwd\np6\nn/x\n"]) {
      await expect(outsideProcesses("/w", 2, processes, async () => output)).rejects.toThrow("unknown");
    }
    expect(await outsideProcesses("/w", 2, processes, async () => "p5\nn/w/sub\n")).toEqual([5]);
  });
  it("sees processes outside the daemon and ignores its own", async () => {
    const pids = await outsideProcesses(process.cwd(), 2 ** 30);
    expect(pids).toContain(process.pid);
    expect(await outsideProcesses(process.cwd(), process.pid)).not.toContain(process.pid);
  });
});
