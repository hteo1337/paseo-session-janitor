import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Keep } from "./workspace-git";

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 2000;
interface Listing { digest: string; files: Map<string, string> }

async function hash(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}
export async function listHandoffs(root: string, paths: string[]): Promise<Listing> {
  const files = new Map<string, string>();
  let bytes = 0;
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(join(root, path));
    if (info.isDirectory()) {
      for (const name of (await readdir(join(root, path))).sort()) await visit(`${path}/${name}`);
      return;
    }
    if (!info.isFile()) throw new Keep(`Handoffs contain a link or special file: ${path}`);
    bytes += info.size;
    if (bytes > MAX_BYTES || files.size >= MAX_FILES) throw new Keep("Handoffs are too large to copy automatically");
    files.set(path, await hash(join(root, path)));
  };
  for (const path of paths) await visit(path);
  return { files, digest: createHash("sha256").update(JSON.stringify([...files])).digest("hex") };
}

/** Copies handoffs outside the worktree and checks every copy. Returns the digest and target. */
export async function copyHandoffs(root: string, paths: string[], base: string, workspaceId: string): Promise<{ digest: string; target: string | null }> {
  const { files, digest } = await listHandoffs(root, paths);
  if (!files.size) return { digest, target: null };
  const parent = join(base, "handoffs", `w-${encodeURIComponent(workspaceId)}`);
  const target = join(parent, digest.slice(0, 16));
  const verify = async (directory: string) => {
    for (const [path, expected] of files) if (await hash(join(directory, path)) !== expected) throw new Error("mismatch");
  };
  try { await verify(target); return { digest, target }; } catch { /* Not copied yet, or incomplete. */ }
  const temporary = join(parent, `.${randomUUID()}.tmp`);
  try {
    for (const path of files.keys()) {
      await mkdir(dirname(join(temporary, path)), { recursive: true, mode: 0o700 });
      await copyFile(join(root, path), join(temporary, path));
    }
    await verify(temporary);
    await writeFile(join(temporary, "source.json"), JSON.stringify({ workspaceId, folder: root, copiedAt: new Date().toISOString() }), { mode: 0o600 });
    // An incomplete earlier copy keeps its own folder; it is never overwritten.
    await rename(target, `${target}.incomplete-${randomUUID().slice(0, 8)}`).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await rename(temporary, target);
    return { digest, target };
  } catch (error) {
    if (error instanceof Keep) throw error;
    throw new Keep("Handoffs could not be copied");
  } finally { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
}
