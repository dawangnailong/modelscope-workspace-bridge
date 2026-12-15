// Runs only inside the web-terminal tab (-proxy-8090). The background worker
// polls the relay and forwards jobs here; everything below is same-origin, so
// no gateway cookie ever leaves the browser.
(() => {
  const api = globalThis.browser || globalThis.chrome;
  const portMatch = location.host.match(/-proxy-(\d+)\./);
  if (!portMatch || portMatch[1] !== "8090") return;

  async function httpJson(path, options) {
    const response = await fetch(path, { credentials: "same-origin", ...(options || {}) });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!response.ok) {
      const detail = typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data);
      throw new Error(`HTTP ${response.status}: ${detail}`);
    }
    return data;
  }

  function clean(text) {
    return String(text)
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .replace(/\r/g, "");
  }

  function readText(path) {
    return fetch(path, { credentials: "same-origin" }).then(async (response) => {
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
      return text;
    });
  }

  function termExec(args) {
    const timeoutMs = Math.max(5, Number(args.timeout || 30)) * 1000;
    const nonce = Math.random().toString(36).slice(2);
    const marker = `__WMC_DONE_${nonce}_`;

    return (async () => {
      let sessionId = args.session_id;
      if (!sessionId) {
        const created = await httpJson("/api/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        sessionId = created && created.id;
        if (!sessionId) throw new Error("could not create tmux session");
      }

      const socket = new WebSocket(
        `wss://${location.host}/api/ws/term?session=${encodeURIComponent(sessionId)}&cols=120&rows=40`
      );
      socket.binaryType = "arraybuffer";
      const decoder = new TextDecoder();
      let buffer = "";
      let settled = false;

      return await new Promise((resolve) => {
        const finish = (payload) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            socket.close();
          } catch {
            /* ignore */
          }
          resolve({ session_id: sessionId, ...payload });
        };
        const timer = setTimeout(
          () => finish({ output: clean(buffer), timed_out: true, exit_code: null }),
          timeoutMs
        );

        socket.onopen = () => {
          const line = `${args.command}; printf '\\n${marker}%s__\\n' "$?"\n`;
          socket.send(new TextEncoder().encode(line));
        };
        socket.onmessage = (event) => {
          if (typeof event.data === "string") return; // control frame
          buffer += decoder.decode(new Uint8Array(event.data), { stream: true });
          const at = buffer.indexOf(marker);
          if (at >= 0) {
            const tail = buffer.slice(at + marker.length);
            const code = /^(\d+)__/.exec(tail);
            finish({
              output: clean(buffer.slice(0, at)),
              exit_code: code ? Number(code[1]) : null,
              timed_out: false,
            });
          }
        };
        socket.onerror = () => finish({ output: clean(buffer), error: "ws_error", timed_out: false, exit_code: null });
        socket.onclose = () => {
          if (!settled) finish({ output: clean(buffer), error: "ws_closed", timed_out: false, exit_code: null });
        };
      });
    })();
  }

  async function runJob(job) {
    const action = job.action;
    const args = job.args || {};
    switch (action) {
      case "file_list":
        return httpJson("/api/files/list?path=" + encodeURIComponent(args.path || "/"));
      case "file_read":
        return { content: await readText("/api/files/read?path=" + encodeURIComponent(args.path || "/")) };
      case "file_write":
        return httpJson("/api/files/write", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: args.path, content: args.content == null ? "" : String(args.content) }),
        });
      case "term_sessions":
        return httpJson("/api/sessions");
      case "term_kill": {
        const response = await fetch("/api/sessions/" + encodeURIComponent(args.id || ""), {
          method: "DELETE",
          credentials: "same-origin",
        });
        if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
        return { status: response.status };
      }
      case "term_exec":
        return termExec(args);
      case "snapshot":
        return {
          href: location.href,
          title: document.title,
          text: (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 20000),
        };
      default:
        throw new Error(`unknown action: ${action}`);
    }
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "ide_job" || !message.job) return undefined;
    runJob(message.job)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
    return true;
  });
})();
