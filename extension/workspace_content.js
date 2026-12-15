// Isolated-world content script in the workspace web-IDE iframe
// (https://www.modelscope.cn/notebook/main.html*). Bridges extension job
// messages to workspace_inject.js in the page MAIN world via postMessage.
(() => {
  const api = globalThis.browser || globalThis.chrome;
  const TAG = "wmc-ide";
  const pending = new Map();
  let seq = 0;

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== TAG || data.kind !== "response") return;
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.ok === false) entry.reject(new Error(data.error || "operator error"));
    else entry.resolve(data.result);
  });

  function callPage(action, args) {
    return new Promise((resolve, reject) => {
      seq += 1;
      const id = "job-" + Date.now() + "-" + seq;
      let timeoutSec = 25;
      if (action === "term_exec") timeoutSec = Math.max(15, Number((args && args.timeout) || 30) + 10);
      else if (action === "snapshot" || action === "term_sessions" || action === "term_kill") timeoutSec = 15;
      else if (action === "probe") timeoutSec = 24;
      const timeoutMs = timeoutSec * 1000;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`page timeout for ${action}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      window.postMessage({ source: TAG, kind: "request", id, action, args: args || {} }, "*");
    });
  }

  try {
    api.runtime.sendMessage({ type: "content_ready", href: location.href, title: document.title }).catch(() => {});
  } catch {
    /* extension context invalidated */
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "ide_job" || !message.job) return undefined;
    const { action, args } = message.job;
    callPage(action, args || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
    return true;
  });
})();
