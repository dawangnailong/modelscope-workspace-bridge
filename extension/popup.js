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
  const adapter = state.adapter || {};
  const operator = state.operator || {};
  const mode = cfg.mode || "ide";
  const badge = $("status");

  if (adapter.status === "outdated") {
    badge.className = "status warn";
    badge.textContent = "已停止：适配器需要更新";
  } else if (mode !== "ide" && state.relay && state.relay.ok && state.cookies > 0) {
    badge.className = "status ok";
    badge.textContent = "Bridge 模式：网关会话已同步";
  } else if (mode !== "bridge" && operator.connected) {
    badge.className = "status ok";
    badge.textContent = "IDE 模式：Web Terminal 已连接";
  } else if (mode !== "bridge" && operator.error) {
    badge.className = "status warn";
    badge.textContent = "IDE 模式未就绪：" + operator.error;
  } else {
    badge.className = "status idle";
    badge.textContent = "未就绪：" + (adapter.reason || "等待页面信号");
  }

  const rows = [
    ["mode", mode],
    ["adapter", `${state.adapterVersion} / ${adapter.status}`],
    ["maas", state.observed.maas || "—"],
    ["api shape", state.observed.apiShapeOk === null ? "—" : state.observed.apiShapeOk ? "ok" : "changed"],
    ["operator", operator.connected ? "connected" : (operator.error || "idle")],
    ["gateway", state.gatewayBase || "—"],
    ["cookies", String(state.cookies)],
    ["relay", state.relay && state.relay.ok ? "connected" : (state.relay && state.relay.error) || "—"],
    ["last sync", fmtTime(state.lastSync)],
  ];
  $("facts").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join("");

  if (document.activeElement !== $("relayUrl")) $("relayUrl").value = cfg.relayUrl || "";
  if (document.activeElement !== $("relayToken")) $("relayToken").value = cfg.relayToken || "";
  if (document.activeElement !== $("instance")) $("instance").value = cfg.instance || "";
  if (document.activeElement !== $("mode")) $("mode").value = mode;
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
      mode: $("mode").value,
      relayUrl: $("relayUrl").value.trim(),
      relayToken: $("relayToken").value.trim(),
      instance: $("instance").value.trim(),
    },
  });
});

$("sync").addEventListener("click", () => send({ type: "force_sync" }));

function instance() {
  return ($("instance").value || "2509763").trim();
}

$("openTerm").addEventListener("click", () => {
  api.tabs.create({
    url: `https://${instance()}-proxy-8090.dsw-gateway-cn-hangzhou.data.aliyun.com/`,
  });
});

$("open9806").addEventListener("click", () => {
  api.tabs.create({
    url: `https://${instance()}-proxy-9806.dsw-gateway-cn-hangzhou.data.aliyun.com/health`,
  });
});

refresh();
setInterval(refresh, 1500);
