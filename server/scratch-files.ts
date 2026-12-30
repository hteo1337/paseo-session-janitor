import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./workspace-git";

const FILES = ["PLAN.md", "PLAN[-_]*.md", "NOTES.md", "NOTES[-_]*.md", "SCRATCH*.md", "CHECKLIST-*.md", "*.scratch.*", "tmp_*", "*.log", "nohup.out", "*.local.md", "*.local.txt"];
const FOLDERS = ["scratch", ".scratch", ".*-scratch", "tmp", ".tmp", ".agent", ".artifacts"];
const EXEMPT = new Set(["handoffs", "fixtures", "__fixtures__", "testdata"]);
const pattern = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
const files = FILES.map(pattern);
const folders = FOLDERS.map(pattern);

export function isScratch(path: string): boolean {
  const parts = path.split("/");
  const name = parts.pop()!;
  return !parts.some((part) => EXEMPT.has(part)) && (files.some((p) => p.test(name)) || parts.some((part) => folders.some((p) => p.test(part))));
}
/** Untracked notes and logs that a turn left inside the repository. Nothing is moved. */
export async function findScratch(cwd: string): Promise<{ root: string; files: string[] } | null> {
  let root: string;
  try { root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trimEnd(); } catch { return null; }
  const untracked = (await git(root, ["ls-files", "-o", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  let allowed: RegExp[] = [];
  try {
    allowed = (await readFile(join(root, ".scratch-allow"), "utf8")).split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map(pattern);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return { root, files: untracked.filter((path) => isScratch(path) && !allowed.some((p) => p.test(path))).sort() };
}
