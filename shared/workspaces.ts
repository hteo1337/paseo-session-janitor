import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** An agent sets this to true in its workspace metadata when its work is finished. */
export const DONE_KEY = "session-janitor.done";

export const workspaceRowSchema = z.object({
  id: z.string(), title: z.string(), folder: z.string(),
  trigger: z.enum(["marked", "merged"]).nullable(),
  outcome: z.enum(["skipped", "waiting", "ready"]),
  reason: z.string(), dueAt: z.string().nullable(),
});
export type WorkspaceRow = z.output<typeof workspaceRowSchema>;
export const workspaceEventSchema = z.object({
  at: z.string(), id: z.string(), folder: z.string(),
  event: z.enum(["skipped", "waiting", "ready", "archived", "blocked", "left-behind", "scratch"]),
  detail: z.string(),
});
export type WorkspaceEvent = z.output<typeof workspaceEventSchema>;
export const scratchReportSchema = z.object({ id: z.string(), folder: z.string(), at: z.string(), files: z.array(z.string()), total: z.number() });
export type ScratchReport = z.output<typeof scratchReportSchema>;
export const workspaceStatusSchema = z.object({
  state: z.enum(["unavailable", "off", "starting", "preview", "on", "error"]),
  scanning: z.boolean(), error: z.string().nullable(), lastScanAt: z.string().nullable(),
  counts: z.object({ total: z.number(), ready: z.number(), waiting: z.number(), skipped: z.number(), notDone: z.number() }),
  rows: z.array(workspaceRowSchema), events: z.array(workspaceEventSchema), scratch: z.array(scratchReportSchema),
});
export type WorkspaceStatus = z.output<typeof workspaceStatusSchema>;
export const workspaceStatusRpc = defineRpc({ name: "janitor.workspaces.status", input: z.object({}), output: workspaceStatusSchema });
export const workspaceScanRpc = defineRpc({ name: "janitor.workspaces.scan", input: z.object({}), output: z.object({ ok: z.literal(true) }) });
