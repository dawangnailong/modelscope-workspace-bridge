const api = globalThis.browser || globalThis.chrome;
const $ = (id) => document.getElementById(id);

function fmtTime(ts) {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function render(state) {
  const cfg = state.config || {};
  const workspace = state.workspace || {};
  const server = state.server || {};
  const badge = $("status");

  if (workspace.connected) {
    badge.className = "status ok";
    badge.textContent = "Workspace Web IDE 已连接 · MCP 就绪";
  } else if (state.lastError) {
    badge.className = "status warn";
    badge.textContent = "未就绪：" + state.lastError;
  } else {
    badge.className = "status idle";
    badge.textContent = "未就绪：请打开 modelscope.cn/code/workspace";
  }

  const callers = cfg.onlyAllowedCallers
    ? `白名单（${(cfg.allowedCallers || []).length}）`
    : "所有浏览器扩展";
  const rows = [
    ["workspace", workspace.connected ? "connected" : "not connected"],
    ["tab", workspace.tabId == null ? "—" : String(workspace.tabId)],
    ["last seen", fmtTime(workspace.lastSeen)],
    ["server id", server.id || "—"],
    ["mcp", server.protocolVersion ? `MCP ${server.protocolVersion} · ${server.toolCount} tools` : "—"],
    ["transport", server.transport || "—"],
    ["callers", callers],
  ];
  $("facts").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join("");

  if (document.activeElement !== $("onlyAllowed")) $("onlyAllowed").checked = Boolean(cfg.onlyAllowedCallers);
  if (document.activeElement !== $("allowedCallers")) $("allowedCallers").value = (cfg.allowedCallers || []).join("\n");
}

async function refresh() {
  try {
    const response = await api.runtime.sendMessage({ type: "get_state" });
    if (response && response.state) render(response.state);
  } catch {
    /* worker restarting */
  }
}

async function send(message) {
  const response = await api.runtime.sendMessage(message);
  if (response && response.state) render(response.state);
}

$("save").addEventListener("click", () => {
  send({
    type: "set_config",
    config: {
      onlyAllowedCallers: $("onlyAllowed").checked,
      allowedCallers: $("allowedCallers").value,
    },
  });
});

$("refresh").addEventListener("click", () => send({ type: "refresh" }));

$("keepalive").addEventListener("click", async () => {
  const hint = $("actionHint");
  try {
    const response = await api.runtime.sendMessage({ type: "keepalive" });
    if (response && response.ok) {
      if (response.state) render(response.state);
      hint.textContent = "已发送保活活动信号（" + new Date().toLocaleTimeString() + "）";
    } else {
      hint.textContent = "保活失败：" + ((response && response.error) || "未知错误");
    }
  } catch (error) {
    hint.textContent = "保活失败：" + String(error && error.message ? error.message : error);
  }
});

$("copyId").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(api.runtime.id);
    $("status").textContent = "已复制扩展 ID：" + api.runtime.id;
  } catch {
    /* clipboard unavailable */
  }
});

$("openWorkspace").addEventListener("click", async () => {
  const url = "https://www.modelscope.cn/code/workspace";
  try {
    const tabs = await api.tabs.query({ url: "https://www.modelscope.cn/*" });
    const existing = tabs.find((tab) => (tab.url || "").startsWith(url));
    if (existing) {
      if (api.windows && existing.windowId != null) await api.windows.update(existing.windowId, { focused: true });
      else await api.tabs.update(existing.id, { active: true });
      return;
    }
    if (api.windows && typeof api.windows.create === "function") {
      await api.windows.create({ url, focused: true });
    } else {
      await api.tabs.create({ url });
    }
  } catch {
    /* ignore */
  }
});

refresh();
setInterval(refresh, 2000);
