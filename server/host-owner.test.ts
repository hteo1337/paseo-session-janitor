import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalHost, type JanitorHost } from "./host";

const captured = vi.hoisted(() => ({ config: undefined as any, socketPath: undefined as string | undefined }));
vi.mock("./transport", () => ({
  localWebSocketFactory: (socketPath?: string) => { captured.socketPath = socketPath; return () => { throw new Error("not used"); }; },
}));
vi.mock("@getpaseo/client/internal/daemon-client", () => ({
  DaemonClient: class {
    constructor(config: unknown) { captured.config = config; }
    async connect() {}
    async close() {}
    getConnectionState() { return { status: "connected" }; }
    getLastServerInfoMessage() { return { serverId: "owner-test", version: "0.23.2" }; }
    supportsBackgroundWorkspaces() { return true; }
    async fetchAgentHistory() { return { requestId: "test", entries: [], pageInfo: { hasMore: false, nextCursor: null } }; }
  },
}));

let home: string;
let host: JanitorHost | undefined;
const base = () => ({ pid: process.pid, serverId: "owner-test", listen: "127.0.0.1:6767" });
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "janitor-owner-test-")); captured.config = undefined; captured.socketPath = undefined; });
afterEach(async () => { await host?.close(); host = undefined; await rm(home, { recursive: true, force: true }); });

it("connects through the owner endpoint without a local credential", async () => {
  const ownerEndpoint = join(home, "owner.sock");
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ...base(), ownerEndpoint }));
  host = await openLocalHost(home, process.pid);
  expect(captured.socketPath).toBe(ownerEndpoint);
  expect(captured.config.url).toBe("ws://localhost/ws");
  expect(captured.config.localCredential).toBeUndefined();
  await expect(host.children("missing")).resolves.toEqual([]);
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ...base(), ownerEndpoint: join(home, "other.sock") }));
  await expect(host.children("missing")).rejects.toThrow(/daemon changed/);
});

it("uses the legacy local credential when the owner endpoint is absent", async () => {
  await writeFile(join(home, "paseo.pid"), JSON.stringify(base()));
  const credential = "a".repeat(43);
  await writeFile(join(home, "local-credential"), credential + "\n");
  host = await openLocalHost(home, process.pid);
  expect(captured.socketPath).toBeUndefined();
  expect(captured.config.url).toBe("ws://127.0.0.1:6767/ws");
  await expect(captured.config.localCredential()).resolves.toBe(credential);
  await rm(join(home, "local-credential"));
  await expect(captured.config.localCredential()).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects an empty owner endpoint", async () => {
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ ...base(), ownerEndpoint: "" }));
  await expect(openLocalHost(home, process.pid)).rejects.toThrow(/Cannot find this daemon/);
});
