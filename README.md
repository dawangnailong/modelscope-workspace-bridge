# modelscope-workspace-bridge

Turns the **web IDE embedded in `modelscope.cn/code/workspace`**
(`/notebook/main.html` iframe) into an in-browser **IDE MCP server**, so an
agent living in the browser (or any other browser extension) can use the
workspace as its operating environment: read/write files, search the project,
apply patches and run shell commands.

Everything happens inside the browser. There is no local relay process, no
HTTP port, no token file, no second service to start, and no network traffic
from the extension. One extension, one open workspace tab.

The tool surface follows the common IDE MCP shape used by JetBrains IDEs
(reference: [IntelliJ IDEA MCP Server](https://www.jetbrains.com/help/idea/mcp-server.html#external-client-setup)):
same MCP JSON-RPC protocol, same tool naming and parameter conventions
(`read_file`, `create_new_file`, `list_directory_tree`, `search_file`,
`search_text`, `search_regex`, `apply_patch`, `execute_terminal_command`).

## Architecture

| File | Role |
| --- | --- |
| `extension/mcp.js` | Transport-agnostic MCP JSON-RPC 2.0 core (`initialize`, `ping`, `tools/list`, `tools/call`, batches, notifications). |
| `extension/tools.js` | IDE tools: schemas, argument validation, JetBrains-shaped handlers, `apply_patch` parser. Pure logic over an `exec(action, args)` function. |
| `extension/background.js` | Service worker / event page: hosts the MCP server, dispatches jobs to the workspace tab, exposes MCP to other extensions via `runtime.onMessageExternal` / `runtime.onConnectExternal`. |
| `extension/workspace_content.js` | Isolated-world content script in the web-IDE iframe: forwards `ide_job` / `ide_ping` messages to the MAIN world. |
| `extension/workspace_inject.js` | MAIN-world adapter: drives the web IDE via `window.__hermes` core services (`terminalService`, `commandService`) and runs file / terminal / tree / search primitives inside the container. |
| `extension/popup.*` | Status, extension ID, optional caller allowlist. |

The extension requests only `storage` and `tabs`, with host permission for
`https://www.modelscope.cn/*`. It never requests `cookies`, has no host access
to the gateway domain, and never calls `fetch` / `WebSocket`.

## Quick start

1. **Load the extension.**
   - Firefox (128+): `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on…* → select `extension/manifest.json` — see [Firefox](#firefox).
   - Chrome/Chromium: load a copy whose `manifest.json` is `manifest.chrome.json` — see [Chrome](#chrome).

2. **Open the workspace.** Go to `https://www.modelscope.cn/code/workspace`
   with your instance running and keep the tab open until the web IDE has
   loaded. The popup shows *Workspace Web IDE 已连接 · MCP 就绪*.

That is the whole setup. No relay, no token, no port, no config file.

## Keepalive and duration

- **Manual keepalive.** The popup button *保活（模拟活动）* sends one synthetic
  `click` / `keydown` / `mousewheel` burst into the notebook iframe body. The
  ModelScope workspace page's own activity tracker picks these DOM events up and
  posts its normal `active_time` heartbeat to `/api/v1/notebooks/activelog`
  (the extension itself still makes no network request). Click it before the
  1-hour inactivity shutdown window; it does **not** change `RemainingTime`.
- **Instance duration.** The free CPU instance has `MaxRunDuration: 14400`
  (4 hours per start) and `RemainingTime` is a live countdown; terminal
  activity or the keepalive button does not reset it, and the web UI exposes
  no renew endpoint. Continuing means stopping and starting the instance from
  *我的 Notebook* (data in `/mnt/workspace` persists). The stop request is a
  `PUT /api/v1/notebooks/stop` with `{"Channel":"dsw","AcceleratorType":"CPU"}`,
  but starting a free instance (`POST /api/v1/notebooks`) goes through
  ModelScope's Aliyun CAPTCHA (`CaptchaVerify`) flow in the MyNotebook UI, so
  unattended automatic restart is not implemented.

## Firefox

Firefox loads MV3 extensions with an **event page** (`background.scripts`), not
a Chrome service worker. `extension/manifest.json` is the default Firefox
manifest: background scripts `mcp.js`, `tools.js`, `background.js` in that
order, extension ID `wmc-workspace-bridge@local`, and
`strict_min_version: "128.0"` (Firefox 128+ is required for
`content_scripts[].world: "MAIN"`). Load `extension/` directly:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click *Load Temporary Add-on…* and select `extension/manifest.json`.
3. Temporary add-ons stay loaded until Firefox restarts.

If Firefox reports

```text
Reading manifest: Error processing background.service_worker:
background.service_worker is currently disabled. Add background.scripts.
```

you loaded the Chrome manifest (`extension/manifest.chrome.json`); the
extension is not broken. Firefox — including 153 ESR — does not run MV3
`background.service_worker`. Use `extension/manifest.json` instead.

`npx web-ext lint --source-dir extension` reports 0 errors. (Its
`data_collection_permissions` warning only applies to AMO submissions and is
not needed for temporary loading.)

## Chrome

`extension/manifest.json` is the Firefox manifest, so loading `extension/`
directly in Chrome would fail on `background.scripts`. The Chrome manifest is
`extension/manifest.chrome.json` (service worker background and
`externally_connectable`). Stage a copy:

```bash
rm -rf /tmp/wmc-workspace-bridge-chrome
cp -r extension /tmp/wmc-workspace-bridge-chrome
cp extension/manifest.chrome.json /tmp/wmc-workspace-bridge-chrome/manifest.json
```

Then open `chrome://extensions` → Developer mode → *Load unpacked* → select
`/tmp/wmc-workspace-bridge-chrome`. Alternatively copy
`extension/manifest.chrome.json` over `extension/manifest.json`, load
`extension/`, and restore the Firefox manifest afterwards.

## MCP transport: browser-extension messaging only

The MCP server is reachable **only from other browser extensions**. External
exposure uses the standard cross-extension messaging APIs; no web page is
allowed to connect (`externally_connectable` in the Chrome manifest has
`ids: ["*"]` and no `matches`, and `background.js` additionally rejects any
sender that is not another extension: no `sender.tab`, extension-scheme
`url`/`origin`, `sender.id !== runtime.id`).

The wire payload is a plain MCP JSON-RPC 2.0 message (single object or batch
array) — the same JSON an MCP stdio client would write per line.

### One-shot request/response — `runtime.sendMessage`

Client extension (`background.js` or any extension page):

```js
const SERVER_EXTENSION_ID = "<the extension ID shown in the popup>";

const response = await chrome.runtime.sendMessage(SERVER_EXTENSION_ID, {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: {},
});
// response === { jsonrpc: "2.0", id: 1, result: { tools: [...] } }
```

Server side: `chrome.runtime.onMessageExternal` / `browser.runtime.onMessageExternal`.
Notifications (no `id`) resolve to `null`.

### Long-lived port — `runtime.connect`

```js
const port = chrome.runtime.connect(SERVER_EXTENSION_ID);
port.onMessage.addListener((response) => { /* JSON-RPC response */ });
port.postMessage({ jsonrpc: "2.0", id: 1, method: "ping" });
port.postMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
```

Server side: `chrome.runtime.onConnectExternal` / `browser.runtime.onConnectExternal`.
Messages on a port are answered in order.

### Standard MCP sequence

```jsonc
// -> initialize
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"my-agent","version":"0.1"}}}
// <- protocolVersion is echoed when supported (2025-06-18 / 2025-03-26 / 2024-11-05), else the newest supported
// -> notifications/initialized   (notification, response is null)
// -> tools/list
// -> tools/call {"name":"read_file","arguments":{"file_path":"README.md"}}
// <- {"content":[{"type":"text","text":"   1 | # ..."}],"isError":false}
```

Errors follow MCP: protocol errors are JSON-RPC errors (`-32601` unknown
method, `-32602` unknown tool / invalid arguments, `-32600` invalid request),
while tool execution failures return a normal result with `"isError": true`.

### Caller access control

By default any installed browser extension may call the server — zero config.
If you want to restrict callers, open the popup, tick *仅允许白名单中的扩展调用*
and list the caller extension IDs (one per line). Unauthorized callers receive
JSON-RPC error `-32001` (or the port is disconnected).

For Firefox, the extension ID is `wmc-workspace-bridge@local`; for Chrome it is
shown in the popup (*复制扩展 ID* copies it). Caller extensions still need to
know this ID — that is the client's job.

### Out of scope: the agent / adapter side

This repository deliberately stops at the server side. Anything that turns an
MCP client into the caller is **not** part of it:

- an agent that is itself another browser extension (e.g. a companion extension
  for the browser chat/agent app `chat4code-unrestricted`),
- an agent or control UI living in another browser page / web worker,
- a local agent (CLI, Claude Code, etc.) connected through a native-messaging
  or stdio adapter.

Any of those only needs a thin shim that speaks the extension-messaging
contract above; `mcp.js` and `tools.js` are transport-agnostic so a different
transport can reuse them unchanged.

## Tools

All tools are exposed through MCP `tools/list` and `tools/call`. Paths are
relative to the workspace working directory unless `projectPath` is supplied.
All tools accept optional `projectPath` and operate inside the open workspace
container.

| Tool | Read-only | Parameters (required in bold) | Purpose |
| --- | --- | --- | --- |
| `read_file` | yes | **`file_path`**, `mode` (`slice`\|`lines`), `start_line`, `end_line`, `max_lines`, `projectPath` | Read numbered (1-indexed) lines of a text file. |
| `create_new_file` | no | **`pathInProject`**, `text`, `overwrite`, `projectPath` | Create a file (parents auto-created) and optionally write text. |
| `list_directory_tree` | yes | `directoryPath`, `maxDepth` (default 3), `timeout`, `projectPath` | Tree view of a directory. |
| `search_file` | yes | **`q`** (glob), `paths` (globs, `!` excludes), `limit`, `timeout`, `projectPath` | Find files by glob pattern. |
| `search_text` | yes | **`q`**, `paths`, `limit`, `timeout`, `projectPath` | Literal text search with file/line/column. |
| `search_regex` | yes | **`q`**, `paths`, `limit`, `timeout`, `projectPath` | Regex search with file/line/column. |
| `apply_patch` | no | `input` (or alias `patch`), `projectPath` | Apply Codex `apply_patch` or unified Git diff (add/delete/update/move). |
| `execute_terminal_command` | no | **`command`**, `executeInShell` (default false), `reuseExistingTerminalWindow` (default true), `timeout` (ms, default 60000), `maxLinesCount` (default 1000, must be > 2), `truncateMode` (`START`\|`MIDDLE`\|`END`\|`NONE`, default `START`), `projectPath` | Run a command in the workspace container; returns JSON `{command_exit_code, command_output}` (or `{is_timed_out: true, command_output}` on timeout). |

Workspace jobs are serialized (one at a time) because the page-side terminal
adapter captures output from a shared terminal buffer.

### Terminal semantics (aligned with JetBrains MCP server)

The terminal tool follows the behavior of JetBrains' `execute_terminal_command`
(`TerminalToolset.kt` / `terminalToolsetUtil.kt` / `util/text.util.kt`):

- **Each call is a fresh process.** No shell state persists across calls:
  `cd`, `export`, shell variables, aliases or `set -o` options from one command
  do not affect the next one. The working directory is the **IDE workspace
  root** (the folder currently open in the IDE, discovered from the workbench
  services; not the integrated terminal's default cwd such as
  `/mnt/workspace`), or `projectPath` when given, and the environment comes
  from the workspace terminal's environment (the equivalent of the IDE's
  terminal settings), inherited by every command.
- **`executeInShell` defaults to `false`.** The command line is split into
  arguments and started directly (`execvp`), with no shell interpretation:
  pipes, `&&`, redirections, globbing and `$VAR` are passed as literal
  arguments. Set `executeInShell: true` to run the command through the user's
  shell (`bash -c`-style: pipes, redirections, variables, builtins). For
  per-command environment variables use `executeInShell: true` with
  `FOO=bar cmd` (or the shell's `env`), e.g.
  `{"command":"FOO=bar pytest -q","executeInShell":true}` — like JetBrains,
  there is no "export once, persists for later calls" mode.
- **Dedicated bridge terminal, never the user's active terminal.** The bridge
  creates its own terminal instance on first use (the counterpart of JetBrains'
  MCP terminal tab) and reuses it (`reuseExistingTerminalWindow: true`,
  default); `false` creates a fresh terminal for that call and closes it
  afterwards. The user's active terminal is only used as a fallback if no
  terminal can be created. Echo/tty modes are never changed, and in the
  dedicated terminal shell history recording is disabled.
- **Robust wrapper.** The command text is base64-encoded into the terminal line
  and passed to `bash -c` inside a subshell, so quotes, comments, newlines and
  syntax errors in the command cannot break the marker wrapper (a syntax error
  returns exit code 2 instead of hanging). Output is captured exactly between
  markers and completion is detected synchronously from the terminal's
  process-data event (not polling timers).
- **Timeout.** The deadline is enforced inside the container by coreutils
  `timeout` (`timeout -k 2 <timeout>s bash -c ...`), so it does not depend on
  browser timers and never leaves the interactive shell blocked. Returns
  `{"is_timed_out": true, "command_output": <partial>}`. (JetBrains leaves the
  timed-out process running in the background; killing it is the safer
  equivalent in a shared terminal channel.)
- **Background-tab throttling.** Chromium throttles timers in hidden tabs
  (eventually to about once per minute), which stalls the web IDE's own
  terminal data path. When a tool call finds the workspace tab hidden,
  `background.js` moves that tab into its own unfocused window first, so the
  web IDE stays `visible` while the agent UI keeps focus. This happens at most
  once per hidden episode for a tab: if the new window is still reported
  hidden (for example because it is fully occluded behind another window), the
  bridge does not keep spawning new windows on later tool calls. The popup's
  *打开 Workspace* button also opens the workspace in its own window.
- **Truncation.** `maxLinesCount` default is 1000, `truncateMode` default is
  `START`; `START` keeps the first lines and appends
  `<<<...content truncated...>>>`, `END` keeps the last lines, `MIDDLE` keeps
  the first and last halves, `NONE` disables line truncation; text is also
  capped at 64 KiB. `maxLinesCount` must be greater than 2.
- **Result shape.** `{"command_exit_code": N, "command_output": "..."}` on
  completion, `{"is_timed_out": true, "command_output": "..."}` on timeout
  (the fields omitted match JetBrains' `CommandExecutionResult` defaults).

## How the workspace side works

- **Workspace root.** Relative paths and commands are anchored at the folder
  currently open in the web IDE, matching IDE MCP semantics. The IDE's
  integrated terminal starts in the container's default directory (commonly
  `/mnt/workspace`), which is not necessarily that folder, so
  `workspace_inject.js` resolves the root from the workbench's VS Code-style
  workspace context (`contextService.getWorkspace().folders[].uri`, using the
  path of `vscode-remote://<host><path>` or `file:` URIs; virtual storage
  schemes are ignored, as are other workspace-ish services' root properties and
  URL/localStorage fallbacks) and prepends `cd <root>` to bridge commands. If
  no root can be discovered, the terminal's cwd is used. The `probe` action
  reports the detected `workspaceRoot` with its source and candidate list for
  diagnostics.
- `extension/workspace_inject.js` (MAIN world) resolves the workbench's core
  services (`terminalService`, `commandService`) via
  `window.__hermes.workbench.getCoreService(() => "<serviceId>")`, creates a
  dedicated bridge terminal instance via `terminalService.createTerminal()`
  (falling back to an existing one only if creation fails), and executes
  terminal/file jobs there, using base64-wrapped shell markers + the
  terminal's `onWillData` process-data event to capture output. Tree and
  search actions run small Python helpers (`String.raw` scripts,
  base64-encoded in short chunks into a temp file and executed with
  `python3`). Commands themselves are decoded from base64 and run in a
  subshell under `timeout ... bash -c` by the bridge terminal shell.
- `extension/workspace_content.js` (isolated world) forwards `ide_job` and
  answers `ide_ping` for the service worker.
- `extension/background.js` picks the active `modelscope.cn/code/workspace`
  tab, sends the job to its content script, and returns the result to the MCP
  caller.

## Security model

- No process, port, socket or HTTP surface outside the browser; the extension
  makes no network requests at all.
- Exposure is extension-to-extension only; web page senders are rejected both
  by the manifest (no `matches`) and at runtime.
- Default is zero-config (any browser extension may call); an optional
  allowlist restricts callers to explicitly listed extension IDs.
- The extension never requests `cookies` and never reads or exports gateway
  cookies. Jobs use the existing same-origin page session inside the open
  workspace tab.
- Callers get shell access inside your workspace container — only allow
  extensions you trust.

## Archived channels

- `archive/relay/` — the former out-of-browser loopback relay (`relay.py`),
  its mock web terminal and relay-level test. Removed so the extension is the
  whole product; kept for reference only.
- `archive/bridge/` — v0.2.0 cookie-mirroring "bridge" channel.
- `archive/web-terminal/` — v0.3.0 `-proxy-8090` web-terminal operator.

None of the archive directories are loaded or tested.

This project is not affiliated with ModelScope or Alibaba. Use it only with
workspaces you own or are authorized to access.

## Tests

```bash
python3 tests/run_ext_harness.py
```

Runs:

- `tests/ext_harness.js` — Node, no dependencies: manifest hardening, MCP
  protocol, authorization, port + message transports, tools through the tab
  dispatcher, and pure tool logic (`read_file`, `apply_patch`, search
  formatting, output truncation).
- `tests/test_inject_scripts.py` — extracts the embedded Python helpers from
  `workspace_inject.js` and runs them against a temporary directory tree.
