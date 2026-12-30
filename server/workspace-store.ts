import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { scratchReportSchema, workspaceEventSchema, type WorkspaceEvent } from "../shared/workspaces";

const LOG_BYTES = 2 * 1024 * 1024;
const entrySchema = z.object({
  outcome: z.enum(["skipped", "waiting", "ready"]), reason: z.string(), checkedAt: z.number().default(0), retryAt: z.number().default(0),
  grace: z.object({ since: z.number(), activity: z.number(), head: z.string(), handoffs: z.string(), trigger: z.enum(["marked", "merged"]) }).nullable().default(null),
});
const stateSchema = z.object({
  version: z.literal(1), entries: z.record(z.string(), entrySchema), events: z.array(workspaceEventSchema),
  scratch: z.record(z.string(), scratchReportSchema), archived: z.array(z.object({ id: z.string(), folder: z.string(), at: z.number() })),
});
export type WorkspaceEntry = z.output<typeof entrySchema>;
export type WorkspaceState = z.output<typeof stateSchema>;
export interface WorkspaceStore { load(): Promise<WorkspaceState>; save(state: WorkspaceState): Promise<void>; log(event: WorkspaceEvent): Promise<void> }

export class WorkspaceFileStore implements WorkspaceStore {
  constructor(private readonly directory: string) {}
  async load(): Promise<WorkspaceState> {
    try { return stateSchema.parse(JSON.parse(await readFile(join(this.directory, "workspaces.json"), "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: {}, events: [], scratch: {}, archived: [] };
      throw new Error("Cannot read the workspace cleanup state. Workspace cleanup is paused.");
    }
  }
  async save(state: WorkspaceState): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `workspaces.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(temporary, join(this.directory, "workspaces.json"));
    } finally { await rm(temporary, { force: true }); }
  }
  async log(event: WorkspaceEvent): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, "workspaces.log");
    const size = await stat(path).then((info) => info.size, () => 0);
    if (size > LOG_BYTES) await rename(path, `${path}.1`);
    await appendFile(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  }
}
