import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Preferences } from "../shared/contracts";
import type { WorkspaceStatus } from "../shared/workspaces";
import { createWorkspaceHost, type WorkspaceApi } from "./workspace-host";
import { unavailableStatus, WorkspaceCleanup, type Protections } from "./workspace-service";
import { WorkspaceFileStore } from "./workspace-store";

interface TurnEvent { agent: { workspaceId?: string | null; cwd: string; background?: boolean } }
interface ModernServer {
  paseo: WorkspaceApi; dataDir: string; host: { id: string };
  addHook(name: "agent.turn.after", handler: (event: TurnEvent) => Promise<void>): () => void;
}
function modern(server: unknown): ModernServer | null {
  const candidate = server as Partial<ModernServer>;
  return candidate.paseo?.workspaces && candidate.dataDir && candidate.host?.id && typeof candidate.addHook === "function" ? candidate as ModernServer : null;
}
export interface CleanupControls {
  configure(values: Preferences): Promise<void>; pause(): Promise<void>; stop(): Promise<void>;
  requestScan(): { ok: true }; status(): WorkspaceStatus;
}

/** Starts workspace cleanup, or reports it as unavailable on Paseo versions before 0.23. */
export function startWorkspaceCleanup(server: PluginServerContext, protections: () => Protections | null): CleanupControls {
  const context = modern(server);
  if (!context) return { configure: async () => {}, pause: async () => {}, stop: async () => {}, requestScan: () => ({ ok: true }), status: () => unavailableStatus };
  let daemonHome = "";
  const cleanup = new WorkspaceCleanup({
    host: createWorkspaceHost(context.paseo, () => daemonHome, context.host.id), store: new WorkspaceFileStore(context.dataDir), dataDir: context.dataDir, protections,
  });
  const removeHook = context.addHook("agent.turn.after", async ({ agent }) => { cleanup.turnEnded(agent.workspaceId, agent.cwd); });
  return {
    configure: (values) => { daemonHome = values.daemonHome; return cleanup.configure(values); },
    pause: () => cleanup.pause(), requestScan: () => cleanup.requestScan(), status: () => cleanup.status(),
    stop: () => { removeHook(); return cleanup.stop(); },
  };
}
