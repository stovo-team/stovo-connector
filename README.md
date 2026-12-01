# Stovo Connector

A locally run bridge between **Stovo Messenger** and the local Codex CLI. The connector authenticates directly to Messenger using a dedicated Messenger account, listens to its Socket.IO events, and sends replies through Messenger's REST API. Stovo Insight is a separate MCP service and is not used by this bridge.

## Requirements

- Node.js 22 or later and npm.
- Stovo Messenger REST and Socket.IO services reachable from this machine.
- A dedicated Messenger user account for the bridge and its access/refresh tokens.
- Codex CLI with local `app-server` stdio support.
- Managed Codex policy installed at `/etc/codex/requirements.toml` before starting.

## Setup

```sh
mkdir -p my-stovo-connector/private
cd my-stovo-connector
curl -fsSL https://raw.githubusercontent.com/stovo-team/stovo-connector/main/config.example.json -o config.json
npm install @stovo-team/stovo-connector
```

Edit `config.json`:

- `messenger.apiBaseUrl`, `socketUrl`, and `socketPath`: Messenger REST and Socket.IO endpoints.
- `botUserId`: exact user ID of the dedicated account. Startup verifies this against `/api/auth/me`.
- `chats`: explicit allowlist. Each entry binds one chat ID to one absolute local workspace and lists the Messenger user IDs allowed to invoke Codex and approve requests.
- `tokenFile`, `stateFile`, and `codexHome`: private local paths. Keep the Codex home outside all configured workspaces.

Create `private/bot-tokens.json` locally with that account's existing session tokens:

```json
{"accessToken":"…","refreshToken":"…"}
```

Protect the token file with mode `0600` (`chmod 600 private/bot-tokens.json`). Do not paste tokens into chat, commit them, or put them in `config.json`. The connector refreshes them through Messenger's `/api/auth/refresh` route and atomically updates the local token file. The default refresh origin is `capacitor://localhost`; change it only to an origin accepted by the server.

Copy `requirements.example.toml` to `/etc/codex/requirements.toml` with root-owned, non-writable-by-bridge permissions. The bridge fails closed if managed `prompt-user` rules for supported shells are missing. Restart Codex processes after changing managed requirements.

## Run

```sh
npm start -- ./config.json
# or
npx @stovo-team/stovo-connector ./config.json
```

Start a message with `@Codex` (configurable) or `/codex` in an allowed chat. `/codex stop` or `/codex interrupt` interrupts the current turn. The bridge resumes the saved Codex thread for that chat. A new message is serialized behind the active turn in that chat; other chats use separate workspaces and threads.

Replies stream by creating a Messenger message and editing it as Codex emits text. On reconnect, the bridge fetches history to recover missed events and deduplicates messages in its local journal. If it stops during a turn, it does not replay that uncertain turn. Pending approval codes expire when the process restarts.

## Approvals and safety

Each Codex command or file-change request creates a one-time approval code in the originating chat. Only a configured approver in that chat can approve, deny, or cancel it. Permission expansion and unknown approval requests are denied. File changes are approved only when every path stays inside the configured workspace. Publishing and deployment commands need the same per-command approval as other shell commands.

The connector runs the local Codex app-server in an isolated `codexHome`, pins read-only sandboxing, disables MCP servers for that process, and asks for approval on demand. Review each exact command before approving it. A command can have broader effects than its preview suggests.

The bridge is a single local process and stores state and credentials as private local data. Never commit `config.json`, `private/`, session tokens, or local state. It does not expose inbound ports or change Messenger server configuration. Insight MCP remains a separate direct connection for knowledge-base searches.
