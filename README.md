# session-janitor

Clean up finished Paseo subagents and archived sessions without keeping a separate cleanup script running.

## What it does

- Archives finished, failed, or closed subagents after **6 hours** of inactivity. Their parents must also be quiet.
- Deletes archived subagents after **3 days**. By default, every parent must already be archived.
- Deletes archived main sessions after **3 days**. Main sessions are never archived automatically.
- Provides **Delete this session…** in the Command Center. Review the session and its children, then type `DELETE` to remove them immediately.
- Lets you protect a session and its children, or postpone cleanup for 24 hours.
- Shows scheduled actions, reasons for keeping a session, and recent cleanup results.

All timing values can be changed in settings. The plugin starts in **preview mode**. Automatic archiving and deletion stay off until you enable them.

## Install

Requires the **stable Paseo 0.11.4 or later** daemon and app. On the daemon machine:

```sh
paseo plugin install github:sm1ee/paseo-session-janitor --ref v0.1.6
```

Open **session-janitor** in the sidebar above the workspace list, alongside Session triage. Use **Settings** at the top of its screen to change cleanup rules. Review **All sessions** to see exclusions, then open **Settings → Plugins → session-janitor** to enable automatic cleanup.

The sidebar shortcut is hidden in the iOS and Android apps. Use **Open session-janitor** in the Command Center to open it there.

Existing archives receive a full retention period when automation is enabled. Disabling and re-enabling automation starts that period again. Turning it off does not restore sessions already deleted.

## Cleanup rules

The daemon checks every five minutes, including when the app is closed. Refreshing a large session directory runs in the background, so the screen stays responsive. Finished means Paseo reported a completed or failed turn, or the runtime is closed. An idle session alone does not qualify.

On Paseo 0.12, the inventory includes background workspaces, their sessions, and archived children. Parent activity and workspace pins remain part of the cleanup checks.

Paseo omits live turn details for stored sessions. The adapter accepts stored idle, error, and closed records without starting a provider. Stored running or initializing records stay protected. A finished child still waits for the configured quiet period and an inactive parent. The subagent count in Paseo includes every unarchived child, including those waiting for these checks.

Before each operation, the plugin checks the session, its parent chain, open tabs, pending permissions, and child sessions again. A session with an active or unknown parent is kept. Child sessions are handled before their parents. A reconnect requires another observation before automatic changes resume.

Protection and postponement apply to the whole descendant tree. Open session tabs and pinned active workspaces are excluded from automatic cleanup. Once the plugin observes a pinned workspace, it remembers the exclusion if the workspace is later archived. Pins on workspaces already archived before the plugin first saw them are not exposed by Paseo; use **Protect** for those sessions.

Paseo does not report whether a parent has finished using a result. The archive delay is an inactivity rule. Permanent subagent deletion therefore waits for archived parents by default. You can turn that requirement off; the configured inactivity delay then applies to every parent instead.

Manual deletion can remove an unarchived main session. It includes the visible Paseo-managed child tree, blocks active sessions, pending approvals, protected sessions, and open child tabs, and expires the confirmation after five minutes. The selected main session's own tab may remain open. A changed tree requires a new review. Confirmed deletion runs in the background and reports progress. A single deletion is limited to 50 sessions; larger trees must be cleaned in smaller branches. If part of a deletion succeeds before another session changes, the remaining sessions are kept and the screen reports how many were deleted.

Paseo 0.11 and 0.12 do not offer a conditional delete or archive request. The plugin rechecks immediately before sending a request, but those reads and the mutation are separate operations.

## Finished workspaces

On Paseo 0.23 or later, session-janitor can also archive finished workspaces. Archiving a workspace removes its worktree folder. The setting **Archive finished workspaces** has three values:

- **Off** (default): no checks.
- **Preview**: lists each finished workspace and the reason it would be kept or archived. Changes nothing.
- **On**: archives through Paseo, never with force, at most five workspaces every five minutes.

A workspace is finished when its pull request is merged, or when an agent marks it. To mark it, an agent calls the Paseo tool `update_workspace` for its own workspace with `metadata: { "session-janitor.done": true }`. Set the key to `null` to remove the mark. The end of a turn is not a signal.

A finished workspace is archived only when all of these are true:

- Paseo created the worktree. It is not pinned, and no other workspace or installed plugin uses the folder.
- No session in the workspace or folder, and no session they started, is running, waiting for input, protected, postponed, or held for recovery.
- No terminal, workspace script, or program outside Paseo uses the folder.
- `git status` is clean, and no merge or rebase is in progress. Repositories with submodules are kept.
- The only ignored files are known caches, such as `node_modules`, build output in `dist` beside a package manifest, and `handoffs` folders. Any other ignored file, such as `.env`, keeps the workspace.
- The last commit is in a live remote branch or, for a merged pull request, in that pull request.
- Nothing changed for the grace period, 30 minutes by default. A new commit, message, or session activity starts it again.

Before it archives, the plugin copies `handoffs` folders to its data directory, verifies the copies, and repeats the checks. If Paseo reports a warning, the workspace stays and is tried again after an hour. Open session tabs do not keep a workspace.

After each turn, the plugin also lists untracked notes, plans, and logs that the turn left in the repository. It does not move them. Put exceptions in `.scratch-allow`, one pattern per line.

Other cleanup tools on the same host can share the lock `workspace-cleanup.lock` in the Paseo home. Open it as a SQLite database, run `BEGIN EXCLUSIVE`, and keep the connection open while you clean. The operating system releases the lock when the process ends. Do not delete the file.

Start with **Preview** for a few days, read the reasons, and then choose **On**. A program that has another working directory or belongs to another user cannot be seen, and a merged pull request is known only after Paseo has loaded the workspace's git state.

## What gets deleted

Permanent deletion removes the session's **Paseo record and Paseo conversation history**. It does not delete project directories, files, worktrees, or workspaces. Only [workspace cleanup](#finished-workspaces), which is off by default, removes worktree folders. Provider CLI history may remain in that provider's own storage.

This plugin manages sessions created through Paseo. Subagents created privately inside a provider CLI are outside its scope. Removing the plugin does not restore deleted records.

The plugin writes a receipt before each mutation and verifies the result afterwards. An uncertain operation is excluded from automatic retries until its result can be verified. Recent history is capped at 100 entries; unresolved receipts are retained separately. Review a kept session manually if a receipt remains unresolved.

## Local data

session-janitor 0.1.2+ reads the paired session-recovery plugin's local protection list. Sessions with pending recovery and their descendants are kept. Dismiss or exclude the recovery candidate to release that protection. An unreadable or mismatched protection list pauses cleanup. Other cleanup tools do not share this integration.

Settings are shared by clients connected to the same host. Session metadata, protection choices, postponements, observations, and cleanup receipts stay under that daemon's `plugin-data/paseo-session-janitor/` directory with owner-only file permissions. No prompts or conversation bodies are read by the plugin. It sends no data to an external service.

Paseo's local credential is read only to authenticate to the plugin's own daemon. It is not copied into settings or logs. The plugin accepts only a local socket or loopback listener and checks the daemon identity. A worker lock prevents two installations from cleaning the same daemon at once.

Permanent deletion and background startup currently use the version-pinned `@getpaseo/client` adapter because Paseo's public plugin SDK does not expose those operations. Stable Paseo 0.11.4 or later is accepted when the required daemon capabilities are present. Prereleases, malformed versions, and missing capabilities pause cleanup.

A Paseo update does not normally require a plugin update. Changes to the daemon adapter or newly required SDK features may need one. CI checks the 0.11.4, 0.12.0, and 0.13.0 plugin SDKs.

If another cleanup script is installed, review its policy before enabling this plugin. session-janitor does not disable or change other cleaners.

The manifest declares only `>=0.11.4`, without a minor-version upper bound. Compatibility is checked with Paseo 0.11.4, 0.12.0, and 0.13.0. Newer stable daemons are accepted when the required capabilities are present; a future breaking API change may still need a plugin update. SDK and runtime dependencies remain pinned for reproducible builds.

Workspace cleanup keeps its own files in the plugin data directory that Paseo assigns: `workspaces.json` (state), `workspaces.log` (each new decision as a JSON line, rotated at 2 MB), and `handoffs/` (copies, never deleted automatically).

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Tests use an in-memory host and temporary plugin-owned files. They never delete existing Paseo sessions.

## Screenshots

![session-janitor in the sidebar](assets/navigation.png)

![session-janitor settings](assets/settings.png)

Captured from Paseo and cropped to omit host and session details.
