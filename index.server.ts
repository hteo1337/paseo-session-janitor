import type { PluginServerContext } from "@getpaseo/plugin/server";
import { JanitorService } from "./server/service";
import { startWorkspaceCleanup } from "./server/workspace-start";
import { confirmDeleteRpc, preferences, prepareDeleteRpc, protectRpc, scanRpc, snoozeRpc, statusRpc, type Preferences } from "./shared/contracts";
import { workspaceScanRpc, workspaceStatusRpc } from "./shared/workspaces";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const service = new JanitorService();
  const workspaces = startWorkspaceCleanup(server, () => service.protections());
  let revision = 0;
  // Archiving waits for the session protections; turning it off takes effect at once.
  const apply = async (values: Preferences) => {
    const current = ++revision;
    if (values.workspaceCleanup !== "on") await Promise.all([workspaces.configure(values), service.configure(values)]);
    else try { await service.configure(values); } finally { if (current === revision) await workspaces.configure(values); }
  };
  const invalid = async () => { revision++; await Promise.all([service.invalidSettings(), workspaces.pause()]); };
  const configure = async () => {
    const state = await settings.read();
    if (state.status === "ready") await apply(state.values);
    else await invalid();
  };
  const unsubscribe = settings.subscribe((state) => state.status === "ready" ? apply(state.values) : invalid());
  void configure().catch(invalid);
  server.handle(workspaceStatusRpc, () => workspaces.status());
  server.handle(workspaceScanRpc, () => workspaces.requestScan());
  server.handle(statusRpc, (input) => service.status(input));
  server.handle(scanRpc, () => service.requestScan());
  server.handle(protectRpc, ({ id, protect }) => service.protect(id, protect));
  server.handle(snoozeRpc, ({ id, snooze }) => service.snooze(id, snooze));
  server.handle(prepareDeleteRpc, ({ id }) => service.prepareDelete(id));
  server.handle(confirmDeleteRpc, ({ token, confirmation }) => service.requestDelete(token, confirmation));
  return async () => { unsubscribe(); await Promise.all([workspaces.stop(), service.stop()]); };
}
