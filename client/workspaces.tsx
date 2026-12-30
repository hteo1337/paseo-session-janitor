import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { workspaceScanRpc, workspaceStatusRpc, type WorkspaceStatus } from "../shared/workspaces";

const states: Record<WorkspaceStatus["state"], string> = {
  unavailable: "Requires Paseo 0.23 or later on this host.",
  off: "Off. Choose Preview in Settings to see what would be archived.",
  starting: "The first check is running…",
  preview: "Preview. Nothing is archived.",
  on: "On. Finished workspaces are archived without force.",
  error: "Paused because of an error.",
};
const labels = { ready: "Ready", waiting: "Waiting", skipped: "Kept" } as const;
const when = (value: string) => new Date(value).toLocaleString();

export function WorkspaceSection({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const client = useQueryClient();
  const read = useRpc(workspaceStatusRpc);
  const scan = useRpc(workspaceScanRpc);
  const query = useQuery({ queryKey: ["janitor", "workspaces"], queryFn: () => read({}), refetchInterval: 10_000 });
  const check = useMutation({ mutationFn: () => scan({}), onSuccess: () => client.invalidateQueries({ queryKey: ["janitor", "workspaces"] }) });
  const { colors } = theme;
  const text = { color: colors.foreground };
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const card = { gap: 4, padding: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, borderRadius: 8 };
  const data = query.data;
  const active = data?.state === "preview" || data?.state === "on" || data?.state === "error";
  const busy = check.isPending || Boolean(data?.scanning);
  return <View style={{ gap: 8 }}>
    <Text style={{ ...text, fontSize: 18, fontWeight: "600" }}>Finished workspaces</Text>
    <Text style={muted}>{data ? states[data.state] : query.isError ? "Could not load workspaces." : "Loading…"}</Text>
    {!!data?.error && <Text style={text}>{data.error}</Text>}
    {check.isError && <Text style={text}>Could not start the check. Try again.</Text>}
    {active && <>
      <Text style={muted}>{data.counts.ready} ready · {data.counts.waiting} waiting · {data.counts.skipped} kept · {data.counts.notDone} not finished{data.lastScanAt ? ` · checked ${when(data.lastScanAt)}` : ""}</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => check.mutate()} style={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 6, opacity: busy ? 0.5 : 1 }}>
        <Text style={text}>{busy ? "Checking…" : "Check workspaces"}</Text>
      </Pressable>
      {data.rows.map((row) => <View key={row.id} style={card}>
        <Text style={{ ...text, fontWeight: "600" }}>{row.title}</Text>
        <Text style={text}>{labels[row.outcome]}: {row.reason}{row.dueAt ? ` (until ${when(row.dueAt)})` : ""}</Text>
        <Text style={muted}>{row.trigger === "merged" ? "Pull request merged" : "Marked as done"} · {row.folder}</Text>
      </View>)}
    </>}
    {!!data?.scratch.length && <>
      <Text style={{ ...text, fontWeight: "600" }}>Notes left in repositories</Text>
      {data.scratch.map((item) => <Text key={item.id} style={muted}>{item.folder}: {item.files.join(", ")}{item.total > item.files.length ? ` and ${item.total - item.files.length} more` : ""}</Text>)}
    </>}
    {!!data?.events.length && <>
      <Text style={{ ...text, fontWeight: "600" }}>Workspace log</Text>
      {data.events.map((event, i) => <Text key={`${event.id}-${event.at}-${i}`} style={muted}>{when(event.at)} · {event.event} · {event.folder} · {event.detail}</Text>)}
    </>}
  </View>;
}
