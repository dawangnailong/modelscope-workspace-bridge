// Service worker / background script (Chrome MV3 and Firefox MV3).
// IDE mode only: long-poll the loopback relay for jobs and forward them to the
// web IDE iframe embedded in the open modelscope.cn/code/workspace tab.
// The extension never reads cookies.
const api = globalThis.browser || globalThis.chrome;

const WORKSPACE_MATCH = "https://www.modelscope.cn/code/workspace";

const DEFAULT_CONFIG = {
  relayUrl: "http://127.0.0.1:8790",
  relayToken: "",
};

const state = {
  config: { ...DEFAULT_CONFIG },
  relay: { ok: false, error: "not polled yet" },
  operator: { connected: false, lastPoll: 0, error: "", tabId: null },
  content: null, // { href, title, ts } reported by workspace_content.js
  lastError: "",
  tabUrls: [],
  ideBusy: false,
 };

let lastReport = 0;

function publicState() {
  return {
    relay: { ...state.relay },
    operator: { ...state.operator },
    content: state.content ? { ...state.content } : null,
    lastError: state.lastError,
    tabUrls: [...state.tabUrls],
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

async function report(cfg) {
  if (!cfg.relayToken) return;
  lastReport = Date.now();
  try {
    await fetch(cfg.relayUrl.replace(/\/$/, "") + "/ext/hello", {
      method: "POST",
      headers: { "content-type": "application/json", "x-relay-token": cfg.relayToken },
      body: JSON.stringify({
        origin: state.content ? state.content.href : "",
        href: state.content ? state.content.href : "",
        mode: "ide",
        note: {
          content: state.content,
          lastError: state.lastError,
          tabUrls: state.tabUrls,
          relayOk: state.relay.ok,
        },
      }),
    });
  } catch {
    /* relay unreachable; ideTick reports it */
  }
}

function workspaceTabs() {
  return api.tabs.query({ url: "https://www.modelscope.cn/*" }).then((tabs) => {
    const cands = tabs.filter((t) => (t.url || "").startsWith(WORKSPACE_MATCH));
    cands.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.lastAccessed || 0) - (a.lastAccessed || 0));
    state.tabUrls = cands.map((t) => t.url || "");
    return cands;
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
      state.lastError = state.relay.error;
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
      state.lastError = state.relay.error;
      delay = 2000;
      return;
    }
    if (!response.ok && response.status !== 204) {
      state.relay = { ok: false, error: `relay HTTP ${response.status}` };
      state.operator.connected = false;
      state.operator.error = state.relay.error;
      state.lastError = state.relay.error;
      delay = 2000;
      return;
    }
    state.relay = { ok: true, error: "" };
    if (response.status === 204) {
      state.operator.connected = true;
      state.operator.error = "";
      if (Date.now() - lastReport > 5000) {
        await workspaceTabs().catch(() => []);
        await report(cfg);
      }
      return;
    }

    const job = await response.json();
    const tabs = await workspaceTabs();
    if (!tabs.length) throw new Error("no workspace tab (open modelscope.cn/code/workspace)");

    let answer = null;
    let chosen = null;
    let lastSendError = null;
    for (const tab of tabs) {
      try {
        answer = await api.tabs.sendMessage(tab.id, { type: "ide_job", job });
        if (answer) {
          chosen = tab;
          break;
        }
        lastSendError = new Error("tab returned no answer");
      } catch (error) {
        lastSendError = error;
      }
    }
    if (!answer) {
      const detail = lastSendError && lastSendError.message ? lastSendError.message : "unknown";
      throw new Error("workspace content script not ready: " + detail);
    }
    if (answer.ok === false) {
      await postResult(cfg, job.id, false, answer.error || "operator error");
    } else {
      await postResult(cfg, job.id, true, answer.result);
    }
    state.operator = { connected: true, lastPoll: Date.now(), error: "", tabId: chosen.id };
    state.lastError = "";
  } catch (error) {
    state.operator.connected = false;
    state.operator.error = String(error && error.message ? error.message : error);
    state.lastError = state.operator.error;
    delay = 1000;
  } finally {
    state.ideBusy = false;
    updateBadge();
    if (state.lastError && Date.now() - lastReport > 5000) {
      report(state.config).catch(() => {});
    }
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
    title: `WMC Workspace Bridge (ide): ${state.operator.connected ? "workspace web IDE connected" : state.relay.ok ? "waiting for workspace web IDE" : state.relay.error}`,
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
      if (message.type === "content_ready") {
        state.content = { href: String(message.href || ""), title: String(message.title || ""), ts: Date.now() };
        state.lastError = "";
        report(state.config).catch(() => {});
        sendResponse({ ok: true });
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
