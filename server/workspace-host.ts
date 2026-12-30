import type { PaseoAgent } from "@getpaseo/client";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Agent } from "../shared/model";
import { belongsToDaemon, collectPages, metadata, resolveHome } from "./host";
import { readRecoveryHolds } from "./recovery";
import { readClaudeDesktopPins, readPaseoPinnedProjectIds, type ClaudeDesktopPins } from "./claude-desktop-pins";

interface Page<T> { entries: T[]; pageInfo: { hasMore: boolean; nextCursor: string | null } }
interface RawWorkspace {
  id: string; projectId?: string | null; name: string; title?: string | null; workspaceDirectory: string; worktreeSlug?: string;
  pinnedAt?: string | null; archivingAt?: string | null; metadata?: Record<string, unknown>;
  lastUserMessageAt?: string | null; scripts?: { lifecycle?: string }[];
  gitRuntime?: { isPaseoOwnedWorktree?: boolean } | null;
  githubRuntime?: { pullRequest?: { number?: number; url: string; isMerged: boolean } | null } | null;
}
interface RawArchive { archivedAt: string | null; error?: string | null; warnings?: { message: string }[]; directoryLeftBehind?: { reason?: string } | null }
/** The part of the Paseo 0.23 server SDK this feature needs. The pinned SDK predates it. */
export interface WorkspaceApi {
  workspaces: {
    list(options: { filter: { includeBackground: boolean }; page: { limit: number; cursor?: string } }): Promise<Page<RawWorkspace>>;
    ref(id: string): { archive(): Promise<RawArchive> };
  };
  agents: { list(options: { filter: { includeArchived: boolean; includeBackground: boolean }; page: { limit: number; cursor?: string } }): Promise<Page<{ agent: PaseoAgent }>> };
  terminals: { list(options: { workspaceId: string }): Promise<{ entries: unknown[] }> };
}

export interface FolderAgent extends Agent { cwd: string }
export interface WorkspaceItem {
  id: string; projectId?: string | null; title: string; folder: string; owned: boolean; pinned: boolean; archiving: boolean;
  marks: Record<string, unknown>; mergedPull: { number: number | null } | null; lastUserMessageAt: string | null; scriptRunning: boolean;
}
export interface WorkspaceSnapshot { home: string; daemonPid: number; workspaces: WorkspaceItem[]; agents: FolderAgent[]; recoveryHolds: Set<string>; pluginFolders: string[]; claudeDesktopPins?: ClaudeDesktopPins; pinnedProjectIds?: string[] }
export interface ArchiveOutcome { archived: boolean; reason: string | null }
export interface WorkspaceHost {
  snapshot(): Promise<WorkspaceSnapshot>;
  terminals(id: string): Promise<number>;
  archive(id: string): Promise<ArchiveOutcome>;
}

export function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}
const real = (path: string) => realpath(path).catch(() => resolve(path));
const pidSchema = z.object({ pid: z.number().int().positive() });
const configSchema = z.object({ plugins: z.record(z.string(), z.object({ source: z.string().optional(), path: z.string().optional() })).optional() });

async function pluginFolders(home: string): Promise<string[]> {
  let text: string;
  try { text = await readFile(join(home, "config.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const paths = Object.values(configSchema.parse(JSON.parse(text)).plugins ?? {}).map((p) => p.path).filter((p): p is string => Boolean(p));
  return Promise.all(paths.map(real));
}
export function pullNumber(pull: { number?: number; url: string }): number | null {
  const number = pull.number ?? Number(/\/pull\/(\d+)/.exec(pull.url)?.[1]);
  return Number.isInteger(number) && number > 0 ? number : null;
}

export function createWorkspaceHost(api: WorkspaceApi, daemonHome: () => string, serverId: string): WorkspaceHost {
  return {
    async snapshot() {
      const home = resolveHome(daemonHome());
      const { pid } = pidSchema.parse(JSON.parse(await readFile(join(home, "paseo.pid"), "utf8")));
      if (!await belongsToDaemon(process.ppid, pid)) throw new Error("This Paseo home belongs to another daemon.");
      const page = (cursor?: string) => ({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      const listWorkspaces = (cursor?: string) => api.workspaces.list({ filter: { includeBackground: true }, ...page(cursor) });
      const listAgents = (cursor?: string) => api.agents.list({ filter: { includeArchived: true, includeBackground: true }, ...page(cursor) });
      const workspaces = await collectPages(await listWorkspaces(), listWorkspaces);
      const agents = await collectPages(await listAgents(), listAgents);
      return {
        home, daemonPid: pid, recoveryHolds: await readRecoveryHolds(home, serverId), pluginFolders: await pluginFolders(home),
        claudeDesktopPins: await readClaudeDesktopPins(), pinnedProjectIds: await readPaseoPinnedProjectIds(),
        workspaces: await Promise.all(workspaces.map(async (w): Promise<WorkspaceItem> => {
          const pull = w.githubRuntime?.pullRequest;
          return {
            id: w.id, projectId: w.projectId ?? null, title: w.title || w.name, folder: await real(w.workspaceDirectory),
            owned: Boolean(w.worktreeSlug) && w.gitRuntime?.isPaseoOwnedWorktree !== false,
            pinned: Boolean(w.pinnedAt), archiving: Boolean(w.archivingAt), marks: w.metadata ?? {},
            mergedPull: pull?.isMerged ? { number: pullNumber(pull) } : null, lastUserMessageAt: w.lastUserMessageAt ?? null,
            scriptRunning: Boolean(w.scripts?.some((script) => script.lifecycle === "running")),
          };
        })),
        agents: await Promise.all(agents.map(async ({ agent }) => ({ ...metadata(agent), cwd: await real(agent.cwd) }))),
      };
    },
    async terminals(id) { return (await api.terminals.list({ workspaceId: id })).entries.length; },
    async archive(id) {
      const result = await api.workspaces.ref(id).archive();
      if (result.archivedAt && !result.error) return { archived: true, reason: result.directoryLeftBehind?.reason ?? null };
      return { archived: false, reason: result.warnings?.map((w) => w.message).join(" ") || result.error || "Paseo did not archive the workspace" };
    },
  };
}

const run = promisify(execFile);
interface Processes { parents: Map<number, number>; own: number[] }
async function listProcesses(): Promise<Processes> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,uid=,stat="], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/));
  return {
    parents: new Map(rows.map(([pid, parent]) => [Number(pid), Number(parent)])),
    own: rows.filter(([, , uid, state]) => Number(uid) === process.getuid?.() && !state?.startsWith("Z")).map(([pid]) => Number(pid)),
  };
}
async function listFolders(): Promise<string> {
  // lsof can exit with 1 and still list processes; the caller checks that none is missing.
  return run("lsof", ["-w", "-a", "-d", "cwd", "-Fpn"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
    .then((r) => r.stdout, (error: { code?: unknown; stdout?: string }) => { if (error.code === 1 && error.stdout) return error.stdout; throw error; });
}
/** Commands outside the daemon whose working directory is in the folder. Throws when unknown. */
export async function outsideProcesses(folder: string, daemonPid: number, processes = listProcesses, folders = listFolders): Promise<number[]> {
  const { parents, own } = await processes();
  const output = await folders();
  const listed = new Set<number>();
  let owner = 0;
  for (const line of output.split("\n")) {
    if (line[0] === "p") owner = Number(line.slice(1));
    // lsof reports a folder that it cannot read as "/path (readlink: reason)".
    else if (line.startsWith("n/") && !/ \([a-z]+: [^)]*\)$/.test(line)) listed.add(owner);
  }
  const missing = own.filter((pid) => !listed.has(pid));
  if (missing.length) {
    const running = new Set((await processes()).own);
    if (missing.some((pid) => running.has(pid))) throw new Error("The working directory of a running process is unknown.");
  }
  const found: number[] = [];
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && within(line.slice(1), folder)) {
      let current: number | undefined = pid;
      const seen = new Set<number>();
      while (current && current !== daemonPid && !seen.has(current)) { seen.add(current); current = parents.get(current); }
      if (current !== daemonPid) found.push(pid);
    }
  }
  return found;
}
