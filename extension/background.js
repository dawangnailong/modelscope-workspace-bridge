// Service worker / background script (Chrome MV3 and Firefox MV3).
//
// The extension IS the IDE MCP server, and everything stays in the browser:
//   - workspace_inject.js / workspace_content.js drive the web IDE embedded in
//     the open modelscope.cn/code/workspace tab (same-origin, page session).
//   - mcp.js implements MCP JSON-RPC 2.0 (initialize / ping / tools/list /
//     tools/call); tools.js implements the JetBrains-shaped IDE tools.
//   - This file wires the two and exposes MCP to OTHER BROWSER EXTENSIONS via
//     runtime.onMessageExternal (one-shot JSON-RPC) and
//     runtime.onConnectExternal (long-lived port). No HTTP server, no relay,
//     no token, no network requests, and never any cookie access.
//
// The client side (an agent extension, a web worker, an agent page or control
// page, or a local-agent adapter) is intentionally out of scope: any of them
// can talk to this server over the extension messaging contract documented in
// README.md.
const api = globalThis.browser || globalThis.chrome;

if (typeof importScripts === "function" && typeof WmcMcp === "undefined") {
  importScripts("mcp.js", "tools.js");
}

const WORKSPACE_MATCH = "https://www.modelscope.cn/code/workspace";
const EXTENSION_ORIGIN_RE = /^(chrome|moz|safari-web)-extension:\/\//;
const SERVER_INFO = { name: "wmc-ide-mcp", version: "0.5.0" };
const SERVER_INSTRUCTIONS =
  "Tools control the ModelScope workspace web IDE open in this browser: files and a shell inside the workspace container. " +
  "Paths are relative to the IDE workspace root (the folder open in the IDE) unless projectPath is provided.";

const DEFAULT_CONFIG = {
  // When false (default) every browser extension may call this MCP server.
  // When true only extension IDs listed in allowedCallers are accepted.
  onlyAllowedCallers: false,
  allowedCallers: [],
};

const state = {
  config: { ...DEFAULT_CONFIG, allowedCallers: [] },
  workspace: { connected: false, tabId: null, href: "", title: "", lastSeen: 0 },
  lastError: "",
  tabUrls: [],
};

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //

function sanitizeCallers(input) {
  let items = [];
  if (Array.isArray(input)) items = input;
  else if (typeof input === "string") items = input.split(/[\n,]+/);
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const id = String(raw == null ? "" : raw).trim();
    if (!id || id === "*" || id.length > 256) continue;
    if (!/^[A-Za-z0-9._@{}:-]+$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function loadConfig() {
  const stored = await api.storage.local.get("config");
  const cfg = (stored && stored.config) || {};
  state.config = {
    onlyAllowedCallers: cfg.onlyAllowedCallers === true,
    allowedCallers: sanitizeCallers(cfg.allowedCallers),
  };
}

async function saveConfig() {
  await api.storage.local.set({ config: state.config });
}

function publicState() {
  return {
    config: {
      onlyAllowedCallers: state.config.onlyAllowedCallers,
      allowedCallers: [...state.config.allowedCallers],
    },
    workspace: { ...state.workspace },
    lastError: state.lastError,
    tabUrls: [...state.tabUrls],
    server: {
      id: api.runtime.id,
      name: SERVER_INFO.name,
      version: SERVER_INFO.version,
      protocolVersion: WmcMcp.LATEST_PROTOCOL_VERSION,
      supportedProtocolVersions: WmcMcp.SUPPORTED_PROTOCOL_VERSIONS.slice(),
      toolCount: WmcTools.tools.length,
      transport: "browser-extension-messaging",
    },
  };
}

// --------------------------------------------------------------------------- //
// workspace web IDE dispatch
// --------------------------------------------------------------------------- //

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function workspaceTabs() {
  const tabs = await api.tabs.query({ url: "https://www.modelscope.cn/*" });
  const candidates = (tabs || []).filter((tab) => (tab.url || "").startsWith(WORKSPACE_MATCH));
  candidates.sort(
    (a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.lastAccessed || 0) - (a.lastAccessed || 0),
  );
  state.tabUrls = candidates.map((tab) => tab.url || "");
  return candidates;
}

function jobTimeoutMs(action, args) {
  const seconds = Number(args && args.timeout) || 0;
  if (action === "term_exec") return Math.max(25000, (seconds || 30) * 1000 + 15000);
  if (seconds) return Math.max(20000, seconds * 1000 + 10000);
  return 45000;
}

// Serialize workspace jobs: the page-side adapter captures terminal output
// into a shared per-session buffer, so concurrent jobs must not interleave.
let jobChain = Promise.resolve();
function enqueueJob(task) {
  const run = jobChain.then(task, task);
  jobChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

// A hidden browser tab is timer-throttled by Chromium (eventually to ~1/min),
// and the web IDE's terminal data path stalls with it. Moving the workspace
// tab into its own unfocused window keeps document.visibilityState "visible"
// (the tab is the selected tab of a non-minimized window) while the agent UI
// in another window keeps focus. Done at most once per hidden episode: if the
// new window is still reported hidden (e.g. occluded behind another window),
// don't keep spawning windows on every tool call.
let visibilityFixBusy = false;
const visibilityMovedTabs = new Set();
async function ensureWorkspaceVisible(tabs) {
  if (visibilityFixBusy) return;
  for (const tab of tabs) {
    let answer = null;
    try {
      answer = await withTimeout(api.tabs.sendMessage(tab.id, { type: "ide_ping" }), 3000, "ide ping");
    } catch {
      continue;
    }
    if (!answer || !answer.ok) continue;
    if (answer.visible) {
      visibilityMovedTabs.delete(tab.id);
      return;
    }
    if (visibilityMovedTabs.has(tab.id)) continue;
    visibilityFixBusy = true;
    try {
      if (api.windows && typeof api.windows.create === "function") {
        await api.windows.create({ tabId: tab.id, focused: false });
        visibilityMovedTabs.add(tab.id);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } catch {
      /* best effort */
    } finally {
      visibilityFixBusy = false;
    }
    return;
  }
}

async function execInWorkspace(action, args) {
  const tabs = await workspaceTabs();
  if (!tabs.length) {
    state.workspace.connected = false;
    throw new Error(
      "workspace web IDE tab not found: open https://www.modelscope.cn/code/workspace and wait for the IDE to load",
    );
  }
  await ensureWorkspaceVisible(tabs);
  let lastError = null;
  for (const tab of tabs) {
    let answer;
    try {
      answer = await withTimeout(
        api.tabs.sendMessage(tab.id, { type: "ide_job", job: { action, args: args || {} } }),
        jobTimeoutMs(action, args),
        `workspace job ${action}`,
      );
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!answer) {
      lastError = new Error("workspace content script returned no answer");
      continue;
    }
    state.workspace.connected = true;
    state.workspace.tabId = tab.id;
    state.workspace.lastSeen = Date.now();
    if (answer.ok === false) {
      throw new Error(answer.error || "workspace operator error");
    }
    state.lastError = "";
    return answer.result;
  }
  state.workspace.connected = false;
  const detail = lastError && lastError.message ? lastError.message : "no workspace tab";
  state.lastError = detail;
  throw new Error(`workspace web IDE is not reachable: ${detail}`);
}

async function pingWorkspace() {
  let tabs = [];
  try {
    tabs = await workspaceTabs();
  } catch {
    tabs = [];
  }
  for (const tab of tabs) {
    try {
      const answer = await withTimeout(api.tabs.sendMessage(tab.id, { type: "ide_ping" }), 4000, "ide ping");
      if (answer && answer.ok) {
        state.workspace = {
          connected: true,
          tabId: tab.id,
          href: String(answer.href || tab.url || ""),
          title: String(answer.title || ""),
          lastSeen: Date.now(),
        };
        state.lastError = "";
        return true;
      }
    } catch {
      /* try next tab */
    }
  }
  state.workspace.connected = false;
  if (!tabs.length) state.workspace.tabId = null;
  return false;
}

// --------------------------------------------------------------------------- //
// MCP server
// --------------------------------------------------------------------------- //

const mcpServer = WmcMcp.createServer({
  tools: WmcTools.tools,
  serverInfo: SERVER_INFO,
  instructions: SERVER_INSTRUCTIONS,
  callTool: (name, args) => enqueueJob(() => WmcTools.callTool(name, args, execInWorkspace)),
});

// --------------------------------------------------------------------------- //
// external exposure: browser-extension messaging only
// --------------------------------------------------------------------------- //

function isExtensionSender(sender) {
  if (!sender || typeof sender.id !== "string" || !sender.id) return false;
  if (sender.id === api.runtime.id) return false; // ourselves, or a web page (Chrome sets the receiver id)
  // Extension pages (including ones open in a tab, which also carry sender.tab)
  // have an extension-scheme url/origin. Web pages and their content scripts
  // report the page URL and are rejected here.
  if (sender.url && !EXTENSION_ORIGIN_RE.test(sender.url)) return false;
  if (sender.origin && !EXTENSION_ORIGIN_RE.test(sender.origin)) return false;
  return true;
}

function isAuthorizedCaller(sender) {
  if (!isExtensionSender(sender)) return false;
  if (!state.config.onlyAllowedCallers) return true;
  return state.config.allowedCallers.includes(sender.id);
}

function requestIdOf(message) {
  if (message && typeof message === "object" && !Array.isArray(message) && message.id !== undefined) {
    return message.id;
  }
  return null;
}

function unauthorizedResponse(message) {
  return {
    jsonrpc: "2.0",
    id: requestIdOf(message),
    error: {
      code: WmcMcp.ERR.UNAUTHORIZED,
      message: "Unauthorized caller: this extension does not accept MCP requests from the sender",
    },
  };
}

function internalErrorResponse(message, error) {
  return {
    jsonrpc: "2.0",
    id: requestIdOf(message),
    error: { code: WmcMcp.ERR.INTERNAL, message: String(error && error.message ? error.message : error) },
  };
}

// One-shot request/response: other extension calls
//   chrome.runtime.sendMessage(SERVER_EXTENSION_ID, jsonRpcMessage)
// and receives the JSON-RPC response (null for notifications).
api.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (!isAuthorizedCaller(sender)) {
    sendResponse(unauthorizedResponse(message));
    return false;
  }
  mcpServer
    .handle(message)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse(internalErrorResponse(message, error)));
  return true;
});

// Long-lived port: other extension calls
//   const port = chrome.runtime.connect(SERVER_EXTENSION_ID);
//   port.postMessage(jsonRpcMessage) -> port.onMessage receives the response.
api.runtime.onConnectExternal.addListener((port) => {
  if (!isAuthorizedCaller(port.sender)) {
    try {
      port.disconnect();
    } catch {
      /* already closed */
    }
    return;
  }
  let chain = Promise.resolve();
  port.onMessage.addListener((message) => {
    chain = chain
      .then(() => mcpServer.handle(message))
      .then((response) => {
        try {
          port.postMessage(response);
        } catch {
          /* port closed */
        }
      })
      .catch((error) => {
        try {
          port.postMessage(internalErrorResponse(message, error));
        } catch {
          /* port closed */
        }
      });
  });
});

// --------------------------------------------------------------------------- //
// internal messages (popup + workspace_content.js)
// --------------------------------------------------------------------------- //

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (!message || !message.type) {
        sendResponse({ ok: false, error: "unknown message" });
        return;
      }
      if (message.type === "content_ready") {
        state.lastError = "";
        sendResponse({ ok: true });
        return;
      }
      if (message.type === "get_state") {
        await pingWorkspace();
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "set_config") {
        const cfg = (message && message.config) || {};
        if (cfg.onlyAllowedCallers !== undefined) {
          state.config.onlyAllowedCallers = cfg.onlyAllowedCallers === true;
        }
        if (cfg.allowedCallers !== undefined) {
          state.config.allowedCallers = sanitizeCallers(cfg.allowedCallers);
        }
        await saveConfig();
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "refresh") {
        await pingWorkspace();
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "keepalive") {
        const result = await execInWorkspace("keepalive", {});
        sendResponse({ ok: true, result, state: publicState() });
        return;
      }
      sendResponse({ ok: false, error: "unknown message type" });
    } catch (error) {
      sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
    }
  })();
  return true;
});

api.runtime.onInstalled.addListener(() => {
  loadConfig().catch(() => {});
});

api.runtime.onStartup.addListener(() => {
  loadConfig().catch(() => {});
});

loadConfig().catch(() => {});
