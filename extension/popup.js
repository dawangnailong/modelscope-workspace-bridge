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
  const operator = state.operator || {};
  const relay = state.relay || {};
  const badge = $("status");

  if (operator.connected) {
    badge.className = "status ok";
    badge.textContent = "IDE 模式：Web Terminal 已连接";
  } else if (operator.error) {
    badge.className = "status warn";
    badge.textContent = "IDE 模式未就绪：" + operator.error;
  } else {
    badge.className = "status idle";
    badge.textContent = "未就绪：请打开 -proxy-8090 Web Terminal 页面";
  }

  const rows = [
    ["operator", operator.connected ? "connected" : (operator.error || "idle")],
    ["tab", operator.tabId == null ? "—" : String(operator.tabId)],
    ["last poll", fmtTime(operator.lastPoll)],
    ["relay", relay.ok ? "connected" : (relay.error || "—")],
    ["instance", cfg.instance || "—"],
    ["ide port", cfg.idePort || "—"],
  ];
  $("facts").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join("");

  if (document.activeElement !== $("relayUrl")) $("relayUrl").value = cfg.relayUrl || "";
  if (document.activeElement !== $("relayToken")) $("relayToken").value = cfg.relayToken || "";
  if (document.activeElement !== $("instance")) $("instance").value = cfg.instance || "";
  if (document.activeElement !== $("idePort")) $("idePort").value = cfg.idePort || "8090";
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
      relayUrl: $("relayUrl").value.trim(),
      relayToken: $("relayToken").value.trim(),
      instance: $("instance").value.trim(),
      idePort: ($("idePort").value || "8090").trim(),
    },
  });
});

$("refresh").addEventListener("click", () => send({ type: "refresh" }));

function instance() {
  return ($("instance").value || "2509763").trim();
}

function idePort() {
  return ($("idePort").value || "8090").trim();
}

$("openTerm").addEventListener("click", () => {
  api.tabs.create({
    url: `https://${instance()}-proxy-${idePort()}.dsw-gateway-cn-hangzhou.data.aliyun.com/`,
  });
});

refresh();
setInterval(refresh, 1500);
