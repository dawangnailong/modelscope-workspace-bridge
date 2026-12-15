// Service worker / background script (Chrome MV3 and Firefox MV3).
// Bridge mode mirrors gateway cookies to the relay; IDE mode polls the relay
// and forwards jobs to the open web-terminal tab. Neither mode is mandatory.
const api = globalThis.browser || globalThis.chrome;

const GATEWAY_DOMAIN = "dsw-gateway-cn-hangzhou.data.aliyun.com";

const ADAPTER = {
  id: "modelscope-workspace",
  version: "0.2.0",
  // Bump this list only after re-checking the workspace app by hand.
  knownMaas: ["2.13.196"],
  apiPath: "/v1/notebooks/paid/get",
  gatewayRe: /^(\d+)-proxy-(\d+)\.dsw-gateway-cn-hangzhou\.data\.aliyun\.com$/,
};

const DEFAULT_CONFIG = {
  mode: "ide", // "ide" (no cookie reads) | "bridge" | "both"
  relayUrl: "http://127.0.0.1:8790",
  relayToken: "",
  instance: "2509763",
  idePort: "8090",
  gatewayOverride: "",
};

const state = {
  config: { ...DEFAULT_CONFIG },
  observed: { maas: null, apiShapeOk: null, gatewayHost: "", pages: [] },
  adapter: {
    status: "unknown",
    reason: "waiting for the workspace page",
    observed_maas: null,
    adapter_version: ADAPTER.version,
  },
  cookies: 0,
  relay: { ok: false, error: "not synced yet" },
  operator: { connected: false, lastPoll: 0, error: "", tabId: null },
  ideBusy: false,
  lastSync: 0,
};

let lastNotified = "";
let syncTimer = null;

function publicState() {
  return {
    adapter: state.adapter,
    gatewayBase: gatewayBase(),
    cookies: state.cookies,
    relay: state.relay,
    operator: { ...state.operator },
    observed: {
      maas: state.observed.maas,
      apiShapeOk: state.observed.apiShapeOk,
      gatewayHost: state.observed.gatewayHost,
      pages: state.observed.pages.map((p) => ({ origin: p.origin, href: p.href, maas: p.maas, apiShapeOk: p.apiShapeOk })),
    },
    adapterVersion: ADAPTER.version,
    knownMaas: ADAPTER.knownMaas,
    lastSync: state.lastSync,
    config: { ...state.config },
  };
}

async function loadConfig() {
  const stored = await api.storage.local.get("config");
  state.config = { ...DEFAULT_CONFIG, ...(stored.config || {}) };
}

async function saveConfig() {
  await api.storage.local.set({ config: state.config });
}

async function readCookies() {
  const cookies = await api.cookies.getAll({ domain: GATEWAY_DOMAIN });
  return cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    hostOnly: c.hostOnly,
    expirationDate: c.expirationDate,
  }));
}

function gatewayBase() {
  const override = String(state.config.gatewayOverride || "").trim();
  if (override) return override.replace(/\/$/, "");
  const host = state.observed.gatewayHost;
  const match = host ? host.match(ADAPTER.gatewayRe) : null;
  if (match) {
    if (state.config.instance !== match[1]) {
      state.config.instance = match[1];
      saveConfig();
    }
    return `https://${match[1]}-proxy-9806.${GATEWAY_DOMAIN}`;
  }
  return `https://${state.config.instance}-proxy-9806.${GATEWAY_DOMAIN}`;
}

function computeAdapter(cookieCount) {
  const maas = state.observed.maas;
  const shape = state.observed.apiShapeOk;

  if (maas && !ADAPTER.knownMaas.includes(maas)) {
    return {
      status: "outdated",
      reason: `workspace app moved to maas ${maas}; adapter ${ADAPTER.version} knows ${ADAPTER.knownMaas.join(", ")}`,
      observed_maas: maas,
      adapter_version: ADAPTER.version,
    };
  }
  if (shape === false) {
    return {
      status: "outdated",
      reason: `${ADAPTER.apiPath} response no longer contains Data.Notebook.Url.JupyterlabUrl`,
      observed_maas: maas,
      adapter_version: ADAPTER.version,
    };
  }
  if (state.config.mode === "ide") {
    return { status: "unknown", reason: "ide mode: cookies are not read", observed_maas: maas, adapter_version: ADAPTER.version };
  }
  if (cookieCount > 0) {
    return { status: "ok", reason: "", observed_maas: maas, adapter_version: ADAPTER.version };
  }
  return { status: "unknown", reason: "no gateway cookies yet; open the workspace once", observed_maas: maas, adapter_version: ADAPTER.version };
}

async function sync() {
  const cfg = state.config;
  const useCookies = cfg.mode !== "ide";
  const cookies = useCookies ? await readCookies() : [];
  state.cookies = cookies.length;
  state.adapter = computeAdapter(cookies.length);

  if (!cfg.relayToken) {
    state.relay = { ok: false, error: "relay token not set" };
    updateBadge();
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(cfg.relayUrl.replace(/\/$/, "") + "/sync", {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", "x-relay-token": cfg.relayToken },
      body: JSON.stringify({
        mode: cfg.mode,
        adapter: state.adapter,
        gateway: { base: gatewayBase(), instance: cfg.instance },
        cookies,
        pages: state.observed.pages,
      }),
    });
    const body = await response.json().catch(() => ({}));
    state.relay = response.ok ? { ok: true, error: "" } : { ok: false, error: body.error || `HTTP ${response.status}` };
  } catch (error) {
    state.relay = { ok: false, error: String(error && error.message ? error.message : error) };
  } finally {
    clearTimeout(timer);
  }
  state.lastSync = Date.now();
  updateBadge();
}

async function postResult(cfg, id, ok, payload) {
  await fetch(cfg.relayUrl.replace(/\/$/, "") + "/ext/result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-relay-token": cfg.relayToken },
    body: JSON.stringify(ok ? { id, ok: true, result: payload } : { id, ok: false, error: String(payload) }),
  });
}

async function ideTick() {
  const cfg = state.config;
  if (!(cfg.mode === "ide" || cfg.mode === "both") || !cfg.relayToken) {
    state.operator.connected = false;
    return;
  }
  if (state.ideBusy) return;
  state.ideBusy = true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 26000);
    let response;
    try {
      response = await fetch(cfg.relayUrl.replace(/\/$/, "") + "/ext/next?timeout=20", {
        headers: { "x-relay-token": cfg.relayToken },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    state.operator.lastPoll = Date.now();
    if (response.status === 204) {
      state.operator.connected = true;
      state.operator.error = "";
      updateBadge();
      return;
    }
    if (!response.ok) throw new Error(`relay HTTP ${response.status}`);
    const job = await response.json();

    const tabs = await api.tabs.query({ url: `*://*.${GATEWAY_DOMAIN}/*` });
    const tab = tabs.find((t) => (t.url || "").includes(`-proxy-${cfg.idePort}.`));
    if (!tab) throw new Error(`no web-terminal tab (-proxy-${cfg.idePort})`);

    const answer = await api.tabs.sendMessage(tab.id, { type: "ide_job", job });
    if (!answer) throw new Error("tab returned no answer");
    if (answer.ok === false) {
      await postResult(cfg, job.id, false, answer.error || "operator error");
    } else {
      await postResult(cfg, job.id, true, answer.result);
    }
    state.operator = { connected: true, lastPoll: Date.now(), error: "", tabId: tab.id };
  } catch (error) {
    state.operator.connected = false;
    state.operator.error = String(error && error.message ? error.message : error);
  } finally {
    state.ideBusy = false;
    setTimeout(() => {
      ideTick().catch(() => {});
    }, 300);
  }
}

function updateBadge() {
  const outdated = state.adapter.status === "outdated";
  let text = "";
  if (outdated) text = "!";
  else if (!state.relay.ok) text = "?";
  else if (state.config.mode !== "bridge" && !state.operator.connected) text = "i";
  api.action.setBadgeText({ text });
  api.action.setBadgeBackgroundColor({ color: outdated ? "#c62828" : "#8d8d8d" });
  api.action.setTitle({
    title: outdated
      ? `WMC Bridge: adapter outdated - ${state.adapter.reason}`
      : `WMC Bridge: ${state.config.mode} (${state.relay.ok ? "relay ok" : state.relay.error})`,
  });
  if (outdated) notifyOutdated();
}

function notifyOutdated() {
  const key = `${state.adapter.reason}|${ADAPTER.version}`;
  if (lastNotified === key) return;
  lastNotified = key;
  api.notifications.create("adapter-outdated", {
    type: "basic",
    iconUrl: api.runtime.getURL("icon128.png"),
    title: "WMC Bridge 已停止服务：需要更新适配器",
    message: `${state.adapter.reason}。请更新适配器后重新加载扩展。`,
    priority: 2,
  });
}

function mergeReport(report) {
  if (!report || typeof report !== "object") return;
  const page = {
    href: String(report.href || ""),
    origin: String(report.origin || ""),
    maas: report.maas || null,
    apiShapeOk: typeof report.apiShapeOk === "boolean" ? report.apiShapeOk : null,
    ts: Date.now(),
  };
  state.observed.pages = [page, ...state.observed.pages.filter((p) => p.href !== page.href)].slice(0, 10);
  if (report.maas) state.observed.maas = report.maas;
  if (typeof report.apiShapeOk === "boolean") state.observed.apiShapeOk = report.apiShapeOk;
  if (Array.isArray(report.gatewayHosts)) {
    for (const host of report.gatewayHosts) {
      if (ADAPTER.gatewayRe.test(host)) {
        state.observed.gatewayHost = host;
        break;
      }
    }
  }
}

function scheduleSync(delay) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    sync().catch(() => {});
  }, delay || 400);
}

api.runtime.onInstalled.addListener(() => {
  api.alarms.create("sync", { periodInMinutes: 0.5 });
  api.alarms.create("ide", { periodInMinutes: 0.5 });
  loadConfig().then(() => {
    scheduleSync(0);
    ideTick().catch(() => {});
  });
});

api.runtime.onStartup.addListener(() => {
  api.alarms.create("sync", { periodInMinutes: 0.5 });
  api.alarms.create("ide", { periodInMinutes: 0.5 });
  loadConfig().then(() => {
    scheduleSync(0);
    ideTick().catch(() => {});
  });
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "sync") scheduleSync(0);
  if (alarm.name === "ide") ideTick().catch(() => {});
});

api.cookies.onChanged.addListener((info) => {
  if (state.config.mode === "ide") return;
  const domain = (info.cookie && info.cookie.domain) || "";
  if (domain.includes(GATEWAY_DOMAIN)) scheduleSync(800);
});

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (!message || !message.type) {
        sendResponse({ ok: false, error: "unknown message" });
        return;
      }
      if (message.type === "page_report") {
        mergeReport(message.report);
        await sync();
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "force_sync") {
        state.observed = state.observed; // no-op, keeps linters quiet
        await sync();
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "get_state") {
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "set_config") {
        state.config = { ...state.config, ...(message.config || {}) };
        await saveConfig();
        await sync();
        ideTick().catch(() => {});
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      sendResponse({ ok: false, error: "unknown message type" });
    } catch (error) {
      sendResponse({ ok: false, error: String(error) });
    }
  })();
  return true;
});

(async () => {
  await loadConfig();
  await sync();
  ideTick().catch(() => {});
})();
