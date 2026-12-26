<p align="center">
  <img src="assets/icon.png" width="128" height="128" alt="omp-discord-rpc icon">
</p>

# omp-discord-rpc

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)
[![Version](https://img.shields.io/github/v/release/Handy-Wibowo/omp-discord-rpc)](https://github.com/Handy-Wibowo/omp-discord-rpc/releases)

Discord Rich Presence for **[omp](https://omp.sh)** — and for **[Tern](https://tern.sh)**, which runs omp natively. Your Discord profile shows what omp is doing, which model it is using, the thinking effort, and the tokens used, aggregated across every running omp session on your computer. It ships with a Tern widget and palette commands, plus `/discord-rpc` inside omp.

```
Playing omp
Thinking
DeepSeek v4.1 Flash · max · 66.9M tokens · 2 sessions
```

## Discord cards

| Mini profile | Full activity card |
| --- | --- |
| <img src="assets/discord-mini.png" width="380" alt="Discord mini profile showing Playing omp, Idle, DeepSeek v4.1 Flash, max, tokens and timer"> | <img src="assets/discord-full.png" width="380" alt="Discord full activity card showing Playing omp, Thinking, DeepSeek v4.1 Flash, max, tokens, 2 sessions and timer"> |
| Compact card when hovering a user in Discord — status and fields can truncate. | Full card in the profile's Current activity — all fields visible. |

## Features

- **One Rich Presence for every omp session.** A small background daemon aggregates all running omp processes (Tern tabs, terminals, editors) into one Discord activity: the newest session's activity (`Thinking`, `Editing files`, `Running tests`, `Working with git`, `Browsing the web`, …, or `Idle`), the model and thinking effort, total tokens across all omp sessions, and a session timer. With more than one session running, the state line adds `· N sessions`.
- **Total tokens, whole session.** Tokens count `input + output + cacheWrite + cacheRead` across every running session, including turns from before the plugin was loaded (read from the session history). Multiple sessions are summed.
- **Idle stays visible.** When a turn ends the daemon publishes `Idle` and re-sends the unchanged status every 15 s (`OMP_DISCORD_RPC_HEARTBEAT_MS`) so Discord keeps showing it while omp waits.
- **Short model names.** Hyphenated model ids are prettified for Discord (`DeepSeek-v4-1-flash-1214` → `DeepSeek v4.1 Flash`); set `short_model = false` to keep the raw name.
- **Subagent awareness.** While subagents run, the state line adds `1 subagent` / `2 subagents`, and their tokens count toward the total.
- **Tern widget.** `Discord: Thinking`, `Discord: idle`, `Discord: off`, `Discord: offline`, `Discord: no session`, with a hover card (activity, model, tokens, subagents). Add it from the widget bar's **Edit widgets…** as **Discord RPC**.
- **Tern palette commands.** *Discord RPC: Status*, *Discord RPC: Toggle on/off*, *Discord RPC: Switch display name (omp / Tern)*, *Discord RPC: Set large image…*, *Discord RPC: Set application ID…*.
- **omp command.** `/discord-rpc` (`status`), `/discord-rpc on`, `/discord-rpc off`, `/discord-rpc id <application_id>`, `/discord-rpc name <text|reset>`.
- **Custom large image.** Defaults to this repo's icon; set any `https://` image URL or uploaded Rich Presence asset key with the Tern palette command **Discord RPC: Set large image…** or `omp plugin config set omp-discord-rpc large_image <value>`.
- **No dependencies and no third-party network calls.** The only network-like traffic is Discord's local IPC socket.

## Requirements

- [omp](https://omp.sh) v19.8 or newer (Tern's bundled omp works).
- Discord desktop app running on the **same computer** as omp and logged in. It does not work over SSH or in WSL because Discord's IPC pipe is local.
- [Tern](https://tern.sh) is optional, only for the widget and palette commands.
- [Bun](https://bun.sh) is only needed to run the tests.

## Install

From GitHub:

```sh
omp plugin install github:Handy-Wibowo/omp-discord-rpc
tern plugin install github.com/Handy-Wibowo/omp-discord-rpc/tern-plugin   # optional Tern widget + palette
```

Or from a local clone:

```sh
git clone https://github.com/Handy-Wibowo/omp-discord-rpc.git
cd omp-discord-rpc
omp plugin link .
tern plugin link ./tern-plugin   # optional Tern widget + palette
```

Sessions that were already running before the install do not load the plugin: start a new omp session, run `/reload` in an existing one, or restart the Tern omp chat. The background daemon needs no manual start — it is spawned on demand by the first omp session with a valid application ID.

## Set the Discord application ID

Discord Rich Presence needs a Discord application ID. Pick one:

1. **Create your own app** (one minute): open <https://discord.com/developers/applications> → **New Application** → copy the **Application ID** (17–20 digits). The name you give it is only the fallback; the plugin sets the shown name to `omp` (`app_name` changes it). Then set it in any of these ways:
   - omp: `/discord-rpc id <ID>`
   - Tern palette: **Discord RPC: Set application ID…**
   - shell: `omp plugin config set omp-discord-rpc client_id <ID>`
   - env: `OMP_DISCORD_RPC_CLIENT_ID=<ID>`
2. **Or reuse the public "Oh My Pi" app ID** that the community plugin [oldschoola/omp-discord-presence](https://github.com/oldschoola/omp-discord-presence) ships as its default: `1513103116684361829` (`omp plugin config set omp-discord-rpc client_id 1513103116684361829`).

The Discord desktop app must be running on the same computer as omp.

## Commands

### omp

| Command | Effect |
| --- | --- |
| `/discord-rpc` or `/discord-rpc status` | Show connection state, current activity and settings. |
| `/discord-rpc on` / `off` | Enable or disable presence for this omp process (persisted in `config.json`). |
| `/discord-rpc id <application_id>` | Validate and save the Discord application ID. |
| `/discord-rpc name <text>` | Set the name shown after "Playing" (up to 64 characters). |
| `/discord-rpc name` | Toggle between `omp` and `Tern`. |
| `/discord-rpc name reset` | Restore the default name (`omp`). |

### Tern palette

| Command | Effect |
| --- | --- |
| **Discord RPC: Status** | Toast with connection state and the current activity line. |
| **Discord RPC: Toggle on/off** | Writes `enabled` to `config.json`; running omp sessions pick it up within seconds. |
| **Discord RPC: Switch display name (omp / Tern)** | Toggles `app_name` between `omp` and `Tern` in `config.json`. |
| **Discord RPC: Set large image…** | Prompts for an `https://` image URL or uploaded Rich Presence asset key; empty resets to the default repo icon. Writes `large_image` to `config.json`. |
| **Discord RPC: Set application ID…** | Prompts for the 17–20 digit ID and writes `client_id` to `config.json`. |

Widget states: `Discord: <activity>` (working, accent), `Discord: idle`, `Discord: off` (disabled), `Discord: no session` (no omp running), `Discord: set app ID` (missing/invalid ID), `Discord: offline` (Discord not running or IPC refused). The widget reads `state.json` on this computer, so it shows presence for omp sessions running on the same computer as Tern (a remote-host pane's Discord presence lives on that host).

## Configuration

Set with `omp plugin config set omp-discord-rpc <key> <value>`, or edit the manifest defaults in `package.json`. Precedence: environment variables > shared `~/.omp/discord-rpc/config.json` (written by Tern's palette and `/discord-rpc`) > omp plugin config > defaults.

| Key | Default | Meaning |
| --- | --- | --- |
| `client_id` | *(none)* | Discord application ID (17–20 digits). Env: `OMP_DISCORD_RPC_CLIENT_ID`. |
| `enabled` | `true` | Publish presence. Env: `OMP_DISCORD_RPC_ENABLED`. |
| `app_name` | `omp` | Name shown after "Playing". Set with `/discord-rpc name <text>` or the Tern palette switch. Env: `OMP_DISCORD_RPC_APP_NAME`. |
| `show_project` | `false` | Include the workspace folder name in the state line. |
| `show_model` | `true` | Include the model name and (if `show_effort`) thinking effort. |
| `show_effort` | `true` | Include the thinking effort next to the model. |
| `show_tokens` | `true` | Include total tokens (input + output + cache writes + cache reads) across all running omp sessions. |
| `show_files` | `false` | Show file basenames in activity text (`Editing tracker.ts` instead of `Editing files`). |
| `short_model` | `true` | Shorten hyphenated model ids (`DeepSeek v4.1 Flash` instead of `DeepSeek-v4-1-flash-1214`). |
| `show_buttons` | `true` | Show the "Oh My Pi" link button on the Discord activity. |
| `large_image` | `https://raw.githubusercontent.com/Handy-Wibowo/omp-discord-rpc/main/assets/icon.png` | Large image URL or uploaded Rich Presence asset key. Defaults to this repo's icon. Empty hides it. Also settable via Tern palette **Discord RPC: Set large image…** (stored in shared `config.json`, which wins over plugin config). |

Other env vars: `OMP_DISCORD_RPC_DIR` (state folder, default `~/.omp/discord-rpc`), `OMP_DISCORD_RPC_IPC_PATH` (override Discord socket path), `OMP_DISCORD_RPC_HEARTBEAT_MS` (idle re-send interval, default `15000`, minimum `5000`).

## Privacy

By default Discord receives: the activity category (never prompts, commands, or file paths), the model name, the token count, and thread/subagent counts. Project names and file basenames are off unless you enable `show_project` / `show_files`. Edit prompts, command lines, file contents, and full paths are never sent.

All shared state lives in `~/.omp/discord-rpc/` (`%USERPROFILE%\.omp\discord-rpc` on Windows): `sessions/<pid>.json` per omp process, `daemon.lock`, `state.json` for the Tern widget, `config.json`, and `rpc.log` for errors.

## How it works

```
omp process 1 ─┐  ~/.omp/discord-rpc/sessions/<pid>.json   ┌─ Discord IPC pipe ── Discord desktop
omp process 2 ─┼──►  DiscordDaemon (one per user)  ─────────┘
omp in Tern   ─┘           │
                           └─► state.json ──► Tern widget / palette toasts
```

- `src/extension.ts` + `src/tracker.ts` — the omp plugin: tracks each main session through `session_start`, `input`, `before_agent_start`, `agent_start`, tool events, `message_end`, `agent_end`, compaction/retry, `session_switch` / `session_branch` / `session_shutdown`; seeds the token count from the session history, counts running subagents and new tokens; writes the process session file and heartbeats it every 3 s.
- `src/daemon.ts` — started detached on demand (`process.execPath` with `BUN_BE_BUN=1`, so the omp binary runs the TypeScript daemon) when a session has a valid ID; holds the single Discord IPC connection, picks the most relevant session (working first, then most recently prompted), throttles updates to stay under Discord's 5-per-20 s limit, re-sends an unchanged activity every 15 s as a keepalive, and exits a few seconds after the last session disappears.
- `src/discord.ts` — minimal Discord local RPC client (handshake, `SET_ACTIVITY`, `PING`/`PONG`, `CLOSE`, reconnect) over the Windows named pipe or macOS/Linux unix socket, including Flatpak/Snap paths.
- `src/presence.ts` — pure rendering of the activity payload and privacy/truncation/model-label rules.
- `src/settings.ts` — settings precedence and shared `config.json`.
- `src/state.ts` — session/state/lock file layout and atomic IO.
- `tern-plugin/window.luau` — Tern widget + palette commands reading `state.json` and writing `config.json`.
- `test/` — Bun tests, including a fake Discord IPC server.

## Troubleshooting

- **Tern says “no active omp session”** — no omp process started after the install is publishing. Start a new omp chat or run `/reload` in an existing session; omp sessions that were already open before the install never loaded the extension.
- **Nothing shows in Discord** — check Discord desktop is open and **Settings → Activity Privacy → Share your activity** is on. Run `/discord-rpc status` in omp or **Discord RPC: Status** in Tern. Read `~/.omp/discord-rpc/rpc.log` and `state.json`.
- **`Invalid Client ID`** — the `client_id` is wrong; copy the Application ID from the Discord developer portal.
- **`client_id must be the 17-20 digit...`** — a malformed ID was set; fix with `/discord-rpc id <ID>`.
- **`Error` / not connected while Discord is open** — restart Discord; the daemon retries every 2 s automatically. If it persists, delete `~/.omp/discord-rpc/daemon.lock`.
- **Two omp installs / many sessions** — one daemon serves all omp processes of the same user; a new session is shown after its first event or heartbeat (≤ 3 s) and working sessions always win over idle ones.
- **Token count looks low** — the count covers each running session's full history, including turns from before the plugin was installed, and is summed across all running sessions. Only sessions running with the plugin loaded are counted; sessions that predate the install need `/reload` or a restart.

## Development

```sh
bun test
tern plugin test tern-plugin
```

Tests cover the Discord IPC protocol against a fake Discord server, presence rendering/privacy, settings precedence, the daemon (aggregation, throttling, heartbeat, reconnect, failure/linger) and the tracker. The Tern plugin's headless scenario renders the widget and the status toast.

Release checklist: bump `version` in `package.json`, `tern-plugin/plugin.toml`, and both `marketplace.json` files, run the tests, tag `vX.Y.Z`, and publish a GitHub release.

## Related projects

- [aerialascent/omp-rpc](https://github.com/aerialascent/omp-rpc) — Discord Rich Presence for omp (daemon, model/tokens/activity, no Tern integration, requires your own app ID).
- [oldschoola/omp-discord-presence](https://github.com/oldschoola/omp-discord-presence) — Discord Rich Presence for omp with a shipped default app ID, project/context/file details, `/discord-presence` command.
- [CarterMcAlister/omp-discord-bridge](https://github.com/CarterMcAlister/omp-discord-bridge) — two-way Discord bot gateway for omp sessions (different purpose).

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

This project is licensed under the **MIT + No Capture License (MITNC-1.1)**, a source-available (not OSI open-source) license. See [`LICENSE`](LICENSE) for the full terms. In short: MIT-style rights for everyone who is not an Excluded Party, plus a reservation of text-and-data-mining rights against AI labs that restrict public research while keeping internal models unrestricted, or VIP-gate frontier models.

`SPDX-License-Identifier: LicenseRef-MITNC-1.1`

MITNC-1.1 © [The Shop](https://github.com/the-shop/mitnc); this project's copyright is Handy Wibowo.
