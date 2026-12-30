import { access } from "node:fs/promises";
import type { Preferences } from "../shared/contracts";
import { activityKnown, isBusy, time } from "../shared/model";
import { DONE_KEY, type WorkspaceEvent, type WorkspaceRow, type WorkspaceStatus } from "../shared/workspaces";
import { findScratch } from "./scratch-files";
import { inspectFolder, Keep, proveCommit, type FolderState } from "./workspace-git";
import { copyHandoffs, listHandoffs } from "./workspace-handoffs";
import { outsideProcesses, within, type FolderAgent, type WorkspaceHost, type WorkspaceItem, type WorkspaceSnapshot } from "./workspace-host";
import { acquireCleanupLock } from "./workspace-lock";
import type { WorkspaceEntry, WorkspaceState, WorkspaceStore } from "./workspace-store";

const INTERVAL = 5 * 60_000;
const RETRY = 60 * 60_000;
const MAX_INSPECTIONS = 20;
const MAX_ARCHIVES = 5;
const NOT_DONE = "Not marked as done, and no merged pull request is known";
export interface Protections { protectedIds: string[]; snoozed: Record<string, number> }
type Trigger = "marked" | "merged";
class Paused extends Error {}

export interface FolderTools {
  inspect: typeof inspectFolder; prove: typeof proveCommit; processes: typeof outsideProcesses;
  lock: typeof acquireCleanupLock; copy: typeof copyHandoffs; list: typeof listHandoffs;
}
export const folderTools: FolderTools = { inspect: inspectFolder, prove: proveCommit, processes: outsideProcesses, lock: acquireCleanupLock, copy: copyHandoffs, list: listHandoffs };
interface Options {
  host: WorkspaceHost; store: WorkspaceStore; dataDir: string;
  /** Null until the session service has loaded them. */
  protections(): Protections | null;
  tools?: FolderTools; now?: () => number; automaticTimer?: boolean;
}

function triggerOf(workspace: WorkspaceItem): Trigger | null {
  return workspace.mergedPull ? "merged" : workspace.marks[DONE_KEY] === true ? "marked" : null;
}
/** Sessions in the workspace or its folder, and every session they started. */
export function relatedAgents(workspace: WorkspaceItem, agents: FolderAgent[]): FolderAgent[] {
  const related = new Set(agents.filter((a) => a.workspaceId === workspace.id || within(a.cwd, workspace.folder)).map((a) => a.id));
  for (let size = -1; size !== related.size;) {
    size = related.size;
    for (const agent of agents) if (agent.parentId && related.has(agent.parentId)) related.add(agent.id);
  }
  return agents.filter((a) => related.has(a.id));
}
function lastActivity(workspace: WorkspaceItem, agents: FolderAgent[]): number {
  return Math.max(time(workspace.lastUserMessageAt), ...agents.flatMap((a) => [time(a.updatedAt), time(a.lastUserMessageAt), time(a.attentionTimestamp)]));
}
/** Checks that need no git command. Returns the reason to keep the workspace. */
export function gate(workspace: WorkspaceItem, snapshot: WorkspaceSnapshot, protections: Protections | null, now: number): string | null {
  if (!workspace.owned) return "Not a worktree created by Paseo";
  if (workspace.pinned) return "Pinned workspace";
  if (workspace.projectId && snapshot.pinnedProjectIds?.includes(workspace.projectId)) return "Pinned project";
  if (snapshot.claudeDesktopPins?.cwds.some((p) => within(p, workspace.folder) || within(workspace.folder, p))) return "Pinned Claude Desktop session uses this folder";
  if (workspace.archiving) return "Workspace is being archived";
  if (snapshot.workspaces.some((other) => other.id !== workspace.id && within(other.folder, workspace.folder))) return "Another workspace uses this folder";
  if (snapshot.pluginFolders.some((path) => within(path, workspace.folder))) return "An installed plugin runs from this folder";
  if (workspace.scriptRunning) return "A workspace script is running";
  const agents = relatedAgents(workspace, snapshot.agents);
  if (snapshot.claudeDesktopPins?.cliSessionIds.length && agents.some((a) => a.claudeSessionId && snapshot.claudeDesktopPins!.cliSessionIds.includes(a.claudeSessionId))) return "Linked to a pinned Claude Desktop session";
  // An archived session cannot be answered, so an old approval in it does not count.
  if (agents.some((a) => a.archivedAt ? a.status === "running" || a.activeTurn != null : isBusy(a))) return "A session is running or waiting for input";
  if (agents.some((a) => !activityKnown(a))) return "The state of a session is unknown";
  if (!protections) return "Waiting for session protections";
  const held = new Set([...protections.protectedIds, ...snapshot.recoveryHolds, ...Object.keys(protections.snoozed).filter((id) => protections.snoozed[id]! > now)]);
  const byId = new Map(snapshot.agents.map((a) => [a.id, a]));
  // Protection of a parent also covers the sessions it started.
  const isHeld = (agent: FolderAgent) => {
    const seen = new Set<string>();
    for (let id: string | null | undefined = agent.id; id && !seen.has(id); id = byId.get(id)?.parentId) { if (held.has(id)) return true; seen.add(id); }
    return false;
  };
  if (agents.some(isHeld)) return "A session is protected, postponed or waiting for recovery";
  return null;
}

export class WorkspaceCleanup {
  private readonly tools: FolderTools;
  private readonly now: () => number;
  private state: WorkspaceState | null = null;
  private rows: WorkspaceRow[] = [];
  private mode: Preferences["workspaceCleanup"] = "off";
  private graceMs = 30 * 60_000;
  private generation = 0;
  private stopped = false;
  private scanning = false;
  private scanQueued = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private error: string | null = null;
  private lastScanAt: string | null = null;
  private turns = new Map<string, string>();

  constructor(private readonly options: Options) {
    this.tools = options.tools ?? folderTools;
    this.now = options.now ?? Date.now;
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.queue.then(work);
    this.queue = task.catch(() => {});
    return task;
  }
  configure(settings: Pick<Preferences, "workspaceCleanup" | "workspaceGraceMinutes">): Promise<void> {
    const generation = ++this.generation;
    clearTimeout(this.timer);
    return this.enqueue(async () => {
      if (this.stopped || generation !== this.generation) return;
      if (this.mode !== settings.workspaceCleanup) {
        this.rows = [];
        this.lastScanAt = null;
        if (this.state) for (const entry of Object.values(this.state.entries)) entry.retryAt = 0;
      }
      this.mode = settings.workspaceCleanup;
      this.graceMs = settings.workspaceGraceMinutes * 60_000;
      await this.pass(generation);
      this.schedule();
    });
  }
  pause(): Promise<void> {
    ++this.generation;
    clearTimeout(this.timer);
    return this.enqueue(async () => { this.mode = "off"; this.rows = []; this.error = "Settings could not be read. Workspace cleanup is paused."; });
  }
  private schedule(): void {
    clearTimeout(this.timer);
    if (this.stopped || this.mode === "off" || this.options.automaticTimer === false) return;
    this.timer = setTimeout(() => { void this.enqueue(async () => { await this.pass(this.generation); this.schedule(); }); }, INTERVAL);
  }
  requestScan(): { ok: true } {
    if (!this.scanning && !this.scanQueued && !this.stopped) {
      this.scanQueued = true;
      void this.enqueue(async () => { this.scanQueued = false; await this.pass(this.generation); });
    }
    return { ok: true };
  }
  scanNow(): Promise<void> { return this.enqueue(() => this.pass(this.generation)); }
  stop(): Promise<void> {
    this.stopped = true;
    ++this.generation;
    clearTimeout(this.timer);
    return this.enqueue(async () => {});
  }
  private check(generation: number): void {
    if (this.stopped || generation !== this.generation) throw new Paused();
  }
  private async loaded(): Promise<WorkspaceState> { return this.state ??= await this.options.store.load(); }
  private async record(event: WorkspaceEvent["event"], workspace: { id: string; folder: string }, detail: string, visible = true): Promise<void> {
    const entry = { at: new Date(this.now()).toISOString(), id: workspace.id, folder: workspace.folder, event, detail };
    if (visible) { const state = await this.loaded(); state.events = [...state.events, entry].slice(-100); }
    await this.options.store.log(entry);
  }
  private async settle(workspace: WorkspaceItem, trigger: Trigger | null, next: Pick<WorkspaceEntry, "outcome" | "reason"> & Partial<WorkspaceEntry>): Promise<void> {
    const state = await this.loaded();
    const previous = state.entries[workspace.id];
    const entry: WorkspaceEntry = { checkedAt: previous?.checkedAt ?? 0, retryAt: 0, grace: null, ...next };
    state.entries[workspace.id] = entry;
    if (previous?.outcome !== entry.outcome || previous.reason !== entry.reason) await this.record(entry.outcome, workspace, entry.reason, trigger !== null);
    this.rows.push({
      id: workspace.id, title: workspace.title, folder: workspace.folder, trigger, outcome: entry.outcome, reason: entry.reason,
      dueAt: entry.outcome === "waiting" && entry.grace ? new Date(entry.grace.since + this.graceMs).toISOString() : null,
    });
  }
  private async pass(generation: number): Promise<void> {
    if (this.mode === "off" || this.stopped || generation !== this.generation) return;
    this.scanning = true;
    try {
      const state = await this.loaded();
      const snapshot = await this.options.host.snapshot();
      this.check(generation);
      this.rows = [];
      const present = new Set(snapshot.workspaces.map((w) => w.id));
      for (const id of Object.keys(state.entries)) if (!present.has(id)) delete state.entries[id];
      for (const id of Object.keys(state.scratch)) if (!present.has(id)) delete state.scratch[id];
      await this.checkArchived(state, snapshot);
      const candidates: { workspace: WorkspaceItem; trigger: Trigger }[] = [];
      for (const workspace of snapshot.workspaces) {
        const trigger = triggerOf(workspace);
        const reason = trigger ? gate(workspace, snapshot, this.options.protections(), this.now()) : NOT_DONE;
        if (trigger && !reason) candidates.push({ workspace, trigger });
        else await this.settle(workspace, trigger, { outcome: "skipped", reason: reason! });
      }
      const checkedAt = (id: string) => state.entries[id]?.checkedAt ?? 0;
      candidates.sort((a, b) => checkedAt(a.workspace.id) - checkedAt(b.workspace.id));
      const budget = { inspections: MAX_INSPECTIONS, archives: MAX_ARCHIVES };
      for (const { workspace, trigger } of candidates) {
        this.check(generation);
        await this.examine(workspace, trigger, snapshot, budget, generation);
      }
      this.lastScanAt = new Date(this.now()).toISOString();
      this.error = null;
      await this.options.store.save(state);
    } catch (error) {
      if (error instanceof Paused) { if (this.state) await this.options.store.save(this.state).catch(() => {}); return; }
      this.error = error instanceof Error ? error.message : "Workspaces could not be checked.";
    } finally { this.scanning = false; }
  }
  private async checkArchived(state: WorkspaceState, snapshot: WorkspaceSnapshot): Promise<void> {
    for (const item of state.archived) {
      const left = await access(item.folder).then(() => true, () => false);
      if (left && !snapshot.workspaces.some((w) => w.folder === item.folder)) await this.record("left-behind", item, "The workspace is archived, but its folder is still on disk");
    }
    state.archived = [];
  }
  private async examine(workspace: WorkspaceItem, trigger: Trigger, snapshot: WorkspaceSnapshot, budget: { inspections: number; archives: number }, generation: number): Promise<void> {
    const state = await this.loaded();
    const previous = state.entries[workspace.id];
    const now = this.now();
    const activity = lastActivity(workspace, relatedAgents(workspace, snapshot.agents));
    const settledGrace = previous?.grace && previous.grace.trigger === trigger && activity <= previous.grace.activity ? previous.grace : null;
    if (settledGrace && previous!.retryAt > now) return this.settle(workspace, trigger, previous!);
    if (budget.inspections-- <= 0) return this.settle(workspace, trigger, previous?.grace ? { ...previous, grace: settledGrace, retryAt: 0 } : { outcome: "waiting", reason: "Waiting for the next check" });
    let folder: FolderState;
    let handoffs: string;
    try {
      folder = await this.tools.inspect(workspace.folder);
      handoffs = (await this.tools.list(folder.root, folder.handoffs)).digest;
    }
    catch (error) {
      return this.settle(workspace, trigger, { outcome: "skipped", reason: error instanceof Keep ? error.message : "Git could not check this folder", checkedAt: now });
    }
    // A new commit, handoff, message or signal starts the grace period again.
    const grace = settledGrace?.head === folder.head && settledGrace.handoffs === handoffs && settledGrace.since <= now ? settledGrace : { since: now, activity, head: folder.head, handoffs, trigger };
    if (now < grace.since + this.graceMs) return this.settle(workspace, trigger, { outcome: "waiting", reason: "Waiting for the grace period", checkedAt: now, grace });
    const kept = { checkedAt: now, grace, retryAt: now + RETRY };
    try {
      await this.tools.prove(folder.root, folder.head, { marked: workspace.marks[DONE_KEY] === true, pullRequest: workspace.mergedPull?.number ?? null });
      await this.checkUse(workspace, folder.root, snapshot.daemonPid);
      this.check(generation);
      if (this.mode !== "on") return await this.settle(workspace, trigger, { outcome: "ready", reason: "Would be archived now (preview only)", ...kept });
      if (budget.archives <= 0) return await this.settle(workspace, trigger, { outcome: "ready", reason: "Will be archived in the next check", ...kept, retryAt: 0 });
      budget.archives--;
      await this.archive(workspace, trigger, folder, grace, generation);
    } catch (error) {
      if (error instanceof Paused) throw error;
      await this.settle(workspace, trigger, { outcome: "skipped", reason: error instanceof Keep ? error.message : "The checks could not be completed", ...kept });
    }
  }
  private async checkUse(workspace: WorkspaceItem, root: string, daemonPid: number): Promise<void> {
    if (await this.options.host.terminals(workspace.id)) throw new Keep("A terminal is open in this workspace");
    let processes: number[];
    try { processes = await this.tools.processes(root, daemonPid); } catch { throw new Keep("Running processes could not be checked"); }
    if (processes.length) throw new Keep("A program outside Paseo is using this folder");
  }
  private async checkFolder(folder: FolderState, digest: string): Promise<void> {
    const again = await this.tools.inspect(folder.root);
    if (again.head !== folder.head) throw new Keep("The last commit changed during the check");
    if ((await this.tools.list(again.root, again.handoffs)).digest !== digest) throw new Keep("Handoffs changed during the check");
  }
  private async archive(workspace: WorkspaceItem, trigger: Trigger, folder: FolderState, grace: NonNullable<WorkspaceEntry["grace"]>, generation: number): Promise<void> {
    const state = await this.loaded();
    const before = await this.options.host.snapshot();
    const release = await this.tools.lock(before.home);
    if (!release) return this.settle(workspace, trigger, { outcome: "waiting", reason: "Another cleanup tool is working", grace, checkedAt: this.now() });
    try {
      const copy = await this.tools.copy(folder.root, folder.handoffs, this.options.dataDir, workspace.id);
      if (copy.digest !== grace.handoffs) throw new Keep("Handoffs changed during the check");
      const kept = { checkedAt: this.now(), grace, retryAt: this.now() + RETRY };
      state.entries[workspace.id] = { outcome: "skipped", reason: "The last archive attempt was not confirmed", ...kept };
      await this.options.store.save(state);
      await this.checkUse(workspace, folder.root, before.daemonPid);
      await this.checkFolder(folder, copy.digest);
      // Sessions are read last: work done during the checks above shows as new activity here.
      const snapshot = await this.options.host.snapshot();
      const fresh = snapshot.workspaces.find((w) => w.id === workspace.id);
      if (!fresh || fresh.folder !== workspace.folder || triggerOf(fresh) !== trigger) throw new Keep("The workspace changed during the check");
      const reason = gate(fresh, snapshot, this.options.protections(), this.now());
      if (reason) throw new Keep(reason);
      if (lastActivity(fresh, relatedAgents(fresh, snapshot.agents)) > grace.activity) throw new Keep("Work resumed during the check");
      // Editors outside Paseo leave no session activity, so the folder is compared once more.
      await this.checkFolder(folder, copy.digest);
      this.check(generation);
      let result: Awaited<ReturnType<WorkspaceHost["archive"]>>;
      try { result = await this.options.host.archive(workspace.id); }
      catch { result = { archived: false, reason: "The archive result is unknown" }; }
      if (!result.archived) {
        await this.record("blocked", workspace, result.reason ?? "Paseo did not archive the workspace");
        return await this.settle(workspace, trigger, { outcome: "skipped", reason: `Archive was blocked: ${result.reason}`, ...kept });
      }
      delete state.entries[workspace.id];
      delete state.scratch[workspace.id];
      state.archived.push({ id: workspace.id, folder: workspace.folder, at: this.now() });
      await this.record("archived", workspace, [copy.target && `Handoffs copied to ${copy.target}`, result.reason && `Folder left on disk: ${result.reason}`].filter(Boolean).join(". ") || "Archived without force");
      await this.options.store.save(state);
    } finally { await release(); }
  }
  /** Reports untracked notes after a turn. It never moves or deletes them. */
  turnEnded(workspaceId: string | null | undefined, cwd: string): void {
    if (!workspaceId || this.stopped || this.mode === "off") return;
    const queued = this.turns.has(workspaceId);
    this.turns.set(workspaceId, cwd);
    if (queued) return;
    void this.enqueue(async () => {
      const folder = this.turns.get(workspaceId)!;
      this.turns.delete(workspaceId);
      if (this.stopped) return;
      const found = await findScratch(folder);
      if (!found) return;
      const state = await this.loaded();
      const files = found.files.slice(0, 20);
      const previous = state.scratch[workspaceId];
      if (JSON.stringify(previous?.files ?? []) === JSON.stringify(files) && (previous?.total ?? 0) === found.files.length) return;
      if (!files.length) delete state.scratch[workspaceId];
      else {
        state.scratch[workspaceId] = { id: workspaceId, folder: found.root, at: new Date(this.now()).toISOString(), files, total: found.files.length };
        await this.record("scratch", { id: workspaceId, folder: found.root }, files.join(", "), false);
      }
      await this.options.store.save(state);
    }).catch((error) => { console.error("session-janitor: scratch report failed:", error instanceof Error ? error.message : "unknown error"); });
  }
  status(): WorkspaceStatus {
    const count = (test: (row: WorkspaceRow) => boolean) => this.rows.filter(test).length;
    const order = { ready: 0, waiting: 1, skipped: 2 };
    return {
      state: this.error ? "error" : this.mode === "off" ? "off" : !this.lastScanAt ? "starting" : this.mode,
      scanning: this.scanning || this.scanQueued, error: this.error, lastScanAt: this.lastScanAt,
      counts: {
        total: this.rows.length, ready: count((r) => r.outcome === "ready"), waiting: count((r) => r.outcome === "waiting"),
        skipped: count((r) => r.outcome === "skipped" && r.trigger !== null), notDone: count((r) => r.trigger === null),
      },
      rows: this.rows.filter((r) => r.trigger !== null).sort((a, b) => order[a.outcome] - order[b.outcome] || a.title.localeCompare(b.title)).slice(0, 100),
      events: (this.state?.events ?? []).slice(-20).reverse(),
      scratch: Object.values(this.state?.scratch ?? {}).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
    };
  }
}
export const unavailableStatus: WorkspaceStatus = {
  state: "unavailable", scanning: false, error: null, lastScanAt: null,
  counts: { total: 0, ready: 0, waiting: 0, skipped: 0, notDone: 0 }, rows: [], events: [], scratch: [],
};
