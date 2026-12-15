# modelscope-workspace-bridge

Bridge a local MCP-capable agent to a ModelScope workspace through a browser
extension and a loopback-only relay. Jobs execute inside the **web IDE embedded
in `modelscope.cn/code/workspace`** (`/notebook/main.html` iframe), using the
page's own session. No cookies are read, exported, or written to disk.

The project is two cooperating pieces:

| Piece | Role |
| --- | --- |
| `relay/relay.py` | Loopback HTTP server that speaks MCP JSON-RPC and exposes IDE convenience endpoints. No third-party dependencies. |
| `extension/` | Chrome / Firefox MV3 extension that polls the relay and drives the workspace web-IDE iframe through `window.__hermes`. |

## How it works

- `extension/workspace_inject.js` (MAIN world) is injected into the same-origin
  web-IDE iframe `https://www.modelscope.cn/notebook/main.html*`. It resolves
  the workbench's core services (`terminalService`, `commandService`) via
  `window.__hermes.workbench.getCoreService(() => "<serviceId>")` and executes
  terminal/file jobs in a terminal instance (`getActiveOrCreateInstance()`),
  using shell markers + `onData` to capture output.
- `extension/workspace_content.js` (isolated world) forwards `ide_job` messages
  from the service worker to the MAIN-world script over `postMessage`.
- `extension/background.js` long-polls the loopback relay, picks the active
  `modelscope.cn/code/workspace` tab, and posts results back.
- The extension requests only `storage`, `alarms`, and `tabs`, with host
  permission for `https://www.modelscope.cn/*` and loopback. It never requests
  `cookies` and has no host access to the gateway domain.

## Quick start

1. **Start the relay** (Python 3.9+, standard library only):

   ```bash
   python3 relay/relay.py
   ```

   It listens on `http://127.0.0.1:8790` and prints a bearer token. The token
   is also persisted at `~/.config/checkoutway/relay-token` (mode `0600`).
   Override with `--token`, `$RELAY_TOKEN`, or `--port`.

2. **Load the extension.**

   - Chrome/Chromium: open `chrome://extensions`, enable Developer mode, choose
     *Load unpacked*, and select `extension/`.
   - Firefox: `manifest.firefox.json` is the Firefox variant. Copy it over
     `extension/manifest.json` before loading the directory as a temporary
     add-on, and restore the Chrome manifest afterwards.

3. **Configure it.** Click the extension icon and set:

   - **Relay URL** — default `http://127.0.0.1:8790`.
   - **Relay Token** — the token printed by the relay.

4. **Open the workspace.** Go to `https://www.modelscope.cn/code/workspace`
   with your instance running and keep the tab open once the web IDE has
   loaded (file tree visible). The popup should show *IDE 模式：Workspace Web
   IDE 已连接*.

5. **Point an MCP client at the relay.**

   ```text
   POST http://127.0.0.1:8790/mcp
   Authorization: Bearer <relay-token>
   Content-Type: application/json
   ```

   The server implements `initialize`, `ping`, `tools/list`, and `tools/call`.

## Tools

All tools require the workspace web-IDE tab:

- `ide_file_list` — list a directory
- `ide_file_read` / `ide_file_write` — read or write a text file (UTF-8 via base64)
- `ide_term_exec` — run a command in the web IDE's terminal, returning output + exit code
- `ide_term_sessions` — list bridge-managed terminal sessions
- `ide_term_kill` — dispose a bridge-managed terminal session
- `ide_snapshot` — URL, title and visible text of the web-IDE iframe
- `ide_probe` — diagnostics: exposed core services and terminal state

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/mcp` | bearer | MCP JSON-RPC |
| `POST` | `/ide/<action>` | bearer | file/terminal shortcut |
| `GET` | `/healthz` | none | operator status + diagnostics note |
| `POST` | `/ext/hello` | relay token | extension reports content/tab diagnostics |
| `GET` | `/ext/next` | relay token | long-poll for the next job |
| `POST` | `/ext/result` | relay token | job result |

The relay binds `127.0.0.1` by default. Do not expose it to a network.

## Security model

- The HTTP surface is loopback-only and gated by a bearer token for every
  MCP/IDE call; extension callbacks use a separate `x-relay-token` header.
- The extension never reads or exports gateway cookies; it does not request the
  `cookies` permission and has no host permission for the gateway domain.
- Jobs execute inside the user's own web-IDE iframe using its existing page
  session; the relay process handles job metadata and results, never credentials.
- No cloud credentials are persisted by the extension or the relay.

## Archived channels

- `archive/bridge/` — v0.2.0 cookie-mirroring "bridge" channel (`/sync`,
  `/v1/exec`, adapter drift checks, workspace page content scripts).
- `archive/web-terminal/` — v0.3.0 `-proxy-8090` web-terminal operator
  (`/api/sessions`, `/api/files/*`, `/api/ws/term`). That page was not available
  in the current code-workspace flow.

Neither archive directory is loaded or tested.

This project is not affiliated with ModelScope or Alibaba. Use it only with
workspaces you own or are authorized to access.

## Tests

```bash
python3 tests/run_ext_harness.py   # extension service worker + manifest checks (needs node)
```

Relay-level IDE channel test against a local mock (`websocket-client` +
tornado for the mock web terminal):

```bash
python3 tests/mock_web_terminal.py &   # listens on 127.0.0.1:8090
PYTHONPATH=/path/to/websocket-client python3 tests/test_ide.py
```
