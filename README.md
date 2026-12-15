# modelscope-workspace-bridge

Bridge a local MCP-capable agent to a ModelScope DSW workspace through a
browser extension and a loopback-only relay. The supported channel is **IDE
mode only**: jobs run same-origin inside an open web-terminal tab, so no cloud
credentials are read, exported, or written to disk.

The project is two cooperating pieces:

| Piece | Role |
| --- | --- |
| `relay/relay.py` | Loopback HTTP server that speaks MCP JSON-RPC and exposes IDE convenience endpoints. No third-party dependencies. |
| `extension/` | Chrome / Firefox MV3 extension that keeps a `-proxy-8090` web-terminal tab open and executes relay jobs inside it. |

## IDE channel

The extension long-polls the relay for jobs over `127.0.0.1` and forwards each
job to the `-proxy-8090` web-terminal tab. `operator.js` runs same-origin in
that tab and performs file and tmux operations using the page's own session.
The extension does not request the `cookies` permission and has no content
script on `modelscope.cn`.

> The old cookie-mirroring "bridge" channel (v0.2.0) has been archived under
> [`archive/bridge/`](archive/bridge/README.md). It is not loaded or tested.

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
   - **Instance** — your workspace instance number.
   - **Web Terminal Port** — default `8090`.

   Then open the `-proxy-8090` web terminal once (the popup's *打开 Web
   Terminal* button) and leave the tab open.

4. **Point an MCP client at the relay.**

   ```text
   POST http://127.0.0.1:8790/mcp
   Authorization: Bearer <relay-token>
   Content-Type: application/json
   ```

   The server implements `initialize`, `ping`, `tools/list`, and `tools/call`.

## Tools

All tools require the open web-terminal tab:

- `ide_file_list` — list a directory
- `ide_file_read` / `ide_file_write` — read or write a text file
- `ide_term_exec` — run a command in a tmux shell, returning output + exit code
- `ide_term_sessions` — list tmux sessions
- `ide_term_kill` — kill a tmux session by id
- `ide_snapshot` — URL, title and visible text of the terminal tab

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/mcp` | bearer | MCP JSON-RPC |
| `POST` | `/ide/<action>` | bearer | file/terminal shortcut |
| `GET` | `/healthz` | none | operator status |
| `POST` | `/ext/hello` | relay token | IDE tab announces itself |
| `GET` | `/ext/next` | relay token | long-poll for the next job |
| `POST` | `/ext/result` | relay token | job result |

The relay binds `127.0.0.1` by default. Do not expose it to a network.

## Security model

- The HTTP surface is loopback-only and gated by a bearer token for every
  MCP/IDE call; extension callbacks use a separate `x-relay-token` header.
- The extension never reads or exports gateway cookies; it requests only
  `storage`, `alarms`, and `tabs`, with host access limited to the gateway
  origin and loopback relay.
- Jobs execute same-origin inside the user's open web-terminal tab; the relay
  process handles job metadata and results, never credentials.
- No cloud credentials are persisted by the extension or the relay.

This project is not affiliated with ModelScope or Alibaba. Use it only with
workspaces you own or are authorized to access.

## Tests

```bash
python3 tests/run_ext_harness.py   # extension service worker + manifest checks (needs node)
```

IDE channel test (needs `websocket-client` and a web terminal on `:8090`;
for a local mock, run `tests/mock_web_terminal.py` with tornado):

```bash
python3 tests/mock_web_terminal.py &   # listens on 127.0.0.1:8090
PYTHONPATH=/path/to/websocket-client python3 tests/test_ide.py
```

The archived cookie-bridge tests are kept for reference in
`archive/bridge/tests/` and are not runnable in place.
