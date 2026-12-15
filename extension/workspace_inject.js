// Runs in the MAIN world of the ModelScope workspace web-IDE iframe
// (https://www.modelscope.cn/notebook/main.html*). It drives the embedded
// VS Code workbench through window.__hermes (core services), executing
// files/commands inside the user's own browser session. No cookies are read
// here and nothing is exported to the relay except job results.
(() => {
  if (window.__wmcIdeInstalled) return;
  window.__wmcIdeInstalled = true;

  const TAG = "wmc-ide";
  const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const withTimeout = (promise, ms) =>
    Promise.race([Promise.resolve(promise).catch(() => null), sleep(ms).then(() => null)]);

  function clean(text) {
    return String(text).replace(ANSI, "").replace(/\r/g, "");
  }

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
  }

  function b64ToUtf8(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function utf8ToB64(text) {
    const bytes = new TextEncoder().encode(String(text));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  async function getCtx() {
    for (let i = 0; i < 300; i += 1) {
      const hermes = window.__hermes;
      const wb = hermes && hermes.workbench;
      if (wb && typeof wb.getServices === "function") {
        try {
          const services = await wb.getServices();
          if (services) return { hermes, wb, services };
        } catch {
          /* workbench still loading */
        }
      }
      await sleep(100);
    }
    throw new Error("hermes workbench not ready in this frame");
  }

  // core-browser's parseProvider(e) calls e() to get the string service id:
  //   parseProvider(e, t) { let i = e(); ... return this.core.get(i); }
  async function coreService(ctx, id) {
    if (!ctx.wb || typeof ctx.wb.getCoreService !== "function") return null;
    return await ctx.wb.getCoreService(() => id);
  }

  async function resolveTerminalService(ctx) {
    for (const id of ["terminalService", "terminalInstanceService", "terminalGroupService"]) {
      try {
        const candidate = await coreService(ctx, id);
        if (candidate) return candidate;
      } catch {
        /* try next */
      }
    }
    throw new Error("terminalService not found via workbench.getCoreService");
  }

  async function resolveCommandService(ctx) {
    try {
      return await coreService(ctx, "commandService");
    } catch {
      return null;
    }
  }

  const terminals = new Map(); // session id -> { inst, buffer, attached, ready }
  let sessionSeq = 0;

  function attachData(rec) {
    if (rec.attached) return;
    rec.attached = true;
    const inst = rec.inst;
    try {
      if (typeof inst.onData === "function") {
        const disposable = inst.onData((chunk) => {
          rec.buffer += chunk;
          if (rec.buffer.length > 4_000_000) rec.buffer = rec.buffer.slice(-2_000_000);
        });
        if (disposable && typeof disposable.dispose === "function") rec.disposable = disposable;
      }
    } catch (err) {
      rec.attachError = String(err && err.message ? err.message : err);
    }
  }

  function terminalInstances(ts) {
    try {
      if (Array.isArray(ts.instances)) return ts.instances;
      if (typeof ts.getInstances === "function") return ts.getInstances() || [];
    } catch {
      /* ignore */
    }
    return [];
  }

  function activeTerminalInstance(ts) {
    try {
      if (ts.activeInstance) return ts.activeInstance;
      if (typeof ts.getActiveInstance === "function") return ts.getActiveInstance();
    } catch {
      /* ignore */
    }
    return null;
  }

  async function createInstance(ctx, ts) {
    try {
      if (typeof ts.whenConnected === "function") await withTimeout(ts.whenConnected(), 3000);
      else if (ts.whenConnected && typeof ts.whenConnected.then === "function") await withTimeout(ts.whenConnected, 3000);
    } catch {
      /* ignore */
    }
    // Preferred path: terminal service's own getActiveOrCreateInstance()
    if (typeof ts.getActiveOrCreateInstance === "function") {
      try {
        const direct = await withTimeout(ts.getActiveOrCreateInstance(), 6000);
        if (direct) return direct;
      } catch {
        /* fall through */
      }
    }
    const known = new Set(terminalInstances(ts));
    const cmd = await resolveCommandService(ctx);
    let created = false;
    if (cmd && typeof cmd.executeCommand === "function") {
      try {
        await withTimeout(cmd.executeCommand("workbench.action.terminal.new"), 3000);
        created = true;
      } catch {
        /* ignore */
      }
    }
    for (let i = 0; i < 50; i += 1) {
      const list = terminalInstances(ts);
      const fresh = list.find((item) => !known.has(item));
      if (fresh) return fresh;
      if (list.length && created) {
        const active = activeTerminalInstance(ts);
        if (active) return active;
      }
      await sleep(100);
    }
    if (typeof ts.createTerminal === "function") {
      try {
        const direct = await withTimeout(ts.createTerminal({}), 5000);
        if (direct) return direct;
      } catch {
        /* ignore */
      }
    }
    const active = activeTerminalInstance(ts);
    if (active) return active;
    throw new Error("could not create web-IDE terminal instance");
  }

  async function initTerminal(rec) {
    if (rec.ready) return;
    const inst = rec.inst;
    try {
      if (inst.processReady && typeof inst.processReady.then === "function") {
        await Promise.race([inst.processReady, sleep(2000)]);
      }
    } catch {
      /* ignore */
    }
    await sleep(800);
    try {
      if (typeof inst.sendText === "function") inst.sendText("stty -echo 2>/dev/null", true);
    } catch {
      /* ignore */
    }
    await sleep(300);
    rec.buffer = "";
    rec.ready = true;
  }

  async function ensureSession(ctx, ts, requestedId) {
    const id = requestedId || "wmc-main";
    let rec = terminals.get(id);
    if (rec) return { id, rec };
    const inst = await createInstance(ctx, ts);
    rec = { inst, buffer: "", attached: false, ready: false };
    terminals.set(id, rec);
    attachData(rec);
    await initTerminal(rec);
    return { id, rec };
  }

  function escapeRe(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function execInRec(rec, command, timeoutMs) {
    return new Promise((resolve) => {
      const inst = rec.inst;
      if (typeof inst.sendText !== "function") {
        resolve({ output: "", exit_code: null, timed_out: false, error: "terminal instance has no sendText" });
        return;
      }
      const nonce = Math.random().toString(36).slice(2, 10);
      const begin = `__WMC_B_${nonce}__`;
      const end = `__WMC_E_${nonce}_`;
      const line = `printf '${begin}'; ( ${command} ); printf '\\n${end}%s__\\n' "$?"`;
      let settled = false;
      let deadlineTimer = null;
      let pollTimer = null;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (pollTimer) clearInterval(pollTimer);
        resolve(payload);
      };
      rec.buffer = "";
      const endRe = new RegExp(escapeRe(end) + "(\\d+)__");
      deadlineTimer = setTimeout(() => {
        finish({ output: clean(rec.buffer), exit_code: null, timed_out: true });
      }, timeoutMs || 30000);
      pollTimer = setInterval(() => {
        const text = rec.buffer;
        const m = endRe.exec(text);
        if (!m) return;
        const pre = text.slice(0, m.index);
        const bi = pre.lastIndexOf(begin);
        if (bi < 0) return;
        finish({ output: clean(pre.slice(bi + begin.length)), exit_code: Number(m[1]), timed_out: false });
      }, 40);
      try {
        inst.sendText(line, true);
      } catch (err) {
        finish({ output: "", exit_code: null, timed_out: false, error: String(err && err.message ? err.message : err) });
      }
    });
  }

  async function termExec(args, timeoutOverride) {
    const ctx = await getCtx();
    const ts = await resolveTerminalService(ctx);
    const { id, rec } = await ensureSession(ctx, ts, args.session_id);
    const timeoutMs = (Number(timeoutOverride || args.timeout || 30) || 30) * 1000;
    const res = await execInRec(rec, String(args.command || ""), timeoutMs);
    return {
      session_id: id,
      output: res.output || "",
      exit_code: res.exit_code == null ? null : res.exit_code,
      timed_out: Boolean(res.timed_out),
      ...(res.error ? { error: res.error } : {}),
    };
  }

  async function commandOutput(command, timeout) {
    return await termExec({ command, timeout }, timeout || 30);
  }

  async function fileList(args) {
    const path = String(args.path || "/");
    const py = 'import os,json,sys; p=sys.argv[1]; print(json.dumps({"path":p,"entries":[{"name":e.name,"type":"dir" if e.is_dir(follow_symlinks=False) else "file"} for e in os.scandir(p)]}))';
    const res = await commandOutput(`python3 -c ${shellQuote(py)} ${shellQuote(path)}`, 25);
    if (res.exit_code !== 0) throw new Error(`list failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    const lines = res.output.trim().split("\n");
    return JSON.parse(lines[lines.length - 1]);
  }

  async function fileRead(args) {
    const path = String(args.path || "");
    if (!path) throw new Error("path required");
    const q = shellQuote(path);
    const res = await commandOutput(`if [ -f ${q} ]; then base64 < ${q} | tr -d '\\n'; else echo __WMC_NO_FILE__; exit 3; fi`, 30);
    if (res.exit_code === 3) throw new Error(`not a file: ${path}`);
    if (res.exit_code !== 0) throw new Error(`read failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    const b64 = res.output.replace(/\s+/g, "");
    return { content: b64ToUtf8(b64) };
  }

  async function fileWrite(args) {
    const path = String(args.path || "");
    if (!path) throw new Error("path required");
    const content = args.content == null ? "" : String(args.content);
    const b64 = utf8ToB64(content);
    const q = shellQuote(path);
    const chunkSize = 48000;
    if (b64.length <= chunkSize) {
      const res = await commandOutput(`printf '%s' ${shellQuote(b64)} | base64 -d > ${q}`, 30);
      if (res.exit_code !== 0) throw new Error(`write failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
    } else {
      let first = true;
      for (let i = 0; i < b64.length; i += chunkSize) {
        const chunk = b64.slice(i, i + chunkSize);
        const cmd = `printf '%s' ${shellQuote(chunk)} | base64 -d ${first ? ">" : ">>"} ${q}`;
        const res = await commandOutput(cmd, 30);
        if (res.exit_code !== 0) throw new Error(`write failed (exit ${res.exit_code}): ${res.output.slice(0, 300)}`);
        first = false;
      }
    }
    return { ok: true, path };
  }

  async function termSessions() {
    const sessions = [];
    for (const [id, rec] of terminals.entries()) {
      let title = "";
      let instanceId = null;
      try {
        title = rec.inst.title || rec.inst.processName || "";
        instanceId = rec.inst.instanceId == null ? null : rec.inst.instanceId;
      } catch {
        /* ignore */
      }
      sessions.push({ id, title, instance_id: instanceId });
    }
    return { sessions };
  }

  async function termKill(args) {
    const id = String(args.id || "");
    const rec = terminals.get(id);
    if (!rec) return { status: 404 };
    terminals.delete(id);
    try {
      if (rec.disposable && typeof rec.disposable.dispose === "function") rec.disposable.dispose();
    } catch {
      /* ignore */
    }
    try {
      if (typeof rec.inst.dispose === "function") rec.inst.dispose();
      else if (typeof rec.inst.sendText === "function") rec.inst.sendText("exit", true);
    } catch {
      /* ignore */
    }
    return { status: 200 };
  }

  function snapshot() {
    return {
      href: location.href,
      title: document.title,
      text: (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 20000),
    };
  }

  async function probe() {
    const info = {
      href: location.href,
      title: document.title,
      hasHermes: Boolean(window.__hermes),
      hermesKeys: window.__hermes ? Object.keys(window.__hermes) : [],
    };
    try {
      const ctx = await getCtx();
      info.workbenchKeys = Object.keys(ctx.wb);
      info.servicesKeys = Object.keys(ctx.services || {});
      const rawIds = ctx.services && ctx.services.serviceIds;
      let ids = [];
      if (rawIds && typeof rawIds.keys === "function") ids = Array.from(rawIds.keys());
      else if (rawIds && typeof rawIds === "object") ids = Object.keys(rawIds);
      info.serviceIdCount = ids.length;

      async function inspect(name) {
        try {
          const svc = await ctx.wb.getCoreService(() => name);
          if (!svc) return { missing: true };
          const proto = Object.getPrototypeOf(svc);
          return {
            type: typeof svc,
            keys: Object.keys(svc).slice(0, 60),
            proto: proto ? Object.getOwnPropertyNames(proto).slice(0, 120) : [],
          };
        } catch (err) {
          return { missing: true, error: String(err && err.message ? err.message : err).slice(0, 160) };
        }
      }

      info.core = {};
      for (const name of ["terminalService", "terminalProfileService", "commandService", "fileService", "notebookService", "editorService"]) {
        info.core[name] = await inspect(name);
      }

      try {
        const ts = await ctx.wb.getCoreService(() => "terminalService");
        info.terminalState = {
          support: ts && ts.isProcessSupportRegistered,
          connection: ts && ts.connectionState,
          count: ts && Array.isArray(ts.instances) ? ts.instances.length : -1,
          active: Boolean(ts && ts.activeInstance),
        };
        if (ts && info.terminalState.count === 0) {
          let tinst = null;
          if (typeof ts.getActiveOrCreateInstance === "function") {
            tinst = await withTimeout(ts.getActiveOrCreateInstance(), 6000);
          }
          if (!tinst) {
            const cmd = await ctx.wb.getCoreService(() => "commandService");
            await withTimeout(cmd.executeCommand("workbench.action.terminal.new"), 3000);
          }
          await sleep(1500);
          info.createdVia = tinst ? "getActiveOrCreateInstance" : "command";
          info.terminalState.afterCreateCount = Array.isArray(ts.instances) ? ts.instances.length : -1;
          info.terminalState.afterCreateActive = Boolean(ts.activeInstance);
        }
        const inst = ts && (ts.activeInstance || (ts.instances && ts.instances[0]));
        if (inst) {
          const proto = Object.getPrototypeOf(inst);
          info.instance = {
            keys: Object.keys(inst).slice(0, 80),
            proto: proto ? Object.getOwnPropertyNames(proto).slice(0, 120) : [],
            onDataType: typeof inst.onData,
            sendTextType: typeof inst.sendText,
            title: inst.title,
            instanceId: inst.instanceId,
          };
          let data = "";
          let dispose = null;
          try {
            if (typeof inst.onData === "function") dispose = inst.onData((chunk) => { data += chunk; });
          } catch (err) {
            info.onDataErr = String(err && err.message ? err.message : err);
          }
          if (typeof inst.sendText === "function") {
            try {
              inst.sendText("echo __WMC_PROBE_OK__", true);
            } catch (err) {
              info.sendErr = String(err && err.message ? err.message : err);
            }
          }
          await sleep(2500);
          info.probeData = clean(data).slice(0, 500);
          try {
            if (dispose && typeof dispose.dispose === "function") dispose.dispose();
          } catch {
            /* ignore */
          }
        }
      } catch (err) {
        info.terminalErr = String(err && err.message ? err.message : err);
      }
    } catch (err) {
      info.error = String(err && err.message ? err.message : err);
    }
    return info;
  }

  async function runJob(action, args) {
    switch (action) {
      case "probe":
        return probe();
      case "term_exec": {
        const sessionId = args.session_id || "wmc-main";
        return termExec({ ...args, session_id: sessionId });
      }
      case "term_sessions":
        return termSessions();
      case "term_kill":
        return termKill(args);
      case "file_list":
        return fileList(args);
      case "file_read":
        return fileRead(args);
      case "file_write":
        return fileWrite(args);
      case "snapshot":
        return snapshot();
      default:
        throw new Error("unknown action: " + action);
    }
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.source !== TAG || data.kind !== "request") return;
    const { id, action, args } = data;
    Promise.resolve()
      .then(() => runJob(action, args || {}))
      .then((result) => {
        window.postMessage({ source: TAG, kind: "response", id, ok: true, result }, "*");
      })
      .catch((error) => {
        window.postMessage({ source: TAG, kind: "response", id, ok: false, error: String(error && error.message ? error.message : error) }, "*");
      });
  });
})();
