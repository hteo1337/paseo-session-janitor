import { join } from "node:path";

export const LOCK_NAME = "workspace-cleanup.lock";
interface Database { exec(sql: string): void; close(): void }
interface Sqlite { DatabaseSync: new (path: string) => Database }

/** Loaded on use, so a Node version without SQLite does not stop the rest of the plugin. */
function sqlite(): Sqlite {
  const load = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const module = load?.call(process, "node:sqlite");
  if (!module) throw new Error("Workspace cleanup needs a Node version with SQLite");
  return module as Sqlite;
}

// Null while another cleanup tool on this host holds it. SQLite takes an operating system
// lock, which ends with the process, so no lock can be stale.
export async function acquireCleanupLock(home: string): Promise<(() => Promise<void>) | null> {
  const database = new (sqlite().DatabaseSync)(join(home, LOCK_NAME));
  try { database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE"); }
  catch (error) {
    database.close();
    if ((error as { errcode?: number }).errcode === 5) return null;
    throw error;
  }
  return async () => database.close();
}
