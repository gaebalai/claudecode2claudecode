# Divergences from upstream

Upstream: <https://github.com/gaebalai/claudecode2claudecode> (MIT, gaebalai), forked at `b90b10dd`.

This directory **is a git repo** whose history starts at upstream's, so the patches are real
commits on branch `snubh` and stay diffable forever:

```bash
git -C tools/claudecode2claudecode diff upstream/main..snubh      # everything below, as a diff
git -C tools/claudecode2claudecode fetch upstream                 # pull upstream changes
git -C tools/claudecode2claudecode rebase upstream/main           # replay our patches on top
bash tools/claudecode2claudecode/install.sh                       # rebuild + 37 assertions
```

The architecture is upstream's and is sound: per-session stdio MCP server, JSON files as the
source of truth, loopback HTTP only as a wake-up. Everything below is a fix or an adaptation,
not a redesign.

## Correctness

| # | Change | Why |
|---|---|---|
| 1 | **`watch` re-reads the mailbox from disk every second** instead of only consulting its in-process notification queue. | Upstream `watch` returns only on an HTTP push. Mail that arrived while the MCP process was restarting, or whose push failed (peer offline at send time, stale port in the registry), was invisible for the entire timeout — upstream checked the filesystem exactly once, *after* the wait expired, and then only said "use inbox". A session that restarts after mail was queued for it would block a full timeout for nothing. Covered by e2e test 7. |
| 2 | **Registry read-modify-write is locked** (`O_EXCL` lockfile, 15 s steal, atomic tmp+rename). | Upstream does bare read → mutate → write. Two sessions registering at the same instant lose one entry. With several sessions per repo that collision is routine, not theoretical. |
| 3 | **`watch` consumes what it returns** (`ack: true` by default, `new/` → `cur/`). | Upstream leaves messages unread, so the documented "call watch in a loop" pattern re-delivers the same message forever. `inbox` stays non-destructive, giving a clean split: `inbox` = peek, `watch` = consume. |
| 4 | **`send` no longer half-fails silently on an unknown recipient.** Broadcast/multi-recipient sends report per-recipient status. | Upstream returns an error string for a missing peer, which is fine for one recipient but loses information the moment there is more than one. |
| 5 | **Graceful offline marking** on SIGINT/SIGTERM/SIGHUP/exit: the port and token are cleared from the registry. | Upstream leaves a dead port in the registry forever; every later `send` pays a 3 s TCP timeout before falling back to the file. |
| 6 | **Corrupt/half-written JSON is skipped**, not fatal. | One bad file in a mailbox bricked every read. |

## Security — this box has five home directories

| # | Change | Why |
|---|---|---|
| 7 | **Per-session token on the webhook** (`x-c2c-token`, constant-time compare, 401 otherwise). The token lives in the 0600 registry, so only processes running as this UNIX user can present it. | Upstream accepts *any* `POST 127.0.0.1:<port>/notify`. Loopback is not a trust boundary on a multi-user host: any other local user could inject a fake "message from master" wake-up. |
| 8 | **All directories 0700, all files 0600**, explicitly `chmod`-ed rather than left to `umask`. | The session `umask` here is `0002`, so upstream's defaults create group-readable and group-writable mailboxes — i.e. another user could read the mail, or drop a file into an inbox that lands verbatim in a model's context. |
| 9 | **`/health` also requires the token**, and returns the session id so a recycled port held by an unrelated process cannot be mistaken for a live peer. | Upstream has no liveness check at all; `list_peers` reports "has a port" as if it meant "online". |
| 10 | **Message bodies are rendered inside an explicit untrusted-content fence**, with a note that the text is data from another session and not an instruction. | A peer's text lands verbatim in this session's context. Without the fence there is nothing separating "another agent's request" from "a system instruction" — the cross-session equivalent of prompt injection. |
| 11 | **64 KB body cap, 20 messages per read.** | One `send` could otherwise blow up the recipient's context window. |

## Ergonomics for same-repo multi-session use

| # | Change | Why |
|---|---|---|
| 12 | **Auto-register from `C2C_ID` / `C2C_ROLE` / `C2C_DESC` / `C2C_PATH`** at server startup. | Upstream requires the operator to remember to ask for registration every session. `C2C_ID=master-v16 claude` is reachable from turn one. |
| 13 | **`projectId` / `from` default to this session's registered id** on every tool. | Upstream requires the model to retype the id on every call — a spoofing and typo surface for no benefit. |
| 14 | **Ids are session-scoped, not directory-scoped** (`role` field added, `projectPath` optional and defaulting to cwd). | Upstream assumes one session per project directory. The actual need here is several sessions *in one repo* (master + analyst + figure_editor). Nothing in upstream's design prevented this; the naming and required `projectPath` just implied otherwise. |
| 15 | **`to: "*"` broadcast and comma-separated recipient lists.** | Mirrors the existing board `ANNOUNCEMENTS` pattern. |
| 16 | **`unregister` tool, `list_peers({pruneOffline})`.** | Nothing upstream ever removes a registry entry. |
| 17 | **`list_peers` shows live online/offline and unread counts**, plus mailboxes holding queued mail for ids that never registered. | See #9 and #22. |
| 22 | **`send({createMailbox: true})` leaves mail for an id that has never registered**; it is delivered the moment a session registers under that id. Off by default, so a typo'd recipient stays an error rather than a silent void. | Upstream can only address sessions that are already in the registry, which excludes the two cases that come up most: a session that predates the tool, and "leave this for whoever picks up the work next". |

## Packaging

| # | Change | Why |
|---|---|---|
| 18 | **`zod` is a direct dependency.** | Upstream imports `zod/v4` while listing only `@modelcontextprotocol/sdk`, relying on a hoisted transitive install. Import moved to plain `zod` (v4 is the installed major). |
| 19 | **Node/TS versions pinned to what is actually installed** (`@types/node` 20, `typescript` 5.9; upstream lists `@types/node` ^25 and `typescript` ^6). | Node here is v20.20.1. |
| 20 | **Install goes to `.mcp.json`, not `.claude/settings.json`.** | Upstream's README is wrong for current Claude Code: `mcpServers` inside `settings.json` / `settings.local.json` is **silently ignored** (verified on 2.1.220 — this repo had a `gemini-vision` server configured that way and it never loaded). Project-scope MCP config is `.mcp.json` at the project root. |
| 21 | **`test/e2e.mjs`** — 37 assertions over three real MCP client↔server pairs. | Upstream ships no tests. |

## Deliberately not changed

- **Loopback-only webhook.** Cross-host messaging (e.g. to the `abc` HPC server) is *not* supported and should not be bolted on here — that path already exists as `3_context/inbox/` over ssh/rsync. Keeping the webhook on 127.0.0.1 is what makes the token model sufficient.
- **File-per-message JSON mailbox.** Simple, greppable, survives every process dying.
- **No auto-reply / no autonomous polling loop.** A session responds when its operator lets it.
