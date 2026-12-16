// Isolated-world content script in the workspace web-IDE iframe
// (https://www.modelscope.cn/notebook/main.html*). Bridges extension job
// messages to workspace_inject.js in the page MAIN world via postMessage.
// Nothing leaves the browser: results go back to the extension service worker.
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

  function pageTimeoutSeconds(action, args) {
    const timeout = Number((args && args.timeout) || 0);
    if (action === "term_exec") return Math.max(15, (timeout || 30) + 10);
    if (action === "dir_tree" || action === "file_search" || action === "file_search_text") {
      return Math.max(20, (timeout || 30) + 10);
    }
    if (action === "snapshot" || action === "term_sessions" || action === "term_kill") return 15;
    if (action === "probe") return 24;
    return 25;
  }

  function callPage(action, args) {
    return new Promise((resolve, reject) => {
      seq += 1;
      const id = "job-" + Date.now() + "-" + seq;
      const timeoutMs = pageTimeoutSeconds(action, args) * 1000;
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
    if (!message || !message.type) return undefined;
    if (message.type === "ide_ping") {
      sendResponse({
        ok: true,
        pong: true,
        href: location.href,
        title: document.title,
        visible: document.visibilityState === "visible",
      });
      return false;
    }
    if (message.type !== "ide_job" || !message.job) return undefined;
    const { action, args } = message.job;
    callPage(action, args || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
    return true;
  });
})();
