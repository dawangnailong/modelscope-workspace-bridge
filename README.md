# modelscope-workspace-bridge

Bridge a local MCP-capable agent to a ModelScope DSW workspace through a
browser extension and a loopback-only relay. Cloud credentials are never
written to disk.

The project is two cooperating pieces:

| Piece | Role |
| --- | --- |
| `relay/relay.py` | Loopback HTTP server that speaks MCP JSON-RPC and exposes convenience endpoints. No third-party dependencies. |
| `extension/` | Chrome / Firefox MV3 extension with two independent channels (bridge and IDE). |

## Channels

**Bridge.** The extension mirrors the workspace gateway session cookies to the
relay over `127.0.0.1`. The relay then calls the workspace upstream with those
cookies. Useful when the agent needs shell/file access through the gateway
(`/v1/shell/exec`, `/v1/file/*`, `/v1/system`).

**IDE.** The extension keeps a `-proxy-8090` web-terminal tab open and
long-polls the relay for jobs. Jobs execute same-origin inside that tab (files
plus tmux), so no gateway cookie ever leaves the browser. This is the default
mode.

Both channels are optional and can run together (`mode = both`).

## Quick start

1. **Start the relay** (Python 3.9+, standard library only):

   ```bash
   python3 relay/relay.py
   ```

   It listens on `http://127.0.0.1:8790` and prints a bearer token. The token
   is also persisted at `~/.config/checkoutway/relay-token` (mode `0600`).
   Override with `--token`, `$RELAY_TOKEN`, `--port`, or `--host`.

2. **Load the extension.**

   - Chrome/Chromium: open `chrome://extensions`, enable Developer mode, choose
     *Load unpacked*, and select `extension/`.
   - Firefox: `manifest.firefox.json` is the Firefox variant. Copy it over
     `extension/manifest.json` before loading the directory as a temporary
     add-on, and restore the Chrome manifest afterwards.

3. **Configure it.** Open the workspace page, click the extension icon, and
   set:

   - **Mode** — `ide` (no cookie reads), `bridge`, or `both`.
   - **Relay URL** — default `http://127.0.0.1:8790`.
   - **Relay Token** — the token printed by the relay.
   - **Instance** — your workspace instance number. It is also learned
     automatically from the workspace page.

   In `ide` mode, open the `-proxy-8090` web terminal once and leave the tab
   open. In `bridge` mode, open the workspace page so the extension can sync
   the gateway session.

4. **Point an MCP client at the relay.**

   ```text
   POST http://127.0.0.1:8790/mcp
   Authorization: Bearer <relay-token>
   Content-Type: application/json
   ```

   The server implements `initialize`, `ping`, `tools/list`, and `tools/call`.

## Tools

Bridge tools (require a synced gateway session):

- `shell_exec` — run a command in the workspace
- `shell_view` — inspect an async shell
- `file_read` / `file_write` — read or write a workspace file
- `system_info` — workspace system information

IDE tools (require the web-terminal tab):

- `ide_file_list`, `ide_file_read`, `ide_file_write`
- `ide_term_exec`, `ide_term_sessions`, `ide_term_kill`
- `ide_snapshot`

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/mcp` | bearer | MCP JSON-RPC |
| `POST` | `/v1/exec` | bearer | `{"command": "..."}` shortcut |
| `POST` | `/ide/<action>` | bearer | file/terminal shortcut |
| `GET` | `/healthz` | none | channel and adapter status |
| `POST` | `/sync` | relay token | extension: cookies + gateway base |
| `POST` | `/ext/hello` | relay token | IDE tab announces itself |
| `GET` | `/ext/next` | relay token | long-poll for the next job |
| `POST` | `/ext/result` | relay token | job result |

The relay binds `127.0.0.1` by default. Do not expose it to a network.

## Security model

- The HTTP surface is loopback-only and gated by a bearer token for every
  exec/MCP/IDE call; extension callbacks use a separate `x-relay-token` header.
- `/sync` only accepts an `https://` gateway base under
  `*.dsw-gateway-cn-hangzhou.data.aliyun.com`. `--allow-any` disables that check
  for tests.
- Bridge mode keeps mirrored cookies in process memory only; nothing is
  persisted by the relay.
- IDE mode never reads or exports gateway cookies at all.
- The adapter stops serving if the workspace app version (`maas`) or its API
  shape changes, instead of guessing at a new protocol.

This project is not affiliated with ModelScope or Alibaba. Use it only with
workspaces you own or are authorized to access.

## Tests

```bash
python3 tests/test_bridge.py       # relay, bridge channel, auth, base validation
python3 tests/run_ext_harness.py   # extension service-worker harness (needs node)
python3 tests/test_ide.py          # IDE channel (needs a live web terminal on :8090)
```

All tests use loopback mock servers; no network access is required.
