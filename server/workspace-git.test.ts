import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findScratch, isScratch } from "./scratch-files";
import { inspectFolder, proveCommit } from "./workspace-git";
import { copyHandoffs, listHandoffs } from "./workspace-handoffs";
import { acquireCleanupLock, LOCK_NAME } from "./workspace-lock";

let base: string, remote: string, main: string, tree: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (path: string, text = "x\n") => writeFileSync(join(tree, path), text);
const commit = (path: string) => { put(path); git(tree, "add", path); git(tree, "commit", "-qm", path); return git(tree, "rev-parse", "HEAD"); };

beforeEach(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  for (const who of ["AUTHOR", "COMMITTER"]) { vi.stubEnv(`GIT_${who}_NAME`, "Test"); vi.stubEnv(`GIT_${who}_EMAIL`, "test@example.com"); }
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) vi.stubEnv(name, undefined);
  base = realpathSync(mkdtempSync(join(tmpdir(), "janitor-")));
  remote = join(base, "remote.git"); main = join(base, "main"); tree = join(base, "tree");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(base, "clone", "-q", remote, main);
  git(main, "checkout", "-qb", "main");
  writeFileSync(join(main, ".gitignore"), "handoffs/\nnode_modules/\n.env\n");
  git(main, "add", "."); git(main, "commit", "-qm", "start"); git(main, "push", "-q", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", "work", tree);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

describe("inspectFolder", () => {
  it("accepts a clean worktree with caches and lists its handoffs", async () => {
    mkdirSync(join(tree, "node_modules")); put("node_modules/a.js");
    mkdirSync(join(tree, ".husky", "_"), { recursive: true }); put(".husky/_/.gitignore", "*\n"); put(".husky/_/h");
    commit(".husky/pre-commit");
    mkdirSync(join(tree, "handoffs")); put("handoffs/next.md");
    expect(await inspectFolder(tree)).toEqual({ root: tree, head: git(tree, "rev-parse", "HEAD"), handoffs: ["handoffs"] });
  });
  it("lists caches inside a tracked handoffs folder as handoffs", async () => {
    mkdirSync(join(tree, "handoffs", "node_modules"), { recursive: true });
    put("handoffs/README.md"); git(tree, "add", "-f", "handoffs/README.md"); git(tree, "commit", "-qm", "h");
    put("handoffs/node_modules/review.md");
    const { handoffs } = await inspectFolder(tree);
    expect([...(await listHandoffs(tree, handoffs)).files.keys()]).toEqual(["handoffs/node_modules/review.md"]);
  });
  it("keeps untracked, changed, ignored and hidden files", async () => {
    put("notes.txt");
    await expect(inspectFolder(tree)).rejects.toThrow("untracked files: notes.txt");
    rmSync(join(tree, "notes.txt"));
    put(".env");
    await expect(inspectFolder(tree)).rejects.toThrow("Ignored files would be deleted: .env");
    rmSync(join(tree, ".env"));
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      git(tree, "update-index", `--${flag}`, ".gitignore");
      await expect(inspectFolder(tree)).rejects.toThrow("hidden from git status");
      git(tree, "update-index", `--no-${flag}`, ".gitignore");
    }
    put(".gitignore", "changed\n");
    await expect(inspectFolder(tree)).rejects.toThrow("Uncommitted");
  });
  it("treats dist as build output only beside a package manifest", async () => {
    writeFileSync(join(main, ".git", "info", "exclude"), "dist/\n*.tsbuildinfo\n");
    mkdirSync(join(tree, "dist")); put("dist/app.js"); put("tsconfig.tsbuildinfo");
    await expect(inspectFolder(tree)).rejects.toThrow("Ignored files would be deleted: dist");
    commit("package.json");
    expect((await inspectFolder(tree)).handoffs).toEqual([]);
  });
  it("keeps the main checkout, subfolders, submodules and unfinished operations", async () => {
    await expect(inspectFolder(main)).rejects.toThrow("main checkout");
    mkdirSync(join(tree, "sub"));
    await expect(inspectFolder(join(tree, "sub"))).rejects.toThrow("not the root");
    writeFileSync(join(git(tree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), "");
    await expect(inspectFolder(tree)).rejects.toThrow("in progress");
    rmSync(join(git(tree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"));
    git(tree, "update-index", "--add", "--cacheinfo", `160000,${git(tree, "rev-parse", "HEAD")},module`);
    mkdirSync(join(tree, "module")); git(tree, "commit", "-qm", "module");
    await expect(inspectFolder(tree)).rejects.toThrow("submodules");
  });
});

describe("proveCommit", () => {
  const marked = { marked: true, pullRequest: null };
  it("accepts a pushed commit and rejects a local one", async () => {
    const head = commit("a");
    await expect(proveCommit(tree, head, marked)).rejects.toThrow("not on the remote");
    git(tree, "push", "-q", "origin", "work");
    await proveCommit(tree, head, marked);
  });
  it("accepts a commit contained in a branch that moved on", async () => {
    const head = commit("a");
    commit("b"); git(tree, "push", "-q", "origin", "work");
    await proveCommit(tree, head, marked);
  });
  it("rejects a stale tracking ref whose remote branch is gone", async () => {
    const head = commit("a");
    git(tree, "push", "-q", "origin", "work");
    git(remote, "update-ref", "-d", "refs/heads/work");
    expect(git(tree, "rev-parse", "origin/work")).toBe(head);
    await expect(proveCommit(tree, head, marked)).rejects.toThrow("not on the remote");
  });
  it("accepts a squash-merged pull request after its branch is deleted", async () => {
    const head = commit("a");
    git(tree, "push", "-q", "origin", "HEAD:refs/pull/7/head");
    await proveCommit(tree, head, { marked: false, pullRequest: 7 });
    const later = commit("b");
    await expect(proveCommit(tree, later, { marked: false, pullRequest: 7 })).rejects.toThrow("not part of the merged pull request");
  });
  it("rejects an unreachable remote", async () => {
    git(tree, "remote", "set-url", "origin", join(base, "missing"));
    await expect(proveCommit(tree, git(tree, "rev-parse", "HEAD"), marked)).rejects.toThrow("could not be checked");
  });
});

describe("handoffs", () => {
  it("copies once and verifies the content", async () => {
    mkdirSync(join(tree, "handoffs")); put("handoffs/a.md", "one");
    const first = await copyHandoffs(tree, ["handoffs"], join(base, "data"), "../w/1");
    expect(readFileSync(join(first.target!, "handoffs/a.md"), "utf8")).toBe("one");
    expect(first.target!.startsWith(join(base, "data", "handoffs", "w-"))).toBe(true);
    expect(await copyHandoffs(tree, ["handoffs"], join(base, "data"), "../w/1")).toEqual(first);
    put("handoffs/a.md", "two");
    expect((await listHandoffs(tree, ["handoffs"])).digest).not.toBe(first.digest);
  });
  it("repairs an incomplete copy without overwriting it", async () => {
    mkdirSync(join(tree, "handoffs")); put("handoffs/a.md", "one");
    const { target } = await copyHandoffs(tree, ["handoffs"], base, "w");
    writeFileSync(join(target!, "handoffs/a.md"), "broken");
    await copyHandoffs(tree, ["handoffs"], base, "w");
    expect(readFileSync(join(target!, "handoffs/a.md"), "utf8")).toBe("one");
    expect(readdirSync(join(base, "handoffs", "w-w")).filter((n) => n.includes("incomplete"))).toHaveLength(1);
  });
  it("refuses links and copy errors", async () => {
    mkdirSync(join(tree, "handoffs")); put("handoffs/a.md");
    writeFileSync(join(base, "file"), "");
    await expect(copyHandoffs(tree, ["handoffs"], join(base, "file"), "w")).rejects.toThrow("could not be copied");
    symlinkSync("/etc/hosts", join(tree, "handoffs", "link"));
    await expect(copyHandoffs(tree, ["handoffs"], base, "w")).rejects.toThrow("link or special file");
  });
});

describe("cleanup lock", () => {
  const holder = `const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => {}, 1000);`;
  it("admits one owner at a time in this process", async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => acquireCleanupLock(base)));
    expect(all.filter(Boolean)).toHaveLength(1);
    await all.find(Boolean)!();
    const next = await acquireCleanupLock(base);
    expect(next).not.toBeNull();
    await next!();
  });
  it("waits for another process and is free as soon as that process dies", async () => {
    const child = spawn(process.execPath, ["--no-warnings", "-e", holder, join(base, LOCK_NAME)], { stdio: ["ignore", "pipe", "inherit"] });
    await once(child.stdout, "data");
    expect(await acquireCleanupLock(base)).toBeNull();
    child.kill("SIGKILL");
    await once(child, "exit");
    const release = await acquireCleanupLock(base);
    expect(release).not.toBeNull();
    await release!();
  });
  it("reports a file that is not a lock", async () => {
    writeFileSync(join(base, LOCK_NAME), "not a database".repeat(100));
    await expect(acquireCleanupLock(base)).rejects.toThrow();
  });
});

describe("scratch report", () => {
  it("lists only untracked notes and honours the allow file", async () => {
    mkdirSync(join(tree, "handoffs")); mkdirSync(join(tree, "tmp")); mkdirSync(join(tree, "src"));
    for (const path of ["PLAN.md", "tmp/run.sh", "src/debug.log", "src/ok.ts", "handoffs/NOTES.md"]) put(path);
    expect((await findScratch(tree))!.files).toEqual(["PLAN.md", "src/debug.log", "tmp/run.sh"]);
    put(".scratch-allow", "# kept\nsrc/*.log\n");
    git(tree, "add", "-f", "PLAN.md");
    expect((await findScratch(tree))!.files).toEqual(["tmp/run.sh"]);
    expect(await findScratch(base)).toBeNull();
    expect(isScratch("docs/PLANNING.md")).toBe(false);
  });
});
