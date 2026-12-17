// Extension harness (Node, no dependencies).
// Loads mcp.js + tools.js + background.js with mocked browser APIs and checks:
//   - manifest hardening: no relay/localhost, extensions-only exposure
//   - MCP JSON-RPC protocol over runtime.onMessageExternal / onConnectExternal
//   - caller authorization (extension senders only, optional allowlist)
//   - JetBrains-shaped IDE tools through the workspace tab dispatcher
//   - pure tool logic (read_file slicing, apply_patch, search formatting, ...)
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");

const EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CALLER_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_ID = "cccccccccccccccccccccccccccccccc";
const extDir = path.resolve(__dirname, "..", "extension");

const store = { config: undefined };
const sentToTab = [];
const windowsCreated = [];
let pingVisible = true;
let moveRevealsTab = true;
let tabHandler = async (job) => ({ ok: false, error: "unhandled action " + job.action });
const TABS = [
  {
    id: 42,
    url: "https://www.modelscope.cn/code/workspace?type=running",
    title: "Workspace",
    active: true,
    lastAccessed: 100,
  },
];

let internalListener = null;
let externalListener = null;
let connectExternalListener = null;
const fetchCalls = [];

global.fetch = (...args) => {
  fetchCalls.push(args);
  return Promise.reject(new Error("network is disabled in this harness"));
};

global.chrome = {
  storage: {
    local: {
      get: async () => ({ config: store.config }),
      set: async (obj) => {
        Object.assign(store, obj);
      },
    },
  },
  action: {
    setBadgeText() {},
    setBadgeBackgroundColor() {},
    setTitle() {},
  },
  windows: {
    create: async (opts) => {
      windowsCreated.push(opts);
      if (moveRevealsTab) pingVisible = true;
      return { id: 1 };
    },
  },
  tabs: {
    query: async () => TABS.slice(),
    sendMessage: async (tabId, message) => {
      sentToTab.push({ tabId, message });
      if (message.type === "ide_ping") {
        return { ok: true, pong: true, href: TABS[0].url, title: TABS[0].title, visible: pingVisible };
      }
      if (message.type === "ide_job") return await tabHandler(message.job);
      return undefined;
    },
    create: async () => ({}),
  },
  runtime: {
    id: EXT_ID,
    getURL: (p) => "chrome-extension://" + EXT_ID + "/" + p,
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: {
      addListener(fn) {
        internalListener = fn;
      },
    },
    onMessageExternal: {
      addListener(fn) {
        externalListener = fn;
      },
    },
    onConnectExternal: {
      addListener(fn) {
        connectExternalListener = fn;
      },
    },
  },
};

for (const file of ["mcp.js", "tools.js", "background.js"]) {
  vm.runInThisContext(fs.readFileSync(path.join(extDir, file), "utf8"), { filename: file });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = 0;
function check(name, cond, extra) {
  console.log((cond ? "PASS " : "FAIL ") + name + (cond || extra === undefined ? "" : "  " + String(extra).slice(0, 400)));
  if (!cond) failed += 1;
}

function callerSender(id) {
  return {
    id,
    url: "chrome-extension://" + id + "/background.js",
    origin: "chrome-extension://" + id,
  };
}

function callExternal(message, sender) {
  return new Promise((resolve) => {
    externalListener(message, sender || callerSender(CALLER_ID), (response) => resolve(response));
  });
}

function sendInternal(message) {
  return new Promise((resolve) => internalListener(message, {}, (response) => resolve(response)));
}

function rpc(id, method, params) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

function makePort(sender) {
  const port = {
    sender,
    posted: [],
    disconnected: false,
    listeners: [],
    onMessage: {
      addListener(fn) {
        port.listeners.push(fn);
      },
    },
    postMessage(msg) {
      port.posted.push(msg);
    },
    disconnect() {
      port.disconnected = true;
    },
    emit(msg) {
      port.listeners.forEach((fn) => fn(msg));
    },
  };
  return port;
}

function makeFakeFs(initial) {
  const files = new Map(Object.entries(initial || {}));
  const dirs = new Set();
  const calls = [];
  const exec = async (action, args) => {
    calls.push({ action, args });
    if (action === "file_read") {
      if (!files.has(args.path)) throw new Error("not a file: " + args.path);
      return { content: files.get(args.path) };
    }
    if (action === "file_write") {
      files.set(args.path, args.content);
      return { ok: true, path: args.path };
    }
    if (action === "term_exec") {
      const cmd = String(args.command || "");
      if (cmd.includes("__WMC_EXISTS__")) {
        const m = /\[ -e '([^']+)' \]/.exec(cmd);
        const p = m ? m[1] : "";
        return { output: files.has(p) ? "__WMC_EXISTS__" : "", exit_code: 0, timed_out: false };
      }
      if (cmd.startsWith("mkdir -p -- ")) {
        const p = /^mkdir -p -- '([^']+)'/.exec(cmd);
        if (p) dirs.add(p[1]);
        return { output: "", exit_code: 0, timed_out: false };
      }
      if (cmd.startsWith("rm -f -- ")) {
        const p = /^rm -f -- '([^']+)'/.exec(cmd);
        if (p) files.delete(p[1]);
        return { output: "", exit_code: 0, timed_out: false };
      }
      return { output: "", exit_code: 0, timed_out: false };
    }
    if (action === "dir_tree") {
      return { path: args.path, tree: ".\n├── a.py\n└── b.txt" };
    }
    if (action === "file_search") {
      return { files: ["src/app.py", "tests/test_app.py"], truncated: false };
    }
    if (action === "file_search_text") {
      return { matches: [{ file: "src/app.py", line: 3, column: 5, text: "x = needle" }], truncated: false };
    }
    throw new Error("unexpected action " + action);
  };
  return { files, dirs, calls, exec };
}

(async () => {
  // ------------------------------------------------------------------ //
  // 1. manifests
  // ------------------------------------------------------------------ //
  for (const name of ["manifest.json", "manifest.firefox.json"]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, name), "utf8"));
    const perms = manifest.permissions || [];
    check(`${name}: no cookies permission`, !perms.includes("cookies"), perms);
    check(`${name}: no alarms permission`, !perms.includes("alarms"), perms);
    check(`${name}: storage + tabs only`, perms.includes("storage") && perms.includes("tabs"), perms);
    check(
      `${name}: host permission is modelscope only`,
      JSON.stringify(manifest.host_permissions) === JSON.stringify(["https://www.modelscope.cn/*"]),
      manifest.host_permissions,
    );
    const matches = (manifest.content_scripts || []).flatMap((c) => c.matches || []);
    check(
      `${name}: only workspace web-IDE iframe matched`,
      matches.length > 0 && matches.every((m) => m.startsWith("https://www.modelscope.cn/notebook/main.html")),
      matches,
    );
    const js = (manifest.content_scripts || []).flatMap((c) => c.js || []);
    check(
      `${name}: main-world inject + isolated content`,
      js.includes("workspace_inject.js") && js.includes("workspace_content.js"),
      js,
    );
    const inject = (manifest.content_scripts || []).find((c) => (c.js || []).includes("workspace_inject.js"));
    check(`${name}: inject runs in MAIN world`, inject && inject.world === "MAIN", inject);
    check(`${name}: no web page matches in externally_connectable`, !(manifest.externally_connectable && manifest.externally_connectable.matches), manifest.externally_connectable);
  }
  {
    const chromeManifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
    check(
      "chrome manifest: externally_connectable ids '*' (extensions only)",
      chromeManifest.externally_connectable && JSON.stringify(chromeManifest.externally_connectable.ids) === JSON.stringify(["*"]),
      chromeManifest.externally_connectable,
    );
    check("chrome manifest: service_worker background.js", chromeManifest.background && chromeManifest.background.service_worker === "background.js", chromeManifest.background);
    const firefoxManifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.firefox.json"), "utf8"));
    check(
      "firefox manifest: background scripts load mcp, tools, background in order",
      firefoxManifest.background && JSON.stringify(firefoxManifest.background.scripts) === JSON.stringify(["mcp.js", "tools.js", "background.js"]),
      firefoxManifest.background,
    );
    check("firefox manifest: gecko id present", Boolean(firefoxManifest.browser_specific_settings && firefoxManifest.browser_specific_settings.gecko && firefoxManifest.browser_specific_settings.gecko.id), firefoxManifest.browser_specific_settings);
    check("firefox manifest: no externally_connectable", !("externally_connectable" in firefoxManifest), firefoxManifest.externally_connectable);
  }

  // ------------------------------------------------------------------ //
  // 2. no external worker / network code left in the extension
  // ------------------------------------------------------------------ //
  for (const file of ["background.js", "popup.js", "mcp.js", "tools.js", "workspace_content.js", "workspace_inject.js"]) {
    const src = fs.readFileSync(path.join(extDir, file), "utf8");
    check(
      `${file}: no network / relay code`,
      !/\bfetch\s*\(|XMLHttpRequest|WebSocket|127\.0\.0\.1|localhost|relayToken|relayUrl|\/ext\/next/.test(src),
    );
  }
  check("extension dir has no relay folder", !fs.existsSync(path.join(extDir, "..", "relay")));

  // ------------------------------------------------------------------ //
  // 3. state, defaults, authorization
  // ------------------------------------------------------------------ //
  const s0 = await sendInternal({ type: "get_state" });
  check("state: server identity and tools", s0.state.server.id === EXT_ID && s0.state.server.toolCount === 8 && s0.state.server.protocolVersion === "2025-06-18", JSON.stringify(s0.state.server));
  check("state: workspace connected via ping", s0.state.workspace.connected === true && s0.state.workspace.tabId === 42, JSON.stringify(s0.state.workspace));
  check("state: default allows all extensions, no relay/cookie fields", s0.state.config.onlyAllowedCallers === false && !/relay|cookie/i.test(JSON.stringify(s0.state)), JSON.stringify(s0.state.config));

  // Hidden workspace tab: exec should move it into its own unfocused window first
  pingVisible = false;
  tabHandler = async (job) => ({ ok: true, result: { content: "vis-test\n" } });
  const visResp = await callExternal(rpc(19, "tools/call", { name: "read_file", arguments: { file_path: "vis.txt" } }));
  check(
    "hidden workspace tab is moved to its own unfocused window before dispatch",
    windowsCreated.length === 1 && windowsCreated[0].tabId === 42 && windowsCreated[0].focused === false && visResp && visResp.result && !visResp.result.isError && pingVisible === true,
    JSON.stringify({ windowsCreated, visResp }),
  );
  // Visible ping clears the moved marker; a tab that then stays hidden after
  // one move must not spawn another window per call.
  pingVisible = true;
  await callExternal(rpc(190, "tools/call", { name: "read_file", arguments: { file_path: "vis.txt" } }));
  windowsCreated.length = 0;
  pingVisible = false;
  moveRevealsTab = false;
  const stillHidden1 = await callExternal(rpc(191, "tools/call", { name: "read_file", arguments: { file_path: "vis.txt" } }));
  const stillHidden2 = await callExternal(rpc(192, "tools/call", { name: "read_file", arguments: { file_path: "vis.txt" } }));
  check(
    "hidden tab is moved at most once until it becomes visible",
    windowsCreated.length === 1 && stillHidden1 && stillHidden1.result && !stillHidden1.result.isError && stillHidden2 && stillHidden2.result && !stillHidden2.result.isError,
    JSON.stringify({ windowsCreated, stillHidden1, stillHidden2 }),
  );
  pingVisible = true;
  moveRevealsTab = true;
  tabHandler = async () => ({ ok: false, error: "unhandled action" });

  let keepaliveJobs = 0;
  tabHandler = async (job) => {
    if (job.action === "keepalive") {
      keepaliveJobs += 1;
      return { ok: true, result: { keepalive: true, ts: 123 } };
    }
    return { ok: false, error: "unexpected action " + job.action };
  };
  const keepaliveResp = await sendInternal({ type: "keepalive" });
  check(
    "keepalive internal message dispatches page keepalive action",
    keepaliveResp && keepaliveResp.ok && keepaliveResp.result && keepaliveResp.result.keepalive === true && keepaliveJobs === 1 && keepaliveResp.state && keepaliveResp.state.workspace,
    JSON.stringify(keepaliveResp),
  );
  tabHandler = async () => ({ ok: false, error: "unhandled action" });

  const init = await callExternal(
    rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "harness", version: "0" } }),
  );
  check(
    "initialize negotiates requested supported protocol version",
    init && init.id === 1 && init.result && init.result.protocolVersion === "2025-03-26" && init.result.capabilities && init.result.capabilities.tools && init.result.serverInfo && init.result.serverInfo.name === "wmc-ide-mcp" && typeof init.result.instructions === "string",
    JSON.stringify(init),
  );
  const initOld = await callExternal(rpc(2, "initialize", { protocolVersion: "1999-01-01", capabilities: {} }));
  check("initialize falls back to newest supported version", initOld && initOld.result && initOld.result.protocolVersion === "2025-06-18", JSON.stringify(initOld));

  const webPageResp = await callExternal(rpc(3, "ping"), { id: EXT_ID, url: "https://evil.example/page", origin: "https://evil.example" });
  check("web page sender rejected", webPageResp && webPageResp.error && webPageResp.error.code === -32001, JSON.stringify(webPageResp));
  const selfResp = await callExternal(rpc(4, "ping"), { id: EXT_ID, url: "chrome-extension://" + EXT_ID + "/popup.html", origin: "chrome-extension://" + EXT_ID });
  check("self sender rejected on external channel", selfResp && selfResp.error && selfResp.error.code === -32001, JSON.stringify(selfResp));
  const contentResp = await callExternal(rpc(5, "ping"), { id: CALLER_ID, tab: { id: 1 }, url: "https://www.modelscope.cn/code/workspace", origin: "https://www.modelscope.cn" });
  check("sender with web page url (content script / page) rejected", contentResp && contentResp.error && contentResp.error.code === -32001, JSON.stringify(contentResp));
  const tabPageResp = await callExternal(rpc(50, "ping"), { id: CALLER_ID, tab: { id: 7 }, url: "chrome-extension://" + CALLER_ID + "/test.html", origin: "chrome-extension://" + CALLER_ID });
  check("extension page open in a tab is accepted", tabPageResp && tabPageResp.result && !tabPageResp.error, JSON.stringify(tabPageResp));
  const anonResp = await callExternal(rpc(6, "ping"), {});
  check("sender without extension id rejected", anonResp && anonResp.error && anonResp.error.code === -32001, JSON.stringify(anonResp));

  const setUp = await sendInternal({
    type: "set_config",
    config: { onlyAllowedCallers: true, allowedCallers: CALLER_ID + "\n" + OTHER_ID + "\n* \nbad id\n" + CALLER_ID },
  });
  check(
    "allowlist sanitized (trim, dedupe, drop '*')",
    JSON.stringify(setUp.state.config.allowedCallers) === JSON.stringify([CALLER_ID, OTHER_ID]) && setUp.state.config.onlyAllowedCallers === true,
    JSON.stringify(setUp.state.config),
  );
  await sendInternal({ type: "set_config", config: { onlyAllowedCallers: true, allowedCallers: CALLER_ID } });
  const denied = await callExternal(rpc(7, "ping"), callerSender(OTHER_ID));
  check("non-allowlisted extension rejected in whitelist mode", denied && denied.error && denied.error.code === -32001, JSON.stringify(denied));
  const allowed = await callExternal(rpc(8, "ping"), callerSender(CALLER_ID));
  check("allowlisted extension accepted", allowed && allowed.result && typeof allowed.result === "object" && !allowed.error, JSON.stringify(allowed));
  await sendInternal({ type: "set_config", config: { onlyAllowedCallers: false } });

  // ------------------------------------------------------------------ //
  // 4. protocol details
  // ------------------------------------------------------------------ //
  const ping = await callExternal(rpc(10, "ping"));
  check("ping returns empty result", ping && ping.id === 10 && JSON.stringify(ping.result) === "{}", JSON.stringify(ping));
  const notif = await callExternal({ jsonrpc: "2.0", method: "notifications/initialized" });
  check("notification returns null", notif === null, JSON.stringify(notif));
  const batch = await callExternal([
    rpc(11, "ping"),
    { jsonrpc: "2.0", method: "notifications/initialized" },
    rpc(12, "tools/list"),
  ]);
  check(
    "batch returns responses for requests only",
    Array.isArray(batch) && batch.length === 2 && batch[0].id === 11 && batch[1].id === 12 && Array.isArray(batch[1].result.tools),
    JSON.stringify(batch && batch.map((r) => r.id)),
  );
  const badVer = await callExternal({ jsonrpc: "1.0", id: 13, method: "ping" });
  check("invalid jsonrpc version -> -32600", badVer && badVer.error && badVer.error.code === -32600, JSON.stringify(badVer));
  const unknownMethod = await callExternal(rpc(14, "resources/list"));
  check("unknown method -> -32601", unknownMethod && unknownMethod.error && unknownMethod.error.code === -32601, JSON.stringify(unknownMethod));
  const unknownTool = await callExternal(rpc(15, "tools/call", { name: "nope", arguments: {} }));
  check("unknown tool -> -32602", unknownTool && unknownTool.error && unknownTool.error.code === -32602, JSON.stringify(unknownTool));
  const badArgs = await callExternal(rpc(16, "tools/call", { name: "read_file", arguments: {} }));
  check("missing required tool argument -> -32602", badArgs && badArgs.error && badArgs.error.code === -32602 && /file_path/.test(badArgs.error.message), JSON.stringify(badArgs));
  const wrongType = await callExternal(rpc(17, "tools/call", { name: "search_file", arguments: { q: 123 } }));
  check("wrong argument type -> -32602", wrongType && wrongType.error && wrongType.error.code === -32602, JSON.stringify(wrongType));

  const listed = await callExternal(rpc(18, "tools/list"));
  const toolNames = listed.result.tools.map((t) => t.name).sort();
  const expectedNames = [
    "apply_patch",
    "create_new_file",
    "execute_terminal_command",
    "list_directory_tree",
    "read_file",
    "search_file",
    "search_regex",
    "search_text",
  ].sort();
  check("tools/list exposes JetBrains-shaped tool set", JSON.stringify(toolNames) === JSON.stringify(expectedNames), toolNames);
  check(
    "tools/list entries are plain JSON with object inputSchema",
    listed.result.tools.every((t) => typeof t.description === "string" && t.description.length > 0 && t.inputSchema && t.inputSchema.type === "object" && !("handler" in t) && JSON.stringify(JSON.parse(JSON.stringify(t))) === JSON.stringify(t)),
  );

  // ------------------------------------------------------------------ //
  // 5. tools/call through the workspace tab dispatcher
  // ------------------------------------------------------------------ //
  tabHandler = async (job) => {
    if (job.action === "file_read") return { ok: true, result: { content: "alpha\nbeta\ngamma\ndelta\n" } };
    if (job.action === "term_exec") return { ok: true, result: { session_id: "wmc-main", output: "hello\nworld\n", exit_code: 0, timed_out: false } };
    return { ok: false, error: "unexpected action " + job.action };
  };
  sentToTab.length = 0;
  const readResp = await callExternal(
    rpc(20, "tools/call", { name: "read_file", arguments: { file_path: "src/a.txt", projectPath: "/workspace", start_line: 2, max_lines: 2 } }),
  );
  const readJob = sentToTab.find((s) => s.message.type === "ide_job");
  check("read_file sent to workspace tab with joined path", readJob && readJob.tabId === 42 && readJob.message.job.action === "file_read" && readJob.message.job.args.path === "/workspace/src/a.txt", JSON.stringify(readJob && readJob.message));
  const readText = readResp && readResp.result && readResp.result.content && readResp.result.content[0] && readResp.result.content[0].text;
  check(
    "read_file returns numbered slice",
    typeof readText === "string" && readText.includes("2 | beta") && readText.includes("3 | gamma") && !readText.includes("alpha") && !readText.includes("delta") && readText.includes("(showing lines 2-3 of 4)"),
    readText,
  );

  sentToTab.length = 0;
  const termResp = await callExternal(
    rpc(21, "tools/call", { name: "execute_terminal_command", arguments: { command: "echo hi", timeout: 5000 } }),
  );
  const termJob = sentToTab.find((s) => s.message.type === "ide_job");
  check(
    "execute_terminal_command -> term_exec with seconds timeout and default session",
    termJob && termJob.message.job.action === "term_exec" && termJob.message.job.args.timeout === 5 && termJob.message.job.args.session_id === "wmc-main" && / 'echo' 'hi'$/.test(termJob.message.job.args.command),
    JSON.stringify(termJob && termJob.message),
  );
  const termText = termResp.result.content[0].text;
  const termJson = JSON.parse(termText);
  check(
    "execute_terminal_command returns JetBrains-shaped JSON fields",
    termJson.command_exit_code === 0 && termJson.command_output === "hello\nworld\n" && !("is_timed_out" in termJson),
    termText,
  );

  sentToTab.length = 0;
  await callExternal(
    rpc(22, "tools/call", { name: "execute_terminal_command", arguments: { command: "pwd | cat", executeInShell: true, projectPath: "/proj" } }),
  );
  const cdJob = sentToTab.find((s) => s.message.type === "ide_job");
  check(
    "executeInShell=true keeps shell syntax raw; projectPath prefixes cd; default timeout 60s",
    cdJob && cdJob.message.job.args.command === "cd '/proj' || exit 1; pwd | cat" && cdJob.message.job.args.timeout === 60,
    JSON.stringify(cdJob && cdJob.message),
  );

  tabHandler = async () => ({ ok: false, error: "boom from page" });
  const failResp = await callExternal(rpc(23, "tools/call", { name: "read_file", arguments: { file_path: "x.txt" } }));
  check(
    "tool execution error becomes isError result (not protocol error)",
    failResp && failResp.result && failResp.result.isError === true && /boom from page/.test(failResp.result.content[0].text) && !failResp.error,
    JSON.stringify(failResp),
  );

  const savedTabs = TABS.splice(0, TABS.length);
  const noTabResp = await callExternal(rpc(24, "tools/call", { name: "read_file", arguments: { file_path: "x.txt" } }));
  TABS.push(...savedTabs);
  check(
    "missing workspace tab reported as tool error",
    noTabResp && noTabResp.result && noTabResp.result.isError === true && /workspace web IDE tab not found/.test(noTabResp.result.content[0].text),
    JSON.stringify(noTabResp),
  );
  tabHandler = async (job) => ({ ok: false, error: "unhandled action " + job.action });

  // ------------------------------------------------------------------ //
  // 6. long-lived port transport
  // ------------------------------------------------------------------ //
  const port = makePort(callerSender(CALLER_ID));
  connectExternalListener(port);
  check("port transport registers listener", port.listeners.length === 1 && !port.disconnected);
  port.emit(rpc(30, "ping"));
  await sleep(20);
  check("port transport posts JSON-RPC response", port.posted.length === 1 && port.posted[0].id === 30 && JSON.stringify(port.posted[0].result) === "{}", JSON.stringify(port.posted));

  const badPort = makePort({ id: EXT_ID, url: "https://evil.example/", origin: "https://evil.example" });
  connectExternalListener(badPort);
  check("unauthorized port is disconnected", badPort.disconnected === true && badPort.listeners.length === 0);

  // ------------------------------------------------------------------ //
  // 7. tools.js direct tests (pure tool logic with fake exec)
  // ------------------------------------------------------------------ //
  const T = globalThis.WmcTools;
  const fake = makeFakeFs({
    "/p/a.txt": "one\ntwo\nthree\nfour\nfive\n",
    "/p/empty.txt": "",
    "src/app.py": "def a():\n    return 1\n\ndef b():\n    return 2\n",
    "old.txt": "old\n",
    "src/gone.txt": "x\n",
    "u.txt": "def a():\n    return 1\n\n",
  });

  const lines23 = await T.callTool("read_file", { file_path: "a.txt", projectPath: "/p", mode: "lines", start_line: 2, end_line: 3 }, fake.exec);
  check("read_file lines mode inclusive", lines23.includes("2 | two") && lines23.includes("3 | three") && !lines23.includes("four") && lines23.includes("(showing lines 2-3 of 5)"), lines23);
  const emptyRead = await T.callTool("read_file", { file_path: "empty.txt", projectPath: "/p" }, fake.exec);
  check("read_file empty file", emptyRead === "(empty file)", emptyRead);
  const beyondRead = await T.callTool("read_file", { file_path: "a.txt", projectPath: "/p", start_line: 99 }, fake.exec);
  check("read_file beyond EOF", beyondRead === "(no lines: file has 5 lines)", beyondRead);
  let threw = null;
  try {
    await T.callTool("read_file", { file_path: "a.txt", projectPath: "/p", mode: "indentation" }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("read_file rejects unsupported mode", threw && /Unsupported read mode/.test(threw.message), threw && threw.message);

  const created = await T.callTool("create_new_file", { pathInProject: "src/new.txt", text: "hi" }, fake.exec);
  check("create_new_file writes file and creates parent dir", created === "Created file: src/new.txt" && fake.files.get("src/new.txt") === "hi" && fake.dirs.has("src"), created);
  threw = null;
  try {
    await T.callTool("create_new_file", { pathInProject: "src/new.txt", text: "again" }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("create_new_file refuses existing file without overwrite", threw && /already exists/.test(threw.message), threw && threw.message);
  const overwritten = await T.callTool("create_new_file", { pathInProject: "src/new.txt", text: "again", overwrite: true }, fake.exec);
  check("create_new_file overwrites with overwrite=true", overwritten === "Overwrote file: src/new.txt" && fake.files.get("src/new.txt") === "again", overwritten);
  threw = null;
  try {
    await T.callTool("create_new_file", { pathInProject: "../escape.txt" }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("create_new_file rejects path escaping project", threw && /escapes the project directory/.test(threw.message), threw && threw.message);
  threw = null;
  try {
    await T.callTool("create_new_file", { pathInProject: "/etc/x" }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("create_new_file rejects absolute path without projectPath", threw && /absolute paths are not allowed/.test(threw.message), threw && threw.message);

  // Codex apply_patch: add, update (two hunks), move, delete
  const codexPatch = [
    "*** Begin Patch",
    "*** Add File: src/new.py",
    '+print("hi")',
    '+print("bye")',
    "*** Update File: src/app.py",
    "@@ def a():",
    " def a():",
    "     return 1",
    "@@ def b():",
    " def b():",
    "-    return 2",
    "+    return 3",
    "*** Update File: old.txt",
    "*** Move to: moved.txt",
    "@@",
    "-old",
    "+new",
    "*** Delete File: src/gone.txt",
    "*** End Patch",
    "",
  ].join("\n");
  const patchResult = await T.callTool("apply_patch", { input: codexPatch }, fake.exec);
  check("apply_patch add file", fake.files.get("src/new.py") === 'print("hi")\nprint("bye")\n', JSON.stringify(fake.files.get("src/new.py")));
  check("apply_patch update two hunks", fake.files.get("src/app.py") === "def a():\n    return 1\n\ndef b():\n    return 3\n", JSON.stringify(fake.files.get("src/app.py")));
  check("apply_patch move file", fake.files.get("moved.txt") === "new\n" && !fake.files.has("old.txt"), JSON.stringify(fake.files.get("moved.txt")));
  check("apply_patch delete file", !fake.files.has("src/gone.txt"));
  check("apply_patch summary", patchResult.includes("A src/new.py") && patchResult.includes("M src/app.py") && patchResult.includes("M old.txt -> moved.txt") && patchResult.includes("D src/gone.txt"), patchResult);

  // unified diff apply_patch
  const unifiedUpdate = ["--- a/u.txt", "+++ b/u.txt", "@@ -1,2 +1,2 @@", " def a():", "-    return 1", "+    return 10", ""].join("\n");
  await T.callTool("apply_patch", { patch: unifiedUpdate }, fake.exec);
  check("unified diff update (alias 'patch')", fake.files.get("u.txt") === "def a():\n    return 10\n\n", JSON.stringify(fake.files.get("u.txt")));
  const unifiedAdd = ["--- /dev/null", "+++ b/dir/newfile.txt", "@@ -0,0 +1,2 @@", "+first", "+second", ""].join("\n");
  await T.callTool("apply_patch", { input: unifiedAdd }, fake.exec);
  check("unified diff add file", fake.files.get("dir/newfile.txt") === "first\nsecond\n", JSON.stringify(fake.files.get("dir/newfile.txt")));
  const unifiedDelete = ["--- a/dir/newfile.txt", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-first", "-second", ""].join("\n");
  await T.callTool("apply_patch", { input: unifiedDelete }, fake.exec);
  check("unified diff delete file", !fake.files.has("dir/newfile.txt"));
  threw = null;
  try {
    await T.callTool("apply_patch", { input: ["*** Begin Patch", "*** Add File: ../evil.txt", "+x", "*** End Patch"].join("\n") }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("apply_patch rejects path escaping project", threw && /escapes the project directory/.test(threw.message), threw && threw.message);
  threw = null;
  try {
    await T.callTool("apply_patch", { input: "*** Begin Patch\n*** Update File: u.txt\n@@\n-nothing matches\n+x\n*** End Patch" }, fake.exec);
  } catch (e) {
    threw = e;
  }
  check("apply_patch reports unmatched hunk", threw && /did not match/.test(threw.message), threw && threw.message);

  // search / tree handlers build the right adapter jobs and format results
  fake.calls.length = 0;
  const sf = await T.callTool("search_file", { q: "*.py", paths: ["src/**"], limit: 5, projectPath: "/proj" }, fake.exec);
  const sfCall = fake.calls.find((c) => c.action === "file_search");
  check(
    "search_file adapter call",
    sfCall && sfCall.args.root === "/proj" && sfCall.args.pattern === "*.py" && JSON.stringify(sfCall.args.paths) === JSON.stringify(["src/**"]) && sfCall.args.limit === 5 && !("timeout" in sfCall.args),
    JSON.stringify(sfCall && sfCall.args),
  );
  check("search_file formats files", sf === "src/app.py\ntests/test_app.py", sf);
  const st = await T.callTool("search_text", { q: "needle" }, fake.exec);
  check("search_text adapter call + format", fake.calls.some((c) => c.action === "file_search_text" && c.args.q === "needle" && c.args.regex === false && c.args.root === "." && c.args.limit === 100) && st === "src/app.py:3:5: x = needle", st);
  await T.callTool("search_regex", { q: "n[e]+dle" }, fake.exec);
  check("search_regex sets regex=true", fake.calls.some((c) => c.action === "file_search_text" && c.args.q === "n[e]+dle" && c.args.regex === true));
  const tree = await T.callTool("list_directory_tree", { projectPath: "/proj", maxDepth: 2 }, fake.exec);
  const treeCall = fake.calls.find((c) => c.action === "dir_tree");
  check("list_directory_tree adapter call + output", treeCall && treeCall.args.path === "/proj" && treeCall.args.max_depth === 2 && tree === ".\n├── a.py\n└── b.txt", JSON.stringify(treeCall && treeCall.args));

  // parseCommandLine mirrors JetBrains ParametersListUtil.parse
  const pc = T.parseCommandLine;
  check(
    "parseCommandLine handles quotes and escapes",
    JSON.stringify(pc(`echo "hi there" 'a b' c\\ d`)) === JSON.stringify(["echo", "hi there", "a b", "c d"]),
    JSON.stringify(pc(`echo "hi there" 'a b' c\\ d`)),
  );
  check(
    "parseCommandLine keeps shell operators as literal args",
    JSON.stringify(pc("echo a && echo b")) === JSON.stringify(["echo", "a", "&&", "echo", "b"]),
    JSON.stringify(pc("echo a && echo b")),
  );
  check(
    "parseCommandLine preserves empty quoted args",
    JSON.stringify(pc(`cmd "" ''`)) === JSON.stringify(["cmd", "", ""]),
    JSON.stringify(pc(`cmd "" ''`)),
  );

  // process-mode launcher really executes argv directly (no shell)
  {
    const argv = pc(`echo hi | cat`);
    const cmd = `python3 -c ${T.shellQuote(T.EXEC_HELPER_PY)} ${argv.map(T.shellQuote).join(" ")}`;
    const direct = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: 15000 });
    check("process mode runs argv directly, operators stay literal", direct.status === 0 && direct.stdout === "hi | cat\n", direct.stdout + direct.stderr);
    const missing = spawnSync("sh", ["-c", `python3 -c ${T.shellQuote(T.EXEC_HELPER_PY)} 'wmc-no-such-binary-xyz'`], { encoding: "utf8", timeout: 15000 });
    check("process mode missing binary reports error without executing", missing.status === 126 && /Can't execute command line/.test(missing.stderr), missing.status + " " + missing.stderr);
  }

  // truncateText mirrors JetBrains util/text.util.kt (START default keeps first lines)
  {
    const src = "1\n2\n3\n4\n5";
    const marker = T.TRUNCATED_MARKER;
    check("truncateText START keeps first lines", T.truncateText(src, 3, "START") === `1\n2\n${marker}`, T.truncateText(src, 3, "START"));
    check("truncateText END keeps last lines", T.truncateText(src, 3, "END") === `${marker}\n4\n5`, T.truncateText(src, 3, "END"));
    check("truncateText MIDDLE keeps head and tail", T.truncateText(src, 4, "MIDDLE") === `1\n2\n${marker}\n5`, T.truncateText(src, 4, "MIDDLE"));
    check("truncateText MIDDLE with limit 3 has no tail slice(-0) bug", T.truncateText(src, 3, "MIDDLE") === `1\n${marker}`, T.truncateText(src, 3, "MIDDLE"));
    check("truncateText NONE keeps everything", T.truncateText(src, 3, "NONE") === src, T.truncateText(src, 3, "NONE"));
    check("truncateText default is START with 1000-line limit", T.truncateText(src) === src && T.truncateText(src, 3) === `1\n2\n${marker}`);
    const huge = "x".repeat(70000);
    const capped = T.truncateText(huge, 100, "NONE");
    check("truncateText caps text at 64 KiB plus marker", capped.length === 65536 + marker.length && capped.endsWith(marker));
    let threw = null;
    try { T.truncateText(src, 2, "START"); } catch (e) { threw = e; }
    check("truncateText requires maxLinesCount > 2", threw && /greater than 2/.test(threw.message), threw && threw.message);
  }

  // execute_terminal_command handler: defaults, JSON result, timeout, optional fresh terminal
  {
    const calls = [];
    const execWith = (result) => async (action, args) => {
      calls.push({ action, args });
      if (action === "term_exec") return result;
      if (action === "term_kill") return { status: 200 };
      throw new Error("unexpected " + action);
    };
    const run = async (result, args) => JSON.parse(await T.callTool("execute_terminal_command", { command: "x y", ...args }, execWith(result)));

    calls.length = 0;
    const okRes = await run({ output: "out\n", exit_code: 0, timed_out: false }, { maxLinesCount: 5 });
    const okCall = calls.find((c) => c.action === "term_exec");
    check(
      "terminal default: process mode, 60s timeout, session wmc-main, JSON result",
      okRes.command_exit_code === 0 && okRes.command_output === "out\n" && !("is_timed_out" in okRes) &&
        okCall.args.timeout === 60 && okCall.args.session_id === "wmc-main" && / 'x' 'y'$/.test(okCall.args.command) &&
        !calls.some((c) => c.action === "term_kill"),
      JSON.stringify({ okRes, okCall }),
    );
    calls.length = 0;
    await T.callTool("execute_terminal_command", { command: "echo a | tr a A", executeInShell: true }, execWith({ output: "", exit_code: 0, timed_out: false }));
    check(
      "terminal executeInShell=true passes command raw",
      calls[0].args.command === "echo a | tr a A",
      calls[0] && calls[0].args.command,
    );
    const timeoutRes = await run({ output: "partial\n", exit_code: null, timed_out: true }, { timeout: 1000 });
    check(
      "terminal timeout returns is_timed_out with partial output only",
      timeoutRes.is_timed_out === true && timeoutRes.command_output === "partial\n" && !("command_exit_code" in timeoutRes),
      JSON.stringify(timeoutRes),
    );
    const failRes = await run({ output: "oops\n", exit_code: 2, timed_out: false }, {});
    check("terminal non-zero exit code is in JSON", failRes.command_exit_code === 2 && failRes.command_output === "oops\n", JSON.stringify(failRes));
    const truncRes = await run({ output: "1\n2\n3\n4\n5", exit_code: 0, timed_out: false }, { maxLinesCount: 3 });
    check("terminal default truncateMode START keeps first lines", truncRes.command_output === `1\n2\n${T.TRUNCATED_MARKER}`, JSON.stringify(truncRes));
    let badMax = null;
    try { await run({ output: "", exit_code: 0, timed_out: false }, { maxLinesCount: 2 }); } catch (e) { badMax = e; }
    check("terminal maxLinesCount <= 2 rejected", badMax && /greater than 2/.test(badMax.message), badMax && badMax.message);

    calls.length = 0;
    await T.callTool("execute_terminal_command", { command: "x", reuseExistingTerminalWindow: false }, execWith({ output: "", exit_code: 0, timed_out: false }));
    const freshCall = calls.find((c) => c.action === "term_exec");
    const killCall = calls.find((c) => c.action === "term_kill");
    check(
      "reuseExistingTerminalWindow=false uses a fresh session and kills it",
      freshCall && freshCall.args.session_id.startsWith("wmc-job-") && killCall && killCall.args.id === freshCall.args.session_id,
      JSON.stringify(calls.map((c) => ({ action: c.action, id: c.args.session_id || c.args.id }))),
    );
  }

  // ------------------------------------------------------------------ //
  // 8. never touched the network
  // ------------------------------------------------------------------ //
  check("no fetch/network calls during the whole run", fetchCalls.length === 0, fetchCalls.length);

  if (failed) {
    console.log("FAILED: " + failed);
    process.exit(1);
  }
  console.log("all extension checks passed");
  process.exit(0);
})().catch((err) => {
  console.error("harness error:", err);
  process.exit(1);
});
