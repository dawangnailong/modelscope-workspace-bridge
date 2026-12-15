// Service worker / background script (Chrome MV3 and Firefox MV3).
// IDE mode only: long-poll the loopback relay for jobs and forward them to the
// open web-terminal tab (-proxy-8090). The extension never reads cookies.
const api = globalThis.browser || globalThis.chrome;

const GATEWAY_DOMAIN = "dsw-gateway-cn-hangzhou.data.aliyun.com";

const DEFAULT_CONFIG = {
  relayUrl: "http://127.0.0.1:8790",
  relayToken: "",
  instance: "2509763",
  idePort: "8090",
};

const state = {
  config: { ...DEFAULT_CONFIG },
  relay: { ok: false, error: "not polled yet" },
  operator: { connected: false, lastPoll: 0, error: "", tabId: null },
  ideBusy: false,
};

function publicState() {
  return {
    relay: { ...state.relay },
    operator: { ...state.operator },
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

async function postResult(cfg, id, ok, payload) {
  await fetch(cfg.relayUrl.replace(/\/$/, "") + "/ext/result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-relay-token": cfg.relayToken },
    body: JSON.stringify(ok ? { id, ok: true, result: payload } : { id, ok: false, error: String(payload) }),
  });
}

async function ideTick() {
  const cfg = state.config;
  if (!cfg.relayToken) {
    state.relay = { ok: false, error: "relay token not set" };
    state.operator.connected = false;
    state.operator.error = "";
    updateBadge();
    return;
  }
  if (state.ideBusy) return;
  state.ideBusy = true;
  let delay = 300;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 26000);
    let response;
    try {
      response = await fetch(cfg.relayUrl.replace(/\/$/, "") + "/ext/next?timeout=20", {
        headers: { "x-relay-token": cfg.relayToken },
        signal: controller.signal,
      });
    } catch (error) {
      state.relay = { ok: false, error: String(error && error.message ? error.message : error) };
      state.operator.connected = false;
      state.operator.error = state.relay.error;
      delay = 2000;
      return;
    } finally {
      clearTimeout(timer);
    }

    state.operator.lastPoll = Date.now();
    if (response.status === 401) {
      state.relay = { ok: false, error: "relay token rejected (401)" };
      state.operator.connected = false;
      state.operator.error = state.relay.error;
      delay = 2000;
      return;
    }
    if (!response.ok && response.status !== 204) {
      state.relay = { ok: false, error: `relay HTTP ${response.status}` };
      state.operator.connected = false;
      state.operator.error = state.relay.error;
      delay = 2000;
      return;
    }
    state.relay = { ok: true, error: "" };
    if (response.status === 204) {
      state.operator.connected = true;
      state.operator.error = "";
      return;
    }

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
    delay = 1000;
  } finally {
    state.ideBusy = false;
    updateBadge();
    setTimeout(() => {
      ideTick().catch(() => {});
    }, delay);
  }
}

function updateBadge() {
  let text = "";
  if (!state.relay.ok) text = "?";
  else if (!state.operator.connected) text = "i";
  api.action.setBadgeText({ text });
  api.action.setBadgeBackgroundColor({ color: "#8d8d8d" });
  api.action.setTitle({
    title: `WMC Workspace Bridge (ide): ${state.operator.connected ? "web terminal connected" : state.relay.ok ? "waiting for web terminal" : state.relay.error}`,
  });
}

api.runtime.onInstalled.addListener(() => {
  api.alarms.create("ide", { periodInMinutes: 0.5 });
  loadConfig().then(() => {
    ideTick().catch(() => {});
  });
});

api.runtime.onStartup.addListener(() => {
  api.alarms.create("ide", { periodInMinutes: 0.5 });
  loadConfig().then(() => {
    ideTick().catch(() => {});
  });
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "ide") ideTick().catch(() => {});
});

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (!message || !message.type) {
        sendResponse({ ok: false, error: "unknown message" });
        return;
      }
      if (message.type === "get_state") {
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "set_config") {
        state.config = { ...state.config, ...(message.config || {}) };
        await saveConfig();
        ideTick().catch(() => {});
        sendResponse({ ok: true, state: publicState() });
        return;
      }
      if (message.type === "refresh") {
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
  ideTick().catch(() => {});
})();
