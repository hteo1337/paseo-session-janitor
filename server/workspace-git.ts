import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];
const GENERATED = new Set(["node_modules", "__pycache__", ".gocache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".DS_Store", ".turbo", ".next", ".parcel-cache", ".vite", ".svelte-kit", ".coverage", "expo-env.d.ts"]);
const MANIFESTS = ["package.json", "pyproject.toml", "setup.py"];

/** A reason to keep a workspace. Its message is shown to the user. */
export class Keep extends Error {}
export interface FolderState { root: string; head: string; handoffs: string[] }

function environment(): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") || key.startsWith("GIT_CONFIG_") || key.startsWith("GIT_SSH")));
  return { ...clean, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}
export async function git(cwd: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout } = await execute("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: environment(), timeout, maxBuffer: 128 * 1024 * 1024 });
  return stdout;
}
async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
/** `dist` counts as build output only beside a tracked package manifest. */
async function buildOutput(root: string, parts: string[]): Promise<boolean> {
  const at = parts.indexOf("dist");
  if (at < 0) return false;
  const beside = MANIFESTS.map((name) => [...parts.slice(0, at), name].join("/"));
  return Boolean(await git(root, ["ls-files", "-z", "--", ...beside.map((path) => `:(top,literal)${path}`)]));
}
const list = (output: string) => output.split("\0").filter(Boolean);
export function names(files: string[]): string {
  return files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
}

/** Reads one worktree without changing it. Throws Keep when archiving could lose something. */
export async function inspectFolder(folder: string): Promise<FolderState> {
  const root = await realpath(folder).catch(() => { throw new Keep("The folder cannot be read"); });
  const [top, gitDir, commonDir] = (await git(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"])).split("\n");
  if (!top || await realpath(top) !== root) throw new Keep("The folder is not the root of a git worktree");
  if (!gitDir || !commonDir || await realpath(gitDir) === await realpath(commonDir)) throw new Keep("The folder is a main checkout, not a worktree");
  for (const name of IN_PROGRESS) if (await exists(join(gitDir, name))) throw new Keep("A merge, rebase or similar git operation is in progress");
  if (await exists(join(gitDir, "index.lock"))) throw new Keep("Git is working in this folder");
  if (await exists(join(gitDir, "locked"))) throw new Keep("The git worktree is locked");
  const changes = list(await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]));
  if (changes.length) throw new Keep(`Uncommitted or untracked files: ${names(changes.map((line) => line.slice(3)))}`);
  // Hidden flags make git status skip local edits; lowercase and S mark them.
  const tracked = list(await git(root, ["ls-files", "-v", "-s", "-z"]));
  if (tracked.some((line) => /^[a-zS] /.test(line))) throw new Keep("Some tracked files are hidden from git status");
  if (tracked.some((line) => /^. 160000 /.test(line))) throw new Keep("The repository uses submodules");
  const ignored = list(await git(root, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"])).map((path) => path.replace(/\/$/, ""));
  const handoffs: string[] = [];
  const valuable: string[] = [];
  for (const path of ignored) {
    const parts = path.split("/");
    if (parts.includes("handoffs")) { handoffs.push(path); continue; }
    if (parts.some((part, i) => GENERATED.has(part) || (part === ".husky" && parts[i + 1] === "_")) || path.endsWith(".tsbuildinfo")) continue;
    if (await buildOutput(root, parts)) continue;
    valuable.push(path);
  }
  if (valuable.length) throw new Keep(`Ignored files would be deleted: ${names(valuable)}`);
  return { root, head: (await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim(), handoffs: handoffs.sort() };
}

async function contains(root: string, commit: string, tip: string): Promise<boolean> {
  if (commit === tip) return true;
  try { await git(root, ["merge-base", "--is-ancestor", commit, tip]); return true; } catch { return false; }
}
/** Asks the remotes now; tracking refs alone can name branches that no longer exist. */
export async function proveCommit(root: string, head: string, evidence: { marked: boolean; pullRequest: number | null }): Promise<void> {
  const remotes = (await git(root, ["remote"])).split("\n").filter(Boolean).slice(0, 3);
  if (!remotes.length) throw new Keep("The repository has no remote");
  let unreachable = false;
  for (const remote of remotes) {
    let output: string;
    const pullRef = evidence.pullRequest === null ? null : `refs/pull/${evidence.pullRequest}/head`;
    try { output = await git(root, ["ls-remote", remote, "refs/heads/*", ...(pullRef ? [pullRef] : [])], 45_000); }
    catch { unreachable = true; continue; }
    const live = new Map(output.split("\n").filter(Boolean).map((line) => { const [sha, ref] = line.split("\t"); return [ref!, sha!] as const; }));
    const pullHead = pullRef ? live.get(pullRef) : undefined;
    if (pullHead && await contains(root, head, pullHead)) return;
    if (!evidence.marked) continue;
    for (const [ref, sha] of live) if (ref.startsWith("refs/heads/") && sha === head) return;
    const prefix = `refs/remotes/${remote}/`;
    const tracking = await git(root, ["for-each-ref", `--contains=${head}`, "--format=%(refname) %(objectname)", prefix]);
    for (const line of tracking.split("\n").filter(Boolean)) {
      const [ref, sha] = line.split(" ");
      if (live.get(`refs/heads/${ref!.slice(prefix.length)}`) === sha) return;
    }
  }
  if (unreachable) throw new Keep("A remote could not be checked");
  throw new Keep(evidence.marked ? "The last commit is not on the remote" : "The last commit is not part of the merged pull request");
}
